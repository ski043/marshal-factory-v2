CREATE TABLE "recipes" (
	"hash" text PRIMARY KEY NOT NULL,
	"recipe" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "repo_recipes" (
	"repo" text PRIMARY KEY NOT NULL,
	"recipe_hash" text,
	"main_sha" text NOT NULL,
	"error" text,
	"read_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "repo_recipes" ADD CONSTRAINT "repo_recipes_repo_repos_full_name_fk" FOREIGN KEY ("repo") REFERENCES "public"."repos"("full_name") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "repo_recipes" ADD CONSTRAINT "repo_recipes_recipe_hash_recipes_hash_fk" FOREIGN KEY ("recipe_hash") REFERENCES "public"."recipes"("hash") ON DELETE no action ON UPDATE no action;