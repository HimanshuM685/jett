//! Pays the people who run Jett nodes. The coordinator's account (admin) posts one batch of
//! earnings per epoch, funded in the same call; only the node's own address can claim its balance.
#![no_std]
use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, token::TokenClient,
    Address, BytesN, Env, Vec,
};

/// Ledgers close about every 5 seconds.
const DAY: u32 = 17_280;
const EXTEND_BELOW: u32 = 30 * DAY;
const EXTEND_TO: u32 = 90 * DAY;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    /// The epoch must be the last one plus 1.
    WrongEpoch = 1,
    /// Every payout must be above zero.
    BadAmount = 2,
    Overflow = 3,
}

#[contracttype]
enum Key {
    Admin,
    Token,
    Epoch,
    Balance(Address),
    Root(u64),
}

/// Publishes the ed25519 key that signs receipts.
#[contractevent]
pub struct Init {
    #[topic]
    pub admin: Address,
    pub token: Address,
    pub receipt_pubkey: BytesN<32>,
}

#[contractevent]
pub struct EpochPosted {
    #[topic]
    pub epoch: u64,
    pub root: BytesN<32>,
    pub total: i128,
}

#[contractevent]
pub struct Claimed {
    #[topic]
    pub node: Address,
    pub amount: i128,
}

#[contract]
pub struct JettSettle;

#[contractimpl]
impl JettSettle {
    pub fn __constructor(env: Env, admin: Address, token: Address, receipt_pubkey: BytesN<32>) {
        let s = env.storage().instance();
        s.set(&Key::Admin, &admin);
        s.set(&Key::Token, &token);
        s.set(&Key::Epoch, &0u64);
        Init {
            admin,
            token,
            receipt_pubkey,
        }
        .publish(&env);
    }

    /// Credit `payouts` and pull their exact total from the admin account. `root` is the Merkle
    /// root of the receipts this epoch pays for.
    pub fn post_epoch(
        env: Env,
        epoch: u64,
        payouts: Vec<(Address, i128)>,
        root: BytesN<32>,
    ) -> Result<(), Error> {
        let admin: Address = env.storage().instance().get(&Key::Admin).unwrap();
        admin.require_auth();
        if Some(epoch) != Self::epoch(env.clone()).checked_add(1) {
            return Err(Error::WrongEpoch);
        }
        let mut total = 0i128;
        for (node, amount) in payouts.iter() {
            if amount <= 0 {
                return Err(Error::BadAmount);
            }
            total = total.checked_add(amount).ok_or(Error::Overflow)?;
            let balance = Self::balance(env.clone(), node.clone());
            let balance = balance.checked_add(amount).ok_or(Error::Overflow)?;
            put(&env, &Key::Balance(node), &balance);
        }
        put(&env, &Key::Root(epoch), &root);
        env.storage().instance().set(&Key::Epoch, &epoch);
        env.storage().instance().extend_ttl(EXTEND_BELOW, EXTEND_TO);
        // Fails, undoing everything above, if the admin cannot cover the total.
        token(&env).transfer(&admin, env.current_contract_address(), &total);
        EpochPosted { epoch, root, total }.publish(&env);
        Ok(())
    }

    /// Pay `node` everything it is owed. Returns the amount, 0 if there was nothing to claim.
    pub fn claim(env: Env, node: Address) -> i128 {
        node.require_auth();
        let amount = Self::balance(env.clone(), node.clone());
        if amount > 0 {
            env.storage()
                .persistent()
                .remove(&Key::Balance(node.clone()));
            env.storage().instance().extend_ttl(EXTEND_BELOW, EXTEND_TO);
            token(&env).transfer(&env.current_contract_address(), &node, &amount);
            Claimed { node, amount }.publish(&env);
        }
        amount
    }

    pub fn balance(env: Env, node: Address) -> i128 {
        let key = Key::Balance(node);
        env.storage().persistent().get(&key).unwrap_or(0)
    }

    /// The last posted epoch, 0 before the first.
    pub fn epoch(env: Env) -> u64 {
        env.storage().instance().get(&Key::Epoch).unwrap()
    }

    pub fn root(env: Env, epoch: u64) -> Option<BytesN<32>> {
        env.storage().persistent().get(&Key::Root(epoch))
    }
}

fn token(env: &Env) -> TokenClient<'_> {
    TokenClient::new(env, &env.storage().instance().get(&Key::Token).unwrap())
}

fn put<V: soroban_sdk::IntoVal<Env, soroban_sdk::Val>>(env: &Env, key: &Key, value: &V) {
    let s = env.storage().persistent();
    s.set(key, value);
    s.extend_ttl(key, EXTEND_BELOW, EXTEND_TO);
}

#[cfg(test)]
mod test;
