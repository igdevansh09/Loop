import { supabase } from "./supabase";

const FLAG_CACHE_TTL_MS = 60_000;
const REQUEST_TIMEOUT_MS = 8_000;

const flagCache = new Map<string, { enabled: boolean; expiresAt: number }>();

export function getBackendBaseUrl(): string | null {
  const url = process.env.EXPO_PUBLIC_BACKEND_URL?.trim();
  if (!url) return null;
  return url.replace(/\/+$/, "");
}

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

// Uses NestJS hybrid matching when flag + URL are set; falls back to Supabase pgvector.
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
      // Backend unreachable or timed out; fall back to Supabase.
    }
  }

  const { data, error } = await supabase.rpc("match_teams_for_user", {
    current_user_id: userId,
    match_count: limit,
  });

  if (error) throw error;
  return { data: data || [], engine: "supabase_pgvector" };
}
