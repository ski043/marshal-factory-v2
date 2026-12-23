#!/bin/sh
# Starts the real Software Factory on this machine: Postgres + job sandboxes in
# Podman, the production workflow tasks via `render workflows dev`, and the
# dashboard. See local/README.md. State and logs live in local/.state/.
set -eu

HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
ROOT=$(CDPATH= cd -- "$HERE/.." && pwd)
STATE="$HERE/.state"
LOGS="$STATE/logs"
mkdir -p "$LOGS" "$STATE/sandboxes"
export RENDER_CLI_DISABLE_ANALYTICS=1

die() { echo "up.sh: $*" >&2; exit 1; }
need() { command -v "$1" >/dev/null 2>&1 || die "$2"; }
need podman "podman is not on PATH (install Podman)"
need bun "bun is not on PATH (mise install bun@1.4.5 && mise use bun@1.4.5)"
need render "render CLI is not on PATH: curl -fsSL https://raw.githubusercontent.com/render-oss/cli/refs/heads/main/bin/install.sh | sh"
need curl "curl is not on PATH"

if [ -f "$STATE/web.pid" ] && kill -0 "$(cat "$STATE/web.pid")" 2>/dev/null; then
  die "already running (stop it with local/down.sh first)"
fi

# --- local/.env: secrets generated once, GitHub values are yours to fill in ---
ENV_USER="$HERE/.env"
touch "$ENV_USER"
rand() { bun -e 'console.log([...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join(""))'; }
ensure_env() { grep -q "^$1=" "$ENV_USER" || printf '%s=%s\n' "$1" "$2" >> "$ENV_USER"; }
ensure_env FACTORY_ENCRYPTION_KEY "$(rand)"
ensure_env BETTER_AUTH_SECRET "$(rand)"
ensure_env FACTORY_OWNER_GITHUB_LOGIN ""
ensure_env GITHUB_CLIENT_ID ""
ensure_env GITHUB_CLIENT_SECRET ""
ensure_env FACTORY_LOCAL_WEB_PORT "3000"
ensure_env FACTORY_LOCAL_WORKFLOWS_PORT "8120"
ensure_env FACTORY_LOCAL_PG_PORT "55432"
ensure_env FACTORY_LOCAL_SCRATCH_TURNS "0"
val() { grep -s "^$1=" "$ENV_USER" | tail -1 | cut -d= -f2-; }

WEB_PORT=$(val FACTORY_LOCAL_WEB_PORT); WEB_PORT=${WEB_PORT:-3000}
WORKFLOWS_PORT=$(val FACTORY_LOCAL_WORKFLOWS_PORT); WORKFLOWS_PORT=${WORKFLOWS_PORT:-8120}
PG_PORT=$(val FACTORY_LOCAL_PG_PORT); PG_PORT=${PG_PORT:-55432}
export FACTORY_LOCAL_WORKFLOWS_PORT="$WORKFLOWS_PORT"
OWNER=$(val FACTORY_OWNER_GITHUB_LOGIN)
[ -n "$OWNER" ] || OWNER=$(gh api user --jq .login 2>/dev/null || true)
OWNER_PLACEHOLDER=0
if [ -z "$OWNER" ]; then OWNER="replace-with-your-github-login"; OWNER_PLACEHOLDER=1; fi
GH_ID=$(val GITHUB_CLIENT_ID)
GH_SECRET=$(val GITHUB_CLIENT_SECRET)

# --- Postgres in Podman (data persists in the factory-local-pg container) -----
PG_CONTAINER=factory-local-pg
if podman container exists "$PG_CONTAINER" 2>/dev/null; then
  podman start "$PG_CONTAINER" >/dev/null 2>&1 || true
else
  podman run -d --name "$PG_CONTAINER" --label factory-local=1 \
    -e POSTGRES_PASSWORD=localfactory -p "127.0.0.1:$PG_PORT:5432" \
    docker.io/library/postgres:17-alpine >/dev/null
fi
for _ in $(seq 1 60); do
  podman exec "$PG_CONTAINER" pg_isready -U postgres -q 2>/dev/null && break
  sleep 1
done
podman exec "$PG_CONTAINER" pg_isready -U postgres -q 2>/dev/null || die "Postgres did not come up; try: podman logs $PG_CONTAINER"
DATABASE_URL="postgres://postgres:localfactory@127.0.0.1:$PG_PORT/postgres"

# --- sandbox image -------------------------------------------------------------
if ! podman image exists localhost/factory-sandbox-base:local || [ "${FACTORY_LOCAL_REBUILD_IMAGE:-0}" = "1" ]; then
  "$HERE/image/build.sh" >"$LOGS/build-image.log" 2>&1 || die "image build failed; see $LOGS/build-image.log"
fi

# --- runtime env -----------------------------------------------------------------
AUTH_FILE=$(val FACTORY_LOCAL_OPENCODE_AUTH_FILE); AUTH_FILE=${AUTH_FILE:-$HERE/opencode-auth.json}
[ -f "$AUTH_FILE" ] || printf '{}\n' > "$AUTH_FILE"
{
  echo "DATABASE_URL=$DATABASE_URL"
  echo "FACTORY_ENCRYPTION_KEY=$(val FACTORY_ENCRYPTION_KEY)"
  echo "BETTER_AUTH_SECRET=$(val BETTER_AUTH_SECRET)"
  echo "BETTER_AUTH_URL=http://localhost:$WEB_PORT"
  echo "FACTORY_OWNER_GITHUB_LOGIN=$OWNER"
  echo "GITHUB_CLIENT_ID=$GH_ID"
  echo "GITHUB_CLIENT_SECRET=$GH_SECRET"
  echo "RENDER_API_KEY=local-dev"
  echo "FACTORY_WORKFLOW_SLUG=local"
  echo "FACTORY_WORKFLOW_NAME=factory-workflows"
  echo "RENDER_USE_LOCAL_DEV=true"
  echo "RENDER_LOCAL_DEV_URL=http://localhost:$WORKFLOWS_PORT"
  echo "FACTORY_PUBLIC_URL=http://localhost:$WEB_PORT"
  echo "FACTORY_SANDBOX_BACKEND=podman"
  echo "FACTORY_LLM_URL=http://127.0.0.1:$WEB_PORT/api/llm"
  echo "FACTORY_LOCAL_SANDBOX_ROOT=$STATE/sandboxes"
  echo "FACTORY_LOCAL_OPENCODE_AUTH_FILE=$AUTH_FILE"
  echo "FACTORY_LOCAL_SCRATCH_TURNS=$(val FACTORY_LOCAL_SCRATCH_TURNS)"
  echo "FACTORY_MAX_RUNNING_JOBS=3"
  echo "FACTORY_ARCHIVE_AFTER_DAYS=7"
  echo "FACTORY_RETENTION_DAYS=90"
} > "$STATE/env"
# Blank every other documented variable so a stray host env cannot leak in.
for name in $(sed -n 's/^\([A-Z_]*\)=.*/\1/p' "$ROOT/.env.example"); do
  grep -q "^$name=" "$STATE/env" || echo "$name=" >> "$STATE/env"
done

# --- migrate and build -------------------------------------------------------------
cd "$ROOT"
env -i PATH="$PATH" HOME="$HOME" DATABASE_URL="$DATABASE_URL" FACTORY_MAX_RUNNING_JOBS=3 \
  bun --no-env-file packages/db/src/cli.ts migrate >"$LOGS/migrate.log" 2>&1 \
  || die "migrations failed; see $LOGS/migrate.log"
set -a; . "$STATE/env"; set +a
bun run build:driver >"$LOGS/build-driver.log" 2>&1 || die "driver build failed; see $LOGS/build-driver.log"
if [ "${FACTORY_LOCAL_SKIP_WEB_BUILD:-0}" != "1" ]; then
  (cd apps/web && bunx next build) >"$LOGS/build-web.log" 2>&1 || die "web build failed; see $LOGS/build-web.log"
fi

start_bg() {
  name=$1; dir=$2; shift 2
  # Job control puts each daemon in its own process group (pid = pgid, which
  # down.sh kills), and `exec` keeps that pid the daemon itself.
  set -m
  (CDPATH= cd -- "$dir" && exec "$@" >"$LOGS/$name.log" 2>&1 < /dev/null) &
  echo $! > "$STATE/$name.pid"
  set +m
}
start_bg workflows "$ROOT" render workflows dev --port "$WORKFLOWS_PORT" --env-file "$STATE/env" -o text --confirm -- bun --no-env-file apps/workflows/src/dev/real.ts
start_bg web "$ROOT/apps/web" bunx next start -p "$WEB_PORT"
start_bg reconcileloop "$ROOT" sh "$HERE/reconcile-loop.sh"

for _ in $(seq 1 90); do
  if grep -q "Workflow server listening" "$LOGS/workflows.log" 2>/dev/null && curl -sf "http://localhost:$WEB_PORT/api/health" >/dev/null 2>&1; then
    break
  fi
  kill -0 "$(cat "$STATE/workflows.pid")" 2>/dev/null || die "workflow server exited; see $LOGS/workflows.log"
  kill -0 "$(cat "$STATE/web.pid")" 2>/dev/null || die "dashboard exited; see $LOGS/web.log"
  sleep 1
done
curl -sf "http://localhost:$WEB_PORT/api/health" >/dev/null 2>&1 || die "dashboard never became healthy; see $LOGS/web.log"

echo "factory is up: dashboard http://localhost:$WEB_PORT (workflows :$WORKFLOWS_PORT, logs in $LOGS)"
[ "$OWNER_PLACEHOLDER" = "0" ] || echo "WARN: FACTORY_OWNER_GITHUB_LOGIN is unset in local/.env; owner sign-in will refuse until you set your GitHub login there and restart."
[ -n "$GH_ID" ] || echo "WARN: GITHUB_CLIENT_ID/SECRET are empty in local/.env; dashboard sign-in needs a GitHub OAuth app (see local/README.md). The workflows are running regardless."
[ "$(val FACTORY_LOCAL_SCRATCH_TURNS)" = "1" ] && echo "NOTE: FACTORY_LOCAL_SCRATCH_TURNS=1: turns use a scratch workspace instead of cloning from GitHub (smoke mode)."
echo "stop with local/down.sh (add --purge to also remove the Podman containers)"
