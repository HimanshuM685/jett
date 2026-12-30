use jett_coordinator::{router, Config, Hub};
use tokio::signal::unix::{signal, SignalKind};

#[tokio::main]
async fn main() {
    let cfg = Config::from_env().unwrap_or_else(|e| {
        eprintln!("error: {e}");
        std::process::exit(2);
    });
    if cfg.search_key.is_none() {
        println!("web search is off: set TINYFISH_API_KEY to turn it on");
    }
    let hub = Hub::new(cfg).unwrap_or_else(|e| {
        eprintln!("error: {e}");
        std::process::exit(2);
    });
    if let Err(e) = hub.migrate().await {
        eprintln!("error: {e}");
        std::process::exit(2);
    }
    let sweeper = hub.clone();
    tokio::spawn(async move {
        let mut every = tokio::time::interval(std::time::Duration::from_secs(60));
        loop {
            every.tick().await; // the first tick is immediate
            match sweeper.refund_lost_holds().await {
                Ok(0) => {}
                Ok(n) => println!("refunded unfinished calls of {n} accounts"),
                Err(e) => eprintln!("refund sweep: {e}"),
            }
        }
    });
    println!("receipt pubkey {}", hub.pubkey());
    // Plain HTTP/WS: put a TLS proxy in front for any non-local bind.
    let addr = std::env::var("JETT_ADDR").unwrap_or("127.0.0.1:8787".into());
    let mut sigterm = signal(SignalKind::terminate()).unwrap();
    println!("jett-coordinator on {addr}");
    axum::serve(
        tokio::net::TcpListener::bind(addr).await.unwrap(),
        router(hub),
    )
    // Finish requests in flight on SIGTERM: one may be settling a payment.
    .with_graceful_shutdown(async move {
        sigterm.recv().await;
        println!("SIGTERM: finishing requests in flight");
    })
    .await
    .unwrap();
}
