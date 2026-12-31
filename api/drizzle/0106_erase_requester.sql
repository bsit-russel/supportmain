-- Deleting a customer contact's personal data (POPIA and similar laws).
--
-- The audit log and ticket history are append-only: the app role can't change them. This one
-- function is the controlled way round that. It takes only a contact's ID (never text from the
-- caller), replaces that contact's own name and email address in those two tables, never
-- removes a row, and marks the contact as deleted in the same step.

-- A copy of a JSON value without the person: their name where it sits beside their ID, and
-- their email address wherever it appears.
CREATE FUNCTION app_erase_json(value jsonb, person text, email_pattern text) RETURNS jsonb
  LANGUAGE plpgsql IMMUTABLE SET search_path = public, pg_temp AS $$
DECLARE
  result jsonb;
BEGIN
  IF value IS NULL THEN
    RETURN NULL;
  ELSIF jsonb_typeof(value) = 'object' THEN
    SELECT COALESCE(jsonb_object_agg(e.key, app_erase_json(e.value, person, email_pattern)), '{}')
      INTO result FROM jsonb_each(value) e;
    IF result ->> 'id' = person AND result ? 'name' THEN
      result := jsonb_set(result, '{name}', '"Former contact"');
    END IF;
    RETURN result;
  ELSIF jsonb_typeof(value) = 'array' THEN
    SELECT COALESCE(jsonb_agg(app_erase_json(a.item, person, email_pattern) ORDER BY a.n), '[]')
      INTO result FROM jsonb_array_elements(value) WITH ORDINALITY a(item, n);
    RETURN result;
  ELSIF jsonb_typeof(value) = 'string' THEN
    RETURN to_jsonb(regexp_replace(value #>> '{}', email_pattern, '\1Former contact', 'gi'));
  END IF;
  RETURN value;
END $$;
--> statement-breakpoint
CREATE FUNCTION app_erase_requester(
  person uuid, actor uuid, real_actor uuid, messages_removed int, files_removed int
) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  org uuid := app_organisation_id();
  old_email text;
  old_name text;
  pattern text;
  name_pattern text;
  quoted text;
  staff_too boolean;
BEGIN
  -- Row-level security may not apply to the function's owner, so every statement names the
  -- organisation itself.
  SELECT r.email::text, btrim(r.display_name) INTO old_email, old_name FROM requesters r
   WHERE r.id = person AND r.organisation_id = org AND r.erased_at IS NULL
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'No such contact';
  END IF;
  -- The function rewrites append-only tables, so it takes nothing that isn't plainly a
  -- contact: a whole email address, and an ID that isn't a staff member's.
  IF old_email !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'
     OR EXISTS (SELECT 1 FROM users u WHERE u.id = person) THEN
    RAISE EXCEPTION 'Not a contact';
  END IF;
  -- Someone on the staff may log tickets under the same address; their account records stay.
  staff_too := EXISTS (SELECT 1 FROM users u WHERE u.organisation_id = org
                         AND lower(u.email::text) = lower(old_email) AND u.status <> 'deleted');
  -- The whole address only: not the end of a longer one, nor the start of a longer domain.
  pattern := '(^|[^[:alnum:]._%+!#$&*/=?^`{|}~''-]|(?:^|[^[:alnum:]])'')'
    || regexp_replace(old_email, '([^[:alnum:]@_-])', '\\\1', 'g')
    || '(?![[:alnum:]-]|\.[[:alnum:]])';
  -- The address as it is written inside JSON, to skip rows that can't hold it.
  quoted := lower(trim(both '"' from to_jsonb(old_email)::text));

  UPDATE work_item_events e
     SET from_value = app_erase_json(e.from_value, person::text, pattern),
         to_value = app_erase_json(e.to_value, person::text, pattern)
   WHERE e.organisation_id = org
     AND (position(person::text IN concat(e.from_value, e.to_value)) > 0
       OR position(quoted IN lower(concat(e.from_value, e.to_value))) > 0);

  -- Subjects, escalation notes and plan changes are plain text, so on this person's own
  -- tickets their full name is replaced there too. Very short names are left alone.
  IF length(old_name) >= 3 THEN
    name_pattern := '(^|[^[:alnum:]])'
      || regexp_replace(old_name, '([^[:alnum:]_ ])', '\\\1', 'g')
      || '(?![[:alnum:]])';
    UPDATE work_item_events e
       SET from_value = app_erase_json(e.from_value, person::text, name_pattern),
           to_value = app_erase_json(e.to_value, person::text, name_pattern)
     WHERE e.organisation_id = org
       AND e.change IN ('subject', 'escalated', 'plan')
       AND e.work_item_id IN (
         SELECT w.id FROM work_items w WHERE w.organisation_id = org AND w.requester_id = person
         UNION SELECT m.work_item_id FROM messages m
           WHERE m.organisation_id = org AND m.author_requester_id = person
         UNION SELECT c.work_item_id FROM ticket_contacts c
           WHERE c.organisation_id = org AND c.requester_id = person
         UNION SELECT c.work_item_id FROM ticket_cc c
           WHERE c.organisation_id = org AND c.email = old_email);
  END IF;

  UPDATE audit_events a
     SET details = app_erase_json(a.details, person::text, pattern)
   WHERE a.organisation_id = org
     AND position(quoted IN lower(a.details::text)) > 0
     AND NOT (staff_too AND (a.target_type IS NOT DISTINCT FROM 'user'
                             OR a.action LIKE 'sign_in%'));

  -- File names often carry a name. The files themselves are deleted by the app afterwards.
  UPDATE attachments f
     SET file_name = 'removed', scan_status = 'removed'
    FROM messages m
   WHERE m.id = f.message_id AND m.organisation_id = org AND f.organisation_id = org
     AND m.author_requester_id = person;

  UPDATE requesters r
     SET email = 'deleted-' || r.id || '@deleted.invalid', display_name = 'Former contact',
         phone = NULL, vip = false, erased_at = now()
   WHERE r.id = person AND r.organisation_id = org;

  -- Written here so that the logs are never rewritten without saying so.
  INSERT INTO audit_events (organisation_id, actor_user_id, real_actor_user_id, action,
                            target_type, target_id, details)
  VALUES (org, actor, real_actor, 'contact.erased', 'contact', person,
          jsonb_build_object('messagesRemoved', messages_removed, 'filesRemoved', files_removed));
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app_erase_requester(uuid, uuid, uuid, int, int) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app_erase_requester(uuid, uuid, uuid, int, int) TO supportmain_app;
