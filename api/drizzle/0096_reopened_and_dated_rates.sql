ALTER TYPE "public"."work_item_status" ADD VALUE 'reopened' BEFORE 'pending';--> statement-breakpoint
CREATE TABLE "company_rates" (
	"organisation_id" uuid NOT NULL,
	"company_id" uuid NOT NULL,
	"effective_from" date NOT NULL,
	"hourly_rate_cents" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "company_rates_pk" PRIMARY KEY("organisation_id","company_id","effective_from"),
	CONSTRAINT "company_rates_rate" CHECK ("company_rates"."hourly_rate_cents" IS NULL OR "company_rates"."hourly_rate_cents" BETWEEN 0 AND 100000000)
);
--> statement-breakpoint
CREATE TABLE "time_rate_changes" (
	"organisation_id" uuid NOT NULL,
	"field" text NOT NULL,
	"effective_from" date NOT NULL,
	"value" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "time_rate_changes_pk" PRIMARY KEY("organisation_id","field","effective_from"),
	CONSTRAINT "time_rate_changes_field" CHECK ("time_rate_changes"."field" IN ('rounding_minutes', 'business_pay', 'business_bill', 'after_hours_pay',
        'after_hours_bill', 'sunday_holiday_pay', 'sunday_holiday_bill', 'price_per_km_cents')),
	CONSTRAINT "time_rate_changes_value" CHECK ("time_rate_changes"."value" BETWEEN 0 AND 1000000)
);
--> statement-breakpoint
ALTER TABLE "company_rates" ADD CONSTRAINT "company_rates_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "company_rates" ADD CONSTRAINT "company_rates_company_fk" FOREIGN KEY ("organisation_id","company_id") REFERENCES "public"."companies"("organisation_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "time_rate_changes" ADD CONSTRAINT "time_rate_changes_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE time_rate_changes ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE time_rate_changes FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON time_rate_changes
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
--> statement-breakpoint
ALTER TABLE company_rates ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE company_rates FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON company_rates
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
