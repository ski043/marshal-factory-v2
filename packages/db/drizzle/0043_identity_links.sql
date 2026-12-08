CREATE TABLE "identity_links" (
	"provider" text NOT NULL,
	"external_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"display_name" text NOT NULL,
	"linked_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "identity_links_provider_external_id_pk" PRIMARY KEY("provider","external_id"),
	CONSTRAINT "identity_links_user_provider" UNIQUE("user_id","provider"),
	CONSTRAINT "identity_links_provider" CHECK ("identity_links"."provider" in ('linear', 'slack'))
);
--> statement-breakpoint
CREATE TABLE "source_connections" (
	"source" text PRIMARY KEY NOT NULL,
	"config" jsonb NOT NULL,
	"inbound" text NOT NULL,
	"outbound" text NOT NULL,
	"state" text NOT NULL,
	"detail" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" text NOT NULL,
	CONSTRAINT "source_connections_source" CHECK ("source_connections"."source" in ('linear', 'slack')),
	CONSTRAINT "source_connections_state" CHECK ("source_connections"."state" in ('connecting', 'connected', 'failed'))
);
--> statement-breakpoint
ALTER TABLE "identity_links" ADD CONSTRAINT "identity_links_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;