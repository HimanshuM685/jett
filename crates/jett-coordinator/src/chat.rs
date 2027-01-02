//! `POST /v1/chat/completions`: price a call, take or hold its payment, run it on a node, sign the receipt.
use crate::{
    account,
    catalog::Model,
    db, db_down, err,
    ground::{self, Source},
    hex,
    nodes::{can_answer, longest, pick, Dispatch, Served},
    proto::{Job, ToNode},
    x402::{self, check_payment, PayGuard, Settlement, CHAT},
    Hub, MAX_ATTEMPTS, S,
};
use axum::{
    body::Bytes,
    extract::State,
    http::{HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use ed25519_dalek::Signer;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::time::Duration;
use tokio::sync::oneshot;

/// Answer limit when the caller sets none (or the model's own limit, if lower).
const DEFAULT_MAX_TOKENS: u64 = 1024;
/// A node gets this much longer for long prompts: one second for every so many tokens. jett-node knows
/// this number and offers only calls it can read in time, so change both together.
const READ_PER_SEC: u64 = 25;
/// And for long answers: one second for every so many tokens it may write beyond `DEFAULT_MAX_TOKENS`.
const WRITE_PER_SEC: u64 = 10;
/// The longest prompt to pay for without an account, whose payment expires within minutes.
const MAX_ANONYMOUS_TOKENS: u64 = 8192;
/// Largest request without an account. Its tokens are counted before anyone pays, and a longer one
/// couldn't be read in the time a payment allows anyway.
const MAX_ANONYMOUS_BYTES: usize = 1 << 20;
const TOO_LONG_FOR_X402: &str =
    "too long to pay per call: the payment would expire before the answer is ready; use an API key with credit";
/// Conversations remembered in `Hub::homes`.
const MAX_HOMES: usize = 100_000;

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

struct Ctx {
    body_hash: String,
    model: String,
    /// What the caller wrote and what `ground` added.
    prompt_tokens: u64,
    reserve: u64,
    /// What `ground` added sources from, and what the search cost (part of `amount`).
    sources: Vec<Source>,
    search_fee: u64,
    /// The most this call can cost: what was held or what the x402 payment is for.
    amount: u64,
    pay: Pay,
}

/// Names a conversation: it starts with the same message every time, and only grows.
fn conversation(user: &str, model: &str, messages: &[Value]) -> String {
    let first = messages.iter().find(|m| m["role"] == "user");
    let first = first.map(Value::to_string).unwrap_or_default();
    hex(&Sha256::digest(format!("{user}\n{model}\n{first}")))
}

fn remember_home(h: &Hub, conversation: String, node: String) {
    let mut homes = h.homes.lock().unwrap();
    if homes.len() >= MAX_HOMES {
        homes.clear();
    }
    homes.insert(conversation, node);
}

pub async fn chat(State(h): State<S>, headers: HeaderMap, raw: Bytes) -> Response {
    let account = match account(&h, &headers).await {
        Some(Err(r)) => return r,
        Some(Ok(user)) => Some(user),
        None => None,
    };
    if account.is_none() && raw.len() > MAX_ANONYMOUS_BYTES {
        return err(StatusCode::BAD_REQUEST, TOO_LONG_FOR_X402);
    }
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
    if model.strict_template && !messages.iter().any(|m| m["role"] == "user") {
        return err(
            StatusCode::BAD_REQUEST,
            "this model needs at least one message with the role \"user\"",
        );
    }
    if !matches!(
        obj.get("web_search"),
        None | Some(Value::Null | Value::Bool(_))
    ) {
        return err(StatusCode::BAD_REQUEST, "web_search must be true or false");
    }
    // A chat on the web app keeps growing, so it is cut to what the nodes online take. An API caller is
    // told instead, below.
    let trim = headers.contains_key("x-jett-internal");
    if !trim {
        obj.remove("summed_up"); // only the web app's chats start with a summary
    }
    let summary = if ground::summed_up(&obj) { 2 } else { 0 };
    let mut plan = ground::plan(&obj);
    let mut room = if plan.is_some() { ground::ROOM } else { 0 };
    let limit = match longest(&h, &model.id) {
        Some(online) if trim => online.min(model.context),
        _ => model.context,
    };
    // We set the cost ceiling; callers cannot widen it. Streaming isn't supported yet.
    let max = ["max_tokens", "max_completion_tokens"]
        .iter()
        .find_map(|k| obj.get(*k).and_then(Value::as_u64).filter(|n| *n > 0))
        .unwrap_or(DEFAULT_MAX_TOKENS)
        .min(model.max_output_tokens)
        // most of a small limit is for the chat
        .min(if trim { (limit / 4).max(1) } else { u64::MAX });
    obj.retain(|k, _| FORWARDED_FIELDS.contains(&k.as_str()));
    obj.insert("max_tokens".into(), json!(max));
    obj.insert("stream".into(), json!(false));
    // Megabytes of text take seconds to count, so not on a thread that serves other requests.
    let (all, id) = (catalog.clone(), model.id.clone());
    let counted = tokio::task::spawn_blocking(move || {
        let model = all.get(&id).unwrap();
        let mut room = room;
        if let (true, Some(m)) = (trim, obj.get_mut("messages").and_then(Value::as_array_mut)) {
            // Sources that don't fit next to the question and the summary are left out below, so the
            // chat gets their room.
            let needed = tokens_of(model, &m[..summary])? + tokens_of(model, m.last())?;
            if 1 + needed + max + room > limit {
                room = 0;
            }
            forget_oldest(model, m, summary, limit.saturating_sub(max + room))?;
        }
        let n = prompt_tokens(model, &obj)?;
        Ok::<_, String>((obj, n, room))
    });
    let (obj, mut prompt_tokens, left) = match counted.await.unwrap_or_else(|e| Err(e.to_string()))
    {
        Ok(x) => x,
        Err(e) => {
            eprintln!("{e}");
            return err(StatusCode::INTERNAL_SERVER_ERROR, "cannot count tokens");
        }
    };
    if left < room {
        plan = None;
        room = left;
    }
    let mut reserve = prompt_tokens + max + room;
    if plan.is_some() && reserve > limit {
        plan = None; // the caller's own text comes first
        reserve -= room;
    }
    if reserve > model.context {
        let m = format!(
            "prompt ({prompt_tokens} tokens) plus max_tokens ({max}) exceeds the model's context of {}",
            model.context
        );
        return err(StatusCode::BAD_REQUEST, &m);
    }
    let mut body = Value::Object(obj);
    // Before we add sources, so the caller can check it. serde_json maps are sorted, so this is deterministic.
    let body_hash = hex(&Sha256::digest(body.to_string()));
    let reading = Duration::from_secs(prompt_tokens / READ_PER_SEC);
    let writing = max.saturating_sub(DEFAULT_MAX_TOKENS) / WRITE_PER_SEC;
    let answering = h.cfg.job_timeout + Duration::from_secs(writing);
    let mut patience = answering + reading; // for one node
    let mut hurried = patience; // while another node could take over
    let mut budget = answering.saturating_mul(MAX_ATTEMPTS as u32) + reading;
    let mut amount = x402::price(reserve, model.price_per_1k);
    let query = plan.as_ref().and_then(|p| p.query.clone());
    let mut found = match (&h.search, &query) {
        (Some(s), Some(q)) => s.remembered(q),
        _ => None,
    };
    // Nobody pays for a search whose question no node can answer now.
    let search = h.search.as_ref().zip(query);
    let search = search.filter(|_| found.is_none() && can_answer(&h, &model.id, reserve, &[]));
    let mut search_fee = 0;
    let mut talk = None;
    let pay = match account {
        Some(user) => {
            if search.is_some() {
                match db::take_search(&h.db, &user).await {
                    Ok(n) if n > ground::FREE_PER_DAY => search_fee = ground::SEARCH_FEE,
                    Ok(_) => {}
                    Err(e) => return db_down(e),
                }
                amount += search_fee;
            }
            let messages = body["messages"].as_array();
            talk = messages.map(|m| conversation(&user, &model.id, m));
            let id = uuid::Uuid::new_v4().to_string();
            let secs = budget.as_secs() + x402::SETTLE_MARGIN_SECS;
            match db::hold(&h.db, &id, &user, amount, secs).await {
                Ok(true) => Pay::Credit {
                    hold: Hold {
                        h: h.clone(),
                        id,
                        user,
                        open: true,
                    },
                },
                Ok(false) => {
                    if search.is_some() {
                        uncount(&h, &user).await;
                    }
                    let without = match search_fee {
                        0 => "",
                        _ => " (or send \"web_search\": false to save the search fee)",
                    };
                    let m = format!("insufficient credit: this call can cost up to {amount} base units; top up at /v1/credits/topup{without}");
                    return err(StatusCode::PAYMENT_REQUIRED, &m);
                }
                Err(e) => return db_down(e),
            }
        }
        None => {
            // the facilitator's limits: a smallest payment and a longest signature lifetime
            amount = amount.max(x402::MIN_PAYMENT);
            let longest = Duration::from_secs(x402::MAX_JOB_SECS);
            if prompt_tokens > MAX_ANONYMOUS_TOKENS {
                return err(StatusCode::BAD_REQUEST, TOO_LONG_FOR_X402);
            }
            budget = budget.min(longest);
            // That time is limited, so a second node should get some of it. One alone gets it all.
            // Half the reading time, or a prompt of 1,500 tokens would leave the second node nothing.
            hurried = h.cfg.job_timeout + reading / 2;
            patience = budget;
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
    let started = tokio::time::Instant::now();
    if let Some((s, q)) = search {
        let sources = s.ask(&q).await.unwrap_or_else(|e| {
            eprintln!("web search failed, answering without: {e}");
            vec![]
        });
        // Finding nothing is free. The rest of the hold goes back with the charge.
        if let (true, Pay::Credit { hold }) = (sources.is_empty(), &pay) {
            uncount(&h, &hold.user).await;
            search_fee = 0;
        }
        found = Some(sources);
    }
    let mut sources = vec![];
    if let Some(p) = plan {
        match p.apply(model, &mut body, &found.unwrap_or_default()) {
            Ok((used, added)) => {
                sources = used;
                prompt_tokens += added;
            }
            Err(e) => {
                eprintln!("{e}");
                return err(StatusCode::INTERNAL_SERVER_ERROR, "cannot count tokens");
            }
        }
    }
    if let (true, Some(m)) = (model.strict_template, body["messages"].as_array_mut()) {
        join_instructions(m);
    }
    let ctx = Ctx {
        body_hash,
        model: model.id.clone(),
        prompt_tokens,
        reserve,
        sources,
        search_fee,
        amount,
        pay,
    };

    // Only a follow-up has anything loaded on a node. The same first question asked again is spread.
    let follow_up = body["messages"]
        .as_array()
        .is_some_and(|m| m.iter().any(|m| m["role"] == "assistant"));
    let home = talk.as_ref().filter(|_| follow_up);
    let home = home.and_then(|t| h.homes.lock().unwrap().get(t).cloned());
    let mut tried = vec![];
    let mut timed_out = false;
    let mut node_error = None;
    for _ in 0..MAX_ATTEMPTS {
        let left = budget.saturating_sub(started.elapsed());
        if left.is_zero() {
            break;
        }
        let (served, ntx) = match pick(&h, &ctx.model, reserve, home.as_deref(), &tried) {
            Ok(x) => x,
            Err(m) => {
                return if tried.is_empty() {
                    err(StatusCode::SERVICE_UNAVAILABLE, &m)
                } else {
                    all_failed(timed_out, node_error)
                };
            }
        };
        let nid = served.node.clone();
        tried.push(nid.clone());
        let another = can_answer(&h, &ctx.model, reserve, &tried);
        let wait = left.min(if another { hurried } else { patience });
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
                if let Some(t) = talk {
                    remember_home(&h, t, served.id.clone());
                }
                // Its own task: a caller hanging up mid-settlement must not cost the node its credit.
                return tokio::spawn(finish(h.clone(), ctx, r.body, served, job_id))
                    .await
                    .unwrap_or_else(|_| err(StatusCode::INTERNAL_SERVER_ERROR, "internal error"));
            }
        }
    }
    all_failed(timed_out, node_error)
}

async fn uncount(h: &Hub, user: &str) {
    if let Err(e) = db::return_search(&h.db, user).await {
        eprintln!("a search that found nothing stays counted: {e}");
    }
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

/// Puts all system messages into one at the start, in their order. It never takes more tokens than
/// the messages did as JSON, which is how they were counted.
fn join_instructions(messages: &mut Vec<Value>) {
    let (rules, mut rest): (Vec<_>, Vec<_>) = messages.drain(..).partition(ground::instructs);
    if !rules.is_empty() {
        let text: Vec<_> = rules.iter().map(ground::text_of).collect();
        rest.insert(0, json!({"role": "system", "content": text.join("\n\n")}));
    }
    *messages = rest;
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

/// Messages as part of a prompt, with the comma after each.
fn tokens_of<'a>(model: &Model, all: impl IntoIterator<Item = &'a Value>) -> Result<u64, String> {
    all.into_iter()
        .map(|m| Ok(model.count_tokens(&m.to_string())? + 1))
        .sum()
}

/// Drops the oldest messages so that the rest fit in `room` tokens and start with a question.
/// The newest always stays: if it is too long by itself, the caller is told. The first `summary`
/// messages stand for what came before the others, so they stay too if they fit next to the newest.
fn forget_oldest(
    model: &Model,
    messages: &mut Vec<Value>,
    summary: usize,
    room: u64,
) -> Result<(), String> {
    let mut summary: Vec<Value> = messages.drain(..summary).collect();
    let mut size = 1 + tokens_of(model, &summary)?; // 1: the brackets around the messages
    if size + tokens_of(model, messages.last())? > room {
        summary.clear();
        size = 1;
    }
    let mut first = messages.len().saturating_sub(1);
    for (i, m) in messages.iter().enumerate().rev() {
        size += tokens_of(model, [m])?;
        if size > room {
            break;
        }
        if m["role"] == "user" {
            first = i;
        }
    }
    messages.splice(..first, summary);
    Ok(())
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
        id: node_id,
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
            let charged = x402::price(tokens, model.price_per_1k) + c.search_fee;
            let charged = charged.min(c.amount);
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
    // The node did no searching.
    let earned = charged - c.search_fee;
    let node_share = (earned as u128 * h.cfg.node_share as u128 / 100) as u64;
    let held = match &c.pay {
        Pay::Credit { hold } => Some((hold.id.clone(), hold.user.clone())),
        Pay::X402 { .. } => None,
    };
    let row = db::JobRow {
        id: job_id.clone(),
        held,
        refund: c.amount - charged,
        payer: payer.clone(),
        x402_tx: paid.is_some().then(|| tx.clone()),
        node_owner: owner,
        node_id,
        model: c.model.clone(),
        tokens,
        charged,
        node_share,
        receipt: msg.clone(),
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
        // The money is taken, so the caller gets the answer now and the node's share is saved later.
        (Err(e), Pay::X402 { .. }) => {
            eprintln!("job {job_id} not recorded, trying again: {e}");
            tokio::spawn(record_later(h.clone(), row));
        }
    }
    if !c.sources.is_empty() {
        let list = c.sources.iter();
        let list = list.map(|s| json!({"title": s.title, "url": s.url}));
        out["jett_sources"] = list.collect();
    }
    let sig = hex(&h.cfg.key.sign(msg.as_bytes()).to_bytes());
    out["jett_receipt"] = json!({
        "msg": msg, "sig": sig, "pubkey": h.pubkey(),
        "fields": {"job": job_id, "payer": payer, "node": nid, "node_payout": payout, "model": c.model, "tokens": tokens,
                   "charged": charged.to_string(), "search_fee": c.search_fee.to_string(), "request_sha256": c.body_hash, "response_sha256": resp_hash,
                   "x402_tx": tx, "ts": ts},
    });
    let mut resp = (StatusCode::OK, Json(out)).into_response();
    if let Some(paid) = paid {
        let v = HeaderValue::from_str(&x402::b64(&paid)).unwrap();
        resp.headers_mut().insert("payment-response", v);
    }
    resp
}

/// Keeps trying to save a paid call for about an hour, waiting twice as long each time. Saving it twice
/// is not possible: the database takes each x402 transaction once.
/// ponytail: in memory, so a restart loses it. The log has what is needed to add it by hand.
async fn record_later(h: S, row: db::JobRow) {
    let (share, owner, receipt) = (row.node_share, &row.node_owner, &row.receipt);
    let what = format!("{share} to account {owner}, receipt {receipt}");
    eprintln!("EARNINGS NOT SAVED YET: {what}");
    for i in 0..12 {
        tokio::time::sleep(Duration::from_secs(1 << i)).await;
        match db::record_job(&h.db, &row).await {
            Ok(_) => return println!("earnings saved: job {}", row.id),
            Err(e) => eprintln!("job {} still not recorded: {e}", row.id),
        }
    }
    eprintln!("EARNINGS NOT SAVED: {what}");
}

#[cfg(test)]
mod tests {
    use super::*;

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
}
