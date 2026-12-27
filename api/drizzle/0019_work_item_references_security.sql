-- Row-level security for readable references and their counters, like every other table.
ALTER TABLE work_item_references ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE work_item_references FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON work_item_references
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
--> statement-breakpoint
ALTER TABLE reference_counters ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE reference_counters FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON reference_counters
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
--> statement-breakpoint
-- A reference, once handed out, is never removed or changed, so it can never be reused.
-- Only which reference is current may change (when a ticket becomes a task).
REVOKE UPDATE, DELETE, TRUNCATE ON work_item_references FROM supportmain_app;
--> statement-breakpoint
GRANT UPDATE (is_current) ON work_item_references TO supportmain_app;
--> statement-breakpoint
-- Counters only ever go up.
REVOKE DELETE, TRUNCATE ON reference_counters FROM supportmain_app;
--> statement-breakpoint
ALTER TABLE reference_counters ADD CONSTRAINT reference_counters_positive CHECK (last_number > 0);
