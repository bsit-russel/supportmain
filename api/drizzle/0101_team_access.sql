CREATE TABLE "node_ticket_access" (
	"organisation_id" uuid NOT NULL,
	"node_id" uuid NOT NULL,
	"target_node_id" uuid NOT NULL,
	"can_open" boolean DEFAULT false NOT NULL,
	"can_edit" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "node_ticket_access_organisation_id_node_id_target_node_id_pk" PRIMARY KEY("organisation_id","node_id","target_node_id"),
	CONSTRAINT "node_ticket_access_not_self" CHECK ("node_ticket_access"."node_id" <> "node_ticket_access"."target_node_id"),
	CONSTRAINT "node_ticket_access_order" CHECK ("node_ticket_access"."can_open" OR NOT "node_ticket_access"."can_edit")
);
--> statement-breakpoint
ALTER TABLE "group_abilities" DROP CONSTRAINT "group_abilities_ability";--> statement-breakpoint
ALTER TABLE "visibility_rules" DROP CONSTRAINT "visibility_rules_group";--> statement-breakpoint
ALTER TABLE "tree_nodes" ADD COLUMN "works_service" boolean;--> statement-breakpoint
ALTER TABLE "tree_nodes" ADD COLUMN "works_projects" boolean;--> statement-breakpoint
ALTER TABLE "node_ticket_access" ADD CONSTRAINT "node_ticket_access_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "node_ticket_access" ADD CONSTRAINT "node_ticket_access_node_fk" FOREIGN KEY ("organisation_id","node_id") REFERENCES "public"."tree_nodes"("organisation_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "node_ticket_access" ADD CONSTRAINT "node_ticket_access_target_fk" FOREIGN KEY ("organisation_id","target_node_id") REFERENCES "public"."tree_nodes"("organisation_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "group_abilities" ADD CONSTRAINT "group_abilities_ability" CHECK ("group_abilities"."ability" IN ('mark_spam', 'finance_view', 'finance_edit', 'manage_customers'));--> statement-breakpoint
ALTER TABLE "visibility_rules" ADD CONSTRAINT "visibility_rules_group" CHECK ("visibility_rules"."grp" IN ('c_level', 'executive', 'lead', 'team_lead', 'coordinator', 'member', 'service_work', 'project_work'));--> statement-breakpoint
ALTER TABLE node_ticket_access ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE node_ticket_access FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON node_ticket_access
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
--> statement-breakpoint
-- The Project work group's row covered both kinds of ticket. It is now two rows, one per
-- switch, so its service half moves to the new Service work row.
UPDATE visibility_rules SET grp = 'service_work' WHERE grp = 'project_work' AND kind = 'service';
--> statement-breakpoint
-- A group marked as doing project work keeps exactly what the mark gave it: both switches on.
UPDATE tree_nodes SET works_service = true, works_projects = true WHERE project_work;
