CREATE TABLE "google_settings" (
	"organisation_id" uuid PRIMARY KEY NOT NULL,
	"client_id" text NOT NULL,
	"client_secret_enc" text NOT NULL,
	"refresh_token_enc" text,
	"connected_address" text,
	"connected_at" timestamp with time zone,
	"pending_state" text,
	"pending_verifier_enc" text,
	"pending_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "mail_settings" ADD COLUMN "provider" text DEFAULT 'microsoft' NOT NULL;--> statement-breakpoint
ALTER TABLE "google_settings" ADD CONSTRAINT "google_settings_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail_settings" ADD CONSTRAINT "mail_settings_provider_check" CHECK ("mail_settings"."provider" IN ('microsoft', 'google'));--> statement-breakpoint
ALTER TABLE google_settings ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE google_settings FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON google_settings
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
