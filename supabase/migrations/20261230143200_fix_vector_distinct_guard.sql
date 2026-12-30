-- Fix protect_user_privileged_columns() comparison of public.vector under SET search_path = ''.
-- Casting profile_embedding to text avoids resolving public.=(vector, vector) with an empty search_path.

CREATE OR REPLACE FUNCTION public.protect_user_privileged_columns()
  RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = ''
  AS $function$
BEGIN
  IF current_user IN ('authenticated', 'anon') THEN
    IF NEW.id IS DISTINCT FROM OLD.id
      OR NEW.github_handle IS DISTINCT FROM OLD.github_handle
      OR NEW.avatar_url IS DISTINCT FROM OLD.avatar_url
      OR NEW.raw_github_data IS DISTINCT FROM OLD.raw_github_data
      OR NEW.profile_embedding::text IS DISTINCT FROM OLD.profile_embedding::text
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
