CREATE TABLE "theme_settings" (
	"organisation_id" uuid PRIMARY KEY NOT NULL,
	"accent" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "theme_settings_accent_check" CHECK ("theme_settings"."accent" ~ '^#[0-9a-fA-F]{6}$')
);
--> statement-breakpoint
ALTER TABLE "theme_settings" ADD CONSTRAINT "theme_settings_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE theme_settings ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE theme_settings FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON theme_settings
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
