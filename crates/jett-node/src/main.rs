//! Contributor node: dials out to the coordinator (works behind NAT), forwards jobs to a local
//! OpenAI-compatible server (llama.cpp `llama-server`).
//! ponytail: non-streaming, no model download/attestation yet.
use futures_util::{SinkExt, StreamExt};
use jett_proto::{Hello, Job, JobResult, ToNode, MAX_RESULT_BYTES};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    error::Error,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    sync::{mpsc, Semaphore},
    task::AbortHandle,
};
use tokio_tungstenite::{
    connect_async,
    tungstenite::{client::IntoClientRequest, http::HeaderValue, Message},
};

struct Cfg {
    coord: String,
    local: String,
    token: String,
    model: String,
    capacity: usize,
    payout: String,
}

#[tokio::main]
async fn main() {
    let env = |k: &str, d: &str| std::env::var(k).unwrap_or(d.into());
    let cfg = Cfg {
        coord: env("JETT_COORDINATOR", "ws://127.0.0.1:8787/node"),
        local: env("JETT_LOCAL", "http://127.0.0.1:8080/v1/chat/completions"),
        token: std::env::var("JETT_NODE_TOKEN").expect("set JETT_NODE_TOKEN"),
        model: env("JETT_MODEL", "default"),
        capacity: env("JETT_CAPACITY", "1")
            .parse()
            .expect("JETT_CAPACITY must be a number"),
        payout: env("JETT_PAYOUT_ADDRESS", ""),
    };
    if cfg.model.is_empty() || !(1..=64).contains(&cfg.capacity) {
        eprintln!("error: JETT_MODEL must be non-empty and JETT_CAPACITY between 1 and 64");
        std::process::exit(2);
    }
    if cfg.payout.is_empty() {
        eprintln!("warning: JETT_PAYOUT_ADDRESS is not set; only a JETT_DEV_FREE coordinator accepts this node");
    }
    let http = reqwest::Client::new(); // each job sets its own timeout, see `forward`
    loop {
        if let Err(e) = run(&cfg, &http).await {
            eprintln!("disconnected: {e}");
        }
        tokio::time::sleep(Duration::from_secs(3)).await;
    }
}

async fn run(cfg: &Cfg, http: &reqwest::Client) -> Result<(), Box<dyn Error>> {
    let mut req = cfg.coord.as_str().into_client_request()?;
    req.headers_mut().insert(
        "authorization",
        HeaderValue::from_str(&format!("Bearer {}", cfg.token))?,
    );
    let (ws, _) = connect_async(req).await?;
    println!("connected to {}", cfg.coord);
    let (mut sink, mut stream) = ws.split();
    sink.send(Message::text(serde_json::to_string(&Hello {
        model: cfg.model.clone(),
        capacity: cfg.capacity,
        payout: cfg.payout.clone(),
    })?))
    .await?;

    let (out, mut outrx) = mpsc::unbounded_channel::<String>();
    let writer = tokio::spawn(async move {
        while let Some(s) = outrx.recv().await {
            if sink.send(Message::text(s)).await.is_err() {
                break;
            }
        }
    });
    let sem = Arc::new(Semaphore::new(cfg.capacity));
    let tasks: Arc<Mutex<HashMap<String, AbortHandle>>> = Default::default();

    let result = async {
        while let Some(m) = stream.next().await {
            match m? {
                Message::Text(t) => {
                    let Ok(v) = serde_json::from_str::<Value>(t.as_str()) else { continue };
                    match serde_json::from_value::<ToNode>(v.clone()) {
                        Ok(ToNode::Job(job)) => {
                            let (http, local, sem, out, tasks2) = (http.clone(), cfg.local.clone(), sem.clone(), out.clone(), tasks.clone());
                            let id = job.id.clone();
                            // Hold the lock across spawn+insert so the task can't remove its entry before it exists.
                            let mut t = tasks.lock().unwrap();
                            let h = tokio::spawn(async move {
                                let _permit = sem.acquire_owned().await;
                                let res = forward(&http, &local, job).await;
                                tasks2.lock().unwrap().remove(&res.id);
                                let _ = out.send(encode(res));
                            });
                            t.insert(id, h.abort_handle());
                        }
                        Ok(ToNode::Cancel { id }) => {
                            if let Some(a) = tasks.lock().unwrap().remove(&id) { a.abort(); }
                        }
                        // unparseable job: answer instead of leaving the caller hanging
                        Err(e) => if let Some(id) = v["id"].as_str() {
                            let res = JobResult { id: id.into(), ok: false, body: json!({"error": format!("bad message: {e}")}) };
                            let _ = out.send(serde_json::to_string(&res).unwrap());
                        },
                    }
                }
                Message::Close(_) => {
                    eprintln!("coordinator closed the connection (bad JETT_MODEL, JETT_CAPACITY or JETT_PAYOUT_ADDRESS?)");
                    break;
                }
                _ => {} // ping/pong/binary: ignore (tungstenite answers pings itself)
            }
        }
        Ok::<(), Box<dyn Error>>(())
    }.await;

    for a in tasks.lock().unwrap().values() {
        a.abort();
    }
    writer.abort();
    result
}

/// Serialize a result. An oversized one would make the coordinator drop this node, so fail it.
fn encode(res: JobResult) -> String {
    let s = serde_json::to_string(&res).unwrap();
    if s.len() <= MAX_RESULT_BYTES {
        return s;
    }
    let body = json!({"error": "result too large"});
    serde_json::to_string(&JobResult {
        id: res.id,
        ok: false,
        body,
    })
    .unwrap()
}

async fn forward(http: &reqwest::Client, local: &str, job: Job) -> JobResult {
    let id = job.id;
    let fail = |id: String, e: String| JobResult {
        id,
        ok: false,
        body: json!({"error": e}),
    };
    // Bounded: a hung local server fails the job instead of stalling the node forever. The
    // coordinator normally cancels first; this is the backstop.
    let timeout = Duration::from_secs(job.timeout_secs.unwrap_or(110));
    match http
        .post(local)
        .timeout(timeout)
        .json(&job.body)
        .send()
        .await
    {
        Ok(r) => {
            let ok = r.status().is_success();
            match r.json::<Value>().await {
                Ok(body) => JobResult { id, ok, body },
                Err(e) => fail(id, format!("bad json from local server: {e}")),
            }
        }
        Err(e) => fail(id, e.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn oversized_result_becomes_a_small_failure() {
        let res = |n| JobResult {
            id: "j".into(),
            ok: true,
            body: json!("x".repeat(n)),
        };
        let back = |s: String| serde_json::from_str::<JobResult>(&s).unwrap();
        assert!(back(encode(res(10))).ok);
        let big = back(encode(res(MAX_RESULT_BYTES)));
        assert!(!big.ok && big.id == "j");
    }
}
