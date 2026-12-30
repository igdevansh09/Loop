import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { create, getNumericDate } from "https://deno.land/x/djwt@v2.9.1/mod.ts";

function timingSafeEqual(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const aBytes = encoder.encode(a);
  const bBytes = encoder.encode(b);
  if (aBytes.length !== bBytes.length) return false;
  let diff = 0;
  for (let i = 0; i < aBytes.length; i++) {
    diff |= aBytes[i] ^ bBytes[i];
  }
  return diff === 0;
}

async function getAccessToken(serviceAccountJsonStr: string) {
  const serviceAccount = JSON.parse(serviceAccountJsonStr);

  const jwtHeader = { alg: "RS256", typ: "JWT" };
  const jwtPayload = {
    iss: serviceAccount.client_email,
    scope: "https://www.googleapis.com/auth/firebase.messaging",
    aud: "https://oauth2.googleapis.com/token",
    exp: getNumericDate(3600),
    iat: getNumericDate(0),
  };

  const privateKeyPem = serviceAccount.private_key.replace(/\\n/g, "\n");

  const keyData = privateKeyPem
    .replace("-----BEGIN PRIVATE KEY-----", "")
    .replace("-----END PRIVATE KEY-----", "")
    .replace(/\n/g, "");

  const binaryDer = Uint8Array.from(atob(keyData), (c) => c.charCodeAt(0));

  const cryptoKey = await crypto.subtle.importKey(
    "pkcs8",
    binaryDer,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );

  const jwt = await create(jwtHeader, jwtPayload, cryptoKey);

  const tokenResponse = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: jwt,
    }),
  });

  const tokenData = await tokenResponse.json();
  if (!tokenResponse.ok) {
    throw new Error(
      `Failed to get access token: ${tokenData.error_description || JSON.stringify(tokenData)}`,
    );
  }
  return tokenData.access_token;
}

serve(async (req) => {
  if (req.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405 });
  }

  const expectedSecret = Deno.env.get("WEBHOOK_SECRET");
  if (!expectedSecret) {
    console.error("WEBHOOK_SECRET is not configured.");
    return new Response(JSON.stringify({ error: "Server misconfigured" }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }

  const providedSecret = req.headers.get("x-webhook-secret") ?? "";
  if (!providedSecret || !timingSafeEqual(providedSecret, expectedSecret)) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });
  }

  try {
    const payload = await req.json();
    const { type, table, record, old_record } = payload ?? {};

    if (!type || !table || !record || typeof record !== "object") {
      return new Response(JSON.stringify({ error: "Invalid payload" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL") ?? "",
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
    );

    let pushTitle = "";
    let pushBody = "";
    let targetRoute = "";
    let channelId = "default";
    let soundFile = "default";
    let tokens: string[] = [];

    const tokenOwners = new Map<string, string[]>();
    const addTokenForUser = (userId: string, token: string) => {
      tokens.push(token);
      const owners = tokenOwners.get(token) ?? [];
      if (!owners.includes(userId)) owners.push(userId);
      tokenOwners.set(token, owners);
    };

    if (table === "teams" && type === "INSERT") {
      if (!record.id || !record.founder_id) {
        return new Response(JSON.stringify({ error: "Missing team fields" }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }

      const projectName = String(record.project_name ?? "UNTITLED").toUpperCase();
      pushTitle = "NEW MISSION AVAILABLE //";
      pushBody = `A new project '${projectName}' was just launched in the Arena.`;
      targetRoute = `/dossier?id=${record.id}`;
      channelId = "mission-channel";
      soundFile = "mission.mp3";

      const { data: users } = await supabase
        .from("users")
        .select("id, push_tokens")
        .neq("id", record.founder_id);

      if (users) {
        users.forEach((u) => {
          if (u.id && u.push_tokens && Array.isArray(u.push_tokens)) {
            u.push_tokens.forEach((t: string) => addTokenForUser(u.id, t));
          }
        });
      }
    } else if (table === "swipes") {
      if (!record.team_id || !record.swiper_id) {
        return new Response(JSON.stringify({ error: "Missing swipe fields" }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }

      let targetUserId = null;

      if (type === "INSERT" && record.status === "pending") {
        const { data: team } = await supabase
          .from("teams")
          .select("project_name, founder_id")
          .eq("id", record.team_id)
          .single();

        const { data: profile } = await supabase
          .from("users")
          .select("github_handle")
          .eq("id", record.swiper_id)
          .single();

        targetUserId = team?.founder_id;
        pushTitle = "INBOUND SIGNAL //";
        pushBody = `@${profile?.github_handle || "Unknown"} applied to join ${(team?.project_name || "UNTITLED").toUpperCase()}.`;
        targetRoute = "/inbound";
        channelId = "inbound-channel";
        soundFile = "inbound.mp3";
      } else if (type === "UPDATE" && record.status !== old_record?.status) {
        const { data: team } = await supabase
          .from("teams")
          .select("project_name")
          .eq("id", record.team_id)
          .single();

        targetUserId = record.swiper_id;
        targetRoute = "/outbound";
        const projectName = (team?.project_name || "UNTITLED").toUpperCase();

        if (record.status === "accepted") {
          pushTitle = "UPLINK SECURED //";
          pushBody = `Your deployment to ${projectName} was APPROVED.`;
          channelId = "accepted-channel";
          soundFile = "accepted.mp3";
        } else if (record.status === "rejected") {
          pushTitle = "SIGNAL VOID //";
          pushBody = `Your application to ${projectName} was DENIED.`;
          channelId = "rejected-channel";
          soundFile = "rejected.mp3";
        } else {
          return new Response("Status ignored", { status: 200 });
        }
      } else {
        return new Response("No action required", { status: 200 });
      }

      if (targetUserId) {
        const { data: userData } = await supabase
          .from("users")
          .select("push_tokens")
          .eq("id", targetUserId)
          .single();

        if (userData?.push_tokens && Array.isArray(userData.push_tokens)) {
          userData.push_tokens.forEach((t: string) =>
            addTokenForUser(targetUserId, t),
          );
        }
      }
    } else {
      return new Response("Event ignored", { status: 200 });
    }

    if (tokens.length === 0) {
      return new Response("Target(s) have no push tokens", { status: 200 });
    }

    const serviceAccountJson = Deno.env.get("FIREBASE_SERVICE_ACCOUNT");
    if (!serviceAccountJson) {
      throw new Error("Missing FIREBASE_SERVICE_ACCOUNT environment variable");
    }

    const projectId = JSON.parse(serviceAccountJson).project_id;
    const accessToken = await getAccessToken(serviceAccountJson);

    const uniqueTokens = [...new Set(tokens)];
    const fcmRequests = uniqueTokens.map(async (token) => {
      const fcmMessage = {
        message: {
          token: token,
          notification: {
            title: pushTitle,
            body: pushBody,
          },
          data: {
            route: targetRoute,
            url: targetRoute,
          },
          android: {
            notification: {
              channel_id: channelId,
              sound: soundFile.replace(".mp3", ""),
            },
          },
        },
      };

      const res = await fetch(
        `https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(fcmMessage),
        },
      );
      const body = await res.json();
      return { token, ok: res.ok, status: res.status, body };
    });

    const results = await Promise.all(fcmRequests);

    // Clean up dead/unregistered FCM tokens automatically.
    const deadTokens = results
      .filter((r) => {
        if (r.ok) return false;
        const details = r.body?.error?.details ?? [];
        const hasUnregistered = details.some(
          (d: any) => d?.errorCode === "UNREGISTERED",
        );
        const msg = String(r.body?.error?.message ?? "").toLowerCase();
        const isInvalidToken =
          r.body?.error?.status === "INVALID_ARGUMENT" &&
          msg.includes("registration token");
        return hasUnregistered || isInvalidToken;
      })
      .map((r) => r.token);

    if (deadTokens.length > 0) {
      const ownersToUpdate = new Set<string>();
      for (const deadToken of deadTokens) {
        for (const ownerId of tokenOwners.get(deadToken) ?? []) {
          ownersToUpdate.add(ownerId);
        }
      }
      for (const ownerId of ownersToUpdate) {
        const { data: userRow } = await supabase
          .from("users")
          .select("push_tokens")
          .eq("id", ownerId)
          .maybeSingle();
        if (Array.isArray(userRow?.push_tokens)) {
          const cleaned = userRow.push_tokens.filter(
            (t: string) => !deadTokens.includes(t),
          );
          await supabase
            .from("users")
            .update({ push_tokens: cleaned })
            .eq("id", ownerId);
        }
      }
      console.log(`Cleaned up ${deadTokens.length} dead push token(s).`);
    }

    return new Response(
      JSON.stringify(results.map((r) => r.body)),
      {
        headers: { "Content-Type": "application/json" },
      },
    );
  } catch (error: any) {
    console.error("Transmission Failure:", error);
    return new Response(JSON.stringify({ error: error.message }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
});
