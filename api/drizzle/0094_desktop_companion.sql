CREATE TABLE "desktop_devices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organisation_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"name" text NOT NULL,
	"token_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone,
	"idle" boolean DEFAULT false NOT NULL,
	"revoked_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "desktop_pair_codes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organisation_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"code_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "presence_settings" (
	"organisation_id" uuid PRIMARY KEY NOT NULL,
	"lunch_minutes" integer DEFAULT 60 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "presence_settings_lunch_check" CHECK ("presence_settings"."lunch_minutes" BETWEEN 5 AND 240)
);
--> statement-breakpoint
CREATE TABLE "user_presence" (
	"organisation_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"status" text,
	"until" timestamp with time zone,
	"lunch_on" date,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_presence_pk" PRIMARY KEY("organisation_id","user_id"),
	CONSTRAINT "user_presence_status_check" CHECK ("user_presence"."status" IS NULL OR "user_presence"."status" IN ('away', 'lunch', 'dnd'))
);
--> statement-breakpoint
ALTER TABLE "desktop_devices" ADD CONSTRAINT "desktop_devices_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "desktop_devices" ADD CONSTRAINT "desktop_devices_user_fk" FOREIGN KEY ("organisation_id","user_id") REFERENCES "public"."users"("organisation_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "desktop_pair_codes" ADD CONSTRAINT "desktop_pair_codes_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "desktop_pair_codes" ADD CONSTRAINT "desktop_pair_codes_user_fk" FOREIGN KEY ("organisation_id","user_id") REFERENCES "public"."users"("organisation_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "presence_settings" ADD CONSTRAINT "presence_settings_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_presence" ADD CONSTRAINT "user_presence_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_presence" ADD CONSTRAINT "user_presence_user_fk" FOREIGN KEY ("organisation_id","user_id") REFERENCES "public"."users"("organisation_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "desktop_devices_token_unique" ON "desktop_devices" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "desktop_devices_user_idx" ON "desktop_devices" USING btree ("organisation_id","user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "desktop_pair_codes_hash_unique" ON "desktop_pair_codes" USING btree ("code_hash");
--> statement-breakpoint
ALTER TABLE desktop_devices ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE desktop_devices FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON desktop_devices
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
--> statement-breakpoint
ALTER TABLE desktop_pair_codes ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE desktop_pair_codes FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON desktop_pair_codes
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
--> statement-breakpoint
ALTER TABLE user_presence ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE user_presence FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON user_presence
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
--> statement-breakpoint
ALTER TABLE presence_settings ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE presence_settings FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON presence_settings
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
