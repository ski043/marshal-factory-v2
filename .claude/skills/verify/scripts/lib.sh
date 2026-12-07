# Sourced by the verify scripts. Resolves the repo root and the run directory.
REPO_ROOT=$(cd "$(dirname "$0")/../../../.." && pwd)
VERIFY_ROOT="$REPO_ROOT/.verify"
RUN_DIR=${VERIFY_RUN_DIR:-$VERIFY_ROOT/current}

die() {
  echo "verify: $*" >&2
  exit 1
}

require_run() {
  [ -f "$RUN_DIR/env" ] || die "no run at $RUN_DIR. Start one with up.sh."
  RUN_DIR=$(cd "$RUN_DIR" && pwd -P)
  set -a
  # shellcheck disable=SC1091
  . "$RUN_DIR/env"
  set +a
}

# Runs a command with only the run's env file, so neither the caller's shell nor a .env file leaks into the local factory.
clean() {
  env -i HOME="$HOME" PATH="$PATH" TMPDIR="${TMPDIR:-/tmp}" USER="${USER:-}" sh -c 'set -a; . "$0"; set +a; exec "$@"' "$RUN_DIR/env" "$@"
}

alive() {
  [ -f "$1" ] && kill -0 "$(cat "$1")" 2>/dev/null
}

psql_run() {
  docker exec -i "$VERIFY_PG_CONTAINER" psql -U postgres -v ON_ERROR_STOP=1 -X "$@"
}
