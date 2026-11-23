CREATE TABLE "events" (
	"seq" bigserial PRIMARY KEY NOT NULL,
	"tx" "xid8" DEFAULT pg_current_xact_id() NOT NULL,
	"stream" text NOT NULL,
	"stream_version" integer NOT NULL,
	"job" text,
	"type" text NOT NULL,
	"version" integer NOT NULL,
	"source" text NOT NULL,
	"idempotency_key" text,
	"payload" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "events_idempotency_key_unique" UNIQUE("idempotency_key"),
	CONSTRAINT "events_stream_version" UNIQUE("stream","stream_version")
);
--> statement-breakpoint
CREATE INDEX "events_job_order" ON "events" USING btree ("job","tx","seq") WHERE "events"."job" is not null;