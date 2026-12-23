#!/bin/sh
# Stops the local factory's processes. Job sandbox containers and the Postgres
# container keep their data for the next `up.sh`; pass --purge to remove them too.
set -u

HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
STATE="$HERE/.state"

stop_pid() {
  name=$1
  file="$STATE/$name.pid"
  [ -f "$file" ] || return 0
  pid=$(cat "$file")
  kill -TERM -- "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || true
  for _ in 1 2 3 4 5; do
    kill -0 "$pid" 2>/dev/null || break
    sleep 1
  done
  kill -KILL -- "-$pid" 2>/dev/null || true
  rm -f "$file"
}

stop_pid reconcileloop
stop_pid web
stop_pid workflows

if [ "${1:-}" = "--purge" ]; then
  podman rm -f factory-local-pg >/dev/null 2>&1 || true
  ids=$(podman ps -aq --filter label=factory-sandbox=1 2>/dev/null || true)
  [ -z "$ids" ] || podman rm -f $ids >/dev/null 2>&1 || true
  rm -rf "$STATE/sandboxes"
  echo "purged: Postgres and sandbox containers removed (local/.env and logs kept)"
fi
echo "factory stopped"
