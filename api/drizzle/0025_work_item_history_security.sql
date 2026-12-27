-- Row-level security for ticket history, like every other table.
ALTER TABLE work_item_events ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE work_item_events FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON work_item_events
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
--> statement-breakpoint
-- Append-only: history can be added to and read, never changed or removed.
REVOKE UPDATE, DELETE, TRUNCATE ON work_item_events FROM supportmain_app;
