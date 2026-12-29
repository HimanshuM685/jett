//! Wire messages between coordinator and node (JSON over WebSocket).
//! The node has its own copy, `src/proto.rs` in the jett-node repository.
//! Change both together; the `wire_format` test is the same in both and pins the JSON.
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
    /// Earnings go to the account that owns the node token, not to anything named here.
    pub capacity: usize,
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
    use serde_json::json;
    #[test]
    fn wire_format() {
        fn same<T: Serialize + serde::de::DeserializeOwned>(wire: Value) {
            let parsed: T = serde_json::from_value(wire.clone()).unwrap();
            assert_eq!(serde_json::to_value(parsed).unwrap(), wire);
        }
        same::<Hello>(json!({"models": ["m"], "capacity": 2}));
        same::<ToNode>(json!({"t": "job", "id": "a", "body": {"x": 1}, "timeout_secs": 5}));
        same::<ToNode>(json!({"t": "cancel", "id": "b"}));
        same::<JobResult>(json!({"id": "a", "ok": true, "body": {"x": 1}}));
        // older coordinators send no timeout
        let old = json!({"t": "job", "id": "a", "body": {}});
        let old = serde_json::from_value::<ToNode>(old).unwrap();
        assert!(matches!(old, ToNode::Job(j) if j.timeout_secs.is_none()));
        assert_eq!(MAX_RESULT_BYTES, 4 * 1024 * 1024);
    }
}
