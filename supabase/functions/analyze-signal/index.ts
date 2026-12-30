import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { GoogleGenerativeAI } from "https://esm.sh/@google/generative-ai";

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

serve(async (req: { method: string; headers: { get: (arg0: string) => string; }; json: () => any; }) => {
  if (req.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405 });
  }

  const expectedSecret = Deno.env.get("WEBHOOK_SECRET");
  if (!expectedSecret) {
    console.error("[ANALYZE-SIGNAL] WEBHOOK_SECRET is not configured.");
    return new Response(JSON.stringify({ error: "Server misconfigured" }), {
      headers: { "Content-Type": "application/json" },
      status: 500,
    });
  }

  const providedSecret = req.headers.get("x-webhook-secret") ?? "";
  if (!providedSecret || !timingSafeEqual(providedSecret, expectedSecret)) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      headers: { "Content-Type": "application/json" },
      status: 401,
    });
  }

  try {
    const payload = await req.json();
    const teamId = payload?.record?.id;

    if (typeof teamId !== "string" || !UUID_REGEX.test(teamId)) {
      return new Response(
        JSON.stringify({ error: "Invalid payload: Missing or invalid record.id" }),
        {
          headers: { "Content-Type": "application/json" },
          status: 400,
        },
      );
    }

    const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
    const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
    const supabaseClient = createClient(supabaseUrl, supabaseServiceKey);

    // Re-fetch authoritative fields from the database instead of trusting the body.
    const { data: team, error: fetchError } = await supabaseClient
      .from("teams")
      .select("id, project_name, project_description, required_skills")
      .eq("id", teamId)
      .maybeSingle();

    if (fetchError) throw fetchError;
    if (!team) {
      return new Response(JSON.stringify({ error: "Team not found" }), {
        headers: { "Content-Type": "application/json" },
        status: 404,
      });
    }

    console.log(`[ANALYZE-SIGNAL] Igniting Forge for Team ID: ${team.id}`);

    const geminiKey = Deno.env.get("GEMINI_API_KEY");
    if (!geminiKey) throw new Error("Missing Gemini API Key");

    const genAI = new GoogleGenerativeAI(geminiKey);

    const textToEmbed = `
      Project Name: ${team.project_name}
      Description: ${team.project_description}
      Required Skills: ${team.required_skills}
    `.trim();

    console.log("[ANALYZE-SIGNAL] Generating Vector Embedding...");

    const embeddingModel = genAI.getGenerativeModel({
      model: "gemini-embedding-001",
    });
    const embeddingResult = await embeddingModel.embedContent(textToEmbed);

    const requirementVector = embeddingResult.embedding.values.slice(0, 768);

    const { error: updateError } = await supabaseClient
      .from("teams")
      .update({ requirement_embedding: requirementVector })
      .eq("id", team.id);

    if (updateError) throw updateError;

    console.log(
      `[ANALYZE-SIGNAL] Vector successfully injected for Team ID: ${team.id}`,
    );

    return new Response(JSON.stringify({ success: true }), {
      headers: { "Content-Type": "application/json" },
      status: 200,
    });
  } catch (error: any) {
    console.error("[ANALYZE-SIGNAL] Fatal Error:", error.message);
    return new Response(JSON.stringify({ error: error.message }), {
      headers: { "Content-Type": "application/json" },
      status: 500,
    });
  }
});
