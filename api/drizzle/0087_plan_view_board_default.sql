ALTER TABLE "user_settings" ALTER COLUMN "plan_view" SET DEFAULT 'board';--> statement-breakpoint
-- The list was only ever the default, so people who were testing it start on the board too.
UPDATE "user_settings" SET "plan_view" = 'board' WHERE "plan_view" = 'list';
