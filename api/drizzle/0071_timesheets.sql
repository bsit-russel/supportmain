CREATE TABLE "holiday_edits" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organisation_id" uuid NOT NULL,
	"date" date NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "holiday_edits_unique" UNIQUE("organisation_id","date","kind"),
	CONSTRAINT "holiday_edits_kind" CHECK ("holiday_edits"."kind" IN ('added', 'removed'))
);
--> statement-breakpoint
CREATE TABLE "time_settings" (
	"organisation_id" uuid PRIMARY KEY NOT NULL,
	"rounding_minutes" integer DEFAULT 15 NOT NULL,
	"za_holidays" boolean DEFAULT true NOT NULL,
	"business_pay" integer DEFAULT 100 NOT NULL,
	"business_bill" integer DEFAULT 100 NOT NULL,
	"after_hours_pay" integer DEFAULT 150 NOT NULL,
	"after_hours_bill" integer DEFAULT 150 NOT NULL,
	"sunday_holiday_pay" integer DEFAULT 200 NOT NULL,
	"sunday_holiday_bill" integer DEFAULT 200 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "time_settings_rounding" CHECK ("time_settings"."rounding_minutes" BETWEEN 1 AND 120),
	CONSTRAINT "time_settings_multipliers" CHECK ("time_settings"."business_pay" BETWEEN 0 AND 1000 AND "time_settings"."business_bill" BETWEEN 0 AND 1000
        AND "time_settings"."after_hours_pay" BETWEEN 0 AND 1000 AND "time_settings"."after_hours_bill" BETWEEN 0 AND 1000
        AND "time_settings"."sunday_holiday_pay" BETWEEN 0 AND 1000 AND "time_settings"."sunday_holiday_bill" BETWEEN 0 AND 1000)
);
--> statement-breakpoint
ALTER TABLE "holiday_edits" ADD CONSTRAINT "holiday_edits_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "time_settings" ADD CONSTRAINT "time_settings_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE time_settings ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE time_settings FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON time_settings
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
--> statement-breakpoint
ALTER TABLE holiday_edits ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE holiday_edits FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON holiday_edits
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
