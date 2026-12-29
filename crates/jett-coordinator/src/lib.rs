//! Jett coordinator: relay and router that holds no model weights.
//! Callers pay from prepaid credit (API key) or per request over x402 (Stellar); nodes connect
//! outbound over WebSocket with their owner's node token. Accounts and earnings are in Postgres.
//! ponytail: routing state and the replay guard are in memory.
pub mod catalog;
pub mod db;
pub mod proto;
pub mod x402;

use axum::{
    body::Bytes,
    extract::{
        ws::{Message, WebSocket},
        State, WebSocketUpgrade,
    },
    http::{HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use catalog::{Catalog, Model};
use ed25519_dalek::{Signer, SigningKey};
use futures_util::{SinkExt, StreamExt};
use proto::{Hello, Job, JobResult, ToNode, MAX_RESULT_BYTES};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use sqlx::PgPool;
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
use x402::{Fail, PaymentKey, Resource, Settlement, CHAT, TOPUP};

/// Answer limit when the caller sets none (or the model's own limit, if lower).
const DEFAULT_MAX_TOKENS: u64 = 1024;
const MAX_ATTEMPTS: usize = 3;
/// The only request fields forwarded to a node. Anything else could make it work more than we
/// priced (`n`, `grammar`, `response_format`, `logprobs`, `ignore_eos`, ...).
/// `max_tokens` and `stream` are set by us. jett-node drops any field missing from its own copy of
/// this list (`ALLOWED_FIELDS`), so change both together.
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

/// The only parts of a node's answer passed on to the caller. Anything else (`reasoning_content`,
/// ...) would be text we never counted, so nobody would pay for it.
const ANSWER_FIELDS: [&str; 6] = ["id", "object", "created", "model", "choices", "usage"];
const CHOICE_FIELDS: [&str; 3] = ["index", "finish_reason", "message"];

const TESTNET: &str = "stellar:testnet";
/// USDC's own address on testnet, which x402 payment terms name.
const TESTNET_USDC: &str = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";

#[derive(Clone)]
pub struct PayCfg {
    /// Stellar account that receives payments (G...).
    pub pay_to: String,
    /// CAIP-2 network, e.g. `stellar:testnet`.
    pub network: String,
    /// SEP-41 token contract (C...).
    pub asset: String,
    /// Always `x402::FACILITATOR`, except in tests.
    pub facilitator_url: String,
    /// Public base URL, only used for the `resource.url` field of the 402.
    pub public_url: String,
}

#[derive(Clone)]
pub struct Config {
    pub database_url: String,
    pub key: SigningKey,
    pub pay: PayCfg,
    pub catalog: Arc<Catalog>,
    pub job_timeout: Duration,
    /// Percent of each paid call credited to the node that served it.
    pub node_share: u64,
    /// Lets the web app act for a signed-in user (`x-jett-internal` + `x-jett-user` headers).
    pub internal_token: Option<String>,
}

impl Config {
    pub fn from_env() -> Result<Config, String> {
        Self::from_lookup(|k| std::env::var(k).ok())
    }

    pub fn from_lookup(get: impl Fn(&str) -> Option<String>) -> Result<Config, String> {
        let get = |k: &str| get(k).filter(|v| !v.is_empty());
        let need = |k: &str, what: &str| get(k).ok_or(format!("set {k} ({what})"));
        let database_url = need("DATABASE_URL", "Postgres connection string")?;
        let key = need("JETT_SIGNING_KEY", "64 hex chars, `openssl rand -hex 32`")?;
        let key =
            SigningKey::from_bytes(&unhex32(&key).ok_or("JETT_SIGNING_KEY must be 64 hex chars")?);
        // On testnet the rest has defaults (web/lib/defaults.mjs has the same ones). On any other
        // network it must be given, so real money never meets a testnet default.
        let network = get("JETT_NETWORK").unwrap_or(TESTNET.into());
        let or_testnet = |k: &str, what: &str, default: &str| match get(k) {
            None if network == TESTNET => Ok(default.into()),
            _ => need(k, what),
        };
        let pay = PayCfg {
            pay_to: need("JETT_PAY_TO", "Stellar G... address that receives payments")?,
            asset: or_testnet(
                "JETT_ASSET",
                "C... address of the token callers pay in",
                TESTNET_USDC,
            )?,
            facilitator_url: x402::FACILITATOR.into(),
            public_url: or_testnet(
                "JETT_PUBLIC_URL",
                "base URL callers use",
                "http://127.0.0.1:8787",
            )?,
            network,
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
            database_url,
            key,
            pay,
            catalog: Arc::new(catalog),
            job_timeout,
            node_share,
            internal_token: get("JETT_INTERNAL_TOKEN"),
        })
    }
}

/// A G... address with a correct checksum (payouts are classic payments). Not a check that it exists.
fn valid_payout(s: &str) -> bool {
    matches!(s.parse(), Ok(ScAddress::Account(_)))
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
    /// Account that gets this node's earnings, and its payout address.
    owner: String,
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
    db: PgPool,
}
pub type S = Arc<Hub>;

impl Hub {
    pub fn new(cfg: Config) -> Result<S, String> {
        Ok(Arc::new(Hub {
            db: db::connect_lazy(&cfg.database_url)?,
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
    /// Bring the database schema up to date. The pool connects on first use.
    pub async fn migrate(&self) -> Result<(), String> {
        db::migrate(&self.db).await
    }
    /// Give back credit whose call can no longer finish: this process died, or a refund failed.
    /// Returns how many accounts got credit back.
    pub async fn refund_lost_holds(&self) -> Result<u64, String> {
        let job = self.cfg.job_timeout.as_secs().max(1);
        let age = job
            .saturating_mul(MAX_ATTEMPTS as u64)
            .saturating_add(x402::SETTLE_MARGIN_SECS);
        db::refund_older_than(&self.db, age)
            .await
            .map_err(|e| e.to_string())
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
        .route("/v1/credits", get(credits))
        .route("/v1/credits/topup", post(topup))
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

/// The account a request acts for: an API key, or the web app on behalf of a signed-in user.
/// None if the request carries neither (the x402 per-call path).
async fn account(h: &Hub, headers: &HeaderMap) -> Option<Result<String, Response>> {
    if let Some(got) = headers.get("x-jett-internal") {
        let ok = h
            .cfg
            .internal_token
            .as_ref()
            .is_some_and(|want| got.as_bytes().ct_eq(want.as_bytes()).into());
        let user = headers.get("x-jett-user").and_then(|v| v.to_str().ok());
        return Some(match (ok, user) {
            (true, Some(u)) if !u.is_empty() => Ok(u.to_string()),
            _ => Err(err(StatusCode::UNAUTHORIZED, "bad internal credentials")),
        });
    }
    let key = bearer(headers)?;
    Some(match db::api_key_user(&h.db, key).await {
        Ok(Some(u)) => Ok(u),
        Ok(None) => Err(err(StatusCode::UNAUTHORIZED, "unknown or revoked API key")),
        Err(e) => Err(db_down(e)),
    })
}

fn db_down(e: sqlx::Error) -> Response {
    eprintln!("database: {e}");
    err(StatusCode::SERVICE_UNAVAILABLE, "database unavailable")
}

async fn credits(State(h): State<S>, headers: HeaderMap) -> Response {
    let user = match account(&h, &headers).await {
        Some(Ok(u)) => u,
        Some(Err(r)) => return r,
        None => return err(StatusCode::UNAUTHORIZED, "API key required"),
    };
    match db::balance(&h.db, &user).await {
        Ok(b) => Json(json!({"balance": b.to_string(), "asset": h.cfg.pay.asset,
                             "network": h.cfg.pay.network}))
        .into_response(),
        Err(e) => db_down(e),
    }
}

/// Buy credit over x402: `{"amount": "<asset base units>"}`. Settled at once, credited once.
async fn topup(State(h): State<S>, headers: HeaderMap, raw: Bytes) -> Response {
    let user = match account(&h, &headers).await {
        Some(Ok(u)) => u,
        Some(Err(r)) => return r,
        None => return err(StatusCode::UNAUTHORIZED, "API key required"),
    };
    let body: Value = serde_json::from_slice(&raw).unwrap_or_default();
    let a = &body["amount"];
    let Some(amount) = a
        .as_u64()
        .or_else(|| a.as_str()?.parse().ok())
        .filter(|n| *n > 0)
    else {
        return err(
            StatusCode::BAD_REQUEST,
            "amount must be a positive whole number of asset base units",
        );
    };
    if amount < x402::MIN_PAYMENT {
        let m = format!(
            "the smallest top-up is {} base units (0.01 USDC)",
            x402::MIN_PAYMENT
        );
        return err(StatusCode::BAD_REQUEST, &m);
    }
    let reqs = x402::requirements(&h.cfg.pay, amount, 0);
    let checked = match check_payment(&h, &headers, &reqs, &TOPUP).await {
        Ok(x) => x,
        Err(r) => return r,
    };
    // Its own task: a caller hanging up mid-settlement must not lose the credit they paid for.
    tokio::spawn(settle_topup(h.clone(), user, amount, reqs, checked))
        .await
        .unwrap_or_else(|_| err(StatusCode::INTERNAL_SERVER_ERROR, "internal error"))
}

/// Take a checked top-up payment and credit it to `user`.
async fn settle_topup(
    h: S,
    user: String,
    amount: u64,
    reqs: Value,
    (payment, mut guard, payer): (Value, PayGuard, String),
) -> Response {
    let p = &h.cfg.pay;
    guard.settled = true; // keep the payment marked used once we try
    let paid = match x402::settle(&h, p, &payment, &reqs).await {
        Settlement::Paid(s) => s,
        Settlement::Rejected(why) => {
            let why = format!("settlement failed: {why}");
            return x402::payment_required(p, &TOPUP, &reqs, &why);
        }
        Settlement::NotAttempted(m) => {
            guard.settled = false;
            return err(StatusCode::BAD_GATEWAY, &m);
        }
        // ponytail: an operator credits these by hand after checking the transaction.
        Settlement::Unknown { tx, why } => {
            eprintln!("TOP-UP OUTCOME UNKNOWN: user {user}, amount {amount}, tx {tx:?}: {why}");
            return (
                StatusCode::FAILED_DEPENDENCY,
                Json(json!({"error": format!("settlement outcome unknown, check the transaction before paying again: {why}"),
                            "settlement": "unknown", "x402_tx": tx})),
            )
                .into_response();
        }
    };
    let tx = paid["transaction"].as_str().unwrap_or("").to_string();
    let payer = paid["payer"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or(&payer);
    let credited = match db::credit_topup(&h.db, &tx, &user, payer, amount).await {
        Ok(new) => new,
        Err(e) => {
            eprintln!("TOP-UP PAID BUT NOT CREDITED: user {user}, amount {amount}, tx {tx}: {e}");
            let m = format!(
                "paid in transaction {tx} but not credited yet; it will be credited by hand"
            );
            return err(StatusCode::INTERNAL_SERVER_ERROR, &m);
        }
    };
    let balance = db::balance(&h.db, &user).await.unwrap_or_default();
    let mut resp = Json(json!({"credited": credited, "amount": amount.to_string(),
                               "balance": balance.to_string(), "x402_tx": tx}))
    .into_response();
    let v = HeaderValue::from_str(&x402::b64(&paid)).unwrap();
    resp.headers_mut().insert("payment-response", v);
    resp
}

async fn node_ws(ws: WebSocketUpgrade, State(h): State<S>, headers: HeaderMap) -> Response {
    let Some(token) = bearer(&headers) else {
        return err(StatusCode::UNAUTHORIZED, "node token required");
    };
    let (owner, payout) = match db::node_owner(&h.db, token).await {
        Ok(Some(o)) => o,
        Ok(None) => return err(StatusCode::UNAUTHORIZED, "unknown or revoked node token"),
        Err(e) => return db_down(e),
    };
    let Some(payout) = payout.filter(|a| valid_payout(a)) else {
        return err(
            StatusCode::FORBIDDEN,
            "set a Stellar G... payout address on your contributor page first",
        );
    };
    ws.max_message_size(MAX_RESULT_BYTES)
        .max_frame_size(MAX_RESULT_BYTES)
        .on_upgrade(move |s| handle_node(s, h, owner, payout))
        .into_response()
}

async fn handle_node(sock: WebSocket, h: S, owner: String, payout: String) {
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
            owner: owner.clone(),
            payout,
            capacity: hello.capacity,
            inflight: 0,
            tx: jtx,
        },
    );
    println!("node {nid} of account {owner} joined, serving {serving}");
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

/// Credit taken from an account for a call. Given back unless the charge is recorded.
/// If this process dies first, `Hub::refund_lost_holds` gives it back.
struct Hold {
    h: S,
    id: String,
    user: String,
    open: bool,
}
impl Drop for Hold {
    fn drop(&mut self) {
        if self.open {
            let (h, id) = (self.h.clone(), self.id.clone());
            tokio::spawn(async move {
                if let Err(e) = db::refund(&h.db, &id).await {
                    eprintln!("hold {id} not refunded yet, the sweep will retry: {e}");
                }
            });
        }
    }
}

/// How a call is paid.
enum Pay {
    X402 {
        /// What the caller signed and what we asked for.
        payment: Value,
        reqs: Value,
        payer: String,
        guard: PayGuard,
    },
    Credit {
        hold: Hold,
    },
}

/// The node a job went to.
struct Served {
    node: String,
    owner: String,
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
        owner: n.owner.clone(),
        payout: n.payout.clone(),
    };
    Ok((served, n.tx.clone()))
}

struct Ctx {
    body_hash: String,
    model: String,
    prompt_tokens: u64,
    reserve: u64,
    /// The most this call can cost: what was held or what the x402 payment is for.
    amount: u64,
    pay: Pay,
}

/// Check an x402 payment against `reqs` before any work: (payment, its replay guard, payer).
async fn check_payment(
    h: &S,
    headers: &HeaderMap,
    reqs: &Value,
    res: &Resource,
) -> Result<(Value, PayGuard, String), Response> {
    let p = &h.cfg.pay;
    let Some(sig) = headers
        .get("payment-signature")
        .and_then(|v| v.to_str().ok())
    else {
        return Err(x402::payment_required(
            p,
            res,
            reqs,
            "PAYMENT-SIGNATURE header is required",
        ));
    };
    let Some(payment) = x402::unb64(sig) else {
        return Err(err(StatusCode::BAD_REQUEST, "malformed PAYMENT-SIGNATURE"));
    };
    if !x402::accepts_match(&payment, reqs) {
        let m = "payment does not match the requirements";
        return Err(x402::payment_required(p, res, reqs, m));
    }
    let Some(keys) = x402::payment_keys(&payment) else {
        return Err(err(
            StatusCode::BAD_REQUEST,
            "PAYMENT-SIGNATURE has no transaction with signed auth entries",
        ));
    };
    {
        let mut used = h.used_payments.lock().unwrap();
        if keys.iter().any(|k| used.contains(k)) {
            return Err(x402::payment_required(p, res, reqs, "payment already used"));
        }
        used.extend(keys.iter().cloned());
    }
    let guard = PayGuard {
        h: h.clone(),
        keys,
        settled: false,
    };
    match x402::verify(h, p, &payment, reqs).await {
        Ok(payer) => Ok((payment, guard, payer)),
        Err(Fail::Invalid(why)) => Err(x402::payment_required(p, res, reqs, &why)),
        Err(Fail::Unreachable(m)) => Err(err(StatusCode::BAD_GATEWAY, &m)),
    }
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
    let Some(messages) = obj.get("messages").and_then(Value::as_array) else {
        return err(StatusCode::BAD_REQUEST, "messages must be an array");
    };
    if !messages.iter().all(text_only) {
        return err(
            StatusCode::BAD_REQUEST,
            "message content must be text: a string, or parts of type \"text\"",
        );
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
    let mut budget = h.cfg.job_timeout.saturating_mul(MAX_ATTEMPTS as u32);
    let mut amount = x402::price(reserve, model.price_per_1k);
    let pay = match account(&h, &headers).await {
        Some(Err(r)) => return r,
        Some(Ok(user)) => {
            let id = uuid::Uuid::new_v4().to_string();
            match db::hold(&h.db, &id, &user, amount).await {
                Ok(true) => Pay::Credit {
                    hold: Hold {
                        h: h.clone(),
                        id,
                        user,
                        open: true,
                    },
                },
                Ok(false) => {
                    let m = format!("insufficient credit: this call can cost up to {amount} base units; top up at /v1/credits/topup");
                    return err(StatusCode::PAYMENT_REQUIRED, &m);
                }
                Err(e) => return db_down(e),
            }
        }
        None => {
            // the facilitator's limits: a smallest payment and a longest signature lifetime
            amount = amount.max(x402::MIN_PAYMENT);
            budget = budget.min(Duration::from_secs(x402::MAX_JOB_SECS));
            let reqs = x402::requirements(&h.cfg.pay, amount, budget.as_secs().max(1));
            match check_payment(&h, &headers, &reqs, &CHAT).await {
                Ok((payment, guard, payer)) => Pay::X402 {
                    payment,
                    reqs,
                    payer,
                    guard,
                },
                Err(r) => return r,
            }
        }
    };
    let ctx = Ctx {
        body_hash,
        model: model.id.clone(),
        prompt_tokens,
        reserve,
        amount,
        pay,
    };

    let mut tried = vec![];
    let mut timed_out = false;
    let mut node_error = None;
    let started = tokio::time::Instant::now();
    for _ in 0..MAX_ATTEMPTS {
        let wait = h
            .cfg
            .job_timeout
            .min(budget.saturating_sub(started.elapsed()));
        if wait.is_zero() {
            break;
        }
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
                timeout_secs: Some(wait.as_secs().max(1)),
            }))
            .is_err()
        {
            d.done = true;
            continue;
        }
        match tokio::time::timeout(wait, &mut orx).await {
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

/// Whether a message carries only text. A model server may fetch the URL in an `image_url` part, which
/// would let callers reach a node's local network, and we cannot price media anyway.
fn text_only(message: &Value) -> bool {
    match message.get("content") {
        None | Some(Value::Null | Value::String(_)) => true, // null: an assistant's tool calls
        Some(Value::Array(parts)) => parts.iter().all(|p| p["type"] == "text"),
        Some(_) => false,
    }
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

/// Drop what `finish` does not count from a node's answer.
fn keep_counted(out: &mut Value) {
    let keep = |v: &mut Value, fields: &[&str]| {
        if let Some(o) = v.as_object_mut() {
            o.retain(|k, _| fields.contains(&k.as_str()));
        }
    };
    keep(out, &ANSWER_FIELDS);
    let Some(choices) = out.get_mut("choices").and_then(Value::as_array_mut) else {
        return;
    };
    choices.retain(|ch| ch["message"].is_object());
    for ch in choices {
        keep(ch, &CHOICE_FIELDS);
        if let Some(m) = ch["message"].as_object_mut() {
            m.retain(|k, v| match k.as_str() {
                "role" => v.is_string(),
                "content" => v.is_string() || v.is_null(),
                "tool_calls" => v.is_array(),
                _ => false,
            });
        }
    }
}

/// Count tokens ourselves, take the payment, sign the receipt, record the job.
async fn finish(h: S, mut c: Ctx, mut out: Value, served: Served, job_id: String) -> Response {
    let Served {
        node: nid,
        owner,
        payout,
    } = served;
    keep_counted(&mut out);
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
    // The bill is our own count of what the node returned: its text and any tool calls.
    let model = h.cfg.catalog.get(&c.model).unwrap();
    let counted = choices
        .iter()
        .filter_map(|ch| ch.pointer("/message/tool_calls"))
        .filter(|t| t.as_array().is_some_and(|t| !t.is_empty()))
        .map(Value::to_string)
        .chain([content.clone()])
        .map(|text| model.count_tokens(&text))
        .sum::<Result<u64, String>>();
    let counted = match counted {
        Ok(n) => n,
        Err(e) => {
            // nothing is settled yet: the hold or the payment is released
            eprintln!("job {job_id}: {e}");
            return err(StatusCode::INTERNAL_SERVER_ERROR, "cannot count tokens");
        }
    };
    // The node's own number is only compared and logged.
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
    let tokens = (c.prompt_tokens + counted).min(c.reserve);

    // x402 pays the price signed up front; credit pays for the tokens used.
    let p = &h.cfg.pay;
    let (charged, payer, tx, paid) = match &mut c.pay {
        Pay::X402 {
            payment,
            reqs,
            payer,
            guard,
        } => {
            guard.settled = true; // keep the payment marked used once we try
            let paid = match x402::settle(&h, p, payment, reqs).await {
                Settlement::Paid(s) => s,
                Settlement::Rejected(why) => {
                    let why = format!("settlement failed: {why}");
                    return x402::payment_required(p, &CHAT, reqs, &why);
                }
                Settlement::NotAttempted(m) => {
                    guard.settled = false;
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
            let tx = paid["transaction"].as_str().unwrap_or("").to_string();
            if let Some(who) = paid["payer"].as_str().filter(|s| !s.is_empty()) {
                *payer = who.to_string();
            }
            (c.amount, payer.clone(), tx, Some(paid))
        }
        Pay::Credit { hold } => {
            let charged = x402::price(tokens, model.price_per_1k).min(c.amount);
            (
                charged,
                format!("account:{}", hold.user),
                String::new(),
                None,
            )
        }
    };

    let resp_hash = hex(&Sha256::digest(content.as_bytes()));
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs();
    let clean = |s: &str| s.replace('|', "_");
    // Fixed layout so anyone can verify it with GET /pubkey.
    let msg = format!(
        "jett-receipt-v3|{job_id}|{}|{payout}|{}|{tokens}|{}|{resp_hash}|{tx}|{ts}",
        clean(&payer),
        c.model,
        c.body_hash
    );
    let node_share = (charged as u128 * h.cfg.node_share as u128 / 100) as u64;
    let held = match &c.pay {
        Pay::Credit { hold } => Some((hold.id.as_str(), hold.user.as_str())),
        Pay::X402 { .. } => None,
    };
    let row = db::JobRow {
        id: &job_id,
        held,
        refund: c.amount - charged,
        payer: &payer,
        x402_tx: paid.is_some().then_some(tx.as_str()),
        node_owner: &owner,
        model: &c.model,
        tokens,
        charged,
        node_share,
        receipt: &msg,
    };
    let saved = db::record_job(&h.db, &row).await;
    match (saved, &mut c.pay) {
        (Ok(true), Pay::Credit { hold }) => hold.open = false,
        (Ok(true), Pay::X402 { .. }) => {}
        // only after a restart, if the facilitator accepts a payment that is already spent
        (Ok(false), Pay::X402 { reqs, .. }) => {
            eprintln!("job {job_id}: x402 tx {tx} was already used");
            return x402::payment_required(p, &CHAT, reqs, "payment already used");
        }
        (Ok(false), Pay::Credit { .. }) => {
            eprintln!("job {job_id} not recorded, caller not charged");
            return err(StatusCode::INTERNAL_SERVER_ERROR, "internal error");
        }
        // the hold is given back in full when it drops
        (Err(e), Pay::Credit { .. }) => {
            eprintln!("job {job_id} not recorded, caller not charged: {e}");
            return err(
                StatusCode::SERVICE_UNAVAILABLE,
                "could not record the charge; you were not charged",
            );
        }
        (Err(e), Pay::X402 { .. }) => eprintln!(
            "EARNINGS NOT SAVED: job {job_id}, x402 tx {tx}, {node_share} to account {owner}: {e}"
        ),
    }
    let sig = hex(&h.cfg.key.sign(msg.as_bytes()).to_bytes());
    out["jett_receipt"] = json!({
        "msg": msg, "sig": sig, "pubkey": h.pubkey(),
        "fields": {"job": job_id, "payer": payer, "node": nid, "node_payout": payout, "model": c.model, "tokens": tokens,
                   "charged": charged.to_string(), "request_sha256": c.body_hash, "response_sha256": resp_hash,
                   "x402_tx": tx, "ts": ts},
    });
    let mut resp = (StatusCode::OK, Json(out)).into_response();
    if let Some(paid) = paid {
        let v = HeaderValue::from_str(&x402::b64(&paid)).unwrap();
        resp.headers_mut().insert("payment-response", v);
    }
    resp
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hub() -> S {
        Hub::new(Config {
            database_url: "postgres://127.0.0.1:1/none".into(),
            key: SigningKey::from_bytes(&[7; 32]),
            pay: PayCfg {
                pay_to: String::new(),
                network: String::new(),
                asset: String::new(),
                facilitator_url: String::new(),
                public_url: String::new(),
            },
            catalog: Default::default(),
            job_timeout: Duration::from_secs(1),
            node_share: 80,
            internal_token: None,
        })
        .unwrap()
    }
    fn add(h: &S, id: &str, model: &str, capacity: usize, inflight: usize) {
        let (tx, _rx) = mpsc::unbounded_channel();
        h.nodes.lock().unwrap().insert(
            id.into(),
            Node {
                models: model.split(',').map(String::from).collect(),
                owner: String::new(),
                payout: String::new(),
                capacity,
                inflight,
                tx,
            },
        );
    }

    #[test]
    fn only_text_content_is_accepted() {
        let text = json!({"type": "text", "text": "hi"});
        let image = json!({"type": "image_url", "image_url": {"url": "http://192.168.0.1/"}});
        for ok in [
            json!({"role": "user", "content": "hi"}),
            json!({"role": "user", "content": [text]}),
            json!({"role": "assistant", "content": null, "tool_calls": []}),
            json!({"role": "assistant", "tool_calls": []}),
        ] {
            assert!(text_only(&ok), "{ok}");
        }
        for bad in [
            json!({"role": "user", "content": [text, image]}),
            json!({"role": "user", "content": [{"type": "input_audio"}]}),
            json!({"role": "user", "content": [{"text": "no type"}]}),
            json!({"role": "user", "content": ["hi"]}),
            json!({"role": "user", "content": image}),
        ] {
            assert!(!text_only(&bad), "{bad}");
        }
    }

    #[tokio::test]
    async fn pick_prefers_least_loaded() {
        let h = hub();
        add(&h, "a", "m", 4, 2);
        add(&h, "b", "m", 4, 0);
        for _ in 0..3 {
            let (s, _) = pick(&h, "m", &[]).unwrap();
            assert_eq!(s.node, "b");
            h.nodes.lock().unwrap().get_mut("b").unwrap().inflight = 0;
        }
    }

    #[tokio::test]
    async fn pick_rotates_on_ties() {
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

    #[tokio::test]
    async fn pick_skips_full_tried_and_wrong_model() {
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
            ("DATABASE_URL", "postgres://localhost/jett"),
            ("JETT_SIGNING_KEY", &key),
            ("JETT_PAY_TO", g),
            ("JETT_ASSET", TESTNET_USDC),
            ("JETT_PUBLIC_URL", "http://j"),
            ("JETT_CATALOG", "/no/such/catalog.json"),
        ];
        let load = |network: &str, skip: &str, empty: &str| {
            let get = |k: &str| {
                if k == "JETT_NETWORK" {
                    return Some(network.to_string());
                }
                let (_, v) = all.iter().find(|(n, _)| *n == k && k != skip)?;
                Some(if k == empty { "" } else { v }.to_string())
            };
            Config::from_lookup(get).err().unwrap()
        };
        // once the settings are fine, the next thing it needs is the catalog
        let fine = |e: String| e.contains("/no/such/catalog.json");
        for (i, (k, _)) in all[..5].iter().enumerate() {
            for (skip, empty) in [(*k, ""), ("", *k)] {
                let missing = format!("set {k} ");
                assert!(
                    load("stellar:pubnet", skip, empty).contains(&missing),
                    "{k}"
                );
                for testnet in ["stellar:testnet", ""] {
                    let e = load(testnet, skip, empty);
                    // the first three are always needed; the others have testnet defaults
                    assert!(if i < 3 { e.contains(&missing) } else { fine(e) }, "{k}");
                }
            }
        }
        assert!(fine(load("stellar:pubnet", "", "")));
    }

    #[test]
    fn payout_address_needs_a_valid_checksum() {
        assert!(
            !valid_payout(TESTNET_USDC),
            "classic payments cannot reach a C... address"
        );
        assert!(valid_payout(
            "GACID6GQXHUST7R2YPDXSRTSVUZERFOB7LRJX4TXW3NECZZKIT3GHSQE"
        ));
        assert!(!valid_payout(""));
        assert!(!valid_payout(
            "GACID6GQXHUST7R2YPDXSRTSVUZERFOB7LRJX4TXW3NECZZKIT3GHSQA"
        ));
    }
}
