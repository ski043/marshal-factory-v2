CREATE TYPE "public"."base_snapshot_status" AS ENUM('building', 'ready', 'failed');--> statement-breakpoint
CREATE TABLE "base_snapshots" (
	"id" text PRIMARY KEY NOT NULL,
	"provision_hash" text NOT NULL,
	"status" "base_snapshot_status" DEFAULT 'building' NOT NULL,
	"sandbox_id" text,
	"sandbox_group_id" text,
	"snapshot_id" text,
	"error" text,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "base_snapshots_finished_iff_settled" CHECK (("base_snapshots"."status" = 'building') = ("base_snapshots"."finished_at" is null)),
	CONSTRAINT "base_snapshots_ready_has_snapshot" CHECK ("base_snapshots"."status" <> 'ready' or ("base_snapshots"."snapshot_id" is not null and "base_snapshots"."sandbox_group_id" is not null)),
	CONSTRAINT "base_snapshots_failed_has_error" CHECK ("base_snapshots"."status" <> 'failed' or "base_snapshots"."error" is not null)
);
--> statement-breakpoint
CREATE INDEX "base_snapshots_ready" ON "base_snapshots" USING btree ("provision_hash","finished_at" DESC NULLS LAST) WHERE "base_snapshots"."status" = 'ready';