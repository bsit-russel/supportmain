-- A shorter starting list of ticket types: Question,
-- Service request and Fault. Incident and Problem are retired rather than deleted, so
-- tickets that already have them keep them; admins can bring them back later.
INSERT INTO ticket_types (organisation_id, name, position)
SELECT o.id, 'Fault', 3 FROM organisations o
ON CONFLICT (organisation_id, name) DO UPDATE SET retired_at = NULL, position = 3;
--> statement-breakpoint
UPDATE ticket_types SET position = 2 WHERE name = 'Service request';
--> statement-breakpoint
UPDATE ticket_types SET retired_at = now(), position = position + 10
WHERE name IN ('Incident', 'Problem') AND retired_at IS NULL;
