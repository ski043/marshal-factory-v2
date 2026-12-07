#!/bin/sh
# Exit 2 blocks the stop and Claude Code feeds stderr back to the agent.
# A repeated block (stop_hook_active true) still runs the check, because the harness caps consecutive blocks.
cat >/dev/null

cd "${CLAUDE_PROJECT_DIR:-$(git rev-parse --show-toplevel)}" || exit 0

set -- '*.ts' '*.tsx' '*.js' '*.mjs'
if git diff --quiet HEAD -- "$@" && [ -z "$(git ls-files --others --exclude-standard -- "$@")" ]; then
  exit 0
fi

log=$(mktemp)
trap 'rm -f "$log"' EXIT
if bun run typecheck >"$log" 2>&1 && bun run lint >>"$log" 2>&1; then
  exit 0
fi

tail -n 60 "$log" >&2
echo "Typecheck or lint failed. Fix these errors before you finish." >&2
exit 2
