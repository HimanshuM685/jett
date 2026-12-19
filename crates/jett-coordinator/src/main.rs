//! Relay + router. Holds no weights. ponytail: round-robin, in-memory, no auth/credits/receipts yet.
use axum::{
    extract::{ws::{Message, WebSocket}, State, WebSocketUpgrade},
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
    routing::{get, post},
    Json, Router,
};
use ed25519_dalek::{Signer, SigningKey};
use futures_util::{SinkExt, StreamExt};
use jett_proto::{Job, JobResult};
use serde_json::Value;
use std::{collections::HashMap, sync::Arc, time::Duration};
use tokio::sync::{mpsc, oneshot, Mutex};

struct Hub {
    /// API key -> remaining credit (tokens). ponytail: in-memory; persist + on-chain top-up later.
    credits: Mutex<HashMap<String, i64>>,
    key: SigningKey,
    nodes: Mutex<HashMap<String, mpsc::UnboundedSender<Job>>>,
    pending: Mutex<HashMap<String, oneshot::Sender<JobResult>>>,
    rr: Mutex<usize>,
}

/// JETT_KEYS="key1:100000,key2:5000"
fn load_credits() -> HashMap<String, i64> {
    std::env::var("JETT_KEYS").unwrap_or_default().split(',').filter_map(|p| {
        let (k, v) = p.split_once(':')?;
        Some((k.to_string(), v.parse().ok()?))
    }).collect()
}
type S = Arc<Hub>;

#[tokio::main]
async fn main() {
    let app = Router::new()
        .route("/node", get(node_ws))
        .route("/v1/chat/completions", post(chat))
        .with_state(Arc::new(Hub {
            credits: Mutex::new(load_credits()),
            key: SigningKey::from_bytes(&rand::random()),
            nodes: Default::default(),
            pending: Default::default(),
            rr: Default::default(),
        }));
    let addr = std::env::var("JETT_ADDR").unwrap_or("0.0.0.0:8787".into());
    println!("jett-coordinator on {addr}");
    axum::serve(tokio::net::TcpListener::bind(addr).await.unwrap(), app).await.unwrap();
}

async fn node_ws(ws: WebSocketUpgrade, State(h): State<S>) -> impl IntoResponse {
    ws.on_upgrade(move |s| handle_node(s, h))
}

async fn handle_node(sock: WebSocket, h: S) {
    let nid = uuid::Uuid::new_v4().to_string();
    let (mut tx, mut rx) = sock.split();
    let (jtx, mut jrx) = mpsc::unbounded_channel::<Job>();
    h.nodes.lock().await.insert(nid.clone(), jtx);
    println!("node {nid} joined");
    let send = tokio::spawn(async move {
        while let Some(j) = jrx.recv().await {
            if tx.send(Message::text(serde_json::to_string(&j).unwrap())).await.is_err() { break; }
        }
    });
    while let Some(Ok(Message::Text(t))) = rx.next().await {
        if let Ok(r) = serde_json::from_str::<JobResult>(&t) {
            if let Some(w) = h.pending.lock().await.remove(&r.id) { let _ = w.send(r); }
        }
    }
    send.abort();
    h.nodes.lock().await.remove(&nid);
    println!("node {nid} left");
}

async fn chat(State(h): State<S>, headers: HeaderMap, Json(body): Json<Value>) -> impl IntoResponse {
    let err = |c, m: &str| (c, Json(serde_json::json!({"error": m})));
    let api_key = headers.get("authorization").and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer ")).unwrap_or("").to_string();
    match h.credits.lock().await.get(&api_key) {
        None => return err(StatusCode::UNAUTHORIZED, "bad api key"),
        Some(c) if *c <= 0 => return err(StatusCode::PAYMENT_REQUIRED, "out of credits"),
        _ => {}
    }
    let (node_id, job_id, orx) = {
        let nodes = h.nodes.lock().await;
        if nodes.is_empty() { return err(StatusCode::SERVICE_UNAVAILABLE, "no nodes"); }
        let mut rr = h.rr.lock().await;
        *rr += 1;
        let (nid, tx) = nodes.iter().nth(*rr % nodes.len()).unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        let (otx, orx) = oneshot::channel();
        h.pending.lock().await.insert(id.clone(), otx);
        if tx.send(Job { id: id.clone(), body }).is_err() {
            h.pending.lock().await.remove(&id);
            return err(StatusCode::BAD_GATEWAY, "node gone");
        }
        (nid.clone(), id, orx)
    };
    match tokio::time::timeout(Duration::from_secs(120), orx).await {
        Ok(Ok(r)) if r.ok => {
            let mut out = r.body;
            let tokens = out["usage"]["total_tokens"].as_i64().unwrap_or(0);
            if let Some(c) = h.credits.lock().await.get_mut(&api_key) { *c -= tokens; }
            // Signed receipt: coordinator attests node served `tokens`. Node co-signing + Merkle settlement come later.
            let receipt = serde_json::json!({"job": job_id, "node": node_id, "tokens": tokens,
                "ts": std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs()});
            let msg = serde_json::to_vec(&receipt).unwrap();
            let sig = h.key.sign(&msg).to_bytes().iter().map(|b| format!("{b:02x}")).collect::<String>();
            out["jett_receipt"] = serde_json::json!({"receipt": receipt, "sig": sig});
            (StatusCode::OK, Json(out))
        }
        Ok(Ok(r)) => (StatusCode::BAD_GATEWAY, Json(r.body)),
        _ => {
            h.pending.lock().await.remove(&job_id);
            err(StatusCode::GATEWAY_TIMEOUT, "timeout")
        }
    }
}
