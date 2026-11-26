ALTER TABLE "jobs" ADD COLUMN "task" text;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "pr_number" integer;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "pr_url" text;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "pr_head" text;--> statement-breakpoint
UPDATE "jobs" SET "pr_number" = ("opened"."payload"->>'number')::integer, "pr_url" = "opened"."payload"->>'url', "pr_head" = "opened"."payload"->>'head_sha'
FROM (SELECT DISTINCT ON ("job") "job", "payload" FROM "events" WHERE "type" = 'pr.opened' ORDER BY "job", "seq" DESC) AS "opened"
WHERE "jobs"."id" = "opened"."job";
