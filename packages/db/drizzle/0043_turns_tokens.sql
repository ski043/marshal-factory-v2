ALTER TABLE "turns" ADD COLUMN "input_tokens" bigint;--> statement-breakpoint
ALTER TABLE "turns" ADD COLUMN "output_tokens" bigint;--> statement-breakpoint
ALTER TABLE "turns" ADD COLUMN "cache_read_tokens" bigint;--> statement-breakpoint
ALTER TABLE "turns" ADD COLUMN "cache_write_tokens" bigint;--> statement-breakpoint
ALTER TABLE "turns" ADD CONSTRAINT "turns_tokens_all_or_none" CHECK (num_nulls("turns"."input_tokens", "turns"."output_tokens", "turns"."cache_read_tokens", "turns"."cache_write_tokens") in (0, 4));--> statement-breakpoint
UPDATE "turns" SET "input_tokens" = f."input", "output_tokens" = f."output", "cache_read_tokens" = f."cache_read", "cache_write_tokens" = f."cache_write" FROM (SELECT DISTINCT ON ("stream") "stream", ("payload"->'tokens'->>'input')::bigint AS "input", ("payload"->'tokens'->>'output')::bigint AS "output", ("payload"->'tokens'->>'cache_read')::bigint AS "cache_read", ("payload"->'tokens'->>'cache_write')::bigint AS "cache_write" FROM "events" WHERE "type" = 'driver.finished' ORDER BY "stream", "seq" DESC) f WHERE f."stream" = 'turn:' || "turns"."id" AND f."input" + f."output" + f."cache_read" + f."cache_write" > 0;
