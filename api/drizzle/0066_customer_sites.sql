CREATE TABLE "company_sites" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organisation_id" uuid NOT NULL,
	"company_id" uuid NOT NULL,
	"name" text NOT NULL,
	"address" text NOT NULL,
	"notes" text,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "company_sites_org_id_unique" UNIQUE("organisation_id","id"),
	CONSTRAINT "company_sites_name_not_blank" CHECK (length(btrim("company_sites"."name")) > 0),
	CONSTRAINT "company_sites_address_not_blank" CHECK (length(btrim("company_sites"."address")) > 0)
);
--> statement-breakpoint
CREATE TABLE "site_contacts" (
	"organisation_id" uuid NOT NULL,
	"site_id" uuid NOT NULL,
	"requester_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "site_contacts_organisation_id_site_id_requester_id_pk" PRIMARY KEY("organisation_id","site_id","requester_id")
);
--> statement-breakpoint
ALTER TABLE "company_sites" ADD CONSTRAINT "company_sites_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "company_sites" ADD CONSTRAINT "company_sites_company_fk" FOREIGN KEY ("organisation_id","company_id") REFERENCES "public"."companies"("organisation_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "site_contacts" ADD CONSTRAINT "site_contacts_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "site_contacts" ADD CONSTRAINT "site_contacts_site_fk" FOREIGN KEY ("organisation_id","site_id") REFERENCES "public"."company_sites"("organisation_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "site_contacts" ADD CONSTRAINT "site_contacts_requester_fk" FOREIGN KEY ("organisation_id","requester_id") REFERENCES "public"."requesters"("organisation_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "company_sites_company_idx" ON "company_sites" USING btree ("organisation_id","company_id");--> statement-breakpoint
CREATE INDEX "site_contacts_requester_idx" ON "site_contacts" USING btree ("organisation_id","requester_id");--> statement-breakpoint
ALTER TABLE company_sites ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE company_sites FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON company_sites
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
--> statement-breakpoint
ALTER TABLE site_contacts ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE site_contacts FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON site_contacts
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
