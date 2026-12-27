CREATE TABLE "microsoft_settings" (
	"organisation_id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"client_id" text NOT NULL,
	"client_secret_enc" text NOT NULL,
	"sign_in_enabled" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "setup_wizard" (
	"organisation_id" uuid PRIMARY KEY NOT NULL,
	"steps" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"dismissed_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "site_settings" (
	"organisation_id" uuid PRIMARY KEY NOT NULL,
	"desk_host" text NOT NULL,
	"portal_host" text NOT NULL,
	"kb_host" text NOT NULL,
	"tls_mode" text DEFAULT 'internal' NOT NULL,
	"dns_provider" text,
	"dns_token_enc" text,
	"cert_pem" text,
	"cert_key_enc" text,
	"applied_desk_host" text,
	"applied_portal_host" text,
	"applied_kb_host" text,
	"applied_at" timestamp with time zone,
	"last_error" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "microsoft_settings" ADD CONSTRAINT "microsoft_settings_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "setup_wizard" ADD CONSTRAINT "setup_wizard_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "site_settings" ADD CONSTRAINT "site_settings_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE microsoft_settings ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE microsoft_settings FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON microsoft_settings
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
--> statement-breakpoint
ALTER TABLE site_settings ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE site_settings FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON site_settings
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
--> statement-breakpoint
ALTER TABLE setup_wizard ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE setup_wizard FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON setup_wizard
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
