CREATE TYPE "public"."ticket_kind" AS ENUM('service', 'project');--> statement-breakpoint
ALTER TABLE "tickets" ADD COLUMN "kind" "ticket_kind" DEFAULT 'service' NOT NULL;--> statement-breakpoint
-- Every ticket carries a Project or Service tag that can't be removed (reporting depends on
-- it). Tickets that already exist are all service tickets.
-- Tag names ignore capitals, so a tag typed earlier as "service" is renamed to the right form.
UPDATE "tags" SET "name" = 'Service' WHERE "name" = 'Service';
--> statement-breakpoint
UPDATE "tags" SET "name" = 'Project' WHERE "name" = 'Project';
--> statement-breakpoint
INSERT INTO "tags" ("organisation_id", "name")
  SELECT DISTINCT "organisation_id", 'Service' FROM "tickets"
  ON CONFLICT ("organisation_id", "name") DO NOTHING;
--> statement-breakpoint
INSERT INTO "work_item_tags" ("organisation_id", "work_item_id", "tag_id")
  SELECT t."organisation_id", t."work_item_id", g."id"
  FROM "tickets" t
  JOIN "tags" g ON g."organisation_id" = t."organisation_id" AND g."name" = 'Service'
  ON CONFLICT DO NOTHING;
