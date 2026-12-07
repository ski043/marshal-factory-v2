#!/bin/sh
# Read-only views of the current run's database.
#   db.sh jobs                 every job with its stage, driver and attempt
#   db.sh job <job-id>         the job row, then its events in commit order
#   db.sh cursors <job-id>     stream versions that repeat on a stream (must print nothing)
#   db.sh rebuild-check        replays the projections and diffs them (exit 1 on a difference)
#   db.sh sql "<query>"        any read query, as a table
#   db.sh rows "<query>"       any read query, one row per line, columns split by |
set -eu
. "$(dirname "$0")/lib.sh"
require_run

lit() { printf "'%s'" "$(printf %s "$1" | sed "s/'/''/g")"; }

case "${1:-}" in
  jobs) psql_run -c "select id, key, stage, driver, attempt, stage_at from jobs order by stage_at" ;;
  job)
    [ -n "${2:-}" ] || die "usage: db.sh job <job-id>"
    psql_run -c "select * from jobs where id = $(lit "$2")" -x
    psql_run -c "select seq, stream, stream_version as v, type, left(payload::text, 120) as payload, created_at from events where job = $(lit "$2") order by tx, seq"
    ;;
  cursors)
    [ -n "${2:-}" ] || die "usage: db.sh cursors <job-id>"
    psql_run -Atc "select stream, stream_version, count(*) from events where job = $(lit "$2") group by 1, 2 having count(*) > 1"
    ;;
  rows)
    [ -n "${2:-}" ] || die "usage: db.sh rows \"<query>\""
    psql_run -qAt -c "begin transaction read only; $2; rollback;"
    ;;
  rebuild-check) cd "$REPO_ROOT" && clean bun --no-env-file packages/db/src/cli.ts rebuild --check ;;
  sql)
    [ -n "${2:-}" ] || die "usage: db.sh sql \"<query>\""
    psql_run -q -c "begin transaction read only; $2; rollback;"
    ;;
 *) sed -n '2,8p' "$0" | sed 's/^# //' && exit 2 ;;
esac
