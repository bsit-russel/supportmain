-- Row-level security for companies and requesters, like every other table.
ALTER TABLE companies ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE companies FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON companies
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
--> statement-breakpoint
ALTER TABLE company_domains ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE company_domains FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON company_domains
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
--> statement-breakpoint
ALTER TABLE requesters ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE requesters FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON requesters
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
