CREATE TABLE "merges" (
	"job" text NOT NULL,
	"attempt" integer NOT NULL,
	"number" integer NOT NULL,
	"sha" text,
	"via" text NOT NULL,
	"by" text,
	"at" timestamp with time zone NOT NULL,
	CONSTRAINT "merges_job_attempt_pk" PRIMARY KEY("job","attempt")
);
--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "pr_state" text;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "checks" jsonb;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "pr_head_owned" boolean;