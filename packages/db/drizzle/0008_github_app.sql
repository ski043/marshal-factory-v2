CREATE TABLE "github_app" (
	"singleton" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"app_id" integer NOT NULL,
	"slug" text NOT NULL,
	"html_url" text NOT NULL,
	"owner_login" text NOT NULL,
	"client_id" text NOT NULL,
	"secrets" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "github_app_one_row" CHECK ("github_app"."singleton")
);
