CREATE TABLE "attempts" (
	"job" text NOT NULL,
	"n" integer NOT NULL,
	"sandbox_name" text,
	"sandbox_id" text,
	"snapshot_id" text,
	"workspace_path" text,
	"base_sha" text,
	"session_id" text,
	CONSTRAINT "attempts_job_n_pk" PRIMARY KEY("job","n")
);
--> statement-breakpoint
CREATE TABLE "turns" (
	"id" text PRIMARY KEY NOT NULL,
	"job" text NOT NULL,
	"attempt" integer NOT NULL,
	"n" integer NOT NULL,
	"kind" text NOT NULL,
	"prompt" text NOT NULL,
	"model" text,
	"state" text NOT NULL,
	"run_id" text,
	"generation" integer,
	"sandbox_id" text,
	"deadline" timestamp with time zone,
	"session_id" text,
	"session_cost_usd" double precision,
	"outcome" text,
	"last_seq" integer,
	"cost_usd" double precision,
	"requested_at" timestamp with time zone NOT NULL,
	"started_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	CONSTRAINT "turns_job_attempt_n" UNIQUE("job","attempt","n")
);
