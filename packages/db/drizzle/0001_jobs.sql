CREATE TABLE "jobs" (
	"id" text PRIMARY KEY NOT NULL,
	"source" text NOT NULL,
	"key" text NOT NULL,
	"title" text NOT NULL,
	"repo" text NOT NULL,
	"stage" text NOT NULL,
	"stage_at" timestamp with time zone NOT NULL,
	"stage_event_id" text,
	"attempt" integer NOT NULL
);
