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
    /// Ids of every model this node can serve. Empty when `reports` is set.
    pub models: Vec<String>,
    /// Max concurrent jobs the node accepts, over all its models.
    /// Earnings go to the account that owns the node token, not to anything named here.
    pub capacity: usize,
    /// The node runs the models its owner picked on the Jett site: it is sent `ToNode::Models` and
    /// answers with a `Report`. Missing from older nodes, which serve a fixed list.
    #[serde(default)]
    pub reports: bool,
}

/// A model the node should run, and where to get it.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
pub struct ModelFile {
    pub id: String,
    pub url: String,
    pub sha256: String,
    /// Bytes to download.
    pub size: u64,
    /// Most tokens a call can have, prompt and answer together.
    pub context: u64,
    /// Bytes of memory it takes at that context, for one call at a time.
    pub memory: u64,
}

/// Node -> coordinator, when anything in it changes: the models it was told to run.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Default)]
pub struct Report {
    pub report: Vec<ModelState>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
pub struct ModelState {
    pub id: String,
    pub state: State,
    /// How much of the file is there, 0 to 100, while downloading.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub percent: Option<u8>,
    /// The longest call this node can take for the model, once it is ready.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context: Option<u64>,
    /// What went wrong, in words for the node's owner.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum State {
    /// In line behind another download.
    Waiting,
    Downloading,
    /// Checking the file and loading it.
    Starting,
    Ready,
    Failed,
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
    Cancel {
        id: String,
    },
    /// Every model the node should run from now on.
    Models {
        models: Vec<ModelFile>,
    },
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
        same::<Hello>(json!({"models": [], "capacity": 2, "reports": true}));
        same::<ToNode>(json!({"t": "job", "id": "a", "body": {"x": 1}, "timeout_secs": 5}));
        same::<ToNode>(json!({"t": "cancel", "id": "b"}));
        same::<JobResult>(json!({"id": "a", "ok": true, "body": {"x": 1}}));
        same::<ToNode>(
            json!({"t": "models", "models": [{"id": "m", "url": "https://h/f",
            "sha256": "00", "size": 1, "context": 2, "memory": 3}]}),
        );
        same::<Report>(json!({"report": [
            {"id": "a", "state": "waiting"},
            {"id": "b", "state": "downloading", "percent": 5},
            {"id": "c", "state": "starting"},
            {"id": "d", "state": "ready", "context": 9},
            {"id": "e", "state": "failed", "error": "why"}]}));
        // older nodes don't report
        let old = json!({"models": ["m"], "capacity": 2});
        assert!(!serde_json::from_value::<Hello>(old).unwrap().reports);
        // older coordinators send no timeout
        let old = json!({"t": "job", "id": "a", "body": {}});
        let old = serde_json::from_value::<ToNode>(old).unwrap();
        assert!(matches!(old, ToNode::Job(j) if j.timeout_secs.is_none()));
        assert_eq!(MAX_RESULT_BYTES, 4 * 1024 * 1024);
    }
}
