//! x402 v2 (exact scheme, Stellar) helpers: requirements, headers, facilitator calls.
//! Header names and JSON shapes follow x402-foundation/x402 specs (transports-v2/http.md,
//! schemes/exact/scheme_exact_stellar.md).
use crate::{err, Hub, PayCfg, S};
use axum::{
    http::{HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::time::Duration;
use stellar_xdr::{
    Limits, OperationBody, ReadXdr, ScAddress, SorobanCredentials, TransactionEnvelope,
};

/// The x402 facilitator (docs at /docs there). It needs no API key and serves every network from
/// this one address.
pub const FACILITATOR: &str = "https://stellar.007575.xyz";
/// The smallest payment it takes: 0.01 USDC, in base units.
pub const MIN_PAYMENT: u64 = 100_000;
/// The longest `maxTimeoutSeconds` it takes.
const MAX_TIMEOUT_SECS: u64 = 300;
/// Slack in the signature lifetime for verifying before the job and settling after it.
pub const SETTLE_MARGIN_SECS: u64 = 120;
/// The longest a job may take, all tries together, when the caller pays for it with x402.
pub const MAX_JOB_SECS: u64 = MAX_TIMEOUT_SECS - SETTLE_MARGIN_SECS;
/// How long the facilitator asks us to wait before sending a payment to `/settle` again.
const RETRY_AFTER: Duration = Duration::from_secs(5);

pub fn b64(v: &Value) -> String {
    STANDARD.encode(v.to_string())
}

pub fn unb64(s: &str) -> Option<Value> {
    serde_json::from_slice(&STANDARD.decode(s).ok()?).ok()
}

/// Amount in the asset's base units: `reserve` tokens at `per_1k` base units per 1000 tokens, rounded up, at least 1.
pub fn price(reserve_tokens: u64, per_1k: u64) -> u64 {
    reserve_tokens.saturating_mul(per_1k).div_ceil(1000).max(1)
}

/// `job_budget_secs` is the longest the job can take across all attempts (at most `MAX_JOB_SECS`).
/// The client derives the signature's expiry from `maxTimeoutSeconds`, so it must outlive the job
/// and the settlement.
pub fn requirements(p: &PayCfg, amount: u64, job_budget_secs: u64) -> Value {
    json!({
        "scheme": "exact",
        "network": p.network,
        "amount": amount.to_string(),
        "asset": p.asset,
        "payTo": p.pay_to,
        "maxTimeoutSeconds": job_budget_secs.saturating_add(SETTLE_MARGIN_SECS),
        "extra": {"areFeesSponsored": true},
    })
}

/// What a payment buys, for the `resource` field of the 402.
pub struct Resource {
    pub path: &'static str,
    pub description: &'static str,
}
pub const CHAT: Resource = Resource {
    path: "/v1/chat/completions",
    description: "OpenAI-compatible chat completion",
};
pub const TOPUP: Resource = Resource {
    path: "/v1/credits/topup",
    description: "Jett credit top-up",
};

/// 402 with the base64 `PAYMENT-REQUIRED` header. The body repeats the reason for humans.
pub fn payment_required(p: &PayCfg, res: &Resource, reqs: &Value, error: &str) -> Response {
    let pr = json!({
        "x402Version": 2,
        "error": error,
        "resource": {
            "url": format!("{}{}", p.public_url.trim_end_matches('/'), res.path),
            "description": res.description,
            "mimeType": "application/json",
        },
        "accepts": [reqs],
    });
    let mut r = (StatusCode::PAYMENT_REQUIRED, Json(json!({"error": error}))).into_response();
    r.headers_mut().insert(
        "payment-required",
        HeaderValue::from_str(&b64(&pr)).unwrap(),
    );
    r
}

/// The payer must have chosen exactly the terms we offered.
pub fn accepts_match(payload: &Value, reqs: &Value) -> bool {
    ["scheme", "network", "amount", "asset", "payTo"]
        .iter()
        .all(|k| payload["accepted"][k].as_str().is_some() && payload["accepted"][k] == reqs[k])
}

/// What makes a signed payment unique on-chain: the (address, nonce) of each signed auth entry.
pub type PaymentKey = (ScAddress, i64);

/// Replay keys of a payment. The header, the JSON and even the transaction envelope can be
/// rewritten around the same signed auth entry, so none of those identify a payment.
/// None if it is not a plain transaction carrying signed auth entries.
pub fn payment_keys(payload: &Value) -> Option<Vec<PaymentKey>> {
    let raw = STANDARD
        .decode(payload.pointer("/payload/transaction")?.as_str()?)
        .ok()?;
    let limits = Limits {
        depth: 100,
        len: raw.len(),
    };
    let TransactionEnvelope::Tx(env) = TransactionEnvelope::from_xdr(&raw, limits).ok()? else {
        return None;
    };
    let mut keys = vec![];
    for op in env.tx.operations.iter() {
        let OperationBody::InvokeHostFunction(op) = &op.body else {
            return None;
        };
        for a in op.auth.iter() {
            let c = match &a.credentials {
                SorobanCredentials::Address(c) | SorobanCredentials::AddressV2(c) => c,
                SorobanCredentials::AddressWithDelegates(d) => &d.address_credentials,
                SorobanCredentials::SourceAccount => return None,
            };
            keys.push((c.address.clone(), c.nonce));
        }
    }
    (!keys.is_empty()).then_some(keys)
}

pub enum Fail {
    /// Facilitator said the payment is bad: caller can pay again.
    Invalid(String),
    /// Facilitator unreachable or refusing us: not the caller's fault.
    Unreachable(String),
}

/// HTTP status and body (`Null` if it is not JSON).
async fn call(
    h: &Hub,
    p: &PayCfg,
    op: &str,
    payload: &Value,
    reqs: &Value,
) -> reqwest::Result<(StatusCode, Value)> {
    let resp = h
        .http
        .post(format!("{}/{op}", p.facilitator_url.trim_end_matches('/')))
        .json(&json!({"x402Version": 2, "paymentPayload": payload, "paymentRequirements": reqs}))
        .send()
        .await?;
    Ok((resp.status(), resp.json().await.unwrap_or(Value::Null)))
}

/// What went wrong when the answer is not an x402 one, e.g. `HTTP 503 Service Unavailable settle_busy`.
fn http_error(op: &str, status: StatusCode, r: &Value) -> String {
    let code = r["error"].as_str().unwrap_or("");
    format!("facilitator {op}: HTTP {status} {code}")
        .trim_end()
        .to_string()
}

/// Ok(payer address) if the facilitator accepts the payment against OUR requirements.
pub async fn verify(h: &Hub, p: &PayCfg, payload: &Value, reqs: &Value) -> Result<String, Fail> {
    let (status, r) = call(h, p, "verify", payload, reqs)
        .await
        .map_err(|e| Fail::Unreachable(format!("facilitator verify: {e}")))?;
    match r["isValid"].as_bool() {
        Some(true) => Ok(r["payer"].as_str().unwrap_or("").to_string()),
        Some(false) => Err(Fail::Invalid(
            r["invalidReason"]
                .as_str()
                .unwrap_or("payment invalid")
                .to_string(),
        )),
        // rate limit, outage...: says nothing about the payment
        None => Err(Fail::Unreachable(http_error("verify", status, &r))),
    }
}

pub enum Settlement {
    /// Settlement response incl. `transaction` hash.
    Paid(Value),
    /// The facilitator refused the payment and submitted nothing.
    Rejected(String),
    /// The facilitator never processed the request, so the payment is still good.
    NotAttempted(String),
    /// The transfer may have happened or may still happen. `tx` is the hash if we know it.
    Unknown { tx: Option<String>, why: String },
}

/// Settle, asking once more if the facilitator says to: it was busy, or it sent the transfer and
/// lost sight of it. It never sends one payment twice, and reports a late success only once.
pub async fn settle(h: &Hub, p: &PayCfg, payload: &Value, reqs: &Value) -> Settlement {
    let (first, ask_again) = settle_once(h, p, payload, reqs).await;
    if !ask_again {
        return first;
    }
    tokio::time::sleep(RETRY_AFTER).await;
    let (second, _) = settle_once(h, p, payload, reqs).await;
    match (first, second) {
        // the first transfer may still land, whatever the second answer says
        (Settlement::Unknown { tx, why }, s) if !matches!(s, Settlement::Paid(_)) => {
            let later = match s {
                Settlement::Unknown { tx, .. } => tx,
                _ => None,
            };
            Settlement::Unknown {
                tx: tx.or(later),
                why,
            }
        }
        (_, second) => second,
    }
}

/// The outcome, and whether the same payment should be sent again.
async fn settle_once(h: &Hub, p: &PayCfg, payload: &Value, reqs: &Value) -> (Settlement, bool) {
    let (status, r) = match call(h, p, "settle", payload, reqs).await {
        Ok(x) => x,
        Err(e) if e.is_connect() => {
            return (
                Settlement::NotAttempted(format!("facilitator settle: {e}")),
                false,
            )
        }
        Err(e) => {
            return (
                Settlement::Unknown {
                    tx: None,
                    why: format!("facilitator settle: {e}"),
                },
                false,
            )
        }
    };
    let tx = r["transaction"].as_str().filter(|t| !t.is_empty());
    let reason = r["errorReason"].as_str();
    let unconfirmed = reason == Some("settlement_unconfirmed");
    // Its own 503 (`error` is a code) means nothing was sent. A proxy's 503 says nothing.
    let refused = status == StatusCode::SERVICE_UNAVAILABLE && r["error"].is_string();
    let outcome = match (r["success"].as_bool(), tx) {
        (Some(true), Some(_)) => return (Settlement::Paid(r), false),
        // submitted, but the facilitator did not see it confirmed
        (_, Some(tx)) => Settlement::Unknown {
            tx: Some(tx.to_string()),
            why: reason.unwrap_or("not confirmed").to_string(),
        },
        _ if unconfirmed => Settlement::Unknown {
            tx: None,
            why: "settlement_unconfirmed".to_string(),
        },
        // `errorReason` tells an x402 answer from a generic {"success": false} API error
        (Some(false), None) if status.is_success() || reason.is_some() => {
            Settlement::Rejected(reason.unwrap_or("settlement failed").to_string())
        }
        _ if refused || status.is_client_error() && status != StatusCode::REQUEST_TIMEOUT => {
            Settlement::NotAttempted(http_error("settle", status, &r))
        }
        _ => Settlement::Unknown {
            tx: None,
            why: http_error("settle", status, &r),
        },
    };
    (outcome, unconfirmed || refused)
}

/// Marks a payment as used. If we never attempted settlement the caller may retry with it.
pub struct PayGuard {
    h: S,
    keys: Vec<PaymentKey>,
    pub settled: bool,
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

/// Check an x402 payment against `reqs` before any work: (payment, its replay guard, payer).
pub async fn check_payment(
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
        return Err(payment_required(
            p,
            res,
            reqs,
            "PAYMENT-SIGNATURE header is required",
        ));
    };
    let Some(payment) = unb64(sig) else {
        return Err(err(StatusCode::BAD_REQUEST, "malformed PAYMENT-SIGNATURE"));
    };
    if !accepts_match(&payment, reqs) {
        let m = "payment does not match the requirements";
        return Err(payment_required(p, res, reqs, m));
    }
    let Some(keys) = payment_keys(&payment) else {
        return Err(err(
            StatusCode::BAD_REQUEST,
            "PAYMENT-SIGNATURE has no transaction with signed auth entries",
        ));
    };
    {
        let mut used = h.used_payments.lock().unwrap();
        if keys.iter().any(|k| used.contains(k)) {
            return Err(payment_required(p, res, reqs, "payment already used"));
        }
        used.extend(keys.iter().cloned());
    }
    let guard = PayGuard {
        h: h.clone(),
        keys,
        settled: false,
    };
    match verify(h, p, &payment, reqs).await {
        Ok(payer) => Ok((payment, guard, payer)),
        Err(Fail::Invalid(why)) => Err(payment_required(p, res, reqs, &why)),
        Err(Fail::Unreachable(m)) => Err(err(StatusCode::BAD_GATEWAY, &m)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn price_rounds_up_and_floors_at_one() {
        assert_eq!(price(1000, 1000), 1000);
        assert_eq!(price(1, 1000), 1);
        assert_eq!(price(1500, 1000), 1500);
        assert_eq!(price(1, 1), 1);
        assert_eq!(price(1001, 1), 2);
        assert_eq!(price(0, 0), 1);
    }
    #[test]
    fn b64_roundtrip() {
        let v = json!({"a": [1, 2]});
        assert_eq!(unb64(&b64(&v)).unwrap(), v);
        assert!(unb64("!!!").is_none());
    }
}
