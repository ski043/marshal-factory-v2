CREATE TABLE "settings" (
	"id" text PRIMARY KEY DEFAULT 'workspace' NOT NULL,
	"default_harness" text NOT NULL,
	"default_model" text,
	"max_running" integer NOT NULL,
	"updated_by" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "settings_one_row" CHECK ("settings"."id" = 'workspace'),
	CONSTRAINT "settings_default_harness" CHECK ("settings"."default_harness" in ('claude', 'codex', 'cursor', 'grok')),
	CONSTRAINT "settings_max_running" CHECK ("settings"."max_running" > 0)
);
--> statement-breakpoint
DROP INDEX "events_activity";--> statement-breakpoint
CREATE INDEX "events_activity" ON "events" USING btree ("seq") WHERE "events"."type" in ('job.claimed', 'answer.recorded', 'control.requested', 'merge.approved', 'pr_retry.requested', 'revert.retry_requested', 'attempt.retry_requested', 'driver.changed', 'attention.dismissed', 'command.requested', 'member.invited', 'member.joined', 'member.removed', 'settings.changed');