CREATE TABLE "generic_domain_overrides" (
	"organisation_id" uuid NOT NULL,
	"domain" text NOT NULL,
	"listed" boolean NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "generic_domain_overrides_organisation_id_domain_pk" PRIMARY KEY("organisation_id","domain"),
	CONSTRAINT "generic_domain_overrides_lower" CHECK ("generic_domain_overrides"."domain" = lower("generic_domain_overrides"."domain"))
);
--> statement-breakpoint
ALTER TABLE "generic_domain_overrides" ADD CONSTRAINT "generic_domain_overrides_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE generic_domain_overrides ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE generic_domain_overrides FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON generic_domain_overrides
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
