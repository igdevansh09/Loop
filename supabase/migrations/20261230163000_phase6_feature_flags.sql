-- Phase 6: Remote feature flag so new backend features can be toggled ON/OFF
-- without shipping an app update. Default is FALSE so the live Play Store app
-- continues running solely on Supabase until the new backend is enabled.

BEGIN;

CREATE TABLE IF NOT EXISTS public.feature_flags (
  key         text                     NOT NULL,
  enabled     boolean                  NOT NULL DEFAULT false,
  description text,
  updated_at  timestamp with time zone NOT NULL DEFAULT timezone('utc'::text, now()),
  CONSTRAINT feature_flags_pkey PRIMARY KEY (key)
);

CREATE OR REPLACE FUNCTION public.set_feature_flags_updated_at()
  RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = ''
  AS $function$
BEGIN
  NEW.updated_at := timezone('utc'::text, now());
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS trigger_feature_flags_updated_at ON public.feature_flags;
CREATE TRIGGER trigger_feature_flags_updated_at
  BEFORE UPDATE ON public.feature_flags
  FOR EACH ROW
  EXECUTE FUNCTION public.set_feature_flags_updated_at();

ALTER TABLE public.feature_flags ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON FUNCTION public.set_feature_flags_updated_at() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_feature_flags_updated_at() TO postgres, service_role;

REVOKE ALL ON TABLE public.feature_flags FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.feature_flags TO anon, authenticated;

DROP POLICY IF EXISTS "Anyone can read feature flags" ON public.feature_flags;
CREATE POLICY "Anyone can read feature flags"
  ON public.feature_flags
  FOR SELECT
  TO anon, authenticated
  USING (true);

INSERT INTO public.feature_flags (key, enabled, description)
VALUES (
  'advanced_backend_enabled',
  false,
  'Routes supported app calls to the NestJS/BullMQ/Qdrant backend with automatic fallback to Supabase.'
)
ON CONFLICT (key) DO NOTHING;

COMMIT;
