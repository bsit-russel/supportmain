-- Row-level security for sessions, like every other table.
ALTER TABLE sessions ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE sessions FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON sessions
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
--> statement-breakpoint
-- Signing in happens before any organisation is known. While SupportMain serves a single
-- organisation, sign-in uses the only one there is. This function runs with the owner's
-- rights so it can see past row-level security, and it reveals nothing but that one ID
-- (NULL when there are no organisations yet, or more than one). When several organisations
-- are served, each desk address will map to its organisation instead.
CREATE FUNCTION app_default_organisation_id() RETURNS uuid
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$ SELECT CASE WHEN count(*) = 1 THEN min(id::text)::uuid END FROM organisations $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app_default_organisation_id() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app_default_organisation_id() TO supportmain_app;
