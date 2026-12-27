ALTER TABLE "personal_tasks" ADD COLUMN "reminded_for" timestamp with time zone;--> statement-breakpoint
-- Reminders already due were shown in the browser; do not send them again.
UPDATE "personal_tasks" SET "reminded_for" = "remind_at" WHERE "remind_at" <= now();
--> statement-breakpoint
-- The reminder sweep runs outside any organisation, so row-level security hides which
-- organisations exist. This function runs with the owner's rights and reveals nothing but
-- their IDs; each organisation's reminders are then read inside withOrganisation.
CREATE FUNCTION app_organisation_ids() RETURNS SETOF uuid
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$ SELECT id FROM organisations $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app_organisation_ids() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app_organisation_ids() TO supportmain_app;
