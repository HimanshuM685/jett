//! What nodes have earned but not been paid on-chain yet, and the receipts behind it.
//! A batch is frozen, posted to the `jett-settle` contract by `scripts/settle.sh`, then marked
//! posted. Freezing first means an interrupted run posts the same batch (same root) again, which
//! the script can detect, so nobody is paid twice.
//! ponytail: one JSON file rewritten per paid call; use SQLite if history makes that slow.
use crate::hex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, fs, io::Write, path::PathBuf};

type Hash = [u8; 32];

/// Leaves and inner nodes are tagged so one can never pass for the other.
pub fn leaf(msg: &str) -> Hash {
    Sha256::new()
        .chain_update([0])
        .chain_update(msg)
        .finalize()
        .into()
}

/// Children are sorted, so a proof needs no left/right flags.
fn parent(a: &Hash, b: &Hash) -> Hash {
    let mut h = Sha256::new().chain_update([1]);
    h.update(a.min(b));
    h.update(a.max(b));
    h.finalize().into()
}

fn level_up(level: &[Hash]) -> Vec<Hash> {
    level
        .chunks(2)
        .map(|c| {
            if c.len() == 2 {
                parent(&c[0], &c[1])
            } else {
                c[0]
            }
        })
        .collect()
}

pub fn root(leaves: &[Hash]) -> Hash {
    let mut level = leaves.to_vec();
    while level.len() > 1 {
        level = level_up(&level);
    }
    level.first().copied().unwrap_or_default()
}

/// Siblings from leaf `i` up to the root. A node without a sibling moves up unchanged.
pub fn proof(leaves: &[Hash], mut i: usize) -> Vec<Hash> {
    let (mut level, mut out) = (leaves.to_vec(), vec![]);
    while level.len() > 1 {
        out.extend(level.get(i ^ 1));
        level = level_up(&level);
        i /= 2;
    }
    out
}

#[derive(Serialize, Deserialize, Default, Clone)]
pub struct Batch {
    /// Payout address -> asset base units.
    pub payouts: BTreeMap<String, u64>,
    /// (job id, receipt leaf)
    receipts: Vec<(String, Hash)>,
}

impl Batch {
    fn leaves(&self) -> Vec<Hash> {
        self.receipts.iter().map(|(_, l)| *l).collect()
    }
    pub fn root(&self) -> String {
        hex(&root(&self.leaves()))
    }
    pub fn receipt_count(&self) -> usize {
        self.receipts.len()
    }
}

#[derive(Serialize, Deserialize, Default)]
struct State {
    /// Collecting.
    open: Batch,
    /// Handed out for posting; unchanged until marked posted.
    frozen: Option<Batch>,
    posted: Vec<(u64, Batch)>,
}

#[derive(Default)]
pub struct Ledger {
    path: Option<PathBuf>,
    state: State,
}

pub enum Inclusion {
    Posted {
        epoch: u64,
        root: String,
        proof: Vec<String>,
    },
    NotPosted,
    UnknownJob,
}

impl Ledger {
    /// Fails on an unreadable or unwritable file rather than forgetting what nodes are owed.
    pub fn open(path: Option<PathBuf>) -> Result<Ledger, String> {
        let state = match &path {
            Some(p) if p.exists() => {
                let raw = fs::read(p).map_err(|e| format!("{}: {e}", p.display()))?;
                serde_json::from_slice(&raw).map_err(|e| format!("{}: {e}", p.display()))?
            }
            _ => State::default(),
        };
        let l = Ledger { path, state };
        l.save()?;
        Ok(l)
    }

    fn save(&self) -> Result<(), String> {
        let Some(p) = &self.path else { return Ok(()) };
        let tmp = p.with_extension("tmp");
        let write = || {
            let mut f = fs::File::create(&tmp)?;
            f.write_all(&serde_json::to_vec(&self.state)?)?;
            f.sync_all()?;
            fs::rename(&tmp, p)
        };
        write().map_err(|e: std::io::Error| format!("cannot save {}: {e}", p.display()))
    }

    /// Record one paid call. The credit stays in memory even if saving fails.
    pub fn credit(
        &mut self,
        payout: &str,
        amount: u64,
        job: &str,
        msg: &str,
    ) -> Result<(), String> {
        if amount > 0 {
            let owed = self.state.open.payouts.entry(payout.into()).or_default();
            *owed = owed.saturating_add(amount);
        }
        self.state.open.receipts.push((job.into(), leaf(msg)));
        self.save()
    }

    /// The batch to post next: the one already frozen, else everything collected so far.
    pub fn freeze(&mut self) -> Result<Option<Batch>, String> {
        if self.state.frozen.is_none() && !self.state.open.receipts.is_empty() {
            self.state.frozen = Some(std::mem::take(&mut self.state.open));
        }
        self.save()?;
        Ok(self.state.frozen.clone())
    }

    /// Ok(false) if `root` is not the frozen batch. Marking the same batch twice is fine.
    pub fn mark_posted(&mut self, epoch: u64, root: &str) -> Result<bool, String> {
        match self.state.frozen.take() {
            Some(b) if b.root() == root => self.state.posted.push((epoch, b)),
            other => {
                self.state.frozen = other;
                let last = self.state.posted.last();
                return Ok(last.is_some_and(|(e, b)| *e == epoch && b.root() == root));
            }
        }
        self.save()?;
        Ok(true)
    }

    pub fn inclusion(&self, job: &str) -> Inclusion {
        let find = |b: &Batch| b.receipts.iter().position(|(j, _)| j == job);
        for (epoch, b) in &self.state.posted {
            if let Some(i) = find(b) {
                return Inclusion::Posted {
                    epoch: *epoch,
                    root: b.root(),
                    proof: proof(&b.leaves(), i).iter().map(|h| hex(h)).collect(),
                };
            }
        }
        let waiting = [Some(&self.state.open), self.state.frozen.as_ref()];
        if waiting.into_iter().flatten().any(|b| find(b).is_some()) {
            Inclusion::NotPosted
        } else {
            Inclusion::UnknownJob
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn proofs_verify_and_tampered_receipts_do_not() {
        for n in [1usize, 2, 3, 5] {
            let leaves: Vec<Hash> = (0..n).map(|i| leaf(&format!("r{i}"))).collect();
            let want = root(&leaves);
            for (i, l) in leaves.iter().enumerate() {
                let climb = |l: Hash| proof(&leaves, i).iter().fold(l, |a, b| parent(&a, b));
                assert_eq!(climb(*l), want, "leaf {i} of {n}");
                assert_ne!(climb(leaf("forged")), want);
            }
        }
    }

    #[test]
    fn survives_restart_and_an_interrupted_settle_repeats_the_same_batch() {
        let dir = std::env::temp_dir().join(format!("jett-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        let open = || Ledger::open(Some(dir.join("s.json")));
        let mut l = open().unwrap();
        assert!(l.freeze().unwrap().is_none());
        l.credit("GA", 80, "j1", "m1").unwrap();
        l.credit("GA", 20, "j2", "m2").unwrap();
        let first = l.freeze().unwrap().unwrap();
        assert_eq!(first.payouts["GA"], 100);

        // restart before the batch was marked: new earnings must not leak into it
        let mut l = open().unwrap();
        l.credit("GB", 5, "j3", "m3").unwrap();
        let again = l.freeze().unwrap().unwrap();
        assert_eq!(
            (again.root(), &again.payouts),
            (first.root(), &first.payouts)
        );
        assert!(matches!(l.inclusion("j1"), Inclusion::NotPosted));
        assert!(!l.mark_posted(1, "other").unwrap());
        assert!(l.mark_posted(1, &first.root()).unwrap());
        assert!(l.mark_posted(1, &first.root()).unwrap(), "idempotent");

        let mut l = open().unwrap();
        assert!(matches!(
            l.inclusion("j2"),
            Inclusion::Posted { epoch: 1, .. }
        ));
        assert!(matches!(l.inclusion("nope"), Inclusion::UnknownJob));
        let second = l.freeze().unwrap().unwrap();
        assert_eq!(second.payouts, BTreeMap::from([("GB".to_string(), 5)]));

        fs::write(dir.join("s.json"), "garbage").unwrap();
        assert!(open().is_err(), "a corrupt ledger must not start empty");
        fs::remove_dir_all(&dir).unwrap();
    }
}
