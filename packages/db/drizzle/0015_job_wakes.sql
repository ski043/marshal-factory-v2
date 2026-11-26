CREATE TABLE "job_wakes" (
	"job" text PRIMARY KEY NOT NULL,
	"wake_at" timestamp with time zone,
	"version" bigint NOT NULL
);
