-- Row-level security for the ticket tables, like every other table.
ALTER TABLE ticket_types ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE ticket_types FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON ticket_types
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
--> statement-breakpoint
ALTER TABLE work_items ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE work_items FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON work_items
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
--> statement-breakpoint
ALTER TABLE tickets ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE tickets FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON tickets
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
--> statement-breakpoint
ALTER TABLE tags ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE tags FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON tags
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
--> statement-breakpoint
ALTER TABLE work_item_tags ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE work_item_tags FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON work_item_tags
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
--> statement-breakpoint
-- The starting ticket types for organisations that already exist (new ones get them at setup).
INSERT INTO ticket_types (organisation_id, name, position)
SELECT o.id, t.name, t.position
FROM organisations o
CROSS JOIN (VALUES ('Question', 1), ('Incident', 2), ('Service request', 3), ('Problem', 4)) AS t(name, position)
ON CONFLICT DO NOTHING;
