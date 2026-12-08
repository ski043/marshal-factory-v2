CREATE TABLE "pruned_jobs" (
	"id" text PRIMARY KEY NOT NULL,
	"source" text NOT NULL,
	"repo" text NOT NULL,
	"title" text NOT NULL,
	"harness" text NOT NULL,
	"model" text,
	"stage" text NOT NULL,
	"attempts" integer NOT NULL,
	"pr_number" integer,
	"pr_url" text,
	"claimed_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone NOT NULL,
	"archived_at" timestamp with time zone NOT NULL,
	"pruned_at" timestamp with time zone DEFAULT now() NOT NULL,
	"awake" jsonb NOT NULL,
	"awake_until" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "pruned_turns" (
	"id" text PRIMARY KEY NOT NULL,
	"job" text NOT NULL,
	"attempt" integer NOT NULL,
	"n" integer NOT NULL,
	"kind" text NOT NULL,
	"repo" text NOT NULL,
	"harness" text NOT NULL,
	"model" text,
	"outcome" text,
	"started_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"cost_usd" double precision,
	"input_tokens" bigint,
	"output_tokens" bigint,
	"cache_read_tokens" bigint,
	"cache_write_tokens" bigint
);
--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "archived_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "pruned_jobs_awake_until" ON "pruned_jobs" USING btree ("awake_until");--> statement-breakpoint
CREATE INDEX "pruned_turns_job" ON "pruned_turns" USING btree ("job");--> statement-breakpoint
CREATE INDEX "pruned_turns_ended_at" ON "pruned_turns" USING btree ("ended_at");