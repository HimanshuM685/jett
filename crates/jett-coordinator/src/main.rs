//! Relay + router. Holds no weights.
//! ponytail: all state in memory (credits, nodes); one shared node token; no settlement yet.
//! Upgrade path: Postgres ledger, per-node keys + attestation, Merkle settlement to Soroban.
use axum::{
    extract::{ws::{Message, WebSocket}, State, WebSocketUpgrade},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use ed25519_dalek::{Signer, SigningKey};
use futures_util::{SinkExt, StreamExt};
use jett_proto::{Hello, Job, JobResult, ToNode};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::{atomic::{AtomicUsize, Ordering::Relaxed}, Arc, Mutex},
    time::Duration,
};
use tokio::sync::{mpsc, oneshot};

const DEFAULT_MAX_TOKENS: i64 = 1024;
const MAX_TOKENS_CAP: i64 = 4096;
const JOB_TIMEOUT: Duration = Duration::from_secs(120);
const MAX_ATTEMPTS: usize = 3;

struct Node {
    model: String,
    capacity: usize,
    inflight: usize,
    tx: mpsc::UnboundedSender<ToNode>,
}

struct Hub {
    /// API key -> remaining credit (tokens).
    credits: Mutex<HashMap<String, i64>>,
    key: SigningKey,
    node_token: String,
    nodes: Mutex<HashMap<String, Node>>,
    /// job id -> (node it was sent to, reply channel)
    pending: Mutex<HashMap<String, (String, oneshot::Sender<JobResult>)>>,
    rr: AtomicUsize,
}
type S = Arc<Hub>;

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn unhex32(s: &str) -> Option<[u8; 32]> {
    if s.len() != 64 || !s.is_ascii() { return None; }
    let mut out = [0u8; 32];
    for (i, o) in out.iter_mut().enumerate() {
        *o = u8::from_str_radix(&s[2 * i..2 * i + 2], 16).ok()?;
    }
    Some(out)
}

/// JETT_KEYS="key1:100000,key2:5000"; bad or empty-key entries are skipped loudly.
fn load_credits() -> HashMap<String, i64> {
    let mut m = HashMap::new();
    for p in std::env::var("JETT_KEYS").unwrap_or_default().split(',').filter(|p| !p.is_empty()) {
        match p.split_once(':').and_then(|(k, v)| Some((k, v.parse::<i64>().ok()?))) {
            Some((k, v)) if !k.is_empty() => { m.insert(k.to_string(), v); }
            _ => eprintln!("warning: ignoring bad JETT_KEYS entry"),
        }
    }
    m
}

fn bearer(h: &HeaderMap) -> Option<&str> {
    let (scheme, tok) = h.get("authorization")?.to_str().ok()?.split_once(' ')?;
    (scheme.eq_ignore_ascii_case("bearer") && !tok.is_empty()).then_some(tok)
}

#[tokio::main]
async fn main() {
    let node_token = std::env::var("JETT_NODE_TOKEN").ok().filter(|t| !t.is_empty())
        .expect("set JETT_NODE_TOKEN (secret nodes use to register)");
    let key = match std::env::var("JETT_SIGNING_KEY") {
        Ok(s) => SigningKey::from_bytes(&unhex32(&s).expect("JETT_SIGNING_KEY must be 64 hex chars")),
        Err(_) => {
            eprintln!("warning: random signing key; receipts won't verify after restart. Set JETT_SIGNING_KEY");
            SigningKey::from_bytes(&rand::random())
        }
    };
    println!("receipt pubkey {}", hex(key.verifying_key().as_bytes()));
    let hub = Arc::new(Hub {
        credits: Mutex::new(load_credits()),
        key,
        node_token,
        nodes: Default::default(),
        pending: Default::default(),
        rr: Default::default(),
    });
    let app = Router::new()
        .route("/node", get(node_ws))
        .route("/pubkey", get(pubkey))
        .route("/v1/chat/completions", post(chat))
        .with_state(hub);
    // Plain HTTP/WS: put a TLS proxy in front for any non-local bind.
    let addr = std::env::var("JETT_ADDR").unwrap_or("127.0.0.1:8787".into());
    println!("jett-coordinator on {addr}");
    axum::serve(tokio::net::TcpListener::bind(addr).await.unwrap(), app).await.unwrap();
}

async fn pubkey(State(h): State<S>) -> String {
    hex(h.key.verifying_key().as_bytes())
}

async fn node_ws(ws: WebSocketUpgrade, State(h): State<S>, headers: HeaderMap) -> Response {
    // ponytail: plain compare of a shared secret; per-node keys later.
    if bearer(&headers) != Some(h.node_token.as_str()) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    ws.on_upgrade(move |s| handle_node(s, h)).into_response()
}

async fn handle_node(sock: WebSocket, h: S) {
    let (mut tx, mut rx) = sock.split();
    let hello = tokio::time::timeout(Duration::from_secs(10), async {
        while let Some(Ok(m)) = rx.next().await {
            if let Message::Text(t) = m { return serde_json::from_str::<Hello>(t.as_str()).ok(); }
        }
        None
    }).await;
    let hello = match hello {
        Ok(Some(x)) if !x.model.is_empty() && (1..=64).contains(&x.capacity) => x,
        _ => return,
    };
    let nid = uuid::Uuid::new_v4().to_string();
    let (jtx, mut jrx) = mpsc::unbounded_channel::<ToNode>();
    h.nodes.lock().unwrap().insert(nid.clone(), Node { model: hello.model, capacity: hello.capacity, inflight: 0, tx: jtx });
    println!("node {nid} joined");
    let send = tokio::spawn(async move {
        while let Some(m) = jrx.recv().await {
            if tx.send(Message::text(serde_json::to_string(&m).unwrap())).await.is_err() { break; }
        }
    });
    while let Some(Ok(m)) = rx.next().await {
        match m {
            Message::Text(t) => {
                if let Ok(r) = serde_json::from_str::<JobResult>(t.as_str()) {
                    let mut p = h.pending.lock().unwrap();
                    // only accept a result from the node the job was sent to
                    if p.get(&r.id).is_some_and(|(n, _)| *n == nid) {
                        let (_, w) = p.remove(&r.id).unwrap();
                        let _ = w.send(r);
                    }
                }
            }
            Message::Close(_) => break,
            _ => {} // ping/pong/binary: ignore
        }
    }
    send.abort();
    h.nodes.lock().unwrap().remove(&nid);
    // dropping the senders makes waiting callers retry on another node
    h.pending.lock().unwrap().retain(|_, (n, _)| *n != nid);
    println!("node {nid} left");
}

/// Credit held for one request; unused part is returned on drop.
struct Reservation { h: S, key: String, amount: i64, charge: i64 }
impl Drop for Reservation {
    fn drop(&mut self) {
        if let Some(c) = self.h.credits.lock().unwrap().get_mut(&self.key) { *c += self.amount - self.charge; }
    }
}

/// One job on one node; frees the slot and cancels the job if the caller goes away.
struct Dispatch { h: S, job: String, node: String, ntx: mpsc::UnboundedSender<ToNode>, done: bool }
impl Drop for Dispatch {
    fn drop(&mut self) {
        self.h.pending.lock().unwrap().remove(&self.job);
        if let Some(n) = self.h.nodes.lock().unwrap().get_mut(&self.node) { n.inflight -= 1; }
        if !self.done { let _ = self.ntx.send(ToNode::Cancel { id: self.job.clone() }); }
    }
}

type Pick = Result<(String, mpsc::UnboundedSender<ToNode>), (StatusCode, &'static str)>;

/// Least-loaded node serving `model`, round-robin among ties; marks a slot busy.
fn pick(h: &S, model: Option<&str>, tried: &[String]) -> Pick {
    let mut nodes = h.nodes.lock().unwrap();
    let mut c: Vec<String> = nodes.iter()
        .filter(|(id, n)| !tried.contains(id) && model.is_none_or(|m| n.model == m))
        .map(|(id, _)| id.clone()).collect();
    if c.is_empty() { return Err((StatusCode::SERVICE_UNAVAILABLE, "no node available for this model")); }
    c.sort();
    let off = h.rr.fetch_add(1, Relaxed) % c.len();
    c.rotate_left(off);
    let id = c.into_iter().filter(|id| nodes[id].inflight < nodes[id].capacity)
        .min_by_key(|id| nodes[id].inflight)
        .ok_or((StatusCode::SERVICE_UNAVAILABLE, "all nodes busy"))?;
    let n = nodes.get_mut(&id).unwrap();
    n.inflight += 1;
    Ok((id, n.tx.clone()))
}

async fn chat(State(h): State<S>, headers: HeaderMap, Json(mut body): Json<Value>) -> Response {
    let err = |c: StatusCode, m: &str| (c, Json(json!({"error": m}))).into_response();
    let Some(key) = bearer(&headers).filter(|k| h.credits.lock().unwrap().contains_key(*k)).map(str::to_string)
    else { return err(StatusCode::UNAUTHORIZED, "bad api key"); };
    let Some(obj) = body.as_object_mut() else { return err(StatusCode::BAD_REQUEST, "body must be a JSON object"); };

    // Coordinator decides the cost ceiling; nodes can't exceed it. Streaming isn't supported yet.
    let max = obj.get("max_tokens").and_then(Value::as_i64).filter(|n| *n > 0).unwrap_or(DEFAULT_MAX_TOKENS).min(MAX_TOKENS_CAP);
    obj.insert("max_tokens".into(), json!(max));
    obj.remove("max_completion_tokens");
    obj.insert("stream".into(), json!(false));
    let prompt_est = (obj.get("messages").map_or(0, |m| m.to_string().len()) / 3 + 1) as i64; // ponytail: byte heuristic, use a tokenizer later
    let reserve = prompt_est + max;
    let model = obj.get("model").and_then(Value::as_str).map(str::to_string);

    {
        let mut c = h.credits.lock().unwrap();
        let bal = c.get_mut(&key).unwrap();
        if *bal < reserve { return err(StatusCode::PAYMENT_REQUIRED, "insufficient credits"); }
        *bal -= reserve;
    }
    let mut resv = Reservation { h: h.clone(), key, amount: reserve, charge: 0 };

    let mut tried = vec![];
    for _ in 0..MAX_ATTEMPTS {
        let (nid, ntx) = match pick(&h, model.as_deref(), &tried) {
            Ok(x) => x,
            Err((c, m)) => return err(c, m),
        };
        tried.push(nid.clone());
        let job_id = uuid::Uuid::new_v4().to_string();
        let (otx, mut orx) = oneshot::channel();
        h.pending.lock().unwrap().insert(job_id.clone(), (nid.clone(), otx));
        let mut d = Dispatch { h: h.clone(), job: job_id.clone(), node: nid.clone(), ntx: ntx.clone(), done: false };
        if ntx.send(ToNode::Job(Job { id: job_id.clone(), body: body.clone() })).is_err() { d.done = true; continue; }
        match tokio::time::timeout(JOB_TIMEOUT, &mut orx).await {
            Err(_) => return err(StatusCode::GATEWAY_TIMEOUT, "timeout"), // d drop cancels the job
            Ok(Err(_)) => { d.done = true; continue; } // node left mid-job: try another
            Ok(Ok(r)) => {
                d.done = true;
                if !r.ok { return (StatusCode::BAD_GATEWAY, Json(json!({"error": r.body}))).into_response(); }
                let tokens = r.body.pointer("/usage/total_tokens").and_then(Value::as_i64).filter(|t| *t >= 0);
                let (Some(tokens), true) = (tokens, r.body.is_object()) else {
                    return err(StatusCode::BAD_GATEWAY, "node returned invalid usage");
                };
                let tokens = tokens.min(reserve);
                resv.charge = tokens;
                let ts = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs();
                // Fixed byte layout so anyone can verify with the public key (GET /pubkey).
                let msg = format!("jett-receipt-v1|{job_id}|{nid}|{tokens}|{ts}");
                let sig = hex(&h.key.sign(msg.as_bytes()).to_bytes());
                let mut out = r.body;
                out["jett_receipt"] = json!({"msg": msg, "sig": sig, "pubkey": hex(h.key.verifying_key().as_bytes())});
                return (StatusCode::OK, Json(out)).into_response();
            }
        }
    }
    err(StatusCode::BAD_GATEWAY, "nodes unavailable")
}
