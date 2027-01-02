//! Postgres: accounts and their credit, API keys, node tokens, top-ups, answered jobs.
//! The schema is in db/migrations; the web app reads and writes the same tables.
use crate::hex;
use sha2::{Digest, Sha256};
use sqlx::{postgres::PgPoolOptions, PgPool};
use std::time::Duration;

pub fn connect_lazy(url: &str) -> Result<PgPool, String> {
    PgPoolOptions::new()
        .max_connections(10)
        .acquire_timeout(Duration::from_secs(10))
        .connect_lazy(url)
        .map_err(|e| format!("DATABASE_URL: {e}"))
}

pub async fn migrate(db: &PgPool) -> Result<(), String> {
    sqlx::migrate!("../../db/migrations")
        .run(db)
        .await
        .map_err(|e| format!("database migration: {e}"))
}

/// How API keys and node tokens are stored.
pub fn secret_hash(secret: &str) -> String {
    hex(&Sha256::digest(secret.as_bytes()))
}

/// Amounts are u64 in the code and BIGINT in the database.
fn big(v: u64) -> i64 {
    i64::try_from(v).unwrap_or(i64::MAX)
}

pub async fn api_key_user(db: &PgPool, key: &str) -> sqlx::Result<Option<String>> {
    sqlx::query_scalar("SELECT user_id FROM api_keys WHERE hash = $1 AND revoked_at IS NULL")
        .bind(secret_hash(key))
        .fetch_optional(db)
        .await
}

/// (node id, owner's user id, owner's payout address) for an active node token.
pub async fn node_owner(
    db: &PgPool,
    token: &str,
) -> sqlx::Result<Option<(String, String, Option<String>)>> {
    sqlx::query_as(
        "SELECT n.id::text, a.user_id, a.payout_address FROM node_tokens n JOIN accounts a USING (user_id)
         WHERE n.hash = $1 AND n.revoked_at IS NULL",
    )
    .bind(secret_hash(token))
    .fetch_optional(db)
    .await
}

/// A node connected. `session` is the id of this connection.
pub async fn node_joined(
    db: &PgPool,
    session: &str,
    node_id: &str,
    models: &[String],
    country: Option<&str>,
) -> sqlx::Result<()> {
    sqlx::query(
        "INSERT INTO node_sessions (id, node_id, models, country)
         VALUES ($1::uuid, $2::uuid, $3, $4)",
    )
    .bind(session)
    .bind(node_id)
    .bind(models)
    .bind(country)
    .execute(db)
    .await?;
    Ok(())
}

/// The node was last heard from `quiet` ago. Returns the models its owner picked for it.
/// None: its token was revoked, so it has to go.
pub async fn node_seen(
    db: &PgPool,
    session: &str,
    quiet: Duration,
) -> sqlx::Result<Option<Vec<String>>> {
    let picked: Option<Option<Vec<String>>> = sqlx::query_scalar(
        "UPDATE node_sessions s SET last_seen = now() - make_interval(secs => $2) FROM node_tokens t
         WHERE s.id = $1::uuid AND t.id = s.node_id
         RETURNING CASE WHEN t.revoked_at IS NULL THEN t.models END",
    )
    .bind(session)
    .bind(quiet.as_secs_f64())
    .fetch_optional(db)
    .await?;
    Ok(picked.flatten())
}

/// What the node said about its models, for its owner's page, and the ones it serves now.
pub async fn node_report(
    db: &PgPool,
    session: &str,
    ready: &[String],
    report: &str,
) -> sqlx::Result<()> {
    sqlx::query("UPDATE node_sessions SET models = $2, report = $3::jsonb WHERE id = $1::uuid")
        .bind(session)
        .bind(ready)
        .bind(report)
        .execute(db)
        .await?;
    Ok(())
}

pub async fn node_left(db: &PgPool, session: &str, quiet: Duration) -> sqlx::Result<()> {
    sqlx::query(
        "UPDATE node_sessions SET ended_at = now() - make_interval(secs => $2) WHERE id = $1::uuid",
    )
    .bind(session)
    .bind(quiet.as_secs_f64())
    .execute(db)
    .await?;
    Ok(())
}

pub async fn balance(db: &PgPool, user: &str) -> sqlx::Result<i64> {
    let b: Option<i64> = sqlx::query_scalar("SELECT balance FROM accounts WHERE user_id = $1")
        .bind(user)
        .fetch_optional(db)
        .await?;
    Ok(b.unwrap_or(0))
}

/// Count a web search, and return which one of the day (UTC) it is for this account.
pub async fn take_search(db: &PgPool, user: &str) -> sqlx::Result<i32> {
    let n: Option<i32> = sqlx::query_scalar(
        "UPDATE accounts SET search_day = d.today,
                searches = CASE WHEN search_day = d.today THEN searches + 1 ELSE 1 END
         FROM (SELECT (now() AT TIME ZONE 'utc')::date AS today) d
         WHERE user_id = $1 RETURNING searches",
    )
    .bind(user)
    .fetch_optional(db)
    .await?;
    Ok(n.unwrap_or(1)) // no account yet: it has no credit for a call either
}

/// Uncount a search that found nothing.
pub async fn return_search(db: &PgPool, user: &str) -> sqlx::Result<()> {
    sqlx::query(
        "UPDATE accounts SET searches = searches - 1
         WHERE user_id = $1 AND searches > 0 AND search_day = (now() AT TIME ZONE 'utc')::date",
    )
    .bind(user)
    .execute(db)
    .await?;
    Ok(())
}

/// Take `amount` from the balance if it is all there, and remember it under `id` until the call is
/// recorded or refunded. A call that isn't over after `secs` never will be. false: not enough credit.
pub async fn hold(db: &PgPool, id: &str, user: &str, amount: u64, secs: u64) -> sqlx::Result<bool> {
    let r = sqlx::query(
        "WITH a AS (UPDATE accounts SET balance = balance - $3
                    WHERE user_id = $2 AND balance >= $3 RETURNING user_id)
         INSERT INTO holds (id, user_id, amount, expires_at)
         SELECT $1::uuid, user_id, $3, now() + $4 * interval '1 second' FROM a",
    )
    .bind(id)
    .bind(user)
    .bind(big(amount))
    .bind(big(secs))
    .execute(db)
    .await?;
    Ok(r.rows_affected() == 1)
}

/// Give a hold back. Does nothing if it is already gone.
pub async fn refund(db: &PgPool, id: &str) -> sqlx::Result<()> {
    sqlx::query(
        "WITH d AS (DELETE FROM holds WHERE id = $1::uuid RETURNING user_id, amount)
         UPDATE accounts a SET balance = balance + d.amount FROM d WHERE a.user_id = d.user_id",
    )
    .bind(id)
    .execute(db)
    .await?;
    Ok(())
}

/// Give back every hold whose call can no longer be running. Returns the number of accounts refunded.
pub async fn refund_expired(db: &PgPool) -> sqlx::Result<u64> {
    // Summed per account: UPDATE ... FROM applies only one matching row to each account.
    let r = sqlx::query(
        "WITH d AS (DELETE FROM holds WHERE expires_at < now()
                    RETURNING user_id, amount),
              s AS (SELECT user_id, sum(amount)::bigint AS amount FROM d GROUP BY user_id)
         UPDATE accounts a SET balance = balance + s.amount FROM s WHERE a.user_id = s.user_id",
    )
    .execute(db)
    .await?;
    Ok(r.rows_affected())
}

pub struct JobRow {
    pub id: String,
    /// (hold id, user) when paid from credit: the hold ends and the user gets `refund` back in the
    /// same transaction.
    pub held: Option<(String, String)>,
    pub refund: u64,
    pub payer: String,
    pub x402_tx: Option<String>,
    pub node_owner: String,
    pub node_id: String,
    pub model: String,
    pub tokens: u64,
    pub charged: u64,
    pub node_share: u64,
    pub receipt: String,
}

/// false: its x402 transaction already paid for another call or a top-up, so nothing is recorded.
pub async fn record_job(db: &PgPool, j: &JobRow) -> sqlx::Result<bool> {
    let mut tx = db.begin().await?;
    if let Some((hold, user)) = &j.held {
        let ended = sqlx::query("DELETE FROM holds WHERE id = $1::uuid")
            .bind(hold)
            .execute(&mut *tx)
            .await?;
        if ended.rows_affected() != 1 {
            return Err(sqlx::Error::RowNotFound); // already refunded by the sweep: charge nothing
        }
        sqlx::query("UPDATE accounts SET balance = balance + $2 WHERE user_id = $1")
            .bind(user)
            .bind(big(j.refund))
            .execute(&mut *tx)
            .await?;
    }
    let new = sqlx::query(
        "INSERT INTO jobs (id, user_id, payer, x402_tx, node_owner, model, tokens, charged, node_share, fee, receipt, node_id)
         SELECT $1::uuid, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::uuid
         WHERE NOT EXISTS (SELECT 1 FROM topups WHERE tx_hash = $4)
         ON CONFLICT (x402_tx) DO NOTHING",
    )
    .bind(&j.id)
    .bind(j.held.as_ref().map(|(_, user)| user))
    .bind(&j.payer)
    .bind(&j.x402_tx)
    .bind(&j.node_owner)
    .bind(&j.model)
    .bind(big(j.tokens))
    .bind(big(j.charged))
    .bind(big(j.node_share))
    .bind(big(j.charged - j.node_share))
    .bind(&j.receipt)
    .bind(&j.node_id)
    .execute(&mut *tx)
    .await?
    .rows_affected()
        == 1;
    if new {
        tx.commit().await?;
    }
    Ok(new)
}

/// Credit a settled top-up once. false: this transaction was already credited, or paid for a call.
pub async fn credit_topup(
    db: &PgPool,
    tx_hash: &str,
    user: &str,
    payer: &str,
    amount: u64,
) -> sqlx::Result<bool> {
    let mut tx = db.begin().await?;
    sqlx::query("INSERT INTO accounts (user_id) VALUES ($1) ON CONFLICT DO NOTHING")
        .bind(user)
        .execute(&mut *tx)
        .await?;
    let new = sqlx::query(
        "INSERT INTO topups (tx_hash, user_id, payer, amount) SELECT $1, $2, $3, $4
         WHERE NOT EXISTS (SELECT 1 FROM jobs WHERE x402_tx = $1)
         ON CONFLICT DO NOTHING",
    )
    .bind(tx_hash)
    .bind(user)
    .bind(payer)
    .bind(big(amount))
    .execute(&mut *tx)
    .await?
    .rows_affected()
        == 1;
    if new {
        sqlx::query("UPDATE accounts SET balance = balance + $2 WHERE user_id = $1")
            .bind(user)
            .bind(big(amount))
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    Ok(new)
}
