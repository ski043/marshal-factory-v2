CREATE TABLE "retention_cursor" (
	"id" text PRIMARY KEY DEFAULT 'retention' NOT NULL,
	"after_at" timestamp with time zone NOT NULL,
	"after_job" text NOT NULL,
	CONSTRAINT "retention_cursor_one_row" CHECK ("retention_cursor"."id" = 'retention')
);
