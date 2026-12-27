-- Row-level security for the audit log, like every other table.
ALTER TABLE audit_events ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE audit_events FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON audit_events
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
--> statement-breakpoint
-- Append-only: the app may add and read entries, but never change or remove them.
REVOKE UPDATE, DELETE, TRUNCATE ON audit_events FROM supportmain_app;
