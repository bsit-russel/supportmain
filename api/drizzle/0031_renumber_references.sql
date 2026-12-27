-- References move to the dated style (261210-0001: the day it was made and that day's count).
-- Existing items get a dated reference for the day they were created, counted in creation
-- order; their old reference (T-1001) stays as a former one, so it still finds them.
CREATE TEMPORARY TABLE dated_references ON COMMIT DROP AS
SELECT r.organisation_id, r.prefix, r.work_item_id,
       to_char(w.created_at AT TIME ZONE o.time_zone, 'YYMMDD')::bigint * 10000
         + row_number() OVER (
             PARTITION BY r.organisation_id, r.prefix,
                          to_char(w.created_at AT TIME ZONE o.time_zone, 'YYMMDD')
             ORDER BY w.created_at, w.id) AS number
FROM work_item_references r
JOIN work_items w ON w.id = r.work_item_id
JOIN organisations o ON o.id = r.organisation_id
WHERE r.is_current AND r.number < 1000000000;
--> statement-breakpoint
UPDATE work_item_references r SET is_current = false
FROM dated_references d WHERE r.work_item_id = d.work_item_id AND r.is_current;
--> statement-breakpoint
INSERT INTO work_item_references (organisation_id, prefix, number, work_item_id)
SELECT organisation_id, prefix, number, work_item_id FROM dated_references;
--> statement-breakpoint
-- Each counter carries on from the newest dated number.
UPDATE reference_counters c SET last_number = m.number
FROM (SELECT organisation_id, prefix, max(number) AS number
      FROM work_item_references WHERE number >= 1000000000
      GROUP BY organisation_id, prefix) m
WHERE c.organisation_id = m.organisation_id AND c.prefix = m.prefix;
