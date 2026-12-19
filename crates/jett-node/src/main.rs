//! Contributor node: dials out to coordinator (works behind NAT), forwards jobs to a local
//! OpenAI-compatible server (llama.cpp `llama-server`). ponytail: non-streaming, no model download/attestation yet.
use futures_util::{SinkExt, StreamExt};
use jett_proto::{Job, JobResult};
use tokio_tungstenite::{connect_async, tungstenite::Message};

#[tokio::main]
async fn main() {
    let coord = std::env::var("JETT_COORDINATOR").unwrap_or("ws://127.0.0.1:8787/node".into());
    let local = std::env::var("JETT_LOCAL").unwrap_or("http://127.0.0.1:8080/v1/chat/completions".into());
    let http = reqwest::Client::new();
    loop {
        match connect_async(&coord).await {
            Ok((ws, _)) => {
                println!("connected to {coord}");
                let (mut tx, mut rx) = ws.split();
                while let Some(Ok(Message::Text(t))) = rx.next().await {
                    let Ok(job) = serde_json::from_str::<Job>(&t) else { continue };
                    let res = match http.post(&local).json(&job.body).send().await {
                        Ok(r) => {
                            let ok = r.status().is_success();
                            JobResult { id: job.id, ok, body: r.json().await.unwrap_or_default() }
                        }
                        Err(e) => JobResult { id: job.id, ok: false, body: serde_json::json!({"error": e.to_string()}) },
                    };
                    if tx.send(Message::text(serde_json::to_string(&res).unwrap())).await.is_err() { break; }
                }
            }
            Err(e) => eprintln!("connect failed: {e}"),
        }
        tokio::time::sleep(std::time::Duration::from_secs(3)).await;
    }
}
