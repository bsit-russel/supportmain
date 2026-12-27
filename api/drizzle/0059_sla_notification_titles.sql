-- SLA warnings were renamed on 18 December 2026: 80% is yellow, 90% is amber, breached is red.
-- Warnings sent under the old names (before 10:29 UTC that day, while it was only being tested)
-- are renamed to match, so the bell colours them correctly.
UPDATE "notifications"
SET "title" = CASE
  WHEN "title" LIKE 'SLA amber: %' THEN 'SLA yellow: ' || substr("title", 12)
  WHEN "title" LIKE 'SLA red: %' THEN 'SLA amber: ' || substr("title", 10)
END
WHERE "kind" = 'sla'
  AND "created_at" < '2026-12-18 10:29:00+00'
  AND ("title" LIKE 'SLA amber: %' OR "title" LIKE 'SLA red: %');
