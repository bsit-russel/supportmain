ALTER TABLE "tickets" ADD COLUMN "site_id" uuid;--> statement-breakpoint
ALTER TABLE "work_items" ADD COLUMN "schedule_on_site" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "work_items" ADD COLUMN "schedule_remind_minutes" integer;--> statement-breakpoint
ALTER TABLE "work_items" ADD COLUMN "schedule_reminded_for" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_site_fk" FOREIGN KEY ("organisation_id","site_id") REFERENCES "public"."company_sites"("organisation_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "tickets_site_idx" ON "tickets" USING btree ("organisation_id","site_id");--> statement-breakpoint
ALTER TABLE "work_items" ADD CONSTRAINT "work_items_schedule_extras_valid" CHECK ("work_items"."scheduled_start" IS NOT NULL
          OR (NOT "work_items"."schedule_on_site" AND "work_items"."schedule_remind_minutes" IS NULL));--> statement-breakpoint
ALTER TABLE "work_items" ADD CONSTRAINT "work_items_schedule_remind_range" CHECK ("work_items"."schedule_remind_minutes" IS NULL OR "work_items"."schedule_remind_minutes" BETWEEN 0 AND 10080);