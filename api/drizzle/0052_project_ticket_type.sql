ALTER TABLE "ticket_types" ADD COLUMN "is_project" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "ticket_types_one_project_idx" ON "ticket_types" USING btree ("organisation_id") WHERE "ticket_types"."is_project";--> statement-breakpoint
-- Every organisation gets the built-in Project type. A type an admin already called Project
-- is renamed out of the way first.
UPDATE "ticket_types" SET "name" = 'Project (old)' WHERE "name" = 'Project' AND NOT "is_project";
--> statement-breakpoint
INSERT INTO "ticket_types" ("organisation_id", "name", "position", "is_project")
  SELECT o."id", 'Project',
         COALESCE((SELECT max(t."position") FROM "ticket_types" t WHERE t."organisation_id" = o."id"), 0) + 1,
         true
  FROM "organisations" o
  WHERE NOT EXISTS (SELECT 1 FROM "ticket_types" t WHERE t."organisation_id" = o."id" AND t."is_project");
--> statement-breakpoint
-- Project tickets made before this (days old, all test data) get the Project type.
UPDATE "tickets" tk SET "type_id" = pt."id"
  FROM "ticket_types" pt
  WHERE tk."kind" = 'project' AND pt."organisation_id" = tk."organisation_id" AND pt."is_project";
