-- Row-level security for password reset links, like every other table.
ALTER TABLE password_reset_tokens ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE password_reset_tokens FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON password_reset_tokens
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
