#!/bin/sh
# Starts a disposable local factory: Postgres in Docker, `render workflows dev` with the local service, and `next start`.
set -eu
. "$(dirname "$0")/lib.sh"

if [ -f "$VERIFY_ROOT/current/env" ]; then
  previous=$(sed -n 's/^VERIFY_PG_CONTAINER=//p' "$VERIFY_ROOT/current/env")
  if alive "$VERIFY_ROOT/current/web.pid" || alive "$VERIFY_ROOT/current/workflows.pid" || docker inspect "$previous" >/dev/null 2>&1; then
    die "the run at $(readlink "$VERIFY_ROOT/current") still has a process or a container. Drive it, or stop it with down.sh first. One run per checkout: they share apps/web/.next."
  fi
fi

command -v docker >/dev/null || die "docker is not on PATH"
command -v render >/dev/null || die "the render CLI is not on PATH (brew install render)"
docker info >/dev/null 2>&1 || die "Docker is not running"

# A run that never reached down.sh leaves its Postgres. Each container names its checkout, so this checkout's leftovers
# (the current run has none, checked above) and those of deleted checkouts are removed here.
for id in $(docker ps -aq --filter "label=factory-verify.root=$REPO_ROOT"); do docker rm -f -v "$id" >/dev/null; done
docker ps -a --filter label=factory-verify.root --format '{{.ID}} {{.Label "factory-verify.root"}}' | while read -r id root; do
  [ -d "$root" ] || docker rm -f -v "$id" >/dev/null
done

RUN_ID=$(date +%Y%m%d-%H%M%S)
RUN_DIR="$VERIFY_ROOT/runs/$RUN_ID"
mkdir -p "$RUN_DIR/logs" "$RUN_DIR/evidence"
ln -sfn "runs/$RUN_ID" "$VERIFY_ROOT/current"
cd "$REPO_ROOT"
started=0
# A failed start stops what it started, so the next up.sh does not strand a container.
trap '[ "$started" = 1 ] || "$REPO_ROOT/.claude/skills/verify/scripts/down.sh" >/dev/null 2>&1 || true' EXIT
trap 'exit 130' INT HUP TERM

free_port() { bun -e 'const s = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } }); console.log(s.port); s.stop(true);'; }
WEB_PORT=$(free_port)
WORKFLOWS_PORT=$(free_port)
[ "$WEB_PORT" != "$WORKFLOWS_PORT" ] || WORKFLOWS_PORT=$(free_port)
# Nothing listens here until a check starts scripts/fake-github.ts; until then the dashboard reads GitHub as unreachable.
GITHUB_PORT=$(free_port)
# Likewise for scripts/fake-identity.ts, which plays Sign in with Slack and Linear OAuth for account linking.
IDENTITY_PORT=$(free_port)
# And for scripts/fake-linear.ts, which plays the Linear API for connectLinear on the local workflow server.
LINEAR_PORT=$(free_port)

PG=factory-verify-$RUN_ID
docker run -d --rm --name "$PG" --label factory-verify="$RUN_ID" --label factory-verify.root="$REPO_ROOT" -e POSTGRES_PASSWORD=verify -p 127.0.0.1::5432 postgres:17 >/dev/null
PG_PORT=$(docker port "$PG" 5432/tcp | head -1 | awk -F: '{print $NF}')

cat >"$RUN_DIR/env" <<EOF
VERIFY_RUN_ID=$RUN_ID
VERIFY_PG_CONTAINER=$PG
VERIFY_WEB_PORT=$WEB_PORT
VERIFY_WORKFLOWS_PORT=$WORKFLOWS_PORT
VERIFY_BASE_URL=http://localhost:$WEB_PORT
VERIFY_GIT_HEAD=$(git rev-parse HEAD)
VERIFY_GIT_DIRTY=$(git status --porcelain | wc -l | tr -d ' ')
DATABASE_URL=postgres://postgres:verify@127.0.0.1:$PG_PORT/postgres
FACTORY_ENCRYPTION_KEY=verify-only-key-$RUN_ID-padding
RENDER_API_KEY=local-dev
FACTORY_WORKFLOW_SLUG=local
RENDER_USE_LOCAL_DEV=true
RENDER_LOCAL_DEV_URL=http://localhost:$WORKFLOWS_PORT
FACTORY_LOCAL_GITHUB_API_URL=http://127.0.0.1:$GITHUB_PORT
FACTORY_LOCAL_IDENTITY_URL=http://127.0.0.1:$IDENTITY_PORT
FACTORY_LOCAL_LINEAR_API_URL=http://127.0.0.1:$LINEAR_PORT/graphql
BETTER_AUTH_SECRET=verify-only-auth-secret-$RUN_ID
BETTER_AUTH_URL=http://localhost:$WEB_PORT
GITHUB_CLIENT_ID=verify-client
GITHUB_CLIENT_SECRET=verify-secret
FACTORY_OWNER_GITHUB_LOGIN=octocat
FACTORY_DEMO_REPO=ski043/marshal-factory-demo
ANTHROPIC_API_KEY=verify-unused
FACTORY_LLM_URL=http://127.0.0.1:$WEB_PORT/api/llm
FACTORY_LOCAL_AGENT_DELAY_MS=${FACTORY_LOCAL_AGENT_DELAY_MS:-400}
FACTORY_LOCAL_SANDBOX_ROOT=$RUN_DIR/sandbox
EOF
# Tuning knobs at the defaults .env.example documents. FACTORY_WORKFLOW_NAME reads an empty value as a name, not as unset.
cat >>"$RUN_DIR/env" <<EOF
FACTORY_MAX_RUNNING_JOBS=3
FACTORY_WORKFLOW_NAME=factory-workflows
EOF
# Every other runtime variable is set empty, which each reader treats as unset, so a .env file that next would load cannot fill it in.
for name in RENDER RENDER_EXTERNAL_URL $(sed -n 's/^\([A-Z_]*\)=.*/\1/p' "$REPO_ROOT/.env.example"); do
  grep -q "^$name=" "$RUN_DIR/env" || echo "$name=" >>"$RUN_DIR/env"
done
[ -z "${FACTORY_LOCAL_FIXTURE:-}" ] || echo "FACTORY_LOCAL_FIXTURE=$FACTORY_LOCAL_FIXTURE" >>"$RUN_DIR/env"
require_run

echo "verify: run $RUN_ID in $RUN_DIR"
echo "verify: waiting for Postgres on $PG_PORT"
migrated=0
for _ in $(seq 1 60); do
  if docker exec "$PG" pg_isready -U postgres -q 2>/dev/null && clean bun --no-env-file packages/db/src/cli.ts migrate >"$RUN_DIR/logs/migrate.log" 2>&1; then
    migrated=1
    break
  fi
  sleep 1
done
[ "$migrated" = 1 ] || die "migrations did not apply. See $RUN_DIR/logs/migrate.log"

echo "verify: building the driver bundle"
clean bun --no-env-file packages/driver/scripts/build.ts >"$RUN_DIR/logs/build-driver.log" 2>&1 || die "build:driver failed. See $RUN_DIR/logs/build-driver.log"
if [ "${VERIFY_SKIP_WEB_BUILD:-0}" != 1 ]; then
  echo "verify: building the dashboard (about 20 s)"
  (cd apps/web && clean bunx next build) >"$RUN_DIR/logs/build-web.log" 2>&1 || die "next build failed. See $RUN_DIR/logs/build-web.log"
fi

# set -m gives each background job its own process group, so down.sh can stop the whole tree it started.
set -m
clean render workflows dev --port "$WORKFLOWS_PORT" --env-file "$RUN_DIR/env" -o text --confirm -- bun --no-env-file apps/workflows/src/dev/local.ts \
  </dev/null >"$RUN_DIR/logs/workflows.log" 2>&1 &
echo $! >"$RUN_DIR/workflows.pid"
(cd apps/web && clean bunx next start -p "$WEB_PORT") </dev/null >"$RUN_DIR/logs/web.log" 2>&1 &
echo $! >"$RUN_DIR/web.pid"
set +m

for _ in $(seq 1 60); do
  grep -q "Workflow server listening" "$RUN_DIR/logs/workflows.log" 2>/dev/null && curl -sf "$VERIFY_BASE_URL/api/health" >/dev/null 2>&1 && break
  alive "$RUN_DIR/workflows.pid" || die "the workflow server exited. See $RUN_DIR/logs/workflows.log"
  alive "$RUN_DIR/web.pid" || die "the dashboard exited. See $RUN_DIR/logs/web.log"
  sleep 1
done
curl -sf "$VERIFY_BASE_URL/api/health" >/dev/null || die "the dashboard never became healthy. See $RUN_DIR/logs/web.log"

clean bun --no-env-file "$REPO_ROOT/.claude/skills/verify/scripts/sign-in.ts" "$RUN_DIR/owner.json" >"$RUN_DIR/logs/sign-in.log" 2>&1 || die "owner sign-in failed. See $RUN_DIR/logs/sign-in.log"

started=1
echo "verify: up. Dashboard $VERIFY_BASE_URL, workflows :$WORKFLOWS_PORT, evidence in $RUN_DIR/evidence"
