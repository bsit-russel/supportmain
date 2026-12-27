CREATE TABLE "ticket_contacts" (
	"organisation_id" uuid NOT NULL,
	"work_item_id" uuid NOT NULL,
	"requester_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ticket_contacts_work_item_id_requester_id_pk" PRIMARY KEY("work_item_id","requester_id")
);
--> statement-breakpoint
ALTER TABLE "tickets" ADD COLUMN "company_id" uuid;--> statement-breakpoint
ALTER TABLE "ticket_contacts" ADD CONSTRAINT "ticket_contacts_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_contacts" ADD CONSTRAINT "ticket_contacts_work_item_fk" FOREIGN KEY ("organisation_id","work_item_id") REFERENCES "public"."work_items"("organisation_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_contacts" ADD CONSTRAINT "ticket_contacts_requester_fk" FOREIGN KEY ("organisation_id","requester_id") REFERENCES "public"."requesters"("organisation_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ticket_contacts_requester_idx" ON "ticket_contacts" USING btree ("organisation_id","requester_id");--> statement-breakpoint
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_company_fk" FOREIGN KEY ("organisation_id","company_id") REFERENCES "public"."companies"("organisation_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "tickets_company_idx" ON "tickets" USING btree ("organisation_id","company_id");--> statement-breakpoint
-- Row-level security for project ticket contacts, like every other table.
ALTER TABLE ticket_contacts ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE ticket_contacts FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON ticket_contacts
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
--> statement-breakpoint
-- Project tickets belong to a customer company. Those made before this take their
-- requester's company; any whose requester has none are left for someone to choose.
UPDATE "tickets" tk SET "company_id" = rq."company_id"
  FROM "work_items" w JOIN "requesters" rq ON rq."id" = w."requester_id"
  WHERE w."id" = tk."work_item_id" AND tk."kind" = 'project' AND tk."company_id" IS NULL;
