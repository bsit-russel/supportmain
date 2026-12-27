-- Row-level security for canned responses, like every other table.
ALTER TABLE canned_responses ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE canned_responses FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON canned_responses
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
