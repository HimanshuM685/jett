#!/usr/bin/env bash
# Download the tokenizer of every model in models.json into models/ and check its SHA-256.
# Skips what is there. The coordinator counts tokens with them; the models themselves live on nodes.
# The Dockerfile runs this. Run it yourself only to start the coordinator with Cargo.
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
done < <(jq -r '.[] | [.tokenizer.url, .tokenizer.sha256, "models/\(.id).tokenizer.json"] | @tsv' models.json)
bad=0; for p in "${PIDS[@]}"; do wait "$p" || bad=1; done
exit $bad
