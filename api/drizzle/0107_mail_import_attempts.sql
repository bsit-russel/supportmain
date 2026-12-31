CREATE TABLE "mail_import_attempts" (
	"organisation_id" uuid NOT NULL,
	"internet_message_id" text NOT NULL,
	"attempts" integer NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mail_import_attempts_pk" PRIMARY KEY("organisation_id","internet_message_id")
);
--> statement-breakpoint
ALTER TABLE "mail_import_attempts" ADD CONSTRAINT "mail_import_attempts_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE mail_import_attempts ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE mail_import_attempts FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON mail_import_attempts
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
