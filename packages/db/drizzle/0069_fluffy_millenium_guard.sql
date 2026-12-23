ALTER TABLE "repos" DROP CONSTRAINT "repos_default_harness";--> statement-breakpoint
ALTER TABLE "settings" DROP CONSTRAINT "settings_default_harness";--> statement-breakpoint
ALTER TABLE "repos" ADD CONSTRAINT "repos_default_harness" CHECK ("repos"."default_harness" in ('claude', 'codex', 'cursor', 'grok', 'opencode'));--> statement-breakpoint
ALTER TABLE "settings" ADD CONSTRAINT "settings_default_harness" CHECK ("settings"."default_harness" in ('claude', 'codex', 'cursor', 'grok', 'opencode'));