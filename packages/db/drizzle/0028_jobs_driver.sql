ALTER TABLE "jobs" ADD COLUMN "driver" text;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "driver_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "driver_active_at" timestamp with time zone;