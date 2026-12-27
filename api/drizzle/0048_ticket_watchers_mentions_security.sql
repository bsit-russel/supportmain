-- Row-level security for ticket watchers and mentions, like every other table.
ALTER TABLE ticket_watchers ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE ticket_watchers FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON ticket_watchers
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
--> statement-breakpoint
ALTER TABLE message_mentions ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE message_mentions FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON message_mentions
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
--> statement-breakpoint
-- Mentions are part of the record of a note: added, never changed or removed.
REVOKE UPDATE, DELETE, TRUNCATE ON message_mentions FROM supportmain_app;
