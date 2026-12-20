//! Wire messages between coordinator and node (JSON over WebSocket).
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Largest result message a node may send. The coordinator drops a connection that exceeds it.
pub const MAX_RESULT_BYTES: usize = 4 << 20;

/// Node -> coordinator, first message after connecting.
#[derive(Serialize, Deserialize, Debug)]
pub struct Hello {
    /// Ids of every model this node can serve.
    pub models: Vec<String>,
    /// Max concurrent jobs the node accepts, over all its models.
    pub capacity: usize,
    /// Stellar address (G... or C...) that this node's earnings go to.
    #[serde(default)]
    pub payout: String,
}

#[derive(Serialize, Deserialize, Debug)]
pub struct Job {
    pub id: String,
    pub body: Value,
    /// How long the coordinator waits for the result. Missing from older coordinators.
    #[serde(default)]
    pub timeout_secs: Option<u64>,
}

/// Coordinator -> node.
#[derive(Serialize, Deserialize, Debug)]
#[serde(tag = "t", rename_all = "lowercase")]
pub enum ToNode {
    Job(Job),
    Cancel { id: String },
}

/// Node -> coordinator: result of a job.
#[derive(Serialize, Deserialize, Debug)]
pub struct JobResult {
    pub id: String,
    pub ok: bool,
    pub body: Value,
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn roundtrip() {
        let m = ToNode::Job(Job {
            id: "a".into(),
            body: serde_json::json!({"x":1}),
            timeout_secs: Some(5),
        });
        let s = serde_json::to_string(&m).unwrap();
        assert!(
            matches!(serde_json::from_str::<ToNode>(&s).unwrap(), ToNode::Job(j) if j.id == "a")
        );
        let c = serde_json::to_string(&ToNode::Cancel { id: "b".into() }).unwrap();
        assert!(
            matches!(serde_json::from_str::<ToNode>(&c).unwrap(), ToNode::Cancel { id } if id == "b")
        );
    }
}
