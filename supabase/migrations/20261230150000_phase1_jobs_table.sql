-- Phase 1: Durable job status tracking in Supabase Postgres.
-- Redis/BullMQ handles fast queue execution and retries, while public.jobs is
-- the durable source of truth (Render free Redis is ephemeral).
-- NEVER store user Gemini API keys or other secrets in payload/result.

BEGIN;

CREATE TABLE IF NOT EXISTS public.jobs (
  id          uuid                     NOT NULL DEFAULT gen_random_uuid(),
  user_id     uuid                     NOT NULL,
  type        text                     NOT NULL,
  status      text                     NOT NULL DEFAULT 'queued',
  bull_job_id text,
  payload     jsonb                    NOT NULL DEFAULT '{}'::jsonb,
  result      jsonb,
  attempts    integer                  NOT NULL DEFAULT 0,
  error       text,
  created_at  timestamp with time zone NOT NULL DEFAULT timezone('utc'::text, now()),
  updated_at  timestamp with time zone NOT NULL DEFAULT timezone('utc'::text, now()),
  CONSTRAINT jobs_pkey PRIMARY KEY (id),
  CONSTRAINT jobs_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE,
  CONSTRAINT jobs_status_check CHECK (status IN ('queued', 'active', 'completed', 'failed')),
  CONSTRAINT jobs_attempts_nonnegative CHECK (attempts >= 0)
);

CREATE INDEX IF NOT EXISTS jobs_user_id_created_at_idx
  ON public.jobs (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS jobs_status_idx
  ON public.jobs (status)
  WHERE status IN ('queued', 'active');

CREATE OR REPLACE FUNCTION public.set_jobs_updated_at()
  RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = ''
  AS $function$
BEGIN
  NEW.updated_at := timezone('utc'::text, now());
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS trigger_jobs_updated_at ON public.jobs;
CREATE TRIGGER trigger_jobs_updated_at
  BEFORE UPDATE ON public.jobs
  FOR EACH ROW
  EXECUTE FUNCTION public.set_jobs_updated_at();

ALTER TABLE public.jobs ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON FUNCTION public.set_jobs_updated_at() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_jobs_updated_at() TO postgres, service_role;

REVOKE ALL ON TABLE public.jobs FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.jobs TO authenticated;

DROP POLICY IF EXISTS "Users can view their own jobs" ON public.jobs;
CREATE POLICY "Users can view their own jobs"
  ON public.jobs
  FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id);

COMMIT;
