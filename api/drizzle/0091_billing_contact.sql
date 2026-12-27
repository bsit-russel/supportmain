ALTER TABLE "company_agreements" DROP CONSTRAINT "company_agreements_contact_fk";
--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "billing_contact_id" uuid;--> statement-breakpoint
ALTER TABLE "companies" ADD CONSTRAINT "companies_billing_contact_id_requesters_id_fk" FOREIGN KEY ("billing_contact_id") REFERENCES "public"."requesters"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
UPDATE companies c SET billing_contact_id = a.contact_id
  FROM company_agreements a
  WHERE a.organisation_id = c.organisation_id AND a.company_id = c.id AND a.contact_id IS NOT NULL
    AND EXISTS (SELECT 1 FROM requesters r WHERE r.id = a.contact_id AND r.company_id = c.id);--> statement-breakpoint
ALTER TABLE "company_agreements" DROP COLUMN "contact_id";