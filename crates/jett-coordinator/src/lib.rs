//! Jett coordinator: relay and router that holds no model weights.
//! Callers pay per request over x402 (Stellar); nodes connect outbound over WebSocket.
//! ponytail: routing state in memory, one shared node token, earnings in one JSON file.
//! Upgrade path: per-node keys.
pub mod catalog;
pub mod ledger;
pub mod x402;

use axum::{
    body::Bytes,
    extract::{
        ws::{Message, WebSocket},
        Path, State, WebSocketUpgrade,
    },
    http::{HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use catalog::{Catalog, Model};
use ed25519_dalek::{Signer, SigningKey};
use futures_util::{SinkExt, StreamExt};
use jett_proto::{Hello, Job, JobResult, ToNode, MAX_RESULT_BYTES};
use ledger::{Inclusion, Ledger};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    sync::{
        atomic::{AtomicUsize, Ordering::Relaxed},
        Arc, Mutex,
    },
    time::Duration,
};
use stellar_xdr::ScAddress;
use subtle::ConstantTimeEq;
use tokio::sync::{mpsc, oneshot};
use x402::{Fail, PaymentKey, Settlement};

/// Answer limit when the caller sets none (or the model's own limit, if lower).
const DEFAULT_MAX_TOKENS: u64 = 1024;
const MAX_ATTEMPTS: usize = 3;
/// The only request fields forwarded to a node. Anything else could make it work more than we
/// priced (`n`, `grammar`, `response_format`, `logprobs`, `ignore_eos`, ...).
/// `max_tokens` and `stream` are set by us.
const FORWARDED_FIELDS: [&str; 14] = [
    "messages",
    "model",
    "temperature",
    "top_p",
    "top_k",
    "min_p",
    "stop",
    "seed",
    "presence_penalty",
    "frequency_penalty",
    "repeat_penalty",
    "tools",
    "tool_choice",
    "parallel_tool_calls",
];
#[derive(Clone)]
pub struct PayCfg {
    /// Stellar account that receives payments (G...).
    pub pay_to: String,
    /// CAIP-2 network, e.g. `stellar:testnet`.
    pub network: String,
    /// SEP-41 token contract (C...).
    pub asset: String,
    pub facilitator_url: String,
    pub facilitator_key: String,
    /// Public base URL, only used for the `resource.url` field of the 402.
    pub public_url: String,
}

#[derive(Clone)]
pub struct Config {
    pub node_token: String,
    pub key: SigningKey,
    pub pay: PayCfg,
    pub catalog: Arc<Catalog>,
    pub job_timeout: Duration,
    /// Percent of each paid call credited to the node that served it.
    pub node_share: u64,
    /// Enables the settlement routes used by `scripts/settle.sh`.
    pub admin_token: Option<String>,
    /// Where unpaid node earnings are kept.
    pub state_file: Option<PathBuf>,
}

impl Config {
    pub fn from_env() -> Result<Config, String> {
        Self::from_lookup(|k| std::env::var(k).ok())
    }

    pub fn from_lookup(get: impl Fn(&str) -> Option<String>) -> Result<Config, String> {
        let get = |k: &str| get(k).filter(|v| !v.is_empty());
        let need = |k: &str, what: &str| get(k).ok_or(format!("set {k} ({what})"));
        let node_token = need("JETT_NODE_TOKEN", "secret nodes use to register")?;
        let key = need("JETT_SIGNING_KEY", "64 hex chars, `openssl rand -hex 32`")?;
        let key =
            SigningKey::from_bytes(&unhex32(&key).ok_or("JETT_SIGNING_KEY must be 64 hex chars")?);
        let pay = PayCfg {
            pay_to: need("JETT_PAY_TO", "Stellar G... address that receives payments")?,
            network: need("JETT_NETWORK", "for example stellar:testnet")?,
            asset: need("JETT_ASSET", "C... contract of the token callers pay in")?,
            facilitator_url: need("JETT_FACILITATOR_URL", "x402 facilitator")?,
            facilitator_key: need("JETT_FACILITATOR_KEY", "API key for the facilitator")?,
            public_url: need("JETT_PUBLIC_URL", "base URL callers use")?,
        };
        if !matches!(pay.pay_to.parse(), Ok(ScAddress::Account(_))) {
            return Err("JETT_PAY_TO is not a Stellar G... address".into());
        }
        if !matches!(pay.asset.parse(), Ok(ScAddress::Contract(_))) {
            return Err("JETT_ASSET is not a Stellar C... address".into());
        }
        let job_timeout = Duration::from_secs(match get("JETT_JOB_TIMEOUT_SECS") {
            Some(v) => v
                .parse()
                .map_err(|_| "JETT_JOB_TIMEOUT_SECS must be a number")?,
            None => 120,
        });
        let node_share = match get("JETT_NODE_SHARE") {
            Some(v) => v
                .parse()
                .ok()
                .filter(|s| *s <= 100)
                .ok_or("JETT_NODE_SHARE must be a whole percentage from 0 to 100")?,
            None => 80,
        };
        let path = |k: &str, default: &str| PathBuf::from(get(k).unwrap_or(default.into()));
        let catalog = Catalog::load(
            &path("JETT_CATALOG", "models.json"),
            &path("JETT_MODELS_DIR", "models"),
        )?;
        Ok(Config {
            node_token,
            key,
            pay,
            catalog: Arc::new(catalog),
            job_timeout,
            node_share,
            admin_token: get("JETT_ADMIN_TOKEN"),
            state_file: Some(path("JETT_STATE_FILE", "jett-state.json")),
        })
    }
}

/// A G... or C... address with a correct checksum. Not a check that it exists.
fn valid_payout(s: &str) -> bool {
    matches!(
        s.parse(),
        Ok(ScAddress::Account(_) | ScAddress::Contract(_))
    )
}

pub fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

pub fn unhex32(s: &str) -> Option<[u8; 32]> {
    if s.len() != 64 || !s.is_ascii() {
        return None;
    }
    let mut out = [0u8; 32];
    for (i, o) in out.iter_mut().enumerate() {
        *o = u8::from_str_radix(&s[2 * i..2 * i + 2], 16).ok()?;
    }
    Some(out)
}

struct Node {
    models: Vec<String>,
    payout: String,
    capacity: usize,
    inflight: usize,
    tx: mpsc::UnboundedSender<ToNode>,
}

impl Node {
    fn serves(&self, model: &str) -> bool {
        self.models.iter().any(|m| m == model)
    }
}

pub struct Hub {
    cfg: Config,
    http: reqwest::Client,
    nodes: Mutex<HashMap<String, Node>>,
    /// job id -> (node it was sent to, reply channel)
    pending: Mutex<HashMap<String, (String, oneshot::Sender<JobResult>)>>,
    /// Payments that are in flight or went to settlement (replay guard).
    /// ponytail: grows with paid requests; prune by expiry (maxTimeoutSeconds) if it matters.
    used_payments: Mutex<HashSet<PaymentKey>>,
    rr: AtomicUsize,
    ledger: Mutex<Ledger>,
}
pub type S = Arc<Hub>;

impl Hub {
    pub fn new(cfg: Config) -> Result<S, String> {
        Ok(Arc::new(Hub {
            ledger: Mutex::new(Ledger::open(cfg.state_file.clone())?),
            cfg,
            http: reqwest::Client::builder()
                .timeout(Duration::from_secs(60))
                .build()
                .unwrap(),
            nodes: Default::default(),
            pending: Default::default(),
            used_payments: Default::default(),
            rr: Default::default(),
        }))
    }
    pub fn pubkey(&self) -> String {
        hex(self.cfg.key.verifying_key().as_bytes())
    }
    pub fn node_count(&self) -> usize {
        self.nodes.lock().unwrap().len()
    }
}

pub fn router(h: S) -> Router {
    Router::new()
        .route("/node", get(node_ws))
        .route("/pubkey", get(pubkey))
        .route("/v1/chat/completions", post(chat))
        .route("/v1/models", get(models))
        .route("/receipts/{job}/proof", get(receipt_proof))
        .route("/admin/epoch", post(freeze_epoch))
        .route("/admin/epoch/{epoch}/posted", post(epoch_posted))
        .with_state(h)
}

fn err(c: StatusCode, m: &str) -> Response {
    (c, Json(json!({"error": m}))).into_response()
}

fn bearer(h: &HeaderMap) -> Option<&str> {
    let (scheme, tok) = h.get("authorization")?.to_str().ok()?.split_once(' ')?;
    (scheme.eq_ignore_ascii_case("bearer") && !tok.is_empty()).then_some(tok)
}

async fn pubkey(State(h): State<S>) -> String {
    h.pubkey()
}

/// What can be bought, at what price, and whether a node is serving it right now.
async fn models(State(h): State<S>) -> Response {
    let nodes = h.nodes.lock().unwrap();
    let serving = |id: &str| nodes.values().filter(|n| n.serves(id)).count();
    let data: Vec<Value> = h
        .cfg
        .catalog
        .iter()
        .map(|m| {
            json!({
                "id": m.id, "object": "model", "owned_by": "jett",
                "context_length": m.context, "max_output_tokens": m.max_output_tokens,
                "pricing": {"per_1k_tokens": m.price_per_1k.to_string(),
                            "asset": h.cfg.pay.asset, "network": h.cfg.pay.network},
                "nodes": serving(&m.id),
            })
        })
        .collect();
    Json(json!({"object": "list", "data": data})).into_response()
}

/// Proof that a receipt is under the Merkle root posted on-chain for its epoch.
async fn receipt_proof(State(h): State<S>, Path(job): Path<String>) -> Response {
    match h.ledger.lock().unwrap().inclusion(&job) {
        Inclusion::Posted { epoch, root, proof } => {
            Json(json!({"epoch": epoch, "root": root, "proof": proof})).into_response()
        }
        Inclusion::NotPosted => err(StatusCode::NOT_FOUND, "not posted on-chain yet"),
        Inclusion::UnknownJob => err(StatusCode::NOT_FOUND, "no paid receipt for this job"),
    }
}

/// None if the caller is the admin. The routes do not exist unless a token is configured.
fn refuse_admin(h: &Hub, headers: &HeaderMap) -> Option<Response> {
    let Some(want) = &h.cfg.admin_token else {
        return Some(StatusCode::NOT_FOUND.into_response());
    };
    let ok = bearer(headers).is_some_and(|t| t.as_bytes().ct_eq(want.as_bytes()).into());
    (!ok).then(|| StatusCode::UNAUTHORIZED.into_response())
}

/// The batch to post on-chain. Returns the same one until it is marked posted; 204 if empty.
async fn freeze_epoch(State(h): State<S>, headers: HeaderMap) -> Response {
    if let Some(r) = refuse_admin(&h, &headers) {
        return r;
    }
    match h.ledger.lock().unwrap().freeze() {
        Ok(None) => StatusCode::NO_CONTENT.into_response(),
        // amounts are strings: the Stellar CLI expects i128 that way
        Ok(Some(b)) => Json(json!({
            "root": b.root(),
            "receipts": b.receipt_count(),
            "payouts": b.payouts.iter().map(|(a, n)| json!([a, n.to_string()])).collect::<Vec<_>>(),
        }))
        .into_response(),
        Err(e) => err(StatusCode::INTERNAL_SERVER_ERROR, &e),
    }
}

async fn epoch_posted(
    State(h): State<S>,
    Path(epoch): Path<u64>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Some(r) = refuse_admin(&h, &headers) {
        return r;
    }
    let root = body["root"].as_str().unwrap_or("");
    match h.ledger.lock().unwrap().mark_posted(epoch, root) {
        Ok(true) => StatusCode::NO_CONTENT.into_response(),
        Ok(false) => err(StatusCode::CONFLICT, "root is not the batch being posted"),
        Err(e) => err(StatusCode::INTERNAL_SERVER_ERROR, &e),
    }
}

async fn node_ws(ws: WebSocketUpgrade, State(h): State<S>, headers: HeaderMap) -> Response {
    // ponytail: shared secret, constant-time compare; per-node keys later.
    let ok =
        bearer(&headers).is_some_and(|t| t.as_bytes().ct_eq(h.cfg.node_token.as_bytes()).into());
    if !ok {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    ws.max_message_size(MAX_RESULT_BYTES)
        .max_frame_size(MAX_RESULT_BYTES)
        .on_upgrade(move |s| handle_node(s, h))
        .into_response()
}

async fn handle_node(sock: WebSocket, h: S) {
    let (mut tx, mut rx) = sock.split();
    let hello = tokio::time::timeout(Duration::from_secs(10), async {
        while let Some(Ok(m)) = rx.next().await {
            if let Message::Text(t) = m {
                return serde_json::from_str::<Hello>(t.as_str()).ok();
            }
        }
        None
    })
    .await;
    let hello = match hello {
        Ok(Some(x)) if (1..=64).contains(&x.capacity) => x,
        _ => {
            eprintln!("rejected node: missing or invalid Hello");
            return;
        }
    };
    if !valid_payout(&hello.payout) {
        eprintln!(
            "rejected node: JETT_PAYOUT_ADDRESS {:?} is not a Stellar G... or C... address",
            hello.payout
        );
        return;
    }
    let mut models = hello.models;
    models.retain(|m| h.cfg.catalog.get(m).is_some());
    if models.is_empty() {
        eprintln!("rejected node: it serves no model from the catalog");
        return;
    }
    let nid = uuid::Uuid::new_v4().to_string();
    let (jtx, mut jrx) = mpsc::unbounded_channel::<ToNode>();
    let serving = models.join(", ");
    h.nodes.lock().unwrap().insert(
        nid.clone(),
        Node {
            models,
            payout: hello.payout,
            capacity: hello.capacity,
            inflight: 0,
            tx: jtx,
        },
    );
    println!("node {nid} joined, serving {serving}");
    let send = tokio::spawn(async move {
        while let Some(m) = jrx.recv().await {
            if tx
                .send(Message::text(serde_json::to_string(&m).unwrap()))
                .await
                .is_err()
            {
                break;
            }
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

/// One job on one node; frees the slot and cancels the job if the caller goes away.
struct Dispatch {
    h: S,
    job: String,
    node: String,
    ntx: mpsc::UnboundedSender<ToNode>,
    done: bool,
}
impl Drop for Dispatch {
    fn drop(&mut self) {
        self.h.pending.lock().unwrap().remove(&self.job);
        if let Some(n) = self.h.nodes.lock().unwrap().get_mut(&self.node) {
            n.inflight -= 1;
        }
        if !self.done {
            let _ = self.ntx.send(ToNode::Cancel {
                id: self.job.clone(),
            });
        }
    }
}

/// Marks a payment as used. If we never attempted settlement the caller may retry with it.
struct PayGuard {
    h: S,
    keys: Vec<PaymentKey>,
    settled: bool,
}
impl Drop for PayGuard {
    fn drop(&mut self) {
        if !self.settled {
            let mut used = self.h.used_payments.lock().unwrap();
            for k in &self.keys {
                used.remove(k);
            }
        }
    }
}

/// The node a job went to.
struct Served {
    node: String,
    payout: String,
}

type Pick = Result<(Served, mpsc::UnboundedSender<ToNode>), (StatusCode, &'static str)>;

/// Least-loaded node serving `model`, round-robin among ties; marks a slot busy.
fn pick(h: &Hub, model: &str, tried: &[String]) -> Pick {
    let mut nodes = h.nodes.lock().unwrap();
    let mut c: Vec<String> = nodes
        .iter()
        .filter(|(id, n)| !tried.contains(id) && n.serves(model))
        .map(|(id, _)| id.clone())
        .collect();
    if c.is_empty() {
        return Err((
            StatusCode::SERVICE_UNAVAILABLE,
            "no node available for this model",
        ));
    }
    c.sort();
    let off = h.rr.fetch_add(1, Relaxed) % c.len();
    c.rotate_left(off);
    let id = c
        .into_iter()
        .filter(|id| nodes[id].inflight < nodes[id].capacity)
        .min_by_key(|id| nodes[id].inflight)
        .ok_or((StatusCode::SERVICE_UNAVAILABLE, "all nodes busy"))?;
    let n = nodes.get_mut(&id).unwrap();
    n.inflight += 1;
    let served = Served {
        node: id,
        payout: n.payout.clone(),
    };
    Ok((served, n.tx.clone()))
}

struct Ctx {
    body_hash: String,
    model: String,
    payer: String,
    prompt_tokens: u64,
    reserve: u64,
    /// What the caller signed, what we asked for, and the amount in it.
    payment: Value,
    reqs: Value,
    amount: u64,
    guard: PayGuard,
}

async fn chat(State(h): State<S>, headers: HeaderMap, raw: Bytes) -> Response {
    let Ok(Value::Object(mut obj)) = serde_json::from_slice::<Value>(&raw) else {
        return err(StatusCode::BAD_REQUEST, "body must be a JSON object");
    };
    let Some(id) = obj.get("model").and_then(Value::as_str) else {
        return err(
            StatusCode::BAD_REQUEST,
            "model is required, see GET /v1/models",
        );
    };
    let catalog = h.cfg.catalog.clone();
    let Some(model) = catalog.get(id) else {
        return err(StatusCode::NOT_FOUND, "unknown model, see GET /v1/models");
    };
    if !obj.get("messages").is_some_and(Value::is_array) {
        return err(StatusCode::BAD_REQUEST, "messages must be an array");
    }
    // We set the cost ceiling; callers cannot widen it. Streaming isn't supported yet.
    let max = ["max_tokens", "max_completion_tokens"]
        .iter()
        .find_map(|k| obj.get(*k).and_then(Value::as_u64).filter(|n| *n > 0))
        .unwrap_or(DEFAULT_MAX_TOKENS)
        .min(model.max_output_tokens);
    obj.retain(|k, _| FORWARDED_FIELDS.contains(&k.as_str()));
    obj.insert("max_tokens".into(), json!(max));
    obj.insert("stream".into(), json!(false));
    let prompt_tokens = match prompt_tokens(model, &obj) {
        Ok(n) => n,
        Err(e) => {
            eprintln!("{e}");
            return err(StatusCode::INTERNAL_SERVER_ERROR, "cannot count tokens");
        }
    };
    let reserve = prompt_tokens + max;
    if reserve > model.context {
        let m = format!(
            "prompt ({prompt_tokens} tokens) plus max_tokens ({max}) exceeds the model's context of {}",
            model.context
        );
        return err(StatusCode::BAD_REQUEST, &m);
    }
    let body = Value::Object(obj);
    let body_hash = hex(&Sha256::digest(body.to_string())); // serde_json maps are sorted, so this is deterministic
    let job_secs = h.cfg.job_timeout.as_secs().max(1);

    let p = &h.cfg.pay;
    let budget = job_secs.saturating_mul(MAX_ATTEMPTS as u64);
    let amount = x402::price(reserve, model.price_per_1k);
    let reqs = x402::requirements(p, amount, budget);
    let Some(sig) = headers
        .get("payment-signature")
        .and_then(|v| v.to_str().ok())
    else {
        return x402::payment_required(p, &reqs, "PAYMENT-SIGNATURE header is required");
    };
    let Some(payment) = x402::unb64(sig) else {
        return err(StatusCode::BAD_REQUEST, "malformed PAYMENT-SIGNATURE");
    };
    if !x402::accepts_match(&payment, &reqs) {
        return x402::payment_required(p, &reqs, "payment does not match the requirements");
    }
    let Some(keys) = x402::payment_keys(&payment) else {
        return err(
            StatusCode::BAD_REQUEST,
            "PAYMENT-SIGNATURE has no transaction with signed auth entries",
        );
    };
    {
        let mut used = h.used_payments.lock().unwrap();
        if keys.iter().any(|k| used.contains(k)) {
            return x402::payment_required(p, &reqs, "payment already used");
        }
        used.extend(keys.iter().cloned());
    }
    let guard = PayGuard {
        h: h.clone(),
        keys,
        settled: false,
    };
    let payer = match x402::verify(&h, p, &payment, &reqs).await {
        Ok(payer) => payer,
        Err(Fail::Invalid(why)) => return x402::payment_required(p, &reqs, &why),
        Err(Fail::Unreachable(m)) => return err(StatusCode::BAD_GATEWAY, &m),
    };
    let ctx = Ctx {
        body_hash,
        model: model.id.clone(),
        payer,
        prompt_tokens,
        reserve,
        payment,
        reqs,
        amount,
        guard,
    };

    let mut tried = vec![];
    let mut timed_out = false;
    let mut node_error = None;
    for _ in 0..MAX_ATTEMPTS {
        let (served, ntx) = match pick(&h, &ctx.model, &tried) {
            Ok(x) => x,
            Err((c, m)) => {
                return if tried.is_empty() {
                    err(c, m)
                } else {
                    all_failed(timed_out, node_error)
                };
            }
        };
        let nid = served.node.clone();
        tried.push(nid.clone());
        let job_id = uuid::Uuid::new_v4().to_string();
        let (otx, mut orx) = oneshot::channel();
        h.pending
            .lock()
            .unwrap()
            .insert(job_id.clone(), (nid.clone(), otx));
        let mut d = Dispatch {
            h: h.clone(),
            job: job_id.clone(),
            node: nid.clone(),
            ntx: ntx.clone(),
            done: false,
        };
        if ntx
            .send(ToNode::Job(Job {
                id: job_id.clone(),
                body: body.clone(),
                timeout_secs: Some(job_secs),
            }))
            .is_err()
        {
            d.done = true;
            continue;
        }
        match tokio::time::timeout(h.cfg.job_timeout, &mut orx).await {
            Err(_) => {
                timed_out = true;
                continue;
            } // d drop cancels the job; nothing was settled, so retrying is safe
            Ok(Err(_)) => {
                d.done = true;
                continue;
            } // node left mid-job: try another
            Ok(Ok(r)) => {
                d.done = true;
                if !r.ok {
                    node_error = Some(r.body);
                    continue; // nothing was settled: try another node
                }
                drop(d); // the node is done: free its slot before the slow settlement
                         // Its own task: a caller hanging up mid-settlement must not cost the node its credit.
                return tokio::spawn(finish(h.clone(), ctx, r.body, served, job_id))
                    .await
                    .unwrap_or_else(|_| err(StatusCode::INTERNAL_SERVER_ERROR, "internal error"));
            }
        }
    }
    all_failed(timed_out, node_error)
}

/// Every node we tried failed. Nothing was settled.
fn all_failed(timed_out: bool, node_error: Option<Value>) -> Response {
    if timed_out {
        return err(StatusCode::GATEWAY_TIMEOUT, "timeout");
    }
    let e = node_error.unwrap_or_else(|| json!("nodes unavailable"));
    (StatusCode::BAD_GATEWAY, Json(json!({"error": e}))).into_response()
}

/// The prompt as the caller wrote it, in the model's own tokens. What the model server adds (chat
/// template, default system prompt; about 20 to 25 tokens for the current models) is not charged.
fn prompt_tokens(model: &Model, body: &serde_json::Map<String, Value>) -> Result<u64, String> {
    let part = |k: &str| body.get(k).map(Value::to_string).unwrap_or_default();
    Ok(model.count_tokens(&part("messages"))? + model.count_tokens(&part("tools"))?)
}

/// Count tokens ourselves, settle the payment, sign the receipt.
async fn finish(h: S, mut c: Ctx, mut out: Value, served: Served, job_id: String) -> Response {
    let Served { node: nid, payout } = served;
    let Some(choices) = out.get("choices").and_then(Value::as_array) else {
        return err(StatusCode::BAD_GATEWAY, "node returned an invalid response");
    };
    let answered = choices.iter().any(|ch| {
        let m = &ch["message"];
        m["content"].as_str().is_some_and(|s| !s.is_empty())
            || m["tool_calls"].as_array().is_some_and(|t| !t.is_empty())
    });
    if !answered {
        return err(StatusCode::BAD_GATEWAY, "node returned an empty answer");
    }
    let content: String = choices
        .iter()
        .filter_map(|ch| ch.pointer("/message/content").and_then(Value::as_str))
        .collect::<Vec<_>>()
        .join("\n");
    // Never trust the node's count: bill the larger of what it reported and what we measured.
    let counted = h.cfg.catalog.get(&c.model).unwrap().count_tokens(&content);
    let counted = counted.unwrap_or_else(|e| {
        eprintln!("{e}");
        0
    });
    let usage = |k: &str| out["usage"][k].as_u64();
    let reported = usage("completion_tokens")
        .or_else(|| {
            let prompt = usage("prompt_tokens").unwrap_or(c.prompt_tokens);
            Some(usage("total_tokens")?.saturating_sub(prompt))
        })
        .unwrap_or(0)
        .min(c.reserve); // untrusted: bound it before doing arithmetic
    if reported * 5 < counted * 4 || reported * 4 > counted * 5 {
        eprintln!("flag node {nid}: reported {reported} completion tokens, measured {counted}");
    }
    let tokens = (c.prompt_tokens + reported.max(counted)).min(c.reserve);

    let p = &h.cfg.pay;
    c.guard.settled = true; // keep the payment marked used once we try
    let paid = match x402::settle(&h, p, &c.payment, &c.reqs).await {
        Settlement::Paid(s) => s,
        Settlement::Rejected(why) => {
            return x402::payment_required(p, &c.reqs, &format!("settlement failed: {why}"))
        }
        Settlement::NotAttempted(m) => {
            c.guard.settled = false;
            return err(StatusCode::BAD_GATEWAY, &m);
        }
        // Not a 402 (a client would pay twice) nor a 5xx (SDKs retry those on their own).
        // ponytail: no on-chain lookup; poll the tx over Stellar RPC and release the answer.
        Settlement::Unknown { tx, why } => {
            eprintln!("settlement outcome unknown, job {job_id}, tx {tx:?}: {why}");
            return (
                    StatusCode::FAILED_DEPENDENCY,
                    Json(json!({
                        "error": format!("settlement outcome unknown, you may have been charged; check the transaction before paying again: {why}"),
                        "settlement": "unknown",
                        "x402_tx": tx,
                    })),
                )
                    .into_response();
        }
    };
    let tx = paid["transaction"].as_str().unwrap_or("");
    if let Some(payer) = paid["payer"].as_str().filter(|p| !p.is_empty()) {
        c.payer = payer.to_string();
    }

    let resp_hash = hex(&Sha256::digest(content.as_bytes()));
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs();
    let clean = |s: &str| s.replace('|', "_");
    // Fixed layout so anyone can verify it with GET /pubkey.
    let msg = format!(
        "jett-receipt-v3|{job_id}|{}|{payout}|{}|{tokens}|{}|{resp_hash}|{tx}|{ts}",
        clean(&c.payer),
        c.model,
        c.body_hash
    );
    let share = (c.amount as u128 * h.cfg.node_share as u128 / 100) as u64;
    let saved = h
        .ledger
        .lock()
        .unwrap()
        .credit(&payout, share, &job_id, &msg);
    if let Err(e) = saved {
        eprintln!("EARNINGS NOT SAVED, lost on restart: job {job_id}, {share} to {payout}: {e}");
    }
    let sig = hex(&h.cfg.key.sign(msg.as_bytes()).to_bytes());
    out["jett_receipt"] = json!({
        "msg": msg, "sig": sig, "pubkey": h.pubkey(),
        "fields": {"job": job_id, "payer": c.payer, "node": nid, "node_payout": payout, "model": c.model, "tokens": tokens,
                   "request_sha256": c.body_hash, "response_sha256": resp_hash, "x402_tx": tx, "ts": ts},
    });
    let mut resp = (StatusCode::OK, Json(out)).into_response();
    let v = HeaderValue::from_str(&x402::b64(&paid)).unwrap();
    resp.headers_mut().insert("payment-response", v);
    resp
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hub() -> S {
        Hub::new(Config {
            node_token: "t".into(),
            key: SigningKey::from_bytes(&[7; 32]),
            pay: PayCfg {
                pay_to: String::new(),
                network: String::new(),
                asset: String::new(),
                facilitator_url: String::new(),
                facilitator_key: String::new(),
                public_url: String::new(),
            },
            catalog: Default::default(),
            job_timeout: Duration::from_secs(1),
            node_share: 80,
            admin_token: None,
            state_file: None,
        })
        .unwrap()
    }
    fn add(h: &S, id: &str, model: &str, capacity: usize, inflight: usize) {
        let (tx, _rx) = mpsc::unbounded_channel();
        h.nodes.lock().unwrap().insert(
            id.into(),
            Node {
                models: model.split(',').map(String::from).collect(),
                payout: String::new(),
                capacity,
                inflight,
                tx,
            },
        );
    }

    #[test]
    fn pick_prefers_least_loaded() {
        let h = hub();
        add(&h, "a", "m", 4, 2);
        add(&h, "b", "m", 4, 0);
        for _ in 0..3 {
            let (s, _) = pick(&h, "m", &[]).unwrap();
            assert_eq!(s.node, "b");
            h.nodes.lock().unwrap().get_mut("b").unwrap().inflight = 0;
        }
    }

    #[test]
    fn pick_rotates_on_ties() {
        let h = hub();
        add(&h, "a", "m", 100, 0);
        add(&h, "b", "m", 100, 0);
        let mut seen = HashSet::new();
        for _ in 0..4 {
            let id = pick(&h, "m", &[]).unwrap().0.node;
            h.nodes.lock().unwrap().get_mut(&id).unwrap().inflight = 0;
            seen.insert(id);
        }
        assert_eq!(seen.len(), 2);
    }

    #[test]
    fn pick_skips_full_tried_and_wrong_model() {
        let h = hub();
        add(&h, "full", "m", 1, 1);
        add(&h, "other", "x", 1, 0);
        add(&h, "ok", "x,m", 1, 0); // serves two models
        assert_eq!(pick(&h, "m", &[]).unwrap().0.node, "ok");
        // "ok" is now busy and the rest don't qualify
        assert_eq!(pick(&h, "m", &[]).err().unwrap().1, "all nodes busy");
        assert_eq!(
            pick(&h, "m", &["ok".into(), "full".into()])
                .err()
                .unwrap()
                .1,
            "no node available for this model"
        );
        assert_eq!(
            pick(&h, "nope", &[]).err().unwrap().0,
            StatusCode::SERVICE_UNAVAILABLE
        );
    }

    #[test]
    fn config_names_each_missing_setting() {
        let g = "GACID6GQXHUST7R2YPDXSRTSVUZERFOB7LRJX4TXW3NECZZKIT3GHSQE";
        let key = "11".repeat(32);
        let all = [
            ("JETT_NODE_TOKEN", "t"),
            ("JETT_SIGNING_KEY", &key),
            ("JETT_PAY_TO", g),
            ("JETT_NETWORK", "stellar:testnet"),
            ("JETT_ASSET", CONTRACT),
            ("JETT_FACILITATOR_URL", "http://f"),
            ("JETT_FACILITATOR_KEY", "k"),
            ("JETT_PUBLIC_URL", "http://j"),
            ("JETT_CATALOG", "/no/such/catalog.json"),
        ];
        let load = |skip: &str, empty: &str| {
            let get = |k: &str| {
                let (_, v) = all.iter().find(|(n, _)| *n == k && k != skip)?;
                Some(if k == empty { "" } else { v }.to_string())
            };
            Config::from_lookup(get).err().unwrap()
        };
        for (k, _) in &all[..8] {
            assert!(load(k, "").contains(&format!("set {k}")), "{k}");
            assert!(load("", k).contains(&format!("set {k}")), "{k} empty");
        }
        // everything set: the next thing it needs is the catalog
        assert!(load("", "").contains("/no/such/catalog.json"));
    }

    const CONTRACT: &str = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";

    #[test]
    fn payout_address_needs_a_valid_checksum() {
        assert!(valid_payout(CONTRACT));
        assert!(valid_payout(
            "GACID6GQXHUST7R2YPDXSRTSVUZERFOB7LRJX4TXW3NECZZKIT3GHSQE"
        ));
        assert!(!valid_payout(""));
        assert!(!valid_payout(
            "GACID6GQXHUST7R2YPDXSRTSVUZERFOB7LRJX4TXW3NECZZKIT3GHSQA"
        ));
    }
}
