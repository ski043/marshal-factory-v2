ALTER TABLE "jobs" ADD COLUMN "decision" jsonb;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "merging" text;--> statement-breakpoint
ALTER TABLE "merges" ADD COLUMN "head_sha" text;--> statement-breakpoint
ALTER TABLE "merges" ADD COLUMN "method" text;--> statement-breakpoint
ALTER TABLE "merges" ADD COLUMN "trigger" text;