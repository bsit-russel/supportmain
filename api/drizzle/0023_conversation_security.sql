-- Row-level security for the conversation, like every other table.
ALTER TABLE messages ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE messages FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON messages
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
--> statement-breakpoint
ALTER TABLE attachments ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE attachments FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON attachments
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
--> statement-breakpoint
-- The conversation is a permanent record: the app can add to it but not remove from it.
-- (Deleting a person's data on request, for POPIA, will get its own controlled route.)
REVOKE DELETE, TRUNCATE ON messages, attachments FROM supportmain_app;
--> statement-breakpoint
REVOKE UPDATE ON attachments FROM supportmain_app;
