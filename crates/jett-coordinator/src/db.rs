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

/// (owner's user id, owner's payout address) for an active node token.
pub async fn node_owner(
    db: &PgPool,
    token: &str,
) -> sqlx::Result<Option<(String, Option<String>)>> {
    sqlx::query_as(
        "SELECT a.user_id, a.payout_address FROM node_tokens n JOIN accounts a USING (user_id)
         WHERE n.hash = $1 AND n.revoked_at IS NULL",
    )
    .bind(secret_hash(token))
    .fetch_optional(db)
    .await
}

pub async fn balance(db: &PgPool, user: &str) -> sqlx::Result<i64> {
    let b: Option<i64> = sqlx::query_scalar("SELECT balance FROM accounts WHERE user_id = $1")
        .bind(user)
        .fetch_optional(db)
        .await?;
    Ok(b.unwrap_or(0))
}

/// Take `amount` from the balance if it is all there. false: not enough credit.
pub async fn hold(db: &PgPool, user: &str, amount: u64) -> sqlx::Result<bool> {
    let r = sqlx::query(
        "UPDATE accounts SET balance = balance - $2 WHERE user_id = $1 AND balance >= $2",
    )
    .bind(user)
    .bind(big(amount))
    .execute(db)
    .await?;
    Ok(r.rows_affected() == 1)
}

pub async fn refund(db: &PgPool, user: &str, amount: u64) -> sqlx::Result<()> {
    sqlx::query("UPDATE accounts SET balance = balance + $2 WHERE user_id = $1")
        .bind(user)
        .bind(big(amount))
        .execute(db)
        .await?;
    Ok(())
}

pub struct JobRow<'a> {
    pub id: &'a str,
    /// Set when paid from credit; that user gets `refund` back in the same transaction.
    pub user: Option<&'a str>,
    pub refund: u64,
    pub payer: &'a str,
    pub x402_tx: Option<&'a str>,
    pub node_owner: &'a str,
    pub model: &'a str,
    pub tokens: u64,
    pub charged: u64,
    pub node_share: u64,
    pub receipt: &'a str,
}

pub async fn record_job(db: &PgPool, j: &JobRow<'_>) -> sqlx::Result<()> {
    let mut tx = db.begin().await?;
    if let (Some(user), 1..) = (j.user, j.refund) {
        sqlx::query("UPDATE accounts SET balance = balance + $2 WHERE user_id = $1")
            .bind(user)
            .bind(big(j.refund))
            .execute(&mut *tx)
            .await?;
    }
    sqlx::query(
        "INSERT INTO jobs (id, user_id, payer, x402_tx, node_owner, model, tokens, charged, node_share, fee, receipt)
         VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)",
    )
    .bind(j.id)
    .bind(j.user)
    .bind(j.payer)
    .bind(j.x402_tx)
    .bind(j.node_owner)
    .bind(j.model)
    .bind(big(j.tokens))
    .bind(big(j.charged))
    .bind(big(j.node_share))
    .bind(big(j.charged - j.node_share))
    .bind(j.receipt)
    .execute(&mut *tx)
    .await?;
    tx.commit().await
}

/// Credit a settled top-up once. false: this transaction was already credited.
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
        "INSERT INTO topups (tx_hash, user_id, payer, amount) VALUES ($1, $2, $3, $4)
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
