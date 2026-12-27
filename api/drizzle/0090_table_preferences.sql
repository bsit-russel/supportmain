CREATE TABLE "table_preferences" (
	"organisation_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"table_key" text NOT NULL,
	"hidden" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"widths" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "table_preferences_pk" PRIMARY KEY("organisation_id","user_id","table_key")
);
--> statement-breakpoint
ALTER TABLE "table_preferences" ADD CONSTRAINT "table_preferences_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "table_preferences" ADD CONSTRAINT "table_preferences_user_fk" FOREIGN KEY ("organisation_id","user_id") REFERENCES "public"."users"("organisation_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE table_preferences ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE table_preferences FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON table_preferences
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
