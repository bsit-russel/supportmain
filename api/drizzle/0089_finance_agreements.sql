ALTER TABLE "group_abilities" DROP CONSTRAINT "group_abilities_ability";--> statement-breakpoint
ALTER TABLE "company_agreements" ADD COLUMN "name" text;--> statement-breakpoint
ALTER TABLE "company_agreements" ADD COLUMN "amount_cents" bigint;--> statement-breakpoint
ALTER TABLE "company_agreements" ADD COLUMN "billing_cycle" text;--> statement-breakpoint
ALTER TABLE "company_agreements" ADD COLUMN "date_start" date;--> statement-breakpoint
ALTER TABLE "company_agreements" ADD COLUMN "date_end" date;--> statement-breakpoint
ALTER TABLE "company_agreements" ADD COLUMN "cancelled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "company_agreements" ADD COLUMN "contact_id" uuid;--> statement-breakpoint
ALTER TABLE "company_agreements" ADD COLUMN "site_id" uuid;--> statement-breakpoint
ALTER TABLE "company_agreements" ADD COLUMN "department_node_id" uuid;--> statement-breakpoint
ALTER TABLE "company_agreements" ADD COLUMN "subcontractor" text;--> statement-breakpoint
ALTER TABLE "company_agreements" ADD COLUMN "territory" text;--> statement-breakpoint
ALTER TABLE "company_agreements" ADD COLUMN "prorate" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "company_agreements" ADD COLUMN "company_type" text;--> statement-breakpoint
ALTER TABLE "company_agreements" ADD COLUMN "next_invoice_on" date;--> statement-breakpoint
ALTER TABLE "company_agreements" ADD CONSTRAINT "company_agreements_contact_fk" FOREIGN KEY ("organisation_id","contact_id") REFERENCES "public"."requesters"("organisation_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "company_agreements" ADD CONSTRAINT "company_agreements_site_fk" FOREIGN KEY ("organisation_id","site_id") REFERENCES "public"."company_sites"("organisation_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "company_agreements" ADD CONSTRAINT "company_agreements_department_fk" FOREIGN KEY ("organisation_id","department_node_id") REFERENCES "public"."tree_nodes"("organisation_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "company_agreements" ADD CONSTRAINT "company_agreements_cycle" CHECK ("company_agreements"."billing_cycle" IS NULL OR "company_agreements"."billing_cycle" IN ('monthly', 'quarterly', 'yearly', 'once_off'));--> statement-breakpoint
ALTER TABLE "company_agreements" ADD CONSTRAINT "company_agreements_dates" CHECK ("company_agreements"."date_end" IS NULL OR "company_agreements"."date_start" IS NULL OR "company_agreements"."date_end" >= "company_agreements"."date_start");--> statement-breakpoint
ALTER TABLE "company_agreements" ADD CONSTRAINT "company_agreements_amount" CHECK ("company_agreements"."amount_cents" IS NULL OR "company_agreements"."amount_cents" BETWEEN 0 AND 100000000000);--> statement-breakpoint
ALTER TABLE "group_abilities" ADD CONSTRAINT "group_abilities_ability" CHECK ("group_abilities"."ability" IN ('mark_spam', 'finance_view', 'finance_edit'));