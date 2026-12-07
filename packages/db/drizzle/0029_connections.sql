CREATE TABLE "connection_logins" (
	"id" uuid PRIMARY KEY NOT NULL,
	"provider" text NOT NULL,
	"state" text NOT NULL,
	"url" text,
	"user_code" text,
	"expires_at" timestamp with time zone,
	"error" text,
	"sandbox_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "connection_logins_state" CHECK ("connection_logins"."state" in ('starting', 'waiting', 'approved', 'failed', 'expired', 'cancelled'))
);
--> statement-breakpoint
CREATE TABLE "connections" (
	"provider" text PRIMARY KEY NOT NULL,
	"method" text NOT NULL,
	"secret" text NOT NULL,
	"hint" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" text NOT NULL,
	CONSTRAINT "connections_provider" CHECK ("connections"."provider" in ('codex', 'cursor', 'grok')),
	CONSTRAINT "connections_method" CHECK ("connections"."method" in ('api_key', 'subscription'))
);
