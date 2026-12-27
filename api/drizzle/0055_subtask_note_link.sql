ALTER TABLE "messages" ADD COLUMN "project_subtask_id" uuid;--> statement-breakpoint
-- Completion notes written before this column existed: link them to their subtask by the
-- heading they carry (title and phase on the same ticket).
UPDATE "messages" m SET "project_subtask_id" = st."id"
  FROM "project_subtasks" st JOIN "project_phases" p ON p."id" = st."phase_id"
  WHERE m."work_item_id" = st."work_item_id" AND m."kind" = 'note'
    AND m."project_subtask_id" IS NULL AND st."done_at" IS NOT NULL
    AND m."body" LIKE 'Subtask complete: “' || replace(replace(replace(st."title", '\', '\\'), '%', '\%'), '_', '\_') || '” (' || replace(replace(replace(p."name", '\', '\\'), '%', '\%'), '_', '\_') || E')\n\n%';
