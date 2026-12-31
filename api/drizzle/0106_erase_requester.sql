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
CREATE FUNCTION app_erase_requester(person uuid) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  org uuid := app_organisation_id();
  old_email text;
  pattern text;
BEGIN
  -- Row-level security may not apply to the function's owner, so every statement names the
  -- organisation itself.
  SELECT r.email::text INTO old_email FROM requesters r
   WHERE r.id = person AND r.organisation_id = org AND r.erased_at IS NULL
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'No such contact';
  END IF;
  -- The whole address only: not the end of a longer one, nor the start of a longer domain.
  pattern := '(^|[^A-Za-z0-9._%+-])'
    || regexp_replace(old_email, '([^A-Za-z0-9@_-])', '\\\1', 'g')
    || '(?![A-Za-z0-9-]|\.[A-Za-z0-9])';

  UPDATE work_item_events e
     SET from_value = app_erase_json(e.from_value, person::text, pattern),
         to_value = app_erase_json(e.to_value, person::text, pattern)
   WHERE e.organisation_id = org
     AND (app_erase_json(e.from_value, person::text, pattern) IS DISTINCT FROM e.from_value
       OR app_erase_json(e.to_value, person::text, pattern) IS DISTINCT FROM e.to_value);

  UPDATE audit_events a
     SET details = app_erase_json(a.details, person::text, pattern)
   WHERE a.organisation_id = org
     AND app_erase_json(a.details, person::text, pattern) IS DISTINCT FROM a.details;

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
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app_erase_requester(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app_erase_requester(uuid) TO supportmain_app;
