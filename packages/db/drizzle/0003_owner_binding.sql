CREATE TABLE "owner_binding" (
	"singleton" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"github_id" text NOT NULL,
	"github_login" text NOT NULL,
	"bound_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "owner_binding_one_row" CHECK ("owner_binding"."singleton")
);
