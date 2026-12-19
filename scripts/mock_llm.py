#!/usr/bin/env python3
"""Tiny OpenAI-compatible mock so the demo needs no GPU. Replace with llama-server for real answers."""
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class H(BaseHTTPRequestHandler):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["content-length"])))
        prompt = body["messages"][-1]["content"] if body.get("messages") else ""
        answer = f"[mock model] You said: {prompt}"
        out = json.dumps({
            "choices": [{"index": 0, "message": {"role": "assistant", "content": answer}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": len(prompt) // 3 + 1, "completion_tokens": len(answer) // 3 + 1,
                      "total_tokens": (len(prompt) + len(answer)) // 3 + 2},
        }).encode()
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.end_headers()
        self.wfile.write(out)

    def log_message(self, *a):
        pass


if __name__ == "__main__":
    ThreadingHTTPServer(("127.0.0.1", 8080), H).serve_forever()
