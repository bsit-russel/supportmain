CREATE TABLE "sla_calendars" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organisation_id" uuid NOT NULL,
	"company_id" uuid,
	"week" jsonb NOT NULL,
	"skip_holidays" boolean DEFAULT true NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sla_calendars_unique" UNIQUE NULLS NOT DISTINCT("organisation_id","company_id")
);
--> statement-breakpoint
CREATE TABLE "sla_settings" (
	"organisation_id" uuid PRIMARY KEY NOT NULL,
	"amber_percent" integer DEFAULT 80 NOT NULL,
	"red_percent" integer DEFAULT 90 NOT NULL,
	"amber_notify" text[] NOT NULL,
	"red_notify" text[] NOT NULL,
	"breach_notify" text[] NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sla_targets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organisation_id" uuid NOT NULL,
	"company_id" uuid,
	"priority" "work_item_priority" NOT NULL,
	"response_minutes" integer NOT NULL,
	"resolution_minutes" integer NOT NULL,
	"clock" text DEFAULT 'hours' NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sla_targets_unique" UNIQUE NULLS NOT DISTINCT("organisation_id","company_id","priority"),
	CONSTRAINT "sla_targets_clock" CHECK ("sla_targets"."clock" IN ('hours', 'always')),
	CONSTRAINT "sla_targets_minutes" CHECK ("sla_targets"."response_minutes" > 0 AND "sla_targets"."resolution_minutes" >= "sla_targets"."response_minutes"
          AND "sla_targets"."resolution_minutes" <= 525600)
);
--> statement-breakpoint
CREATE TABLE "ticket_sla" (
	"organisation_id" uuid NOT NULL,
	"work_item_id" uuid NOT NULL,
	"response_minutes" integer NOT NULL,
	"resolution_minutes" integer NOT NULL,
	"always" boolean DEFAULT false NOT NULL,
	"first_response_at" timestamp with time zone,
	"response_amber_at" timestamp with time zone,
	"response_red_at" timestamp with time zone,
	"response_due_at" timestamp with time zone,
	"resolution_amber_at" timestamp with time zone,
	"resolution_red_at" timestamp with time zone,
	"resolution_due_at" timestamp with time zone,
	"response_stage" integer DEFAULT 0 NOT NULL,
	"resolution_stage" integer DEFAULT 0 NOT NULL,
	"response_breached" boolean,
	"resolution_breached" boolean,
	"response_used_ms" bigint DEFAULT 0 NOT NULL,
	"resolution_used_ms" bigint DEFAULT 0 NOT NULL,
	"stale" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ticket_sla_pk" PRIMARY KEY("organisation_id","work_item_id")
);
--> statement-breakpoint
CREATE TABLE "ticket_sla_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organisation_id" uuid NOT NULL,
	"work_item_id" uuid NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	CONSTRAINT "ticket_sla_runs_order" CHECK ("ticket_sla_runs"."ended_at" IS NULL OR "ticket_sla_runs"."ended_at" >= "ticket_sla_runs"."started_at")
);
--> statement-breakpoint
ALTER TABLE "sla_calendars" ADD CONSTRAINT "sla_calendars_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sla_calendars" ADD CONSTRAINT "sla_calendars_company_fk" FOREIGN KEY ("organisation_id","company_id") REFERENCES "public"."companies"("organisation_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sla_settings" ADD CONSTRAINT "sla_settings_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sla_targets" ADD CONSTRAINT "sla_targets_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sla_targets" ADD CONSTRAINT "sla_targets_company_fk" FOREIGN KEY ("organisation_id","company_id") REFERENCES "public"."companies"("organisation_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_sla" ADD CONSTRAINT "ticket_sla_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_sla" ADD CONSTRAINT "ticket_sla_work_item_fk" FOREIGN KEY ("organisation_id","work_item_id") REFERENCES "public"."work_items"("organisation_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_sla_runs" ADD CONSTRAINT "ticket_sla_runs_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_sla_runs" ADD CONSTRAINT "ticket_sla_runs_work_item_fk" FOREIGN KEY ("organisation_id","work_item_id") REFERENCES "public"."work_items"("organisation_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ticket_sla_response_warn_idx" ON "ticket_sla" USING btree ("response_amber_at") WHERE "ticket_sla"."response_stage" < 3;--> statement-breakpoint
CREATE INDEX "ticket_sla_resolution_warn_idx" ON "ticket_sla" USING btree ("resolution_amber_at") WHERE "ticket_sla"."resolution_stage" < 3;--> statement-breakpoint
CREATE INDEX "ticket_sla_stale_idx" ON "ticket_sla" USING btree ("organisation_id","stale");--> statement-breakpoint
CREATE INDEX "ticket_sla_runs_item_idx" ON "ticket_sla_runs" USING btree ("organisation_id","work_item_id","started_at");--> statement-breakpoint
CREATE UNIQUE INDEX "ticket_sla_runs_one_open" ON "ticket_sla_runs" USING btree ("work_item_id") WHERE "ticket_sla_runs"."ended_at" IS NULL;--> statement-breakpoint
ALTER TABLE sla_targets ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE sla_targets FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON sla_targets
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
--> statement-breakpoint
ALTER TABLE sla_calendars ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE sla_calendars FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON sla_calendars
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
--> statement-breakpoint
ALTER TABLE sla_settings ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE sla_settings FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON sla_settings
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
--> statement-breakpoint
ALTER TABLE ticket_sla ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE ticket_sla FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON ticket_sla
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
--> statement-breakpoint
ALTER TABLE ticket_sla_runs ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE ticket_sla_runs FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON ticket_sla_runs
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
