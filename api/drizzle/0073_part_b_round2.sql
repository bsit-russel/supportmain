-- Time entries logged under the first rules (not billable, covered by a block) are billable
-- now: block hours are drawn down from billable time when a report is made.
UPDATE "time_entries" SET "billable" = true WHERE "covered_by_block";--> statement-breakpoint
ALTER TABLE "time_settings" ADD COLUMN "currency" text DEFAULT 'ZAR' NOT NULL;--> statement-breakpoint
ALTER TABLE "time_entries" DROP COLUMN "covered_by_block";--> statement-breakpoint
ALTER TABLE "time_settings" ADD CONSTRAINT "time_settings_currency" CHECK ("time_settings"."currency" IN ('ZAR', 'USD', 'EUR', 'GBP', 'AUD', 'NZD', 'CAD', 'AED', 'BWP', 'NAD', 'MZN', 'KES'));