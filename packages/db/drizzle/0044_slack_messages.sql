CREATE TABLE "slack_messages" (
	"id" text PRIMARY KEY NOT NULL,
	"item_key" text NOT NULL,
	"job" text NOT NULL,
	"kind" text NOT NULL,
	"channel" text NOT NULL,
	"ts" text,
	"state" text NOT NULL,
	"fingerprint" text NOT NULL,
	"resolution" text,
	"first_claimed_at" timestamp with time zone NOT NULL,
	"claimed_at" timestamp with time zone NOT NULL,
	"claimed_by" text NOT NULL,
	"failures" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "slack_messages_item_key_unique" UNIQUE("item_key"),
	CONSTRAINT "slack_messages_state" CHECK ("slack_messages"."state" in ('posting', 'open', 'resolved'))
);
--> statement-breakpoint
CREATE INDEX "slack_messages_unresolved" ON "slack_messages" USING btree ("state") WHERE "slack_messages"."state" <> 'resolved';