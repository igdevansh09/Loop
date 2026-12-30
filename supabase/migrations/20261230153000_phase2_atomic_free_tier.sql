-- Phase 2: Atomic free-tier generation claim/release RPCs + repo commit tracking
-- for idempotent incremental ingestion (skips unchanged repos across Redis restarts).

BEGIN;

CREATE TABLE IF NOT EXISTS public.repo_ingestion_state (
  user_id         uuid                     NOT NULL,
  repo            text                     NOT NULL,
  commit_sha      text                     NOT NULL,
  chunk_count     integer                  NOT NULL DEFAULT 0,
  last_indexed_at timestamp with time zone NOT NULL DEFAULT timezone('utc'::text, now()),
  CONSTRAINT repo_ingestion_state_pkey PRIMARY KEY (user_id, repo),
  CONSTRAINT repo_ingestion_state_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE,
  CONSTRAINT repo_ingestion_state_chunks_nonnegative CHECK (chunk_count >= 0)
);

ALTER TABLE public.repo_ingestion_state ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.repo_ingestion_state FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.repo_ingestion_state TO authenticated;

DROP POLICY IF EXISTS "Users can view their own ingestion state" ON public.repo_ingestion_state;
CREATE POLICY "Users can view their own ingestion state"
  ON public.repo_ingestion_state
  FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id);

-- Atomically claims the caller's one free profile generation.
-- Returns true if this call claimed the slot, false if already exhausted.
-- Service role only (called by the NestJS API / worker).
CREATE OR REPLACE FUNCTION public.claim_free_profile_generation(p_user_id uuid)
  RETURNS boolean
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = ''
  AS $function$
DECLARE
  v_claimed uuid;
BEGIN
  UPDATE public.users
     SET free_profile_generated = true
   WHERE id = p_user_id
     AND COALESCE(free_profile_generated, false) = false
  RETURNING id INTO v_claimed;

  RETURN v_claimed IS NOT NULL;
END;
$function$;

CREATE OR REPLACE FUNCTION public.release_free_profile_generation(p_user_id uuid)
  RETURNS void
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = ''
  AS $function$
BEGIN
  UPDATE public.users
     SET free_profile_generated = false
   WHERE id = p_user_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.claim_free_profile_generation(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.release_free_profile_generation(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_free_profile_generation(uuid) TO postgres, service_role;
GRANT EXECUTE ON FUNCTION public.release_free_profile_generation(uuid) TO postgres, service_role;

COMMIT;
