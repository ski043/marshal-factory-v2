ALTER TABLE "jobs" ADD COLUMN "harness" text DEFAULT 'claude' NOT NULL;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "model" text;