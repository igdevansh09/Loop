import { supabase } from "./supabase";

const FLAG_CACHE_TTL_MS = 60_000;
const REQUEST_TIMEOUT_MS = 8_000;

const flagCache = new Map<string, { enabled: boolean; expiresAt: number }>();

/**
 * Returns the configured NestJS backend URL, or null when not set.
 * When null, every caller stays on Supabase directly (safe default).
 */
export function getBackendBaseUrl(): string | null {
  const url = process.env.EXPO_PUBLIC_BACKEND_URL?.trim();
  if (!url) return null;
  return url.replace(/\/+$/, "");
}

/**
 * Reads a remote boolean flag from `public.feature_flags` with a 60s cache.
 * Always fails closed to `false` on any network or query error.
 */
export async function isFeatureEnabled(key: string): Promise<boolean> {
  const now = Date.now();
  const cached = flagCache.get(key);
  if (cached && cached.expiresAt > now) {
    return cached.enabled;
  }

  try {
    const { data, error } = await supabase
      .from("feature_flags")
      .select("enabled")
      .eq("key", key)
      .maybeSingle();

    if (error || !data) {
      return false;
    }

    const enabled = Boolean(data.enabled);
    flagCache.set(key, { enabled, expiresAt: now + FLAG_CACHE_TTL_MS });
    return enabled;
  } catch {
    return false;
  }
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fetches team matches via the NestJS hybrid backend when BOTH:
 *   1. `EXPO_PUBLIC_BACKEND_URL` is configured, AND
 *   2. Supabase feature flag `advanced_backend_enabled` is `true`.
 * Otherwise (or on timeout / network error / 5xx), transparently falls back
 * to Supabase's existing `match_teams_for_user` pgvector RPC.
 */
export async function fetchMatchesWithFallback(
  userId: string,
  limit = 10,
): Promise<{ data: any[]; engine: "nestjs_hybrid" | "supabase_pgvector" }> {
  const baseUrl = getBackendBaseUrl();
  const flagEnabled = baseUrl
    ? await isFeatureEnabled("advanced_backend_enabled")
    : false;

  if (baseUrl && flagEnabled) {
    try {
      const {
        data: { session },
      } = await supabase.auth.getSession();

      if (session?.access_token) {
        const res = await fetchWithTimeout(
          `${baseUrl}/v1/matches?limit=${encodeURIComponent(String(limit))}`,
          {
            method: "GET",
            headers: {
              Authorization: `Bearer ${session.access_token}`,
              Accept: "application/json",
            },
          },
        );

        if (res.ok) {
          const body = await res.json();
          if (Array.isArray(body?.matches)) {
            return { data: body.matches, engine: "nestjs_hybrid" };
          }
        }
      }
    } catch {
      // Backend asleep, unreachable, or timed out — fall through to Supabase.
    }
  }

  const { data, error } = await supabase.rpc("match_teams_for_user", {
    current_user_id: userId,
    match_count: limit,
  });

  if (error) throw error;
  return { data: data || [], engine: "supabase_pgvector" };
}
