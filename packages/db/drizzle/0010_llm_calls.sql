CREATE TABLE "llm_calls" (
	"id" text PRIMARY KEY NOT NULL,
	"turn_id" text NOT NULL,
	"endpoint" text NOT NULL,
	"model" text NOT NULL,
	"cost_nano_usd" bigint NOT NULL,
	"usage" jsonb,
	"end_reason" text,
	"upstream_status" integer,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"settled_at" timestamp with time zone,
	CONSTRAINT "llm_calls_settled_iff_ended" CHECK (("llm_calls"."settled_at" is null) = ("llm_calls"."end_reason" is null)),
	CONSTRAINT "llm_calls_cost_nonnegative" CHECK ("llm_calls"."cost_nano_usd" >= 0)
);
--> statement-breakpoint
CREATE INDEX "llm_calls_turn" ON "llm_calls" USING btree ("turn_id");