ALTER TABLE "jobs" ADD COLUMN "claimed_at" timestamp with time zone;--> statement-breakpoint
UPDATE "jobs" SET "claimed_at" = date_trunc('milliseconds', e."created_at") FROM "events" AS e WHERE e."stream" = 'job:' || "jobs"."id" AND e."type" = 'job.claimed';--> statement-breakpoint
ALTER TABLE "jobs" ALTER COLUMN "claimed_at" SET NOT NULL;--> statement-breakpoint
CREATE INDEX "events_clock" ON "events" USING btree ("created_at") WHERE "events"."type" in ('sandbox.attached', 'turn.started', 'turn.ended', 'command.started', 'command.ended', 'checks.started', 'checks.finished', 'sandbox.released');--> statement-breakpoint
CREATE INDEX "jobs_claimed" ON "jobs" USING btree ("claimed_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);
