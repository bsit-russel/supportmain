CREATE TYPE "public"."link_kind" AS ENUM('reset', 'invite');--> statement-breakpoint
ALTER TABLE "password_reset_tokens" ADD COLUMN "kind" "link_kind" DEFAULT 'reset' NOT NULL;