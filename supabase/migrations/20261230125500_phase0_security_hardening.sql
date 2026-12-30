-- Phase 0 Security Hardening Migration
-- Goals:
--   1. Replace hardcoded-JWT HTTP triggers with Vault-backed x-webhook-secret calls
--      and fix the infinite UPDATE loop on trigger_analyze_signal.
--   2. Enforce auth.uid() checks, search_path = '', input bounds, and least-privilege
--      EXECUTE grants on all public functions.
--   3. Tighten RLS policies on users, teams, and swipes; remove duplicate policies;
--      add column-immutability triggers so clients cannot tamper with privileged fields.
--   4. Revoke anonymous and dangerous DDL/trigger table privileges.
--   5. Preserve full backwards compatibility with the published Play Store app.
--
-- PREREQUISITE before relying on triggers in production:
--   1. Store the shared secret in Supabase Vault under name 'webhook_secret':
--        SELECT vault.create_secret('<STRONG_RANDOM_SECRET>', 'webhook_secret');
--   2. Set the matching Edge Function secret:
--        npx supabase secrets set WEBHOOK_SECRET=<STRONG_RANDOM_SECRET>
--   If 'webhook_secret' is not yet present in Vault, triggers log a WARNING and
--   skip the HTTP call rather than blocking user writes in the live app.

BEGIN;

-- ============================================================================
-- 1. Webhook dispatcher (Vault-backed, no hardcoded JWTs, no infinite loops)
-- ============================================================================

DROP TRIGGER IF EXISTS "notify-swipe" ON public.swipes;
DROP TRIGGER IF EXISTS "notify-new-team" ON public.teams;
DROP TRIGGER IF EXISTS trigger_analyze_signal ON public.teams;
DROP TRIGGER IF EXISTS trigger_analyze_signal_insert ON public.teams;
DROP TRIGGER IF EXISTS trigger_analyze_signal_update ON public.teams;

CREATE OR REPLACE FUNCTION public.dispatch_edge_webhook()
  RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = ''
  AS $function$
DECLARE
  v_function_name text := TG_ARGV[0];
  v_secret        text;
  v_base_url      text;
  v_payload       jsonb;
BEGIN
  IF v_function_name IS NULL OR v_function_name = '' THEN
    RAISE WARNING 'dispatch_edge_webhook called without target function name on trigger %', TG_NAME;
    RETURN NEW;
  END IF;

  BEGIN
    SELECT ds.decrypted_secret
      INTO v_secret
      FROM vault.decrypted_secrets ds
     WHERE ds.name = 'webhook_secret'
     LIMIT 1;

    SELECT ds.decrypted_secret
      INTO v_base_url
      FROM vault.decrypted_secrets ds
     WHERE ds.name = 'edge_functions_base_url'
     LIMIT 1;
  EXCEPTION
    WHEN undefined_table OR invalid_schema_name THEN
      RAISE WARNING 'Supabase Vault is unavailable; skipping webhook %', TG_NAME;
      RETURN NEW;
  END;

  IF v_secret IS NULL OR v_secret = '' THEN
    RAISE WARNING 'Vault secret "webhook_secret" is not set; skipping webhook %', TG_NAME;
    RETURN NEW;
  END IF;

  v_base_url := COALESCE(
    NULLIF(v_base_url, ''),
    'https://dqkosculnetevsqxbfyf.supabase.co/functions/v1'
  );

  IF v_function_name = 'analyze-signal' THEN
    -- Send only the record ID; analyze-signal re-fetches trusted fields from DB.
    v_payload := jsonb_build_object(
      'type', TG_OP,
      'table', TG_TABLE_NAME,
      'schema', TG_TABLE_SCHEMA,
      'record', jsonb_build_object('id', NEW.id)
    );
  ELSE
    v_payload := jsonb_build_object(
      'type', TG_OP,
      'table', TG_TABLE_NAME,
      'schema', TG_TABLE_SCHEMA,
      'record', to_jsonb(NEW) - 'requirement_embedding' - 'profile_embedding',
      'old_record', CASE
        WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) - 'requirement_embedding' - 'profile_embedding'
        ELSE NULL
      END
    );
  END IF;

  PERFORM net.http_post(
    url := rtrim(v_base_url, '/') || '/' || v_function_name,
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-webhook-secret', v_secret
    ),
    body := v_payload,
    timeout_milliseconds := 5000
  );

  RETURN NEW;
END;
$function$;

CREATE TRIGGER "notify-swipe"
  AFTER INSERT OR UPDATE ON public.swipes
  FOR EACH ROW
  EXECUTE FUNCTION public.dispatch_edge_webhook('push-notification');

CREATE TRIGGER "notify-new-team"
  AFTER INSERT ON public.teams
  FOR EACH ROW
  EXECUTE FUNCTION public.dispatch_edge_webhook('push-notification');

-- Split INSERT and UPDATE triggers and scope UPDATE to semantic text fields so
-- writing teams.requirement_embedding never re-triggers analyze-signal.
CREATE TRIGGER trigger_analyze_signal_insert
  AFTER INSERT ON public.teams
  FOR EACH ROW
  EXECUTE FUNCTION public.dispatch_edge_webhook('analyze-signal');

CREATE TRIGGER trigger_analyze_signal_update
  AFTER UPDATE OF project_name, project_description, required_skills ON public.teams
  FOR EACH ROW
  WHEN (
    OLD.project_name IS DISTINCT FROM NEW.project_name
    OR OLD.project_description IS DISTINCT FROM NEW.project_description
    OR OLD.required_skills IS DISTINCT FROM NEW.required_skills
  )
  EXECUTE FUNCTION public.dispatch_edge_webhook('analyze-signal');

-- ============================================================================
-- 2. Column-level integrity guards (clients can only edit allowed fields)
-- ============================================================================

CREATE OR REPLACE FUNCTION public.protect_user_privileged_columns()
  RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = ''
  AS $function$
BEGIN
  -- SECURITY DEFINER RPCs (current_user = 'postgres') and Edge Functions
  -- (current_user = 'service_role') may update managed columns.
  -- Direct authenticated/anon PostgREST updates may only change
  -- training_ground and available_hours_per_day (the fields the app writes).
  IF current_user IN ('authenticated', 'anon') THEN
    IF NEW.id IS DISTINCT FROM OLD.id
      OR NEW.github_handle IS DISTINCT FROM OLD.github_handle
      OR NEW.avatar_url IS DISTINCT FROM OLD.avatar_url
      OR NEW.raw_github_data IS DISTINCT FROM OLD.raw_github_data
      OR NEW.profile_embedding IS DISTINCT FROM OLD.profile_embedding
      OR NEW.created_at IS DISTINCT FROM OLD.created_at
      OR NEW.ai_assessment IS DISTINCT FROM OLD.ai_assessment
      OR NEW.ai_primary_stack IS DISTINCT FROM OLD.ai_primary_stack
      OR NEW.ai_weekend_build IS DISTINCT FROM OLD.ai_weekend_build
      OR NEW.push_tokens IS DISTINCT FROM OLD.push_tokens
      OR NEW.free_profile_generated IS DISTINCT FROM OLD.free_profile_generated
    THEN
      RAISE EXCEPTION 'FORBIDDEN_COLUMN_UPDATE: Direct updates to managed profile fields are not allowed.'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS trigger_protect_user_columns ON public.users;
CREATE TRIGGER trigger_protect_user_columns
  BEFORE UPDATE ON public.users
  FOR EACH ROW
  EXECUTE FUNCTION public.protect_user_privileged_columns();

CREATE OR REPLACE FUNCTION public.protect_swipe_columns()
  RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = ''
  AS $function$
BEGIN
  IF current_user IN ('authenticated', 'anon') THEN
    IF NEW.id IS DISTINCT FROM OLD.id
      OR NEW.swiper_id IS DISTINCT FROM OLD.swiper_id
      OR NEW.team_id IS DISTINCT FROM OLD.team_id
      OR NEW.direction IS DISTINCT FROM OLD.direction
      OR NEW.created_at IS DISTINCT FROM OLD.created_at
    THEN
      RAISE EXCEPTION 'FORBIDDEN_COLUMN_UPDATE: Immutable swipe fields cannot be modified.'
        USING ERRCODE = '42501';
    END IF;

    IF NEW.status IS DISTINCT FROM OLD.status THEN
      IF OLD.direction IS DISTINCT FROM 'right'::public.direction
        OR OLD.status IS DISTINCT FROM 'pending'::public.request_status
        OR NEW.status NOT IN ('accepted'::public.request_status, 'rejected'::public.request_status)
      THEN
        RAISE EXCEPTION 'INVALID_SWIPE_TRANSITION: Only pending right-swipes can be accepted or rejected.'
          USING ERRCODE = '42501';
      END IF;
    END IF;
  END IF;

  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS trigger_protect_swipe_columns ON public.swipes;
CREATE TRIGGER trigger_protect_swipe_columns
  BEFORE UPDATE ON public.swipes
  FOR EACH ROW
  EXECUTE FUNCTION public.protect_swipe_columns();

-- Validate new/updated team capacities without failing on any legacy rows.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_constraint
     WHERE conname = 'teams_max_capacity_positive'
       AND conrelid = 'public.teams'::regclass
  ) THEN
    ALTER TABLE public.teams
      ADD CONSTRAINT teams_max_capacity_positive
      CHECK (max_capacity IS NULL OR max_capacity >= 1) NOT VALID;
  END IF;
END;
$$;

-- ============================================================================
-- 3. Harden all public functions (auth.uid() checks + search_path = '')
-- ============================================================================

CREATE OR REPLACE FUNCTION public.add_push_token(
  p_user_id uuid,
  p_token   text
)
  RETURNS void
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = ''
  AS $function$
BEGIN
  IF auth.uid() IS NULL OR p_user_id IS DISTINCT FROM auth.uid() THEN
    RAISE EXCEPTION 'UNAUTHORIZED_ENTITY: Cannot modify push tokens for another user.'
      USING ERRCODE = '42501';
  END IF;

  IF p_token IS NULL OR btrim(p_token) = '' OR length(p_token) > 4096 THEN
    RAISE EXCEPTION 'INVALID_PUSH_TOKEN: Token must be a non-empty string.'
      USING ERRCODE = '22023';
  END IF;

  UPDATE public.users
     SET push_tokens = array_append(COALESCE(push_tokens, '{}'::text[]), p_token)
   WHERE id = p_user_id
     AND NOT (COALESCE(push_tokens, '{}'::text[]) @> ARRAY[p_token]);
END;
$function$;

CREATE OR REPLACE FUNCTION public.remove_push_token(
  p_user_id uuid,
  p_token   text
)
  RETURNS void
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = ''
  AS $function$
BEGIN
  IF auth.uid() IS NULL OR p_user_id IS DISTINCT FROM auth.uid() THEN
    RAISE EXCEPTION 'UNAUTHORIZED_ENTITY: Cannot modify push tokens for another user.'
      USING ERRCODE = '42501';
  END IF;

  UPDATE public.users
     SET push_tokens = array_remove(COALESCE(push_tokens, '{}'::text[]), p_token)
   WHERE id = p_user_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.delete_user()
  RETURNS void
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = ''
  AS $function$
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'UNAUTHORIZED_ENTITY: Authentication required.'
      USING ERRCODE = '42501';
  END IF;

  DELETE FROM auth.users WHERE id = auth.uid();
END;
$function$;

CREATE OR REPLACE FUNCTION public.handle_new_user()
  RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = ''
  AS $function$
BEGIN
  INSERT INTO public.users (id, github_handle, avatar_url)
  VALUES (
    NEW.id,
    NEW.raw_user_meta_data->>'user_name',
    NEW.raw_user_meta_data->>'avatar_url'
  )
  ON CONFLICT (id) DO NOTHING;

  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.enforce_team_capacity()
  RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = ''
  AS $function$
DECLARE
  v_accepted_count integer;
  v_team_capacity  integer;
BEGIN
  IF NEW.status = 'accepted'::public.request_status
     AND OLD.status IS DISTINCT FROM 'accepted'::public.request_status THEN

    SELECT COUNT(*)
      INTO v_accepted_count
      FROM public.swipes
     WHERE team_id = NEW.team_id
       AND status = 'accepted'::public.request_status;

    SELECT COALESCE(max_capacity, 999)
      INTO v_team_capacity
      FROM public.teams
     WHERE id = NEW.team_id;

    IF v_accepted_count >= v_team_capacity THEN
      UPDATE public.swipes
         SET status = 'rejected'::public.request_status
       WHERE team_id = NEW.team_id
         AND status = 'pending'::public.request_status;

      UPDATE public.teams
         SET is_active = false
       WHERE id = NEW.team_id;
    END IF;
  END IF;

  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.manual_killswitch(
  p_team_id    uuid,
  p_founder_id uuid
)
  RETURNS void
  LANGUAGE plpgsql
  SET search_path = ''
  AS $function$
BEGIN
  IF auth.uid() IS NULL OR p_founder_id IS DISTINCT FROM auth.uid() THEN
    RAISE EXCEPTION 'UNAUTHORIZED_ENTITY: Caller identity mismatch.'
      USING ERRCODE = '42501';
  END IF;

  IF EXISTS (
    SELECT 1
      FROM public.teams
     WHERE id = p_team_id
       AND founder_id = auth.uid()
  ) THEN
    UPDATE public.teams
       SET is_active = false
     WHERE id = p_team_id;

    UPDATE public.swipes
       SET status = 'rejected'::public.request_status
     WHERE team_id = p_team_id
       AND status = 'pending'::public.request_status;
  ELSE
    RAISE EXCEPTION 'UNAUTHORIZED_ENTITY: You do not own this intel.'
      USING ERRCODE = '42501';
  END IF;
END;
$function$;

CREATE OR REPLACE FUNCTION public.update_team_capacity(
  p_team_id    uuid,
  p_founder_id uuid,
  new_capacity integer
)
  RETURNS void
  LANGUAGE plpgsql
  SET search_path = ''
  AS $function$
DECLARE
  v_accepted_count integer;
BEGIN
  IF auth.uid() IS NULL OR p_founder_id IS DISTINCT FROM auth.uid() THEN
    RAISE EXCEPTION 'UNAUTHORIZED_ENTITY: Caller identity mismatch.'
      USING ERRCODE = '42501';
  END IF;

  IF new_capacity IS NULL OR new_capacity < 1 THEN
    RAISE EXCEPTION 'INVALID_CAPACITY: Team capacity must be at least 1.'
      USING ERRCODE = '22023';
  END IF;

  IF EXISTS (
    SELECT 1
      FROM public.teams
     WHERE id = p_team_id
       AND founder_id = auth.uid()
  ) THEN
    UPDATE public.teams
       SET max_capacity = new_capacity
     WHERE id = p_team_id;

    SELECT COUNT(*)
      INTO v_accepted_count
      FROM public.swipes
     WHERE team_id = p_team_id
       AND status = 'accepted'::public.request_status;

    IF new_capacity > v_accepted_count THEN
      UPDATE public.teams SET is_active = true WHERE id = p_team_id;
    ELSE
      UPDATE public.teams SET is_active = false WHERE id = p_team_id;
    END IF;
  ELSE
    RAISE EXCEPTION 'UNAUTHORIZED_ENTITY: You do not own this intel.'
      USING ERRCODE = '42501';
  END IF;
END;
$function$;

CREATE OR REPLACE FUNCTION public.calculate_match_score(
  required_skills text,
  user_stack      text
)
  RETURNS double precision
  LANGUAGE plpgsql
  IMMUTABLE
  SET search_path = ''
  AS $function$
DECLARE
  req_array   text[];
  req_count   integer;
  match_count integer := 0;
  i           integer;
  clean_stack text;
BEGIN
  IF required_skills IS NULL OR btrim(required_skills) = '' THEN
    RETURN 1.0;
  END IF;

  IF user_stack IS NULL OR btrim(user_stack) = '' THEN
    RETURN 0.0;
  END IF;

  req_array := string_to_array(lower(required_skills), ',');
  req_count := array_length(req_array, 1);
  clean_stack := lower(user_stack);

  FOR i IN 1..req_count LOOP
    IF clean_stack LIKE '%' || btrim(req_array[i]) || '%' THEN
      match_count := match_count + 1;
    END IF;
  END LOOP;

  RETURN (match_count::double precision / req_count::double precision);
END;
$function$;

CREATE OR REPLACE FUNCTION public.calculate_match_score(
  p_team_id uuid,
  p_user_id uuid
)
  RETURNS double precision
  LANGUAGE plpgsql
  STABLE
  SET search_path = ''
  AS $function$
DECLARE
  v_team_vector      public.vector(768);
  v_user_vector      public.vector(768);
  v_ai_stack         text;
  v_raw_score        double precision;
  v_normalized_score double precision;
BEGIN
  SELECT requirement_embedding
    INTO v_team_vector
    FROM public.teams
   WHERE id = p_team_id;

  SELECT profile_embedding, ai_primary_stack
    INTO v_user_vector, v_ai_stack
    FROM public.users
   WHERE id = p_user_id;

  IF v_team_vector IS NULL OR v_user_vector IS NULL THEN
    RETURN 0.0;
  END IF;

  IF v_ai_stack IS NULL OR btrim(v_ai_stack) = '' THEN
    RETURN 0.0;
  END IF;

  v_raw_score := 1.0 - (v_team_vector OPERATOR(public.<=>) v_user_vector);
  v_normalized_score := GREATEST(0.0, LEAST(1.0, (v_raw_score - 0.55) / (0.90 - 0.55)));

  RETURN v_normalized_score;
END;
$function$;

-- SECURITY DEFINER so users still see founder_github and founder_college in the
-- Arena feed after tightening SELECT RLS on public.users. Strictly locked to
-- auth.uid() and returns no sensitive columns.
CREATE OR REPLACE FUNCTION public.match_teams_for_user(
  current_user_id uuid,
  match_count     integer
)
  RETURNS TABLE (
    id                  uuid,
    project_name        text,
    project_description text,
    required_skills     text,
    required_college    text,
    max_capacity        integer,
    gender_requirement  text,
    hackathon_url       text,
    founder_github      text,
    founder_college     text,
    match_score         double precision
  )
  LANGUAGE plpgsql
  SECURITY DEFINER
  STABLE
  SET search_path = ''
  AS $function$
DECLARE
  v_limit integer;
BEGIN
  IF auth.uid() IS NULL OR current_user_id IS DISTINCT FROM auth.uid() THEN
    RAISE EXCEPTION 'UNAUTHORIZED_ENTITY: Cannot fetch matches for another user.'
      USING ERRCODE = '42501';
  END IF;

  v_limit := LEAST(GREATEST(COALESCE(match_count, 10), 1), 50);

  RETURN QUERY
  SELECT
    t.id,
    t.project_name,
    t.project_description,
    t.required_skills,
    t.required_college,
    t.max_capacity,
    t.gender_requirement,
    t.hackathon_url,
    f.github_handle AS founder_github,
    f.training_ground AS founder_college,
    public.calculate_match_score(t.id, u.id) AS match_score
  FROM public.teams t
  JOIN public.users f ON t.founder_id = f.id
  JOIN public.users u ON u.id = auth.uid()
  WHERE t.is_active = true
    AND t.founder_id <> auth.uid()
    AND NOT EXISTS (
      SELECT 1
        FROM public.swipes s
       WHERE s.team_id = t.id
         AND s.swiper_id = auth.uid()
    )
  ORDER BY match_score DESC
  LIMIT v_limit;
END;
$function$;

CREATE OR REPLACE FUNCTION public.get_dossier_with_match(
  p_team_id uuid,
  p_user_id uuid
)
  RETURNS TABLE (
    id                  uuid,
    founder_id          uuid,
    project_name        text,
    project_description text,
    required_skills     text,
    required_college    text,
    founder_github      text,
    hackathon_url       text,
    max_capacity        integer,
    gender_requirement  text,
    match_score         double precision
  )
  LANGUAGE plpgsql
  STABLE
  SET search_path = ''
  AS $function$
DECLARE
  v_target_embedding public.vector(768);
  v_ai_stack         text;
BEGIN
  IF auth.uid() IS NULL OR p_user_id IS DISTINCT FROM auth.uid() THEN
    RAISE EXCEPTION 'UNAUTHORIZED_ENTITY: Cannot fetch dossier score for another user.'
      USING ERRCODE = '42501';
  END IF;

  SELECT u.profile_embedding, u.ai_primary_stack
    INTO v_target_embedding, v_ai_stack
    FROM public.users u
   WHERE u.id = auth.uid();

  RETURN QUERY
  SELECT
    t.id,
    t.founder_id,
    t.project_name,
    t.project_description,
    t.required_skills,
    t.required_college,
    t.founder_github,
    t.hackathon_url,
    t.max_capacity,
    t.gender_requirement,
    CASE
      WHEN v_ai_stack IS NULL OR btrim(v_ai_stack) = ''
        OR v_target_embedding IS NULL
        OR t.requirement_embedding IS NULL
      THEN 0.0::double precision
      ELSE GREATEST(
        0.0,
        LEAST(
          1.0,
          ((1.0 - (t.requirement_embedding OPERATOR(public.<=>) v_target_embedding)) - 0.55) / (0.90 - 0.55)
        )
      )::double precision
    END AS match_score
  FROM public.teams t
  WHERE t.id = p_team_id
    AND t.is_active = true;
END;
$function$;

-- ============================================================================
-- 4. Function EXECUTE grants (least privilege)
-- ============================================================================

REVOKE ALL ON FUNCTION public.dispatch_edge_webhook() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.protect_user_privileged_columns() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.protect_swipe_columns() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.handle_new_user() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.enforce_team_capacity() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.calculate_match_score(text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.calculate_match_score(uuid, uuid) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.dispatch_edge_webhook() TO postgres, service_role;
GRANT EXECUTE ON FUNCTION public.protect_user_privileged_columns() TO postgres, service_role;
GRANT EXECUTE ON FUNCTION public.protect_swipe_columns() TO postgres, service_role;
GRANT EXECUTE ON FUNCTION public.handle_new_user() TO postgres, service_role;
GRANT EXECUTE ON FUNCTION public.enforce_team_capacity() TO postgres, service_role;
GRANT EXECUTE ON FUNCTION public.calculate_match_score(text, text) TO postgres, service_role;
GRANT EXECUTE ON FUNCTION public.calculate_match_score(uuid, uuid) TO postgres, service_role;

REVOKE ALL ON FUNCTION public.add_push_token(uuid, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.remove_push_token(uuid, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.delete_user() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.manual_killswitch(uuid, uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.update_team_capacity(uuid, uuid, integer) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.match_teams_for_user(uuid, integer) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.get_dossier_with_match(uuid, uuid) FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.add_push_token(uuid, text) TO authenticated, postgres, service_role;
GRANT EXECUTE ON FUNCTION public.remove_push_token(uuid, text) TO authenticated, postgres, service_role;
GRANT EXECUTE ON FUNCTION public.delete_user() TO authenticated, postgres, service_role;
GRANT EXECUTE ON FUNCTION public.manual_killswitch(uuid, uuid) TO authenticated, postgres, service_role;
GRANT EXECUTE ON FUNCTION public.update_team_capacity(uuid, uuid, integer) TO authenticated, postgres, service_role;
GRANT EXECUTE ON FUNCTION public.match_teams_for_user(uuid, integer) TO authenticated, postgres, service_role;
GRANT EXECUTE ON FUNCTION public.get_dossier_with_match(uuid, uuid) TO authenticated, postgres, service_role;

-- ============================================================================
-- 5. RLS policies (drop duplicates, enforce WITH CHECK, restrict users SELECT)
-- ============================================================================

-- public.users
DROP POLICY IF EXISTS "Anyone can view profiles" ON public.users;
DROP POLICY IF EXISTS "Users can view all authenticated profiles" ON public.users;
DROP POLICY IF EXISTS "Users can update their own profile" ON public.users;
DROP POLICY IF EXISTS "Users can delete their own profile" ON public.users;

CREATE POLICY "Users can view own profile or applicants to their teams"
  ON public.users
  FOR SELECT
  TO authenticated
  USING (
    auth.uid() = id
    OR EXISTS (
      SELECT 1
        FROM public.swipes s
        JOIN public.teams t ON t.id = s.team_id
       WHERE s.swiper_id = users.id
         AND t.founder_id = auth.uid()
    )
  );

CREATE POLICY "Users can update their own profile"
  ON public.users
  FOR UPDATE
  TO authenticated
  USING (auth.uid() = id)
  WITH CHECK (auth.uid() = id);

CREATE POLICY "Users can delete their own profile"
  ON public.users
  FOR DELETE
  TO authenticated
  USING (auth.uid() = id);

-- public.teams
DROP POLICY IF EXISTS "Anyone can view teams" ON public.teams;
DROP POLICY IF EXISTS "Authenticated users can view teams" ON public.teams;
DROP POLICY IF EXISTS "Founders can create teams" ON public.teams;
DROP POLICY IF EXISTS "Users can launch their own teams" ON public.teams;
DROP POLICY IF EXISTS "Founders can update their own teams" ON public.teams;
DROP POLICY IF EXISTS "Founders can update their teams" ON public.teams;
DROP POLICY IF EXISTS "Founders can delete their own teams" ON public.teams;
DROP POLICY IF EXISTS "Founders can delete their teams" ON public.teams;

CREATE POLICY "Authenticated users can view teams"
  ON public.teams
  FOR SELECT
  TO authenticated
  USING (true);

CREATE POLICY "Founders can create their own teams"
  ON public.teams
  FOR INSERT
  TO authenticated
  WITH CHECK (auth.uid() = founder_id);

CREATE POLICY "Founders can update their own teams"
  ON public.teams
  FOR UPDATE
  TO authenticated
  USING (auth.uid() = founder_id)
  WITH CHECK (auth.uid() = founder_id);

CREATE POLICY "Founders can delete their own teams"
  ON public.teams
  FOR DELETE
  TO authenticated
  USING (auth.uid() = founder_id);

-- public.swipes
DROP POLICY IF EXISTS "Users can view relevant swipes" ON public.swipes;
DROP POLICY IF EXISTS "Users can swipe for themselves" ON public.swipes;
DROP POLICY IF EXISTS "Founders can update swipe status" ON public.swipes;
DROP POLICY IF EXISTS "Users can delete their own swipes" ON public.swipes;

CREATE POLICY "Users can view relevant swipes"
  ON public.swipes
  FOR SELECT
  TO authenticated
  USING (
    auth.uid() = swiper_id
    OR EXISTS (
      SELECT 1
        FROM public.teams t
       WHERE t.id = swipes.team_id
         AND t.founder_id = auth.uid()
    )
  );

CREATE POLICY "Users can swipe for themselves"
  ON public.swipes
  FOR INSERT
  TO authenticated
  WITH CHECK (
    auth.uid() = swiper_id
    AND (
      (direction = 'right'::public.direction AND status = 'pending'::public.request_status)
      OR (direction = 'left'::public.direction AND status = 'rejected'::public.request_status)
    )
  );

CREATE POLICY "Founders can update swipe status"
  ON public.swipes
  FOR UPDATE
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
        FROM public.teams t
       WHERE t.id = swipes.team_id
         AND t.founder_id = auth.uid()
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1
        FROM public.teams t
       WHERE t.id = swipes.team_id
         AND t.founder_id = auth.uid()
    )
  );

CREATE POLICY "Users can delete their own swipes"
  ON public.swipes
  FOR DELETE
  TO authenticated
  USING (auth.uid() = swiper_id);

-- ============================================================================
-- 6. Table privileges (revoke anon & DDL/trigger grants)
-- ============================================================================

REVOKE ALL ON TABLE public.users, public.teams, public.swipes FROM PUBLIC, anon, authenticated;

GRANT SELECT, UPDATE, DELETE ON TABLE public.users TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.teams TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.swipes TO authenticated;

COMMIT;
