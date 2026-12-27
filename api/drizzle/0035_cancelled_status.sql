ALTER TYPE "public"."work_item_status" ADD VALUE 'cancelled';--> statement-breakpoint
ALTER TABLE "work_items" DROP CONSTRAINT "work_items_closed_at_matches_status";--> statement-breakpoint
ALTER TABLE "work_items" ADD CONSTRAINT "work_items_closed_at_matches_status" CHECK (("work_items"."status"::text IN ('resolved', 'closed_no_response', 'cancelled')) = ("work_items"."closed_at" IS NOT NULL));