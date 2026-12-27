CREATE TABLE "visibility_rules" (
	"organisation_id" uuid NOT NULL,
	"grp" text NOT NULL,
	"kind" "ticket_kind" NOT NULL,
	"can_see" boolean DEFAULT true NOT NULL,
	"can_open" boolean DEFAULT true NOT NULL,
	"can_edit" boolean DEFAULT true NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "visibility_rules_organisation_id_grp_kind_pk" PRIMARY KEY("organisation_id","grp","kind"),
	CONSTRAINT "visibility_rules_group" CHECK ("visibility_rules"."grp" IN ('c_level', 'executive', 'lead', 'team_lead', 'coordinator', 'member', 'project_work')),
	CONSTRAINT "visibility_rules_order" CHECK (("visibility_rules"."can_open" OR NOT "visibility_rules"."can_edit") AND ("visibility_rules"."can_see" OR NOT "visibility_rules"."can_open"))
);
--> statement-breakpoint
ALTER TABLE "tree_nodes" ADD COLUMN "project_work" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "project_work" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "visibility_rules" ADD CONSTRAINT "visibility_rules_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE visibility_rules ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE visibility_rules FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON visibility_rules
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
