CREATE TABLE "ticket_list_preferences" (
	"organisation_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"prefs" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ticket_list_preferences_pk" PRIMARY KEY("organisation_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "ticket_list_preferences" ADD CONSTRAINT "ticket_list_preferences_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_list_preferences" ADD CONSTRAINT "ticket_list_preferences_user_fk" FOREIGN KEY ("organisation_id","user_id") REFERENCES "public"."users"("organisation_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE ticket_list_preferences ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE ticket_list_preferences FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON ticket_list_preferences
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
