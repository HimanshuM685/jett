//! Jett coordinator: relay and router that holds no model weights.
//! Callers pay from prepaid credit (API key) or per request over x402 (Stellar); nodes connect
//! outbound over WebSocket with their owner's node token. Accounts and earnings are in Postgres.
//! ponytail: routing state and the replay guard are in memory.
pub mod catalog;
mod chat;
mod credits;
pub mod db;
pub mod ground;
mod nodes;
pub mod proto;
pub mod x402;

use axum::{
    extract::{DefaultBodyLimit, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use catalog::Catalog;
use ed25519_dalek::SigningKey;
use nodes::{Node, HEARTBEAT};
use proto::JobResult;
use serde_json::{json, Value};
use sha2::Sha256;
use sqlx::PgPool;
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{atomic::AtomicUsize, Arc, Mutex},
    time::Duration,
};
use stellar_xdr::ScAddress;
use subtle::ConstantTimeEq;
use tokio::sync::oneshot;
use x402::PaymentKey;

/// How many nodes a call is sent to before it fails.
const MAX_ATTEMPTS: usize = 3;
/// Largest request. A prompt of 500,000 tokens is 2 to 3 MB of English and more in other scripts.
/// NGINX has the same limit (deploy/nginx.conf).
const MAX_BODY_BYTES: usize = 8 << 20;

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
    /// Always `nodes::HEARTBEAT`, except in tests.
    pub heartbeat: Duration,
    /// Finds the country a node connects from. None: every country is unknown.
    pub countries: Option<Arc<Countries>>,
    /// Percent of each paid call credited to the node that served it.
    pub node_share: u64,
    /// Lets the web app act for a signed-in user (`x-jett-internal` + `x-jett-user` headers).
    pub internal_token: Option<String>,
    /// TinyFish API key. None: no web search, only what Jett knows itself.
    pub search_key: Option<String>,
    /// Always `ground::TINYFISH`, except in tests.
    pub search_url: String,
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
        let models_dir = path("JETT_MODELS_DIR", "models");
        let catalog = Catalog::load(&path("JETT_CATALOG", "models.json"), &models_dir)?;
        Ok(Config {
            database_url,
            key,
            pay,
            catalog: Arc::new(catalog),
            job_timeout,
            heartbeat: HEARTBEAT,
            countries: countries(&models_dir),
            node_share,
            internal_token: get("JETT_INTERNAL_TOKEN"),
            search_key: get("TINYFISH_API_KEY"),
            search_url: ground::TINYFISH.into(),
        })
    }
}

type Countries = maxminddb::Reader<Vec<u8>>;

/// `country.mmdb`, which the Dockerfile puts next to the tokenizers.
fn countries(dir: &Path) -> Option<Arc<Countries>> {
    let file = dir.join("country.mmdb");
    maxminddb::Reader::open_readfile(&file)
        .map(Arc::new)
        .inspect_err(|e| println!("node countries will be unknown: {}: {e}", file.display()))
        .ok()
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
    /// Which node (token id) answered a conversation last. It still has it loaded, so it reads only
    /// what's new. ponytail: in memory, and emptied when it gets big.
    homes: Mutex<HashMap<String, String>>,
    search: Option<ground::Search>,
    db: PgPool,
}
pub type S = Arc<Hub>;

impl Hub {
    pub fn new(cfg: Config) -> Result<S, String> {
        Ok(Arc::new(Hub {
            db: db::connect_lazy(&cfg.database_url)?,
            search: cfg
                .search_key
                .as_ref()
                .map(|key| ground::Search::new(&cfg.search_url, key)),
            cfg,
            http: reqwest::Client::builder()
                .timeout(Duration::from_secs(60))
                .build()
                .unwrap(),
            nodes: Default::default(),
            pending: Default::default(),
            used_payments: Default::default(),
            rr: Default::default(),
            homes: Default::default(),
        }))
    }
    /// Bring the database schema up to date. The pool connects on first use.
    pub async fn migrate(&self) -> Result<(), String> {
        db::migrate(&self.db).await
    }
    /// Give back credit whose call can no longer finish: this process died, or a refund failed.
    /// Returns how many accounts got credit back.
    pub async fn refund_lost_holds(&self) -> Result<u64, String> {
        db::refund_expired(&self.db)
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
        .route("/node", get(nodes::node_ws))
        .route("/pubkey", get(pubkey))
        .route("/v1/chat/completions", post(chat::chat))
        .route("/v1/models", get(models))
        .route("/v1/credits", get(credits::credits))
        .route("/v1/credits/topup", post(credits::topup))
        .layer(DefaultBodyLimit::max(MAX_BODY_BYTES))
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
    let serving = |id: &str| nodes.values().filter(|n| n.serves(id).is_some()).count();
    let longest = |id: &str| nodes.values().filter_map(|n| n.serves(id)).max();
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
                // the longest call a node that is online now can take
                "context_online": longest(&m.id).unwrap_or(0),
                "download_bytes": m.file.size, "memory_bytes": m.file.memory,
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

#[cfg(test)]
mod tests {
    use super::*;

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
}
