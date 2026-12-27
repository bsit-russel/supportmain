CREATE TABLE "group_abilities" (
	"organisation_id" uuid NOT NULL,
	"ability" text NOT NULL,
	"grp" text NOT NULL,
	"allowed" boolean NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "group_abilities_organisation_id_ability_grp_pk" PRIMARY KEY("organisation_id","ability","grp"),
	CONSTRAINT "group_abilities_ability" CHECK ("group_abilities"."ability" IN ('mark_spam')),
	CONSTRAINT "group_abilities_group" CHECK ("group_abilities"."grp" IN ('c_level', 'executive', 'lead', 'team_lead', 'coordinator', 'member', 'project_work'))
);
--> statement-breakpoint
ALTER TABLE "group_abilities" ADD CONSTRAINT "group_abilities_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE group_abilities ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE group_abilities FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON group_abilities
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
