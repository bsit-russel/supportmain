CREATE TABLE "company_agreements" (
	"organisation_id" uuid NOT NULL,
	"company_id" uuid NOT NULL,
	"type" text NOT NULL,
	"hourly_rate_cents" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "company_agreements_organisation_id_company_id_pk" PRIMARY KEY("organisation_id","company_id"),
	CONSTRAINT "company_agreements_type" CHECK ("company_agreements"."type" IN ('managed', 'block_hours', 'ad_hoc')),
	CONSTRAINT "company_agreements_rate" CHECK ("company_agreements"."hourly_rate_cents" IS NULL OR "company_agreements"."hourly_rate_cents" BETWEEN 0 AND 100000000)
);
--> statement-breakpoint
CREATE TABLE "company_blocks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organisation_id" uuid NOT NULL,
	"company_id" uuid NOT NULL,
	"minutes" integer NOT NULL,
	"purchased_on" date NOT NULL,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "company_blocks_minutes" CHECK ("company_blocks"."minutes" BETWEEN 1 AND 600000)
);
--> statement-breakpoint
ALTER TABLE "time_entries" ADD COLUMN "travel_km" numeric(6, 1);--> statement-breakpoint
ALTER TABLE "time_entries" ADD COLUMN "covered_by_block" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "time_settings" ADD COLUMN "price_per_km_cents" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "time_settings" ADD COLUMN "block_warn_percent" integer DEFAULT 20 NOT NULL;--> statement-breakpoint
ALTER TABLE "company_agreements" ADD CONSTRAINT "company_agreements_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "company_agreements" ADD CONSTRAINT "company_agreements_company_fk" FOREIGN KEY ("organisation_id","company_id") REFERENCES "public"."companies"("organisation_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "company_blocks" ADD CONSTRAINT "company_blocks_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "company_blocks" ADD CONSTRAINT "company_blocks_company_fk" FOREIGN KEY ("organisation_id","company_id") REFERENCES "public"."companies"("organisation_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "company_blocks_company_idx" ON "company_blocks" USING btree ("company_id");--> statement-breakpoint
ALTER TABLE "time_entries" ADD CONSTRAINT "time_entries_travel_km" CHECK ("time_entries"."travel_km" IS NULL OR "time_entries"."travel_km" BETWEEN 0 AND 2000);--> statement-breakpoint
ALTER TABLE "time_settings" ADD CONSTRAINT "time_settings_travel" CHECK ("time_settings"."price_per_km_cents" BETWEEN 0 AND 1000000);--> statement-breakpoint
ALTER TABLE "time_settings" ADD CONSTRAINT "time_settings_block_warn" CHECK ("time_settings"."block_warn_percent" BETWEEN 0 AND 100);--> statement-breakpoint
ALTER TABLE company_agreements ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE company_agreements FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON company_agreements
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
--> statement-breakpoint
ALTER TABLE company_blocks ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE company_blocks FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON company_blocks
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
