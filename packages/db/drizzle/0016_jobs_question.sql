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
WHERE j.id = r.id;
