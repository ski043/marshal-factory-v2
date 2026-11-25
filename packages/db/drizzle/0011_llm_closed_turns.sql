CREATE TABLE "llm_closed_turns" (
	"turn_id" text PRIMARY KEY NOT NULL,
	"closed_at" timestamp with time zone DEFAULT now() NOT NULL
);
