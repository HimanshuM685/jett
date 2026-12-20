use super::*;
use soroban_sdk::{
    testutils::{Address as _, Events as _, MockAuth, MockAuthInvoke},
    token::StellarAssetClient,
    vec, IntoVal,
};

struct T {
    env: Env,
    admin: Address,
    id: Address,
    c: JettSettleClient<'static>,
    usdc: TokenClient<'static>,
}

/// A contract whose admin holds 1000 USDC units. No auth is mocked yet.
fn setup() -> T {
    let env = Env::default();
    let admin = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(Address::generate(&env));
    env.mock_all_auths();
    StellarAssetClient::new(&env, &sac.address()).mint(&admin, &1000);
    let pubkey = BytesN::from_array(&env, &[9; 32]);
    let id = env.register(JettSettle, (&admin, &sac.address(), &pubkey));
    assert!(
        !env.events().all().events().is_empty(),
        "init event missing"
    );
    env.set_auths(&[]);
    T {
        c: JettSettleClient::new(&env, &id),
        usdc: TokenClient::new(&env, &sac.address()),
        env,
        admin,
        id,
    }
}

fn root(t: &T, b: u8) -> BytesN<32> {
    BytesN::from_array(&t.env, &[b; 32])
}

#[test]
fn post_then_claim_moves_the_exact_amount_once() {
    let t = setup();
    t.env.mock_all_auths();
    let (a, b) = (Address::generate(&t.env), Address::generate(&t.env));
    // the same address twice adds up
    let p = vec![&t.env, (a.clone(), 300), (b.clone(), 50), (a.clone(), 7)];
    t.c.post_epoch(&1, &p, &root(&t, 1));
    assert_eq!((t.c.balance(&a), t.c.balance(&b)), (307, 50));
    assert_eq!(
        (t.usdc.balance(&t.admin), t.usdc.balance(&t.id)),
        (643, 357)
    );
    assert_eq!((t.c.epoch(), t.c.root(&1)), (1, Some(root(&t, 1))));
    assert_eq!(t.c.root(&2), None);

    assert_eq!(t.c.claim(&a), 307);
    assert_eq!((t.usdc.balance(&a), t.usdc.balance(&t.id)), (307, 50));
    assert_eq!(t.c.claim(&a), 0);
    assert_eq!((t.usdc.balance(&a), t.usdc.balance(&t.id)), (307, 50));

    // a balance left over from one epoch carries into the next
    t.c.post_epoch(&2, &vec![&t.env, (b.clone(), 5)], &root(&t, 2));
    assert_eq!(t.c.claim(&b), 55);
}

#[test]
fn only_the_admin_can_post() {
    let t = setup();
    let mallory = Address::generate(&t.env);
    let p = vec![&t.env, (mallory.clone(), 10i128)];
    assert!(t.c.try_post_epoch(&1, &p, &root(&t, 1)).is_err());
    let r =
        t.c.mock_auths(&[MockAuth {
            address: &mallory,
            invoke: &MockAuthInvoke {
                contract: &t.id,
                fn_name: "post_epoch",
                args: (1u64, p.clone(), root(&t, 1)).into_val(&t.env),
                sub_invokes: &[],
            },
        }])
        .try_post_epoch(&1, &p, &root(&t, 1));
    assert!(r.is_err());
    assert_eq!(t.c.epoch(), 0);
}

#[test]
fn only_the_node_can_claim() {
    let t = setup();
    t.env.mock_all_auths();
    let a = Address::generate(&t.env);
    t.c.post_epoch(&1, &vec![&t.env, (a.clone(), 10)], &root(&t, 1));
    t.env.set_auths(&[]);
    assert!(t.c.try_claim(&a).is_err());
    assert_eq!((t.c.balance(&a), t.usdc.balance(&a)), (10, 0));
}

#[test]
fn replayed_or_skipped_epoch_fails() {
    let t = setup();
    t.env.mock_all_auths();
    let a = Address::generate(&t.env);
    let p = vec![&t.env, (a.clone(), 10)];
    for bad in [0, 2] {
        let r = t.c.try_post_epoch(&bad, &p, &root(&t, 1));
        assert_eq!(r, Err(Ok(Error::WrongEpoch)));
    }
    t.c.post_epoch(&1, &p, &root(&t, 1));
    let r = t.c.try_post_epoch(&1, &p, &root(&t, 1));
    assert_eq!(r, Err(Ok(Error::WrongEpoch)));
    assert_eq!(t.c.balance(&a), 10);
}

#[test]
fn over_allocation_changes_nothing() {
    let t = setup();
    t.env.mock_all_auths();
    let a = Address::generate(&t.env);
    let p = vec![&t.env, (a.clone(), 600), (a.clone(), 401)]; // the admin holds 1000
    assert!(t.c.try_post_epoch(&1, &p, &root(&t, 1)).is_err());
    assert_eq!((t.c.epoch(), t.c.balance(&a), t.c.root(&1)), (0, 0, None));
    assert_eq!(t.usdc.balance(&t.admin), 1000);
}

#[test]
fn non_positive_amounts_and_overflow_fail() {
    let t = setup();
    t.env.mock_all_auths();
    let a = Address::generate(&t.env);
    for bad in [0, -1] {
        let p = vec![&t.env, (a.clone(), 10), (a.clone(), bad)];
        let r = t.c.try_post_epoch(&1, &p, &root(&t, 1));
        assert_eq!(r, Err(Ok(Error::BadAmount)));
    }
    let p = vec![&t.env, (a.clone(), i128::MAX), (a.clone(), 1)];
    let r = t.c.try_post_epoch(&1, &p, &root(&t, 1));
    assert_eq!(r, Err(Ok(Error::Overflow)));
    assert_eq!(t.c.balance(&a), 0);
}
