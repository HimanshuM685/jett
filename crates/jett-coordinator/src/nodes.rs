//! Contributor nodes: the WebSocket they connect to, and choosing one for a job.
use crate::{
    bearer, db, db_down, err,
    proto::{Hello, JobResult, ToNode, MAX_RESULT_BYTES},
    Config, Hub, S,
};
use axum::{
    body::Bytes,
    extract::{
        ws::{Message, WebSocket},
        State, WebSocketUpgrade,
    },
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use futures_util::{SinkExt, StreamExt};
use std::{
    net::IpAddr,
    sync::{atomic::Ordering::Relaxed, Mutex},
    time::{Duration, Instant},
};
use stellar_xdr::ScAddress;
use tokio::sync::mpsc;

/// A G... address with a correct checksum (payouts are classic payments). Not a check that it exists.
fn valid_payout(s: &str) -> bool {
    matches!(s.parse(), Ok(ScAddress::Account(_)))
}

/// How often a node is pinged and its session updated. One silent for three of these is dropped:
/// a laptop that went to sleep doesn't close its connection.
pub const HEARTBEAT: Duration = Duration::from_secs(20);

/// The country a node connects from, by the address NGINX passes on. The coordinator listens on
/// this machine only, so nobody else can set that header.
fn country(cfg: &Config, headers: &HeaderMap) -> Option<String> {
    let ip: IpAddr = headers.get("x-real-ip")?.to_str().ok()?.parse().ok()?;
    let found = cfg.countries.as_ref()?.lookup(ip).ok()?;
    found.decode_path(&maxminddb::path!["country_code"]).ok()?
}

pub struct Node {
    models: Vec<String>,
    /// Its node token's id: one machine a contributor added.
    id: String,
    /// Account that gets this node's earnings, and its payout address.
    owner: String,
    payout: String,
    capacity: usize,
    inflight: usize,
    tx: mpsc::UnboundedSender<ToNode>,
}

impl Node {
    pub fn serves(&self, model: &str) -> bool {
        self.models.iter().any(|m| m == model)
    }
}

pub async fn node_ws(ws: WebSocketUpgrade, State(h): State<S>, headers: HeaderMap) -> Response {
    let Some(token) = bearer(&headers) else {
        return err(StatusCode::UNAUTHORIZED, "node token required");
    };
    let (id, owner, payout) = match db::node_owner(&h.db, token).await {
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
    let from = country(&h.cfg, &headers);
    ws.max_message_size(MAX_RESULT_BYTES)
        .max_frame_size(MAX_RESULT_BYTES)
        .on_upgrade(move |s| handle_node(s, h, id, owner, payout, from))
        .into_response()
}

async fn handle_node(
    sock: WebSocket,
    h: S,
    id: String,
    owner: String,
    payout: String,
    from: Option<String>,
) {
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
    if let Err(e) = db::node_joined(&h.db, &nid, &id, &models, from.as_deref()).await {
        eprintln!("rejected node: database: {e}"); // it tries again in a few seconds
        return;
    }
    let (jtx, mut jrx) = mpsc::unbounded_channel::<ToNode>();
    let serving = models.join(", ");
    h.nodes.lock().unwrap().insert(
        nid.clone(),
        Node {
            models,
            id,
            owner: owner.clone(),
            payout,
            capacity: hello.capacity,
            inflight: 0,
            tx: jtx,
        },
    );
    println!("node {nid} of account {owner} joined, serving {serving}");
    let heartbeat = h.cfg.heartbeat;
    let send = tokio::spawn(async move {
        let mut ping = tokio::time::interval(heartbeat);
        loop {
            let m = tokio::select! {
                job = jrx.recv() => match job {
                    Some(m) => Message::text(serde_json::to_string(&m).unwrap()),
                    None => break,
                },
                _ = ping.tick() => Message::Ping(Bytes::new()),
            };
            if tx.send(m).await.is_err() {
                break;
            }
        }
    });
    let heard = Mutex::new(Instant::now()); // any message counts, pongs included
    let quiet = || heard.lock().unwrap().elapsed();
    let read = async {
        while let Some(Ok(m)) = rx.next().await {
            *heard.lock().unwrap() = Instant::now();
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
        "closed the connection"
    };
    // ponytail: one small query per node per heartbeat; one for all nodes if there are thousands.
    let watch = async {
        loop {
            tokio::time::sleep(heartbeat).await;
            if quiet() > heartbeat * 3 {
                return "went silent";
            }
            match db::node_seen(&h.db, &nid, quiet()).await {
                Ok(true) => {}
                Ok(false) => return "was removed by its owner",
                Err(e) => eprintln!("node {nid}: heartbeat not saved: {e}"),
            }
        }
    };
    let why = tokio::select! { why = read => why, why = watch => why };
    send.abort();
    h.nodes.lock().unwrap().remove(&nid);
    // dropping the senders makes waiting callers retry on another node
    h.pending.lock().unwrap().retain(|_, (n, _)| *n != nid);
    if let Err(e) = db::node_left(&h.db, &nid, quiet()).await {
        eprintln!("node {nid}: end not saved: {e}");
    }
    println!("node {nid} left: it {why}");
}

/// One job on one node; frees the slot and cancels the job if the caller goes away.
pub struct Dispatch {
    pub h: S,
    pub job: String,
    pub node: String,
    pub ntx: mpsc::UnboundedSender<ToNode>,
    pub done: bool,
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

/// The node a job went to.
pub struct Served {
    /// This connection of the node, and the node itself.
    pub node: String,
    pub id: String,
    pub owner: String,
    pub payout: String,
}

type Pick = Result<(Served, mpsc::UnboundedSender<ToNode>), (StatusCode, &'static str)>;

/// Least-loaded node serving `model`, round-robin among ties; marks a slot busy.
pub fn pick(h: &Hub, model: &str, tried: &[String]) -> Pick {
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
        id: n.id.clone(),
        owner: n.owner.clone(),
        payout: n.payout.clone(),
    };
    Ok((served, n.tx.clone()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{countries, PayCfg, TESTNET_USDC};
    use ed25519_dalek::SigningKey;
    use std::collections::HashSet;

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
            heartbeat: HEARTBEAT,
            countries: None,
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
                id: String::new(),
                owner: String::new(),
                payout: String::new(),
                capacity,
                inflight,
                tx,
            },
        );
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

    /// `JETT_MODELS_DIR=models cargo test country -- --ignored`, with country.mmdb from the Dockerfile there.
    #[tokio::test]
    #[ignore = "needs country.mmdb"]
    async fn country_comes_from_the_address_nginx_passes_on() {
        let mut cfg = hub().cfg.clone();
        let at = |cfg: &Config, ip: &str| {
            let mut h = HeaderMap::new();
            h.insert("x-real-ip", ip.parse().unwrap());
            country(cfg, &h)
        };
        assert_eq!(at(&cfg, "8.8.8.8"), None, "no country file");
        let dir = std::env::var("JETT_MODELS_DIR").expect("set JETT_MODELS_DIR");
        cfg.countries = countries(std::path::Path::new(&dir));
        assert_eq!(at(&cfg, "8.8.8.8").as_deref(), Some("US"));
        assert_eq!(at(&cfg, "2001:4860:4860::8888").as_deref(), Some("US"));
        for ip in [
            "127.0.0.1",
            "192.168.1.5",
            "172.17.0.1",
            "::1",
            "",
            "nonsense",
        ] {
            assert_eq!(at(&cfg, ip), None, "{ip}");
        }
        assert_eq!(country(&cfg, &HeaderMap::new()), None);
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
