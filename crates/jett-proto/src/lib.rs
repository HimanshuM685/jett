//! Wire messages between coordinator and node (JSON over WebSocket).
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Coordinator -> node: run this OpenAI chat request.
#[derive(Serialize, Deserialize, Debug)]
pub struct Job {
    pub id: String,
    pub body: Value,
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
        let j = Job { id: "a".into(), body: serde_json::json!({"x":1}) };
        let s = serde_json::to_string(&j).unwrap();
        assert_eq!(serde_json::from_str::<Job>(&s).unwrap().id, "a");
    }
}
