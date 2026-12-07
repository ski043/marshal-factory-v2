CREATE TABLE "repo_secrets" (
	"repo" text NOT NULL,
	"name" text NOT NULL,
	"sealed" text NOT NULL,
	"updated_by" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "repo_secrets_repo_name_pk" PRIMARY KEY("repo","name")
);
--> statement-breakpoint
ALTER TABLE "repo_secrets" ADD CONSTRAINT "repo_secrets_repo_repos_full_name_fk" FOREIGN KEY ("repo") REFERENCES "public"."repos"("full_name") ON DELETE no action ON UPDATE no action;