CREATE TABLE "repos" (
	"full_name" text PRIMARY KEY NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"autonomy" text DEFAULT 'auto' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "repos_autonomy" CHECK ("repos"."autonomy" in ('off', 'trial', 'auto'))
);
--> statement-breakpoint
INSERT INTO "repos" ("full_name") SELECT DISTINCT "repo" FROM "jobs" ON CONFLICT DO NOTHING;--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_repo_repos_full_name_fk" FOREIGN KEY ("repo") REFERENCES "public"."repos"("full_name") ON DELETE no action ON UPDATE no action;