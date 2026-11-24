-- Postgres refuses a value added by ALTER TYPE ... ADD VALUE until its transaction commits, and the migrator runs pending migrations in one transaction, so the enum is rebuilt instead.
DROP INDEX "base_snapshots_ready";--> statement-breakpoint
ALTER TABLE "base_snapshots" DROP CONSTRAINT "base_snapshots_finished_iff_settled";--> statement-breakpoint
ALTER TABLE "base_snapshots" DROP CONSTRAINT "base_snapshots_ready_has_snapshot";--> statement-breakpoint
ALTER TABLE "base_snapshots" DROP CONSTRAINT "base_snapshots_failed_has_error";--> statement-breakpoint
ALTER TABLE "base_snapshots" ALTER COLUMN "status" DROP DEFAULT;--> statement-breakpoint
ALTER TYPE "public"."base_snapshot_status" RENAME TO "base_snapshot_status_old";--> statement-breakpoint
CREATE TYPE "public"."base_snapshot_status" AS ENUM('building', 'ready', 'failed', 'gone');--> statement-breakpoint
ALTER TABLE "base_snapshots" ALTER COLUMN "status" SET DATA TYPE "public"."base_snapshot_status" USING "status"::text::"public"."base_snapshot_status";--> statement-breakpoint
ALTER TABLE "base_snapshots" ALTER COLUMN "status" SET DEFAULT 'building';--> statement-breakpoint
DROP TYPE "public"."base_snapshot_status_old";--> statement-breakpoint
ALTER TABLE "base_snapshots" ADD COLUMN "retired_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "base_snapshots" ADD CONSTRAINT "base_snapshots_finished_iff_settled" CHECK (("base_snapshots"."status" = 'building') = ("base_snapshots"."finished_at" is null));--> statement-breakpoint
ALTER TABLE "base_snapshots" ADD CONSTRAINT "base_snapshots_ready_has_snapshot" CHECK ("base_snapshots"."status" not in ('ready', 'gone') or ("base_snapshots"."snapshot_id" is not null and "base_snapshots"."sandbox_group_id" is not null));--> statement-breakpoint
ALTER TABLE "base_snapshots" ADD CONSTRAINT "base_snapshots_failed_has_error" CHECK ("base_snapshots"."status" <> 'failed' or "base_snapshots"."error" is not null);--> statement-breakpoint
ALTER TABLE "base_snapshots" ADD CONSTRAINT "base_snapshots_retired_iff_gone" CHECK (("base_snapshots"."status" = 'gone') = ("base_snapshots"."retired_at" is not null));--> statement-breakpoint
CREATE INDEX "base_snapshots_ready" ON "base_snapshots" USING btree ("provision_hash","sandbox_group_id","finished_at" DESC NULLS LAST) WHERE "base_snapshots"."status" = 'ready';
