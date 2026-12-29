//! Prepaid credit: the balance, and top-ups paid over x402.
use crate::{
    account, db, db_down, err,
    x402::{self, check_payment, PayGuard, Settlement, TOPUP},
    S,
};
use axum::{
    body::Bytes,
    extract::State,
    http::{HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde_json::{json, Value};

pub async fn credits(State(h): State<S>, headers: HeaderMap) -> Response {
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
pub async fn topup(State(h): State<S>, headers: HeaderMap, raw: Bytes) -> Response {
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
