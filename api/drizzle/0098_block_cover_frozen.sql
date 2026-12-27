CREATE TABLE "block_cover_frozen" (
	"organisation_id" uuid NOT NULL,
	"entry_id" uuid NOT NULL,
	"company_id" uuid NOT NULL,
	"month" date NOT NULL,
	"covered_minutes" double precision NOT NULL,
	"billed_weighted" double precision NOT NULL,
	"frozen_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "block_cover_frozen_pk" PRIMARY KEY("organisation_id","entry_id"),
	CONSTRAINT "block_cover_frozen_minutes" CHECK ("block_cover_frozen"."covered_minutes" >= 0 AND "block_cover_frozen"."billed_weighted" >= 0)
);
--> statement-breakpoint
ALTER TABLE "block_cover_frozen" ADD CONSTRAINT "block_cover_frozen_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "block_cover_frozen_company_idx" ON "block_cover_frozen" USING btree ("organisation_id","company_id");--> statement-breakpoint
ALTER TABLE block_cover_frozen ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE block_cover_frozen FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON block_cover_frozen
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
