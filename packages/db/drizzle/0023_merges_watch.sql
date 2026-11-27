ALTER TABLE "merges" ADD COLUMN "main_before" text;--> statement-breakpoint
ALTER TABLE "merges" ADD COLUMN "watch_state" text;--> statement-breakpoint
ALTER TABLE "merges" ADD COLUMN "watch_detail" text;--> statement-breakpoint
ALTER TABLE "merges" ADD COLUMN "compared_sha" text;--> statement-breakpoint
ALTER TABLE "merges" ADD COLUMN "revert_number" integer;--> statement-breakpoint
ALTER TABLE "merges" ADD COLUMN "revert_retried" boolean DEFAULT false NOT NULL;