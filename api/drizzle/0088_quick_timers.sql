CREATE TABLE "quick_timers" (
	"organisation_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"fires_at" timestamp with time zone,
	"remaining_ms" integer,
	"notified_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "quick_timers_pk" PRIMARY KEY("organisation_id","user_id"),
	CONSTRAINT "quick_timers_kind_check" CHECK ("quick_timers"."kind" IN ('countdown', 'alarm')),
	CONSTRAINT "quick_timers_state_check" CHECK (("quick_timers"."fires_at" IS NOT NULL) <> ("quick_timers"."remaining_ms" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "quick_timers" ADD CONSTRAINT "quick_timers_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quick_timers" ADD CONSTRAINT "quick_timers_user_fk" FOREIGN KEY ("organisation_id","user_id") REFERENCES "public"."users"("organisation_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE quick_timers ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE quick_timers FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON quick_timers
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
