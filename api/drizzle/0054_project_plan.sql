CREATE TABLE "project_phases" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organisation_id" uuid NOT NULL,
	"work_item_id" uuid NOT NULL,
	"name" text NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_phases_org_id_unique" UNIQUE("organisation_id","id"),
	CONSTRAINT "project_phases_name" CHECK (length(btrim("project_phases"."name")) BETWEEN 1 AND 100)
);
--> statement-breakpoint
CREATE TABLE "project_subtasks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organisation_id" uuid NOT NULL,
	"work_item_id" uuid NOT NULL,
	"phase_id" uuid NOT NULL,
	"title" text NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"owner_user_id" uuid,
	"owner_external" text,
	"due_date" date,
	"due_time" time,
	"scheduled_start" timestamp with time zone,
	"scheduled_end" timestamp with time zone,
	"remind_minutes" integer,
	"reminded_for" timestamp with time zone,
	"done_at" timestamp with time zone,
	"done_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_subtasks_title" CHECK (length(btrim("project_subtasks"."title")) BETWEEN 1 AND 300),
	CONSTRAINT "project_subtasks_one_owner" CHECK ("project_subtasks"."owner_user_id" IS NULL OR "project_subtasks"."owner_external" IS NULL),
	CONSTRAINT "project_subtasks_external_name" CHECK ("project_subtasks"."owner_external" IS NULL OR length(btrim("project_subtasks"."owner_external")) BETWEEN 1 AND 100),
	CONSTRAINT "project_subtasks_due_time" CHECK ("project_subtasks"."due_time" IS NULL OR "project_subtasks"."due_date" IS NOT NULL),
	CONSTRAINT "project_subtasks_schedule_valid" CHECK (("project_subtasks"."scheduled_start" IS NULL) = ("project_subtasks"."scheduled_end" IS NULL)
          AND ("project_subtasks"."scheduled_end" IS NULL OR "project_subtasks"."scheduled_end" > "project_subtasks"."scheduled_start")
          AND ("project_subtasks"."scheduled_start" IS NULL OR "project_subtasks"."owner_user_id" IS NOT NULL)
          AND ("project_subtasks"."remind_minutes" IS NULL OR ("project_subtasks"."scheduled_start" IS NOT NULL
               AND "project_subtasks"."remind_minutes" BETWEEN 0 AND 10080)))
);
--> statement-breakpoint
ALTER TABLE "project_phases" ADD CONSTRAINT "project_phases_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_phases" ADD CONSTRAINT "project_phases_ticket_fk" FOREIGN KEY ("organisation_id","work_item_id") REFERENCES "public"."work_items"("organisation_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_subtasks" ADD CONSTRAINT "project_subtasks_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_subtasks" ADD CONSTRAINT "project_subtasks_phase_fk" FOREIGN KEY ("organisation_id","phase_id") REFERENCES "public"."project_phases"("organisation_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_subtasks" ADD CONSTRAINT "project_subtasks_ticket_fk" FOREIGN KEY ("organisation_id","work_item_id") REFERENCES "public"."work_items"("organisation_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_subtasks" ADD CONSTRAINT "project_subtasks_owner_fk" FOREIGN KEY ("organisation_id","owner_user_id") REFERENCES "public"."users"("organisation_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_subtasks" ADD CONSTRAINT "project_subtasks_done_by_fk" FOREIGN KEY ("organisation_id","done_by_user_id") REFERENCES "public"."users"("organisation_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "project_phases_ticket_idx" ON "project_phases" USING btree ("organisation_id","work_item_id","position");--> statement-breakpoint
CREATE INDEX "project_subtasks_phase_idx" ON "project_subtasks" USING btree ("organisation_id","phase_id","position");--> statement-breakpoint
CREATE INDEX "project_subtasks_ticket_idx" ON "project_subtasks" USING btree ("organisation_id","work_item_id");--> statement-breakpoint
CREATE INDEX "project_subtasks_owner_idx" ON "project_subtasks" USING btree ("organisation_id","owner_user_id");--> statement-breakpoint
-- Row-level security for the plan tables, like every other table.
ALTER TABLE project_phases ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE project_phases FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON project_phases
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
--> statement-breakpoint
ALTER TABLE project_subtasks ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE project_subtasks FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON project_subtasks
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
