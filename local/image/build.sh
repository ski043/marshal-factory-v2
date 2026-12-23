#!/bin/sh
# Builds localhost/factory-sandbox-base:local from the host's opencode and bun
# binaries (the same binaries this machine runs), for the Podman sandbox API.
set -eu

HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)

OPENCODE_BIN=${OPENCODE_BIN:-}
if [ -z "$OPENCODE_BIN" ]; then
  if [ -x /usr/lib/opencode/opencode ]; then
    OPENCODE_BIN=/usr/lib/opencode/opencode
  elif command -v opencode >/dev/null 2>&1; then
    OPENCODE_BIN=$(command -v opencode)
  else
    echo "build.sh: opencode not found; set OPENCODE_BIN to the opencode binary" >&2
    exit 1
  fi
fi

BUN_BIN=${BUN_BIN:-}
if [ -z "$BUN_BIN" ]; then
  # Real binaries first: a mise shim is a small launcher that dies outside its install.
  for candidate in "$HOME/.local/share/mise/installs/bun/1.4.5/bin/bun" "$HOME/.bun/bin/bun" "$(command -v bun 2>/dev/null || true)"; do
    if [ -n "$candidate" ] && [ -x "$candidate" ] && [ "$(wc -c < "$candidate")" -gt 1000000 ]; then
      BUN_BIN=$candidate
      break
    fi
  done
fi
if [ -z "$BUN_BIN" ]; then
  echo "build.sh: bun not found; install bun 1.4.5 (mise install bun@1.4.5) or set BUN_BIN" >&2
  exit 1
fi

CTX=$(mktemp -d "${TMPDIR:-/tmp}/factory-image-XXXXXX")
trap 'rm -rf "$CTX"' EXIT INT HUP TERM
cp "$HERE/Containerfile" "$CTX/Containerfile"
cp "$OPENCODE_BIN" "$CTX/opencode"
cp "$BUN_BIN" "$CTX/bun"

podman build -t factory-sandbox-base:local "$CTX"
echo "built localhost/factory-sandbox-base:local from $OPENCODE_BIN and $BUN_BIN"
