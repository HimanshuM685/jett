# API reference

Base URL: your coordinator, e.g. `https://jett.example.com`.

## `POST /v1/chat/completions`

OpenAI-compatible chat completion.

Headers: `Authorization: Bearer <api key>`, `Content-Type: application/json`.

Body: any OpenAI chat body. Jett changes these fields before forwarding:

| Field | Behaviour |
|---|---|
| `stream` | Forced to `false`. Streaming is not supported yet. |
| `max_tokens` | Defaults to 1024, capped at 4096. |
| `max_completion_tokens` | Removed. Use `max_tokens`. |
| `model` | If set, only nodes started with a matching `JETT_MODEL` are used. |

Success (200): the node's completion JSON plus:

```json
"jett_receipt": {"msg": "jett-receipt-v1|job|node|tokens|ts", "sig": "...", "pubkey": "..."}
```

Charge = `usage.total_tokens`, never more than the reserved amount (`prompt estimate + max_tokens`).

Errors (JSON `{"error": "..."}`):

| Status | Meaning |
|---|---|
| 400 | Body is not a JSON object. |
| 401 | Missing, empty or unknown API key. |
| 402 | Balance is below the amount that must be reserved. Lower `max_tokens` or top up. |
| 502 | Node failed, returned invalid `usage`, or all retry attempts failed. No charge. |
| 503 | No node serves this model, or all matching nodes are busy. |
| 504 | No result within 120 seconds. No charge. |

Example:

```bash
curl -s https://jett.example.com/v1/chat/completions \
  -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"model":"my-model","max_tokens":200,"messages":[{"role":"user","content":"hi"}]}'
```

## `GET /pubkey`

Returns the receipt-signing public key as 64 hex characters (plain text).

## Verifying a receipt

Take `jett_receipt.msg`, `sig` and the key from `GET /pubkey` (do not trust the `pubkey` inside the response on its own).

```python
# pip install pynacl
import nacl.signing, requests
pub = requests.get("https://jett.example.com/pubkey").text.strip()
r = resp["jett_receipt"]
nacl.signing.VerifyKey(bytes.fromhex(pub)).verify(r["msg"].encode(), bytes.fromhex(r["sig"]))  # raises if invalid
job, node, tokens, ts = r["msg"].split("|")[1:]
```

## `WS /node`: node protocol

For people writing their own node. `jett-node` implements this.

1. Connect with header `Authorization: Bearer <JETT_NODE_TOKEN>`. Wrong or missing token: HTTP 401.
2. Within 10 seconds send one text frame: `{"model":"my-model","capacity":2}` (`capacity` 1 to 64). Otherwise the coordinator closes the socket.
3. Receive text frames from the coordinator:
   - `{"t":"job","id":"<uuid>","body":{...}}`: run the OpenAI chat body against your local model.
   - `{"t":"cancel","id":"<uuid>"}`: stop that job; no reply needed.
4. Answer each job with `{"id":"<uuid>","ok":true,"body":{...}}`. The body must be a JSON object containing `usage.total_tokens` (non-negative integer). On failure send `ok:false` and a body such as `{"error":"..."}`.
5. Ping, pong and binary frames are ignored. Reconnect after a drop; the coordinator treats each connection as a new node.

Do not exceed `capacity` concurrent jobs; the coordinator will not send more.
