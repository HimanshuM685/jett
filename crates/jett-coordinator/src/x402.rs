//! x402 v2 (exact scheme, Stellar) helpers: requirements, headers, facilitator calls.
//! Header names and JSON shapes follow x402-foundation/x402 specs (transports-v2/http.md,
//! schemes/exact/scheme_exact_stellar.md).
use crate::{Hub, PayCfg};
use axum::{
    http::{HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};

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

pub fn requirements(p: &PayCfg, amount: u64) -> Value {
    json!({
        "scheme": "exact",
        "network": p.network,
        "amount": amount.to_string(),
        "asset": p.asset,
        "payTo": p.pay_to,
        "maxTimeoutSeconds": 60,
        "extra": {"areFeesSponsored": true},
    })
}

/// 402 with the base64 `PAYMENT-REQUIRED` header. The body repeats the reason for humans.
pub fn payment_required(p: &PayCfg, reqs: &Value, error: &str) -> Response {
    let pr = json!({
        "x402Version": 2,
        "error": error,
        "resource": {
            "url": format!("{}/v1/chat/completions", p.public_url.trim_end_matches('/')),
            "description": "OpenAI-compatible chat completion",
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

pub enum Fail {
    /// Facilitator said the payment is bad: caller can pay again.
    Invalid(String),
    /// Facilitator unreachable or refusing us: not the caller's fault.
    Unreachable(String),
}

async fn call(h: &Hub, p: &PayCfg, op: &str, payload: &Value, reqs: &Value) -> Result<Value, Fail> {
    let resp = h
        .http
        .post(format!("{}/{op}", p.facilitator_url.trim_end_matches('/')))
        .bearer_auth(&p.facilitator_key)
        .json(&json!({"x402Version": 2, "paymentPayload": payload, "paymentRequirements": reqs}))
        .send()
        .await
        .map_err(|e| Fail::Unreachable(format!("facilitator {op}: {e}")))?;
    let status = resp.status();
    if status == StatusCode::UNAUTHORIZED
        || status == StatusCode::FORBIDDEN
        || status.is_server_error()
    {
        return Err(Fail::Unreachable(format!(
            "facilitator {op}: HTTP {status}"
        )));
    }
    resp.json::<Value>()
        .await
        .map_err(|_| Fail::Invalid("facilitator rejected the payment".into()))
}

/// Ok(payer address) if the facilitator accepts the payment against OUR requirements.
pub async fn verify(h: &Hub, p: &PayCfg, payload: &Value, reqs: &Value) -> Result<String, Fail> {
    let r = call(h, p, "verify", payload, reqs).await?;
    if r["isValid"].as_bool() == Some(true) {
        Ok(r["payer"].as_str().unwrap_or("").to_string())
    } else {
        Err(Fail::Invalid(
            r["invalidReason"]
                .as_str()
                .unwrap_or("payment invalid")
                .to_string(),
        ))
    }
}

/// Ok(settlement response incl. `transaction` hash).
pub async fn settle(h: &Hub, p: &PayCfg, payload: &Value, reqs: &Value) -> Result<Value, Fail> {
    let r = call(h, p, "settle", payload, reqs).await?;
    if r["success"].as_bool() == Some(true)
        && r["transaction"].as_str().is_some_and(|t| !t.is_empty())
    {
        Ok(r)
    } else {
        Err(Fail::Invalid(
            r["errorReason"]
                .as_str()
                .unwrap_or("settlement failed")
                .to_string(),
        ))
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
