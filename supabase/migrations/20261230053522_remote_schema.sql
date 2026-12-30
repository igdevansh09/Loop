SET local check_function_bodies = off;

CREATE EXTENSION "pg_net" SCHEMA "extensions";

CREATE EXTENSION "vector" SCHEMA "public";

CREATE TABLE "public"."swipes" (
  "id"         uuid                     NOT NULL DEFAULT gen_random_uuid(),
  "swiper_id"  uuid                     NOT NULL,
  "team_id"    uuid                     NOT NULL,
  "created_at" timestamp with time zone NOT NULL DEFAULT timezone('utc'::text, now()),
  CONSTRAINT "swipes_pkey" PRIMARY KEY (id),
  CONSTRAINT "swipes_swiper_id_team_id_key" UNIQUE (swiper_id, team_id)
);

ALTER TABLE "public"."swipes"
  ENABLE ROW LEVEL SECURITY;

CREATE TABLE "public"."teams" (
  "id"                    uuid                     NOT NULL DEFAULT gen_random_uuid(),
  "founder_id"            uuid                     NOT NULL,
  "project_name"          text                     NOT NULL,
  "project_description"   text                     NOT NULL,
  "required_skills"       text                     NOT NULL,
  "requirement_embedding" public.vector(768),
  "created_at"            timestamp with time zone NOT NULL DEFAULT timezone('utc'::text, now()),
  "max_capacity"          integer                  DEFAULT 4,
  "required_college"      text                     DEFAULT 'Any'::text,
  "gender_requirement"    text                     DEFAULT 'Any'::text,
  "hackathon_url"         text                     NOT NULL DEFAULT 'https://hackathon.com'::text,
  "private_community_url" text,
  "founder_github"        text,
  "is_active"             boolean                  DEFAULT true,
  CONSTRAINT "teams_pkey" PRIMARY KEY (id)
);

ALTER TABLE "public"."teams"
  ENABLE ROW LEVEL SECURITY;

CREATE TABLE "public"."users" (
  "id"                      uuid                     NOT NULL,
  "github_handle"           text                     NOT NULL,
  "avatar_url"              text,
  "raw_github_data"         jsonb,
  "profile_embedding"       public.vector(768),
  "available_hours_per_day" integer                  DEFAULT 4,
  "created_at"              timestamp with time zone NOT NULL DEFAULT timezone('utc'::text, now()),
  "training_ground"         text,
  "ai_assessment"           text,
  "ai_primary_stack"        text,
  "ai_weekend_build"        text,
  "push_tokens"             text[]                   DEFAULT '{}'::text[],
  "free_profile_generated"  boolean                  DEFAULT false,
  CONSTRAINT "users_github_handle_key" UNIQUE (github_handle),
  CONSTRAINT "users_pkey" PRIMARY KEY (id)
);

ALTER TABLE "public"."users"
  ENABLE ROW LEVEL SECURITY;

CREATE TYPE "public"."direction" AS ENUM (
  'left',
  'right'
);

CREATE TYPE "public"."request_status" AS ENUM (
  'pending',
  'accepted',
  'rejected'
);

ALTER TABLE "public"."swipes"
  ADD COLUMN "status" public.request_status;

ALTER TABLE "public"."swipes"
  ADD COLUMN "direction" public.direction;

CREATE OR REPLACE FUNCTION public.add_push_token (
  p_user_id uuid,
  p_token   text
)
  RETURNS void
  LANGUAGE plpgsql
  SECURITY DEFINER
  AS $function$
BEGIN
  UPDATE users
  SET push_tokens = array_append(push_tokens, p_token)
  WHERE id = p_user_id AND NOT (push_tokens @> ARRAY[p_token]);
END;
$function$;

CREATE OR REPLACE FUNCTION public.calculate_match_score (
  required_skills text,
  user_stack      text
)
  RETURNS double precision
  LANGUAGE plpgsql
  AS $function$DECLARE
    req_array text[];
    req_count int;
    match_count int := 0;
    i int;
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
END;$function$;

CREATE OR REPLACE FUNCTION public.calculate_match_score (
  p_team_id uuid,
  p_user_id uuid
)
  RETURNS double precision
  LANGUAGE plpgsql
  AS $function$
DECLARE
    v_team_vector vector(768);
    v_user_vector vector(768);
    v_ai_stack text;
    v_raw_score float;
    v_normalized_score float;
BEGIN
    SELECT requirement_embedding INTO v_team_vector 
    FROM teams WHERE id = p_team_id;
    
    SELECT profile_embedding, ai_primary_stack 
    INTO v_user_vector, v_ai_stack 
    FROM users WHERE id = p_user_id;
    
    IF v_team_vector IS NULL OR v_user_vector IS NULL THEN
        RETURN 0.0;
    END IF;

    IF v_ai_stack IS NULL OR TRIM(v_ai_stack) = '' THEN
        RETURN 0.0;
    END IF;

    v_raw_score := 1.0 - (v_team_vector <=> v_user_vector);
    v_normalized_score := GREATEST(0.0, LEAST(1.0, (v_raw_score - 0.55) / (0.90 - 0.55)));

    RETURN v_normalized_score;
END;
$function$;

CREATE OR REPLACE FUNCTION public.delete_user()
  RETURNS void
  LANGUAGE plpgsql
  SECURITY DEFINER
  AS $function$
BEGIN
  -- This deletes the user from the master auth table. 
  -- If your public.users table has "ON DELETE CASCADE" set up on its foreign key,
  -- it will automatically wipe their vector, profile, and swipes as well.
  DELETE FROM auth.users WHERE id = auth.uid();
END;
$function$;

CREATE OR REPLACE FUNCTION public.enforce_team_capacity()
  RETURNS TRIGGER
  LANGUAGE plpgsql
  AS $function$
DECLARE
  v_accepted_count INT;
  v_team_capacity INT;
BEGIN
  -- 1. Only execute if a swipe status was just explicitly changed to 'accepted'
  IF NEW.status = 'accepted' AND OLD.status != 'accepted' THEN
    
    -- 2. Count how many accepted members this team currently has
    SELECT COUNT(*) INTO v_accepted_count 
    FROM swipes 
    WHERE team_id = NEW.team_id AND status = 'accepted';
    
    -- 3. Get the team's max capacity (Default to 999 if for some reason it's null, so it doesn't break)
    SELECT COALESCE(max_capacity, 999) INTO v_team_capacity 
    FROM teams 
    WHERE id = NEW.team_id;

    -- 4. THE KILL COMMAND: If capacity is reached or exceeded
    IF v_accepted_count >= v_team_capacity THEN
      
      -- Action A: Automatically reject all remaining pending applications
      UPDATE swipes 
      SET status = 'rejected' 
      WHERE team_id = NEW.team_id AND status = 'pending';
      
      -- Action B: Pull the project from the Arena feed
      UPDATE teams 
      SET is_active = false 
      WHERE id = NEW.team_id;
      
    END IF;
  END IF;
  
  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.get_dossier_with_match (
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
  AS $function$
DECLARE
  v_target_embedding vector(768);
  v_ai_stack text;
BEGIN
  SELECT profile_embedding, ai_primary_stack 
  INTO v_target_embedding, v_ai_stack
  FROM users 
  WHERE users.id = p_user_id;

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
      WHEN v_ai_stack IS NULL OR TRIM(v_ai_stack) = '' THEN 0.0::FLOAT
      ELSE GREATEST(0.0, LEAST(1.0, ((1 - (t.requirement_embedding <=> v_target_embedding)) - 0.55) / (0.90 - 0.55)))::FLOAT 
    END AS match_score
  FROM teams t
  WHERE t.id = p_team_id 
    AND t.is_active = true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.handle_new_user()
  RETURNS TRIGGER
  LANGUAGE plpgsql
  SECURITY DEFINER
  AS $function$
BEGIN
  INSERT INTO public.users (id, github_handle, avatar_url)
  VALUES (
    new.id, 
    new.raw_user_meta_data->>'user_name', 
    new.raw_user_meta_data->>'avatar_url'
  )
  ON CONFLICT (id) DO NOTHING;
  RETURN new;
END;
$function$;

CREATE OR REPLACE FUNCTION public.manual_killswitch (
  p_team_id    uuid,
  p_founder_id uuid
)
  RETURNS void
  LANGUAGE plpgsql
  AS $function$
BEGIN
  -- Verify the person calling this actually owns the team
  IF EXISTS (SELECT 1 FROM teams WHERE id = p_team_id AND founder_id = p_founder_id) THEN
    
    -- 1. Pull the team from the Arena
    UPDATE teams SET is_active = false WHERE id = p_team_id;
    
    -- 2. Reject all pending applicants with extreme prejudice
    UPDATE swipes SET status = 'rejected' WHERE team_id = p_team_id AND status = 'pending';
    
  ELSE
    RAISE EXCEPTION 'UNAUTHORIZED_ENTITY: You do not own this intel.';
  END IF;
END;
$function$;

CREATE OR REPLACE FUNCTION public.match_teams_for_user (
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
  AS $function$BEGIN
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
    calculate_match_score(t.id, u.id) AS match_score
  FROM teams t
  JOIN users f ON t.founder_id = f.id
  JOIN users u ON u.id = current_user_id
  WHERE t.is_active = true
  AND t.founder_id != current_user_id
  AND NOT EXISTS (
    SELECT 1 FROM swipes s 
    WHERE s.team_id = t.id AND s.swiper_id = current_user_id
  )
  ORDER BY match_score DESC
  LIMIT match_count;
END;$function$;

CREATE OR REPLACE FUNCTION public.remove_push_token (
  p_user_id uuid,
  p_token   text
)
  RETURNS void
  LANGUAGE plpgsql
  SECURITY DEFINER
  AS $function$
BEGIN
  UPDATE users
  SET push_tokens = array_remove(push_tokens, p_token)
  WHERE id = p_user_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.update_team_capacity (
  p_team_id    uuid,
  p_founder_id uuid,
  new_capacity integer
)
  RETURNS void
  LANGUAGE plpgsql
  AS $function$
DECLARE
  v_accepted_count INT;
BEGIN
  -- Verify ownership
  IF EXISTS (SELECT 1 FROM teams WHERE id = p_team_id AND founder_id = p_founder_id) THEN
    
    -- 1. Update the hard capacity limit
    UPDATE teams SET max_capacity = new_capacity WHERE id = p_team_id;
    
    -- 2. Check current accepted headcount
    SELECT COUNT(*) INTO v_accepted_count 
    FROM swipes 
    WHERE team_id = p_team_id AND status = 'accepted';
    
    -- 3. Dynamic Status Shift
    IF new_capacity > v_accepted_count THEN
      -- They have room again. Put them back in the Arena.
      UPDATE teams SET is_active = true WHERE id = p_team_id;
    ELSE
      -- They shrank the capacity to be full (or overfull). Pull them from the Arena.
      UPDATE teams SET is_active = false WHERE id = p_team_id;
    END IF;

  ELSE
    RAISE EXCEPTION 'UNAUTHORIZED_ENTITY: You do not own this intel.';
  END IF;
END;
$function$;

ALTER TABLE "public"."swipes"
  ADD CONSTRAINT "swipes_team_id_fkey" FOREIGN KEY (team_id) REFERENCES public.teams(id) ON DELETE CASCADE;

ALTER TABLE "public"."users"
  ADD CONSTRAINT "users_id_fkey" FOREIGN KEY (id) REFERENCES auth.users(id) ON DELETE CASCADE;

ALTER TABLE "public"."swipes"
  ADD CONSTRAINT "swipes_swiper_id_fkey" FOREIGN KEY (swiper_id) REFERENCES public.users(id) ON DELETE CASCADE;

ALTER TABLE "public"."teams"
  ADD CONSTRAINT "teams_founder_id_fkey" FOREIGN KEY (founder_id) REFERENCES public.users(id) ON DELETE CASCADE;

CREATE INDEX teams_requirement_embedding_hnsw_idx ON public.teams USING hnsw (requirement_embedding public.vector_cosine_ops);

CREATE INDEX users_profile_embedding_hnsw_idx ON public.users USING hnsw (profile_embedding public.vector_cosine_ops);

CREATE TRIGGER on_auth_user_created
  AFTER INSERT ON auth.users
  FOR EACH ROW
  EXECUTE FUNCTION public.handle_new_user();

CREATE TRIGGER "notify-swipe"
  AFTER INSERT OR UPDATE ON public.swipes
  FOR EACH ROW
  EXECUTE FUNCTION
    supabase_functions.http_request('https://dqkosculnetevsqxbfyf.supabase.co/functions/v1/push-notification', 'POST',
    '{"Authorization":"Bearer <REDACTED_ANON_KEY>"}', '{}', '5000');

CREATE TRIGGER trigger_enforce_capacity
  AFTER UPDATE ON public.swipes
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_team_capacity();

CREATE TRIGGER "notify-new-team"
  AFTER INSERT ON public.teams
  FOR EACH ROW
  EXECUTE FUNCTION
    supabase_functions.http_request('https://dqkosculnetevsqxbfyf.supabase.co/functions/v1/push-notification', 'POST',
    '{"Authorization":"Bearer <REDACTED_ANON_KEY>"}', '{}', '5000');

CREATE TRIGGER trigger_analyze_signal
  AFTER INSERT OR UPDATE ON public.teams
  FOR EACH ROW
  EXECUTE FUNCTION
    supabase_functions.http_request('https://dqkosculnetevsqxbfyf.supabase.co/functions/v1/analyze-signal', 'POST',
    '{"Content-type":"application/json","Authorization":"Bearer <REDACTED_SERVICE_ROLE_KEY>"}', '{}', '5000');

CREATE POLICY "Founders can update swipe status" ON "public"."swipes"
  FOR UPDATE
  TO PUBLIC
  USING ((auth.uid() IN ( SELECT teams.founder_id
   FROM public.teams
  WHERE (teams.id = swipes.team_id))))
  WITH CHECK ((auth.uid() IN ( SELECT teams.founder_id
   FROM public.teams
  WHERE (teams.id = swipes.team_id))));

CREATE POLICY "Users can delete their own swipes" ON "public"."swipes"
  FOR DELETE
  TO PUBLIC
  USING ((auth.uid() = swiper_id));

CREATE POLICY "Users can swipe for themselves" ON "public"."swipes"
  FOR INSERT
  TO PUBLIC
  WITH CHECK ((auth.uid() = swiper_id));

CREATE POLICY "Users can view relevant swipes" ON "public"."swipes"
  FOR SELECT
  TO PUBLIC
  USING (((auth.uid() = swiper_id) OR (auth.uid() IN ( SELECT teams.founder_id
   FROM public.teams
  WHERE (teams.id = swipes.team_id)))));

CREATE POLICY "Anyone can view teams" ON "public"."teams"
  FOR SELECT
  TO PUBLIC
  USING ((auth.role() = 'authenticated'::text));

CREATE POLICY "Authenticated users can view teams" ON "public"."teams"
  FOR SELECT
  TO PUBLIC
  USING ((auth.role() = 'authenticated'::text));

CREATE POLICY "Founders can create teams" ON "public"."teams"
  FOR INSERT
  TO PUBLIC
  WITH CHECK ((auth.uid() = founder_id));

CREATE POLICY "Founders can delete their own teams" ON "public"."teams"
  FOR DELETE
  TO PUBLIC
  USING ((auth.uid() = founder_id));

CREATE POLICY "Founders can delete their teams" ON "public"."teams"
  FOR DELETE
  TO PUBLIC
  USING ((auth.uid() = founder_id));

CREATE POLICY "Founders can update their own teams" ON "public"."teams"
  FOR UPDATE
  TO PUBLIC
  USING ((auth.uid() = founder_id));

CREATE POLICY "Founders can update their teams" ON "public"."teams"
  FOR UPDATE
  TO PUBLIC
  USING ((auth.uid() = founder_id))
  WITH CHECK ((auth.uid() = founder_id));

CREATE POLICY "Users can launch their own teams" ON "public"."teams"
  FOR INSERT
  TO PUBLIC
  WITH CHECK ((auth.uid() = founder_id));

CREATE POLICY "Anyone can view profiles" ON "public"."users"
  FOR SELECT
  TO PUBLIC
  USING ((auth.role() = 'authenticated'::text));

CREATE POLICY "Users can delete their own profile" ON "public"."users"
  FOR DELETE
  TO PUBLIC
  USING ((auth.uid() = id));

CREATE POLICY "Users can update their own profile" ON "public"."users"
  FOR UPDATE
  TO PUBLIC
  USING ((auth.uid() = id));

CREATE POLICY "Users can view all authenticated profiles" ON "public"."users"
  FOR SELECT
  TO PUBLIC
  USING ((auth.role() = 'authenticated'::text));

COMMENT ON EXTENSION "pg_net" IS 'Async HTTP';

COMMENT ON EXTENSION "vector" IS 'vector data type and ivfflat and hnsw access methods';

GRANT EXECUTE ON FUNCTION "public"."add_push_token"(uuid, text) TO PUBLIC, "anon", "authenticated";

REVOKE ALL ON FUNCTION "public"."add_push_token"(uuid, text) FROM "postgres";

GRANT EXECUTE ON FUNCTION "public"."add_push_token"(uuid, text) TO "postgres";

GRANT EXECUTE ON FUNCTION "public"."add_push_token"(uuid, text) TO "service_role";

GRANT EXECUTE ON FUNCTION "public"."calculate_match_score"(text, text) TO PUBLIC, "anon", "authenticated";

REVOKE ALL ON FUNCTION "public"."calculate_match_score"(text, text) FROM "postgres";

GRANT EXECUTE ON FUNCTION "public"."calculate_match_score"(text, text) TO "postgres";

GRANT EXECUTE ON FUNCTION "public"."calculate_match_score"(text, text) TO "service_role";

GRANT EXECUTE ON FUNCTION "public"."calculate_match_score"(uuid, uuid) TO PUBLIC, "anon", "authenticated";

REVOKE ALL ON FUNCTION "public"."calculate_match_score"(uuid, uuid) FROM "postgres";

GRANT EXECUTE ON FUNCTION "public"."calculate_match_score"(uuid, uuid) TO "postgres";

GRANT EXECUTE ON FUNCTION "public"."calculate_match_score"(uuid, uuid) TO "service_role";

GRANT EXECUTE ON FUNCTION "public"."delete_user"() TO PUBLIC, "anon", "authenticated";

REVOKE ALL ON FUNCTION "public"."delete_user"() FROM "postgres";

GRANT EXECUTE ON FUNCTION "public"."delete_user"() TO "postgres";

GRANT EXECUTE ON FUNCTION "public"."delete_user"() TO "service_role";

GRANT EXECUTE ON FUNCTION "public"."enforce_team_capacity"() TO PUBLIC, "anon", "authenticated";

REVOKE ALL ON FUNCTION "public"."enforce_team_capacity"() FROM "postgres";

GRANT EXECUTE ON FUNCTION "public"."enforce_team_capacity"() TO "postgres";

GRANT EXECUTE ON FUNCTION "public"."enforce_team_capacity"() TO "service_role";

GRANT EXECUTE ON FUNCTION "public"."get_dossier_with_match"(uuid, uuid) TO PUBLIC, "anon", "authenticated";

REVOKE ALL ON FUNCTION "public"."get_dossier_with_match"(uuid, uuid) FROM "postgres";

GRANT EXECUTE ON FUNCTION "public"."get_dossier_with_match"(uuid, uuid) TO "postgres";

GRANT EXECUTE ON FUNCTION "public"."get_dossier_with_match"(uuid, uuid) TO "service_role";

GRANT EXECUTE ON FUNCTION "public"."handle_new_user"() TO PUBLIC, "anon", "authenticated";

REVOKE ALL ON FUNCTION "public"."handle_new_user"() FROM "postgres";

GRANT EXECUTE ON FUNCTION "public"."handle_new_user"() TO "postgres";

GRANT EXECUTE ON FUNCTION "public"."handle_new_user"() TO "service_role";

GRANT EXECUTE ON FUNCTION "public"."manual_killswitch"(uuid, uuid) TO PUBLIC, "anon", "authenticated";

REVOKE ALL ON FUNCTION "public"."manual_killswitch"(uuid, uuid) FROM "postgres";

GRANT EXECUTE ON FUNCTION "public"."manual_killswitch"(uuid, uuid) TO "postgres";

GRANT EXECUTE ON FUNCTION "public"."manual_killswitch"(uuid, uuid) TO "service_role";

GRANT EXECUTE ON FUNCTION "public"."match_teams_for_user"(uuid, integer) TO PUBLIC, "anon", "authenticated";

REVOKE ALL ON FUNCTION "public"."match_teams_for_user"(uuid, integer) FROM "postgres";

GRANT EXECUTE ON FUNCTION "public"."match_teams_for_user"(uuid, integer) TO "postgres";

GRANT EXECUTE ON FUNCTION "public"."match_teams_for_user"(uuid, integer) TO "service_role";

GRANT EXECUTE ON FUNCTION "public"."remove_push_token"(uuid, text) TO PUBLIC, "anon", "authenticated";

REVOKE ALL ON FUNCTION "public"."remove_push_token"(uuid, text) FROM "postgres";

GRANT EXECUTE ON FUNCTION "public"."remove_push_token"(uuid, text) TO "postgres";

GRANT EXECUTE ON FUNCTION "public"."remove_push_token"(uuid, text) TO "service_role";

GRANT EXECUTE ON FUNCTION "public"."update_team_capacity"(uuid, uuid, integer) TO PUBLIC, "anon", "authenticated";

REVOKE ALL ON FUNCTION "public"."update_team_capacity"(uuid, uuid, integer) FROM "postgres";

GRANT EXECUTE ON FUNCTION "public"."update_team_capacity"(uuid, uuid, integer) TO "postgres";

GRANT EXECUTE ON FUNCTION "public"."update_team_capacity"(uuid, uuid, integer) TO "service_role";

GRANT DELETE, INSERT, MAINTAIN, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE ON TABLE "public"."swipes" TO "anon", "authenticated";

REVOKE ALL ON TABLE "public"."swipes" FROM "postgres";

GRANT DELETE, INSERT, MAINTAIN, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE ON TABLE "public"."swipes" TO "postgres";

GRANT DELETE, INSERT, MAINTAIN, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE ON TABLE "public"."swipes" TO "service_role";

GRANT DELETE, INSERT, MAINTAIN, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE ON TABLE "public"."teams" TO "anon", "authenticated";

REVOKE ALL ON TABLE "public"."teams" FROM "postgres";

GRANT DELETE, INSERT, MAINTAIN, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE ON TABLE "public"."teams" TO "postgres";

GRANT DELETE, INSERT, MAINTAIN, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE ON TABLE "public"."teams" TO "service_role";

GRANT DELETE, INSERT, MAINTAIN, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE ON TABLE "public"."users" TO "anon", "authenticated";

REVOKE ALL ON TABLE "public"."users" FROM "postgres";

GRANT DELETE, INSERT, MAINTAIN, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE ON TABLE "public"."users" TO "postgres";

GRANT DELETE, INSERT, MAINTAIN, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE ON TABLE "public"."users" TO "service_role";

