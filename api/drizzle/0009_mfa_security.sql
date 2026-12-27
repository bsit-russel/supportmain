-- Row-level security for recovery codes, like every other table.
ALTER TABLE recovery_codes ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE recovery_codes FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON recovery_codes
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
