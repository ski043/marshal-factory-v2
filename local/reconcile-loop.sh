#!/bin/sh
# Started by up.sh: starts the reconcile task on the local workflow server every
# 45 seconds. The task itself decides what is due (wakes, polls, retention,
# sweeps); locally there is no Render cron running the gate for it.
while true; do
  sleep 45
  at=$(bun -e 'console.log(new Date().toISOString())')
  render workflows start reconcile --local --port "${FACTORY_LOCAL_WORKFLOWS_PORT:-8120}" \
    --input="[{\"at\":\"$at\"}]" --confirm -o text || true
done
