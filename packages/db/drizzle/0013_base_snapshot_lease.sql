-- A building row from before the lease has no heartbeat to prove it alive, and two of them would break the unique index.
UPDATE "base_snapshots" SET "status" = 'failed', "error" = 'abandoned at migration 0013: the build predates the heartbeat lease', "finished_at" = now() WHERE "status" = 'building';--> statement-breakpoint
ALTER TABLE "base_snapshots" ADD COLUMN "lease_owner" text;--> statement-breakpoint
ALTER TABLE "base_snapshots" ADD COLUMN "heartbeat_at" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "base_snapshots_one_building" ON "base_snapshots" USING btree ("provision_hash","sandbox_group_id") WHERE "base_snapshots"."status" = 'building';--> statement-breakpoint
ALTER TABLE "base_snapshots" ADD CONSTRAINT "base_snapshots_building_has_lease" CHECK ("base_snapshots"."status" <> 'building' or ("base_snapshots"."lease_owner" is not null and "base_snapshots"."heartbeat_at" is not null and "base_snapshots"."sandbox_group_id" is not null));