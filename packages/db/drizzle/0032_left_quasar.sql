CREATE TABLE "members" (
	"login" text PRIMARY KEY NOT NULL,
	"state" text NOT NULL,
	"github_id" text,
	"github_login" text,
	"token_hash" text,
	"expires_at" timestamp with time zone,
	"invited_by" text NOT NULL,
	"invited_at" timestamp with time zone NOT NULL,
	"joined_at" timestamp with time zone,
	"removed_at" timestamp with time zone,
	"version" integer NOT NULL,
	CONSTRAINT "members_state" CHECK ("members"."state" in ('invited', 'active', 'removed')),
	CONSTRAINT "members_invited_has_token" CHECK ("members"."state" <> 'invited' or ("members"."token_hash" is not null and "members"."expires_at" is not null)),
	CONSTRAINT "members_active_has_account" CHECK ("members"."state" <> 'active' or "members"."github_id" is not null)
);
--> statement-breakpoint
DROP INDEX "events_activity";--> statement-breakpoint
CREATE UNIQUE INDEX "members_active_github_id" ON "members" USING btree ("github_id") WHERE "members"."state" = 'active';--> statement-breakpoint
CREATE INDEX "events_activity" ON "events" USING btree ("seq") WHERE "events"."type" in ('job.claimed', 'answer.recorded', 'control.requested', 'merge.approved', 'pr_retry.requested', 'revert.retry_requested', 'attempt.retry_requested', 'driver.changed', 'attention.dismissed', 'command.requested', 'member.invited', 'member.joined', 'member.removed');