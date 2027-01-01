//! Contributor nodes: the WebSocket they connect to, and choosing one for a job.
use crate::{
    bearer, db, db_down, err,
    proto::{Hello, JobResult, ModelFile, Report, State as ModelIs, ToNode, MAX_RESULT_BYTES},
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
    sync::Mutex,
    time::{Duration, Instant},
};
use stellar_xdr::ScAddress;
use tokio::sync::{mpsc, watch};

/// A G... address with a correct checksum (payouts are classic payments). Not a check that it exists.
fn valid_payout(s: &str) -> bool {
    matches!(s.parse(), Ok(ScAddress::Account(_)))
}

/// How often a node is pinged and its session updated. One silent for three of these is dropped:
/// a laptop that went to sleep doesn't close its connection.
pub const HEARTBEAT: Duration = Duration::from_secs(20);

/// The longest call a node takes if it doesn't say: nodes that don't report run every model at this size.
const OLD_CONTEXT: u64 = 4096;

/// A node may report as often as it likes, but is saved at most this often.
const SAVE_EVERY: Duration = Duration::from_secs(1);

/// The country a node connects from, by the address NGINX passes on. The coordinator listens on
/// this machine only, so nobody else can set that header.
fn country(cfg: &Config, headers: &HeaderMap) -> Option<String> {
    let ip: IpAddr = headers.get("x-real-ip")?.to_str().ok()?.parse().ok()?;
    let found = cfg.countries.as_ref()?.lookup(ip).ok()?;
    found.decode_path(&maxminddb::path!["country_code"]).ok()?
}

pub struct Node {
    /// The models it serves now, and the longest call it takes for each.
    models: Vec<(String, u64)>,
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
    /// The longest call this node takes for `model`, in tokens. None: it doesn't serve it.
    pub fn serves(&self, model: &str) -> Option<u64> {
        let found = self.models.iter().find(|(m, _)| m == model);
        found.map(|(_, context)| *context)
    }
}

/// Keep what a node may say: catalog models only, contexts no longer than ours, short errors.
fn checked(cfg: &Config, mut r: Report) -> Report {
    let mut seen = vec![];
    r.report.retain_mut(|m| {
        let Some(known) = cfg.catalog.get(&m.id) else {
            return false;
        };
        m.percent = m.percent.map(|p| p.min(100));
        m.context = m.context.map(|c| c.min(known.context));
        // Postgres can't store \0
        let plain = |e: String| e.chars().filter(|c| !c.is_control()).take(300).collect();
        m.error = m.error.take().map(plain);
        let new = !seen.contains(&m.id);
        seen.push(m.id.clone());
        new
    });
    r
}

/// The models a report says are ready, of those the owner wants.
fn ready(r: &Report, wanted: &[ModelFile]) -> Vec<(String, u64)> {
    r.report
        .iter()
        .filter(|m| m.state == ModelIs::Ready && wanted.iter().any(|w| w.id == m.id))
        .filter_map(|m| Some((m.id.clone(), m.context?)))
        .collect()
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
    let reports = hello.reports;
    let mut models = if reports { vec![] } else { hello.models };
    models.retain(|m| h.cfg.catalog.get(m).is_some());
    if models.is_empty() && !reports {
        eprintln!("rejected node: it serves no model from the catalog");
        return;
    }
    let nid = uuid::Uuid::new_v4().to_string();
    if let Err(e) = db::node_joined(&h.db, &nid, &id, &models, from.as_deref()).await {
        eprintln!("rejected node: database: {e}"); // it tries again in a few seconds
        return;
    }
    let (jtx, mut jrx) = mpsc::unbounded_channel::<ToNode>();
    let serving = match reports {
        true => "will run what its owner picked".into(),
        false => format!("serving {}", models.join(", ")),
    };
    let to_node = jtx.clone();
    h.nodes.lock().unwrap().insert(
        nid.clone(),
        Node {
            models: models.into_iter().map(|m| (m, OLD_CONTEXT)).collect(),
            id,
            owner: owner.clone(),
            payout,
            capacity: hello.capacity,
            inflight: 0,
            tx: jtx,
        },
    );
    println!("node {nid} of account {owner} joined, {serving}");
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
    // What the owner picked, and what the node last said about it.
    let wanted = Mutex::new(Vec::<ModelFile>::new());
    let (said, mut to_save) = watch::channel(Report::default());
    // Only what is both picked and ready gets calls.
    let serve = || {
        let models = ready(&said.borrow(), &wanted.lock().unwrap());
        if let Some(n) = h.nodes.lock().unwrap().get_mut(&nid) {
            n.models = models;
        }
    };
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
                    } else if let (true, Ok(r)) = (reports, serde_json::from_str(t.as_str())) {
                        said.send_replace(checked(&h.cfg, r));
                        serve();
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
        let mut told = false;
        loop {
            match db::node_seen(&h.db, &nid, quiet()).await {
                Ok(Some(ids)) if reports => {
                    let picked = ids.iter().filter_map(|id| h.cfg.catalog.get(id));
                    let picked: Vec<_> = picked.map(|m| m.file.clone()).collect();
                    if !told || *wanted.lock().unwrap() != picked {
                        told = true;
                        *wanted.lock().unwrap() = picked.clone();
                        serve();
                        said.send_modify(|_| ()); // what it serves changed: save it
                        let _ = to_node.send(ToNode::Models { models: picked });
                    }
                }
                Ok(Some(_)) => {}
                Ok(None) => return "was removed by its owner",
                Err(e) => eprintln!("node {nid}: heartbeat not saved: {e}"),
            }
            tokio::time::sleep(heartbeat).await;
            if quiet() > heartbeat * 3 {
                return "went silent";
            }
        }
    };
    let save = async {
        while to_save.changed().await.is_ok() {
            let r = to_save.borrow_and_update().clone();
            let serving = ready(&r, &wanted.lock().unwrap());
            let serving: Vec<_> = serving.into_iter().map(|(m, _)| m).collect();
            let text = serde_json::to_string(&r.report).unwrap();
            if let Err(e) = db::node_report(&h.db, &nid, &serving, &text).await {
                eprintln!("node {nid}: report not saved: {e}");
            }
            tokio::time::sleep(SAVE_EVERY).await;
        }
        std::future::pending().await
    };
    let why = tokio::select! { why = read => why, why = watch => why, why = save => why };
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

type Pick = Result<(Served, mpsc::UnboundedSender<ToNode>), String>;

/// The longest call a node that is online takes for `model`, busy or not. None: no node serves it.
pub fn longest(h: &Hub, model: &str) -> Option<u64> {
    let nodes = h.nodes.lock().unwrap();
    nodes.values().filter_map(|n| n.serves(model)).max()
}

/// Whether `pick` would find a node now.
pub fn can_answer(h: &Hub, model: &str, tokens: u64, tried: &[String]) -> bool {
    let nodes = h.nodes.lock().unwrap();
    let mut free = nodes
        .iter()
        .filter(|(id, n)| n.inflight < n.capacity && !tried.contains(id));
    free.any(|(_, n)| n.serves(model).is_some_and(|longest| longest >= tokens))
}

/// A random node with a free slot that serves `model` and takes calls of `tokens`; marks the slot
/// busy. `home`, the node that has this conversation loaded, goes first if it has a free slot.
/// The error is a 503.
pub fn pick(h: &Hub, model: &str, tokens: u64, home: Option<&str>, tried: &[String]) -> Pick {
    let mut nodes = h.nodes.lock().unwrap();
    let serving = nodes.iter().filter(|(id, _)| !tried.contains(id));
    let serving: Vec<_> = serving
        .filter_map(|(id, n)| Some((id, n.serves(model)?)))
        .collect();
    let Some(longest) = serving.iter().map(|(_, context)| *context).max() else {
        return Err("no node available for this model".into());
    };
    if longest < tokens {
        return Err(format!(
            "too long for the nodes online now: this call needs {tokens} tokens, prompt and answer together, and they take up to {longest}"
        ));
    }
    let free: Vec<String> = serving
        .iter()
        .filter(|(id, context)| *context >= tokens && nodes[*id].inflight < nodes[*id].capacity)
        .map(|(id, _)| (*id).clone())
        .collect();
    if free.is_empty() {
        return Err("all nodes busy".into());
    }
    let at_home = free.iter().find(|id| home == Some(&nodes[*id].id));
    let random = || &free[(uuid::Uuid::new_v4().as_u128() % free.len() as u128) as usize];
    let id = at_home.unwrap_or_else(random).clone();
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
    use std::collections::HashMap;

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
            search_key: None,
            search_url: String::new(),
        })
        .unwrap()
    }
    fn add(h: &S, id: &str, model: &str, capacity: usize, inflight: usize) {
        let (tx, _rx) = mpsc::unbounded_channel();
        h.nodes.lock().unwrap().insert(
            id.into(),
            Node {
                // "m:9" serves m with a context of 9
                models: model
                    .split(',')
                    .map(|m| m.split_once(':').unwrap_or((m, "4096")))
                    .map(|(m, context)| (m.into(), context.parse().unwrap()))
                    .collect(),
                id: format!("token-{id}"),
                owner: String::new(),
                payout: String::new(),
                capacity,
                inflight,
                tx,
            },
        );
    }

    #[tokio::test]
    async fn pick_spreads_randomly() {
        let h = hub();
        for id in ["a", "b", "c"] {
            add(&h, id, "m", 1, 0);
        }
        let mut seen = HashMap::<String, usize>::new();
        for _ in 0..300 {
            let id = pick(&h, "m", 100, None, &[]).unwrap().0.node;
            h.nodes.lock().unwrap().get_mut(&id).unwrap().inflight = 0;
            *seen.entry(id).or_default() += 1;
        }
        assert!(
            seen.len() == 3 && seen.values().all(|n| *n >= 50),
            "{seen:?}"
        );
    }

    #[tokio::test]
    async fn pick_skips_full_tried_and_wrong_model() {
        let h = hub();
        add(&h, "full", "m", 1, 1);
        add(&h, "other", "x", 1, 0);
        add(&h, "ok", "x,m", 1, 0); // serves two models
        assert_eq!(pick(&h, "m", 100, None, &[]).unwrap().0.node, "ok");
        // "ok" is now busy and the rest don't qualify
        assert_eq!(
            pick(&h, "m", 100, None, &[]).err().unwrap(),
            "all nodes busy"
        );
        assert_eq!(
            pick(&h, "m", 100, None, &["ok".into(), "full".into()])
                .err()
                .unwrap(),
            "no node available for this model"
        );
        assert!(pick(&h, "nope", 100, None, &[]).is_err());
    }

    #[tokio::test]
    async fn long_calls_go_only_to_nodes_that_take_them() {
        let h = hub();
        add(&h, "small", "m:1000", 9, 0);
        add(&h, "big", "m:9000", 1, 0);
        let node = |tokens| pick(&h, "m", tokens, None, &[]).map(|(s, _)| s.node);
        let e = node(9001).err().unwrap();
        assert!(e.contains("too long") && e.contains("9001") && e.contains("9000"));
        assert_eq!(node(9000).unwrap(), "big");
        assert_eq!(node(1001).err().unwrap(), "all nodes busy");
        assert_eq!(node(1000).unwrap(), "small");
    }

    #[tokio::test]
    async fn a_conversation_goes_back_to_the_node_that_has_it() {
        let h = hub();
        add(&h, "a", "m", 2, 0);
        add(&h, "b", "m", 2, 1);
        let node = || pick(&h, "m", 100, Some("token-b"), &[]).unwrap().0.node;
        assert_eq!(node(), "b", "though it is the busier one");
        assert_eq!(node(), "a", "b has no free slot left");
    }

    #[tokio::test]
    async fn only_picked_and_ready_models_get_calls() {
        let r: Report = serde_json::from_value(serde_json::json!({"report": [
            {"id": "a", "state": "ready", "context": 7},
            {"id": "b", "state": "ready", "context": 7},
            {"id": "c", "state": "downloading", "percent": 5, "context": 7},
            {"id": "d", "state": "ready"}]}))
        .unwrap();
        let file = |id: &str| ModelFile {
            id: id.into(),
            url: String::new(),
            sha256: String::new(),
            size: 1,
            context: 9,
            memory: 2,
        };
        let wanted = ["a", "c", "d"].map(file);
        assert_eq!(ready(&r, &wanted), [("a".to_string(), 7)]);
        // the hub's catalog is empty, so nothing the node names is known
        assert!(checked(&hub().cfg, r).report.is_empty());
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
