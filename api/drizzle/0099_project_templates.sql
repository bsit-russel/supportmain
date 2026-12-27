CREATE TABLE "project_templates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organisation_id" uuid NOT NULL,
	"name" "citext" NOT NULL,
	"phases" jsonb NOT NULL,
	"created_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_templates_name_unique" UNIQUE("organisation_id","name"),
	CONSTRAINT "project_templates_name" CHECK (length(btrim("project_templates"."name"::text)) BETWEEN 1 AND 100),
	CONSTRAINT "project_templates_phases" CHECK (jsonb_typeof("project_templates"."phases") = 'array')
);
--> statement-breakpoint
ALTER TABLE "time_settings" ADD COLUMN "subtask_time_required" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "project_templates" ADD CONSTRAINT "project_templates_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_templates" ADD CONSTRAINT "project_templates_created_by_fk" FOREIGN KEY ("organisation_id","created_by_user_id") REFERENCES "public"."users"("organisation_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE project_templates ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE project_templates FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON project_templates
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
