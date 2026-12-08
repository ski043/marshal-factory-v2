DROP INDEX "events_activity";--> statement-breakpoint
ALTER TABLE "repos" ADD COLUMN "max_running" integer;--> statement-breakpoint
ALTER TABLE "repos" ADD COLUMN "default_harness" text;--> statement-breakpoint
ALTER TABLE "repos" ADD COLUMN "default_model" text;--> statement-breakpoint
CREATE INDEX "events_activity" ON "events" USING btree ("seq") WHERE "events"."type" in ('job.claimed', 'answer.recorded', 'control.requested', 'merge.approved', 'pr_retry.requested', 'revert.retry_requested', 'attempt.retry_requested', 'driver.changed', 'attention.dismissed', 'command.requested', 'member.invited', 'member.joined', 'member.removed', 'settings.changed', 'repo.policy_changed');--> statement-breakpoint
ALTER TABLE "repos" ADD CONSTRAINT "repos_max_running" CHECK ("repos"."max_running" > 0);--> statement-breakpoint
ALTER TABLE "repos" ADD CONSTRAINT "repos_default_harness" CHECK ("repos"."default_harness" in ('claude', 'codex', 'cursor', 'grok'));--> statement-breakpoint
ALTER TABLE "repos" ADD CONSTRAINT "repos_default_model" CHECK ("repos"."default_model" is null or "repos"."default_harness" is not null);