#!/usr/bin/env bash
# Download every model in models.json into models/ and check its SHA-256. Skips what is there.
#   ./scripts/fetch-models.sh             models and tokenizers (a node, or everything on one machine)
#   ./scripts/fetch-models.sh tokenizers  only the tokenizers (all a coordinator needs)
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p models

sha() { { sha256sum "$1" 2>/dev/null || shasum -a 256 "$1"; } | cut -d' ' -f1; }
fetch() { # url sha256 file
  if [ -f "$3" ]; then
    [ "$(sha "$3")" = "$2" ] || { echo "$3 does not match models.json; delete it and run again" >&2; return 1; }
    return
  fi
  echo "downloading $3"
  curl -fSL --silent --show-error --retry 3 -C - -o "$3.part" "$1"
  [ "$(sha "$3.part")" = "$2" ] || { rm -f "$3.part"; echo "$3: wrong SHA-256, download removed" >&2; return 1; }
  mv "$3.part" "$3"
}

PIDS=()
while IFS=$'\t' read -r url sum file; do
  fetch "$url" "$sum" "$file" & PIDS+=($!)
done < <(python3 -c '
import json, sys
for m in json.load(open("models.json")):
    print(m["tokenizer"]["url"], m["tokenizer"]["sha256"], "models/%s.tokenizer.json" % m["id"], sep="\t")
    if sys.argv[1:] != ["tokenizers"]:
        print(m["gguf"]["url"], m["gguf"]["sha256"], "models/%s.gguf" % m["id"], sep="\t")
' "$@")
bad=0; for p in "${PIDS[@]}"; do wait "$p" || bad=1; done
exit $bad
