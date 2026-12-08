CREATE TABLE "warm_snapshots" (
	"id" text PRIMARY KEY NOT NULL,
	"repo" text NOT NULL,
	"warm_key" text NOT NULL,
	"recipe_hash" text NOT NULL,
	"provision_hash" text NOT NULL,
	"main_sha" text NOT NULL,
	"status" "base_snapshot_status" DEFAULT 'building' NOT NULL,
	"sandbox_id" text,
	"sandbox_group_id" text NOT NULL,
	"snapshot_id" text,
	"error" text,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"retired_at" timestamp with time zone,
	"deleted_at" timestamp with time zone,
	"lease_owner" text,
	"heartbeat_at" timestamp with time zone,
	CONSTRAINT "warm_snapshots_finished_iff_settled" CHECK (("warm_snapshots"."status" = 'building') = ("warm_snapshots"."finished_at" is null)),
	CONSTRAINT "warm_snapshots_ready_has_snapshot" CHECK ("warm_snapshots"."status" not in ('ready', 'gone') or "warm_snapshots"."snapshot_id" is not null),
	CONSTRAINT "warm_snapshots_retired_iff_gone" CHECK (("warm_snapshots"."status" = 'gone') = ("warm_snapshots"."retired_at" is not null)),
	CONSTRAINT "warm_snapshots_deleted_only_gone" CHECK ("warm_snapshots"."deleted_at" is null or "warm_snapshots"."status" = 'gone'),
	CONSTRAINT "warm_snapshots_failed_has_error" CHECK ("warm_snapshots"."status" <> 'failed' or "warm_snapshots"."error" is not null),
	CONSTRAINT "warm_snapshots_building_has_lease" CHECK ("warm_snapshots"."status" <> 'building' or ("warm_snapshots"."lease_owner" is not null and "warm_snapshots"."heartbeat_at" is not null))
);
--> statement-breakpoint
ALTER TABLE "repo_recipes" ADD COLUMN "warm_files" text;--> statement-breakpoint
ALTER TABLE "warm_snapshots" ADD CONSTRAINT "warm_snapshots_repo_repos_full_name_fk" FOREIGN KEY ("repo") REFERENCES "public"."repos"("full_name") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "warm_snapshots" ADD CONSTRAINT "warm_snapshots_recipe_hash_recipes_hash_fk" FOREIGN KEY ("recipe_hash") REFERENCES "public"."recipes"("hash") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "warm_snapshots_one_building" ON "warm_snapshots" USING btree ("repo","sandbox_group_id") WHERE "warm_snapshots"."status" = 'building';--> statement-breakpoint
CREATE INDEX "warm_snapshots_by_key" ON "warm_snapshots" USING btree ("repo","warm_key","sandbox_group_id","started_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "warm_snapshots_ready" ON "warm_snapshots" USING btree ("repo","recipe_hash","provision_hash","sandbox_group_id","finished_at" DESC NULLS LAST) WHERE "warm_snapshots"."status" = 'ready';--> statement-breakpoint
CREATE INDEX "warm_snapshots_undeleted" ON "warm_snapshots" USING btree ("retired_at") WHERE "warm_snapshots"."status" = 'gone' and "warm_snapshots"."deleted_at" is null;