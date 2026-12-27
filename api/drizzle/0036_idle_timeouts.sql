CREATE TABLE "idle_timeouts" (
	"organisation_id" uuid NOT NULL,
	"role" text NOT NULL,
	"minutes" integer NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "idle_timeouts_organisation_id_role_pk" PRIMARY KEY("organisation_id","role"),
	CONSTRAINT "idle_timeouts_role" CHECK ("idle_timeouts"."role" IN ('global_admin', 'lead', 'team_lead', 'coordinator', 'member')),
	CONSTRAINT "idle_timeouts_minutes" CHECK ("idle_timeouts"."minutes" BETWEEN 5 AND 1440)
);
--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "end_reason" text;--> statement-breakpoint
ALTER TABLE "idle_timeouts" ADD CONSTRAINT "idle_timeouts_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
-- Row-level security for idle timeouts, like every other table.
ALTER TABLE idle_timeouts ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE idle_timeouts FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON idle_timeouts
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
--> statement-breakpoint
-- How many minutes a person can be inactive before being signed out: the shortest time of
-- all their roles. Everyone in a team, and everyone with no role at all, counts as a member.
-- A role with no row in idle_timeouts uses the default passed in. Runs with the caller's
-- rights, so row-level security keeps it to the current organisation.
CREATE FUNCTION session_idle_minutes(p_user uuid, p_default integer) RETURNS integer
  LANGUAGE sql STABLE
  SET search_path = public, pg_temp
  AS $$
    SELECT min(COALESCE(t.minutes, p_default))
    FROM (
      SELECT g.role::text AS role FROM role_grants g WHERE g.user_id = p_user
      UNION
      SELECT 'member'
      WHERE EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = p_user)
         OR NOT EXISTS (SELECT 1 FROM role_grants g WHERE g.user_id = p_user)
    ) r
    LEFT JOIN idle_timeouts t ON t.role = r.role
  $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION session_idle_minutes(uuid, integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION session_idle_minutes(uuid, integer) TO supportmain_app;
