#!/usr/bin/env bash
# Serve every model in models/ from one llama-server (OpenAI-compatible). Models load on first use.
# Run scripts/fetch-models.sh first. Then point a node at it: JETT_LOCAL=http://127.0.0.1:8080
set -euo pipefail
cd "$(dirname "$0")/.."
command -v llama-server >/dev/null \
  || { echo "llama-server not found: https://github.com/ggml-org/llama.cpp (macOS: brew install llama.cpp)" >&2; exit 1; }
ls models/*.gguf >/dev/null 2>&1 || { echo "no models: run scripts/fetch-models.sh" >&2; exit 1; }

slots="${JETT_CAPACITY:-1}"
context="$(grep -oE '"context": *[0-9]+' models.json | grep -oE '[0-9]+' | sort -n | tail -1)"
# The slots share the context, so each request gets the full size, plus room for the chat template.
exec llama-server --models-dir models --models-max 0 --no-ui \
  --host "${LLAMA_HOST:-127.0.0.1}" --port "${LLAMA_PORT:-8080}" \
  --parallel "$slots" --ctx-size $(((context + 64) * slots))
