ALTER TABLE "work_items" ADD COLUMN "scheduled_start" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "work_items" ADD COLUMN "scheduled_end" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "work_items_schedule_idx" ON "work_items" USING btree ("organisation_id","assignee_user_id","scheduled_start");--> statement-breakpoint
ALTER TABLE "work_items" ADD CONSTRAINT "work_items_schedule_valid" CHECK (("work_items"."scheduled_start" IS NULL) = ("work_items"."scheduled_end" IS NULL)
          AND ("work_items"."scheduled_end" IS NULL OR "work_items"."scheduled_end" > "work_items"."scheduled_start"));