-- First-run setup happens before any organisation exists, so row-level security hides the
-- answer to "is there one yet?". This function runs with the owner's rights and reveals only
-- that yes or no.
CREATE FUNCTION app_setup_needed() RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$ SELECT NOT EXISTS (SELECT 1 FROM organisations) $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app_setup_needed() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app_setup_needed() TO supportmain_app;
