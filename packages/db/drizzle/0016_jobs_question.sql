ALTER TABLE "jobs" ADD COLUMN "question" jsonb;--> statement-breakpoint
UPDATE "jobs" AS j SET "question" = jsonb_build_object(
  'id', 'q:' || r.m[1] || ':' || r.m[2],
  'source', 'agent',
  'text', e.payload->'question'->>'text',
  'options', e.payload->'question'->'options',
  'turn', r.m[1],
  'asked_at', to_char(e.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
)
FROM (SELECT id, regexp_match(stage_event_id, '^report:(.+):(\d+)$') AS m FROM "jobs" WHERE stage = 'waiting') AS r
JOIN "events" AS e ON e.stream = 'turn:' || r.m[1] AND e.stream_version = r.m[2]::int AND e.type = 'stage.reported' AND e.payload->>'stage' = 'waiting'
WHERE j.id = r.id;--> statement-breakpoint
UPDATE "jobs" AS j SET "question" = jsonb_build_object(
  'id', 'q:' || r.turn || ':pr',
  'source', 'factory',
  'text', t.text || ' (' || (f.payload->>'detail') || '). ' || t.hint,
  'options', '[]'::jsonb,
  'turn', r.turn,
  'asked_at', to_char(f.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
)
FROM (SELECT id, attempt, (regexp_match(stage_event_id, '^pr_result:waiting:(.+)$'))[1] AS turn FROM "jobs" WHERE stage = 'waiting') AS r
CROSS JOIN LATERAL (
  SELECT e.payload, e.created_at FROM "events" AS e
  WHERE e.stream = 'attempt:' || r.id || '#' || r.attempt AND e.type = 'pr.failed' AND e.payload->>'turn_id' = r.turn
  ORDER BY e.stream_version DESC LIMIT 1
) AS f
JOIN (VALUES
  ('scratch_workspace', 'No PR: the turn ran in a scratch workspace with no GitHub base', 'This job ran without a GitHub checkout, so there is no branch to open a PR from.'),
  ('truncated', 'No PR: the change set passed its size limits', 'The change set is too large to push. Ask the agent for a smaller change.'),
  ('github_files', 'No PR: the change edits files under .github (workflows and the repo''s GitHub config), which the factory never pushes', 'The factory never pushes files under .github. Ask the agent to leave them out.'),
  ('secret_in_changes', 'No PR: the change or its PR text contains a secret the factory holds', 'Remove the secret from the change and the PR text before anything is pushed.'),
  ('no_changes', 'No PR: the turn changed no files', 'The agent finished without editing any file. Tell it what to change.'),
  ('workflow_files', 'No PR: the change edits GitHub Actions workflows, which the factory''s GitHub App may not push', 'The factory never pushes GitHub Actions workflows. Ask the agent to leave them out.')
) AS t (reason, text, hint) ON t.reason = f.payload->>'reason'
WHERE j.id = r.id AND r.turn IS NOT NULL;
