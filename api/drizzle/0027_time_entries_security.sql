-- Row-level security for time entries, like every other table.
ALTER TABLE time_entries ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE time_entries FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON time_entries
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
