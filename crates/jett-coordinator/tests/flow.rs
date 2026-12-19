//! End-to-end tests: real coordinator on an ephemeral port, fake nodes over WebSocket,
//! and a local stub standing in for the x402 facilitator. Fully offline.
use base64::{engine::general_purpose::STANDARD, Engine};
use ed25519_dalek::{Signature, SigningKey, Verifier};
use futures_util::{SinkExt, StreamExt};
use jett_coordinator::{router, Config, Hub, PayCfg, S};
use jett_proto::{Hello, JobResult, ToNode};
use serde_json::{json, Value};
use std::{
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering::SeqCst},
        Arc,
    },
    time::Duration,
};
use tokio_tungstenite::{
    connect_async,
    tungstenite::{client::IntoClientRequest, http::HeaderValue, Message},
};

const TOKEN: &str = "node-token";
const PAY_TO: &str = "GACID6GQXHUST7R2YPDXSRTSVUZERFOB7LRJX4TXW3NECZZKIT3GHSQE";

fn key() -> SigningKey {
    SigningKey::from_bytes(&[9; 32])
}

// ---- facilitator stub ----
#[derive(Default)]
struct Fac {
    verify: AtomicUsize,
    settle: AtomicUsize,
    invalid: AtomicBool,
}

async fn start_fac() -> (String, Arc<Fac>) {
    use axum::{extract::State, routing::post, Json, Router};
    let fac = Arc::new(Fac::default());
    let app = Router::new()
        .route("/verify", post(|State(f): State<Arc<Fac>>, Json(b): Json<Value>| async move {
            f.verify.fetch_add(1, SeqCst);
            assert_eq!(b["x402Version"], 2);
            assert!(b["paymentPayload"].is_object() && b["paymentRequirements"].is_object());
            if f.invalid.load(SeqCst) {
                Json(json!({"isValid": false, "invalidReason": "invalid_exact_stellar_payload_signature"}))
            } else {
                Json(json!({"isValid": true, "payer": "GPAYER"}))
            }
        }))
        .route("/settle", post(|State(f): State<Arc<Fac>>| async move {
            f.settle.fetch_add(1, SeqCst);
            Json(json!({"success": true, "transaction": "abc123", "network": "stellar:testnet", "payer": "GPAYER"}))
        }))
        .with_state(fac.clone());
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = l.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(l, app).await.unwrap() });
    (format!("http://{addr}"), fac)
}

// ---- coordinator ----
struct Env {
    addr: String,
    hub: S,
    http: reqwest::Client,
}

async fn start(fac_url: Option<&str>, timeout_ms: u64) -> Env {
    let pay = fac_url.map(|u| PayCfg {
        pay_to: PAY_TO.into(),
        network: "stellar:testnet".into(),
        asset: jett_coordinator::TESTNET_USDC.into(),
        price_per_1k: 1000,
        facilitator_url: u.into(),
        facilitator_key: "test-key".into(),
        public_url: "http://localhost".into(),
    });
    let cfg = Config {
        node_token: TOKEN.into(),
        key: key(),
        dev_free: pay.is_none(),
        pay,
        job_timeout: Duration::from_millis(timeout_ms),
    };
    let hub = Hub::new(cfg);
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = l.local_addr().unwrap().to_string();
    let app = router(hub.clone());
    tokio::spawn(async move { axum::serve(l, app).await.unwrap() });
    Env {
        addr,
        hub,
        http: reqwest::Client::new(),
    }
}

// ---- fake node ----
#[derive(Clone)]
enum Mode {
    Reply { content: String, total_tokens: i64 },
    Fail,
    Drop,
    Hang,
}

#[derive(Clone, Default)]
struct Counters {
    jobs: Arc<AtomicUsize>,
    cancels: Arc<AtomicUsize>,
}

async fn fake_node(e: &Env, model: &str, mode: Mode) -> Counters {
    let before = e.hub.node_count();
    let mut req = format!("ws://{}/node", e.addr)
        .into_client_request()
        .unwrap();
    req.headers_mut().insert(
        "authorization",
        HeaderValue::from_str(&format!("Bearer {TOKEN}")).unwrap(),
    );
    let (ws, _) = connect_async(req).await.unwrap();
    let (mut tx, mut rx) = ws.split();
    tx.send(Message::text(
        serde_json::to_string(&Hello {
            model: model.into(),
            capacity: 4,
        })
        .unwrap(),
    ))
    .await
    .unwrap();
    let c = Counters::default();
    let c2 = c.clone();
    tokio::spawn(async move {
        while let Some(Ok(m)) = rx.next().await {
            let Message::Text(t) = m else { continue };
            match serde_json::from_str::<ToNode>(t.as_str()).unwrap() {
                ToNode::Job(job) => {
                    c2.jobs.fetch_add(1, SeqCst);
                    let res = match &mode {
                        Mode::Reply {
                            content,
                            total_tokens,
                        } => JobResult {
                            id: job.id,
                            ok: true,
                            body: json!({"choices": [{"message": {"content": content}}], "usage": {"total_tokens": total_tokens}}),
                        },
                        Mode::Fail => JobResult {
                            id: job.id,
                            ok: false,
                            body: json!({"error": "boom"}),
                        },
                        Mode::Drop => return, // closes the socket mid-job
                        Mode::Hang => continue,
                    };
                    tx.send(Message::text(serde_json::to_string(&res).unwrap()))
                        .await
                        .unwrap();
                }
                ToNode::Cancel { .. } => {
                    c2.cancels.fetch_add(1, SeqCst);
                }
            }
        }
    });
    for _ in 0..100 {
        if e.hub.node_count() > before {
            return c;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("node did not register");
}

fn reply(content: &str) -> Mode {
    Mode::Reply {
        content: content.into(),
        total_tokens: 5,
    }
}

// ---- client helpers ----
fn url(e: &Env) -> String {
    format!("http://{}/v1/chat/completions", e.addr)
}

fn chat_body() -> Value {
    json!({"model": "m", "max_tokens": 50, "messages": [{"role": "user", "content": "hi"}]})
}

fn decode(h: &str) -> Value {
    serde_json::from_slice(&STANDARD.decode(h).unwrap()).unwrap()
}

/// Build a fake-but-well-formed payment for whatever the 402 asked for.
fn signature(pr: &Value, nonce: &str, amount_override: Option<&str>) -> String {
    let mut accepted = pr["accepts"][0].clone();
    if let Some(a) = amount_override {
        accepted["amount"] = json!(a);
    }
    let payload = json!({"x402Version": 2, "resource": pr["resource"], "accepted": accepted, "payload": {"transaction": nonce}});
    STANDARD.encode(payload.to_string())
}

async fn payment_required(e: &Env) -> Value {
    let r = e.http.post(url(e)).json(&chat_body()).send().await.unwrap();
    assert_eq!(r.status(), 402);
    decode(r.headers()["payment-required"].to_str().unwrap())
}

async fn pay(e: &Env, nonce: &str) -> reqwest::Response {
    let pr = payment_required(e).await;
    e.http
        .post(url(e))
        .header("payment-signature", signature(&pr, nonce, None))
        .json(&chat_body())
        .send()
        .await
        .unwrap()
}

// ---- tests ----
#[tokio::test]
async fn unpaid_request_gets_402_with_requirements() {
    let (fu, fac) = start_fac().await;
    let e = start(Some(&fu), 2000).await;
    let node = fake_node(&e, "m", reply("hello")).await;
    let pr = payment_required(&e).await;
    assert_eq!(pr["x402Version"], 2);
    let a = &pr["accepts"][0];
    assert_eq!(a["scheme"], "exact");
    assert_eq!(a["network"], "stellar:testnet");
    assert_eq!(a["payTo"], PAY_TO);
    assert_eq!(a["asset"], jett_coordinator::TESTNET_USDC);
    assert!(
        a["amount"].as_str().unwrap().parse::<u64>().unwrap() >= 50,
        "price covers max_tokens"
    );
    assert_eq!(fac.verify.load(SeqCst), 0);
    assert_eq!(node.jobs.load(SeqCst), 0);
}

#[tokio::test]
async fn invalid_payment_never_reaches_a_node() {
    let (fu, fac) = start_fac().await;
    fac.invalid.store(true, SeqCst);
    let e = start(Some(&fu), 2000).await;
    let node = fake_node(&e, "m", reply("hello")).await;
    let r = pay(&e, "n1").await;
    assert_eq!(r.status(), 402);
    assert!(r.headers().contains_key("payment-required"));
    assert_eq!(node.jobs.load(SeqCst), 0);
    assert_eq!(fac.settle.load(SeqCst), 0);
}

#[tokio::test]
async fn underpaid_request_never_reaches_a_node() {
    let (fu, fac) = start_fac().await;
    let e = start(Some(&fu), 2000).await;
    let node = fake_node(&e, "m", reply("hello")).await;
    let pr = payment_required(&e).await;
    let r = e
        .http
        .post(url(&e))
        .header("payment-signature", signature(&pr, "n2", Some("1")))
        .json(&chat_body())
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 402);
    assert_eq!(
        fac.verify.load(SeqCst),
        0,
        "rejected before bothering the facilitator"
    );
    assert_eq!(node.jobs.load(SeqCst), 0);
}

#[tokio::test]
async fn paid_request_returns_answer_tx_and_verifiable_receipt() {
    let (fu, fac) = start_fac().await;
    let e = start(Some(&fu), 2000).await;
    fake_node(&e, "m", reply("hello")).await;
    let r = pay(&e, "n3").await;
    assert_eq!(r.status(), 200);
    let settle = decode(r.headers()["payment-response"].to_str().unwrap());
    assert_eq!(settle["transaction"], "abc123");
    let body: Value = r.json().await.unwrap();
    assert_eq!(body["choices"][0]["message"]["content"], "hello");
    let rc = &body["jett_receipt"];
    assert_eq!(rc["fields"]["x402_tx"], "abc123");
    assert_eq!(rc["fields"]["payer"], "GPAYER");
    assert_eq!(fac.settle.load(SeqCst), 1);
    // signature verifies against the published key
    let sig = Signature::from_slice(
        &(0..64)
            .map(|i| {
                u8::from_str_radix(&rc["sig"].as_str().unwrap()[2 * i..2 * i + 2], 16).unwrap()
            })
            .collect::<Vec<_>>(),
    )
    .unwrap();
    key()
        .verifying_key()
        .verify(rc["msg"].as_str().unwrap().as_bytes(), &sig)
        .unwrap();
    assert!(rc["msg"].as_str().unwrap().starts_with("jett-receipt-v2|"));
    // pubkey endpoint matches
    let pk = e
        .http
        .get(format!("http://{}/pubkey", e.addr))
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert_eq!(pk, rc["pubkey"].as_str().unwrap());
}

#[tokio::test]
async fn payment_cannot_be_replayed() {
    let (fu, fac) = start_fac().await;
    let e = start(Some(&fu), 2000).await;
    fake_node(&e, "m", reply("hello")).await;
    let pr = payment_required(&e).await;
    let sig = signature(&pr, "replay", None);
    let send = || {
        e.http
            .post(url(&e))
            .header("payment-signature", &sig)
            .json(&chat_body())
            .send()
    };
    assert_eq!(send().await.unwrap().status(), 200);
    assert_eq!(send().await.unwrap().status(), 402);
    assert_eq!(fac.settle.load(SeqCst), 1);
}

#[tokio::test]
async fn failed_job_is_never_settled_and_payment_can_be_retried() {
    let (fu, fac) = start_fac().await;
    let e = start(Some(&fu), 2000).await;
    fake_node(&e, "m", Mode::Fail).await;
    let pr = payment_required(&e).await;
    let sig = signature(&pr, "failjob", None);
    let r = e
        .http
        .post(url(&e))
        .header("payment-signature", &sig)
        .json(&chat_body())
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 502);
    assert_eq!(fac.settle.load(SeqCst), 0);
    // same signature is usable again because nothing was settled
    let r = e
        .http
        .post(url(&e))
        .header("payment-signature", &sig)
        .json(&chat_body())
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 502);
    assert_eq!(fac.verify.load(SeqCst), 2);
}

#[tokio::test]
async fn zero_token_report_is_billed_by_measured_content() {
    let (fu, _fac) = start_fac().await;
    let e = start(Some(&fu), 2000).await;
    let long = "x".repeat(300);
    fake_node(
        &e,
        "m",
        Mode::Reply {
            content: long,
            total_tokens: 0,
        },
    )
    .await;
    let big =
        json!({"model": "m", "max_tokens": 1000, "messages": [{"role": "user", "content": "hi"}]});
    let pr = {
        let r = e.http.post(url(&e)).json(&big).send().await.unwrap();
        decode(r.headers()["payment-required"].to_str().unwrap())
    };
    let r = e
        .http
        .post(url(&e))
        .header("payment-signature", signature(&pr, "cheat", None))
        .json(&big)
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 200);
    let body: Value = r.json().await.unwrap();
    let tokens = body["jett_receipt"]["fields"]["tokens"].as_i64().unwrap();
    assert!(
        tokens >= 101,
        "billed {tokens}, measured completion alone is 101"
    );
}

#[tokio::test]
async fn billing_is_capped_by_the_reservation() {
    let (fu, _fac) = start_fac().await;
    let e = start(Some(&fu), 2000).await;
    fake_node(
        &e,
        "m",
        Mode::Reply {
            content: "x".repeat(100_000),
            total_tokens: 9_999_999,
        },
    )
    .await;
    let body: Value = pay(&e, "cap").await.json().await.unwrap();
    let tokens = body["jett_receipt"]["fields"]["tokens"].as_i64().unwrap();
    assert!(
        tokens <= 50 + 100,
        "capped at prompt estimate + max_tokens, got {tokens}"
    );
}

#[tokio::test]
async fn request_is_retried_on_another_node_when_one_drops() {
    let (fu, fac) = start_fac().await;
    let e = start(Some(&fu), 3000).await;
    let bad = fake_node(&e, "m", Mode::Drop).await;
    let good = fake_node(&e, "m", reply("second")).await;
    // Round-robin guarantees the dropping node is picked within two requests; both must still succeed.
    for n in ["retry1", "retry2"] {
        let r = pay(&e, n).await;
        assert_eq!(r.status(), 200);
        assert_eq!(
            r.json::<Value>().await.unwrap()["choices"][0]["message"]["content"],
            "second"
        );
    }
    assert_eq!(
        bad.jobs.load(SeqCst),
        1,
        "the dropping node was tried once, then the request moved on"
    );
    assert_eq!(good.jobs.load(SeqCst), 2);
    assert_eq!(fac.settle.load(SeqCst), 2);
}

#[tokio::test]
async fn three_failures_give_502_without_settling() {
    let (fu, fac) = start_fac().await;
    let e = start(Some(&fu), 3000).await;
    for _ in 0..3 {
        fake_node(&e, "m", Mode::Drop).await;
    }
    let r = pay(&e, "three").await;
    assert_eq!(r.status(), 502);
    assert_eq!(fac.settle.load(SeqCst), 0);
}

#[tokio::test]
async fn timeout_cancels_the_job_on_the_node() {
    let (fu, fac) = start_fac().await;
    let e = start(Some(&fu), 300).await;
    let node = fake_node(&e, "m", Mode::Hang).await;
    let r = pay(&e, "slow").await;
    assert_eq!(r.status(), 504);
    for _ in 0..100 {
        if node.cancels.load(SeqCst) == 1 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(node.cancels.load(SeqCst), 1);
    assert_eq!(fac.settle.load(SeqCst), 0);
}

#[tokio::test]
async fn dev_free_skips_payment_and_non_dev_does_not() {
    let e = start(None, 2000).await;
    fake_node(&e, "m", reply("free")).await;
    let r = e
        .http
        .post(url(&e))
        .json(&chat_body())
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 200);
    let body: Value = r.json().await.unwrap();
    assert_eq!(body["jett_receipt"]["fields"]["payer"], "dev-free");
    let (fu, _) = start_fac().await;
    let e2 = start(Some(&fu), 2000).await;
    assert_eq!(
        e2.http
            .post(url(&e2))
            .json(&chat_body())
            .send()
            .await
            .unwrap()
            .status(),
        402
    );
}

#[tokio::test]
async fn caller_cannot_widen_the_work_a_node_does() {
    let e = start(None, 2000).await;
    // a node that echoes the request it was given
    let mut req = format!("ws://{}/node", e.addr)
        .into_client_request()
        .unwrap();
    req.headers_mut().insert(
        "authorization",
        HeaderValue::from_str(&format!("Bearer {TOKEN}")).unwrap(),
    );
    let (ws, _) = connect_async(req).await.unwrap();
    let (mut tx, mut rx) = ws.split();
    tx.send(Message::text(
        serde_json::to_string(&Hello {
            model: "m".into(),
            capacity: 1,
        })
        .unwrap(),
    ))
    .await
    .unwrap();
    tokio::spawn(async move {
        while let Some(Ok(Message::Text(t))) = rx.next().await {
            if let ToNode::Job(j) = serde_json::from_str(t.as_str()).unwrap() {
                let res = JobResult {
                    id: j.id,
                    ok: true,
                    body: json!({"choices": [{"message": {"content": "ok"}}], "seen": j.body}),
                };
                tx.send(Message::text(serde_json::to_string(&res).unwrap()))
                    .await
                    .unwrap();
            }
        }
    });
    while e.hub.node_count() == 0 {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let evil = json!({"model": "m", "stream": true, "max_tokens": 99999, "n": 8, "n_predict": 99999, "grammar": "x", "logit_bias": {"1": 5}, "messages": []});
    let body: Value = e
        .http
        .post(url(&e))
        .json(&evil)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let seen = &body["seen"];
    assert_eq!(seen["stream"], false);
    assert_eq!(seen["max_tokens"], 4096);
    for k in ["n", "n_predict", "grammar", "logit_bias"] {
        assert!(seen.get(k).is_none(), "{k} leaked");
    }
}

#[tokio::test]
async fn bad_json_and_bad_node_token_are_rejected() {
    let e = start(None, 2000).await;
    let r = e.http.post(url(&e)).body("not json").send().await.unwrap();
    assert_eq!(r.status(), 400);
    assert!(r.json::<Value>().await.unwrap()["error"].is_string());
    let mut req = format!("ws://{}/node", e.addr)
        .into_client_request()
        .unwrap();
    req.headers_mut()
        .insert("authorization", HeaderValue::from_static("Bearer wrong"));
    assert!(connect_async(req).await.is_err());
}
