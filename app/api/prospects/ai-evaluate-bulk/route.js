import { NextResponse } from "next/server";
import { getSupabaseRouteClient } from "@/lib/supabase/routeClient";
import { getSupabaseAdminClient } from "@/lib/supabase/admin";
import { PROSPECT_COLS, assessProspect, buildFactSheet, scoutOne } from "@/lib/aiScouting";

export const maxDuration = 60;

// Bulk AI scouting for the All Prospects page. Two modes:
//   preview: tells the page how many of the chosen players will really be scouted, how many are skipped for too
//            little information, and how many already have AI scouting. Costs nothing, saves nothing.
//   run:     scouts a small batch (10 at most per request; the page sends batches one after another so it can show
//            progress and stop at any time). Writes ONLY the ai_* columns, never any real data.
// Only verification staff and system admins can use it.
const REVIEWER_ROLES = ["verifier", "sysadmin"];
const MAX_PREVIEW = 3000;
const MAX_RUN_BATCH = 10;
const CONCURRENCY = 4;

async function authorize(req) {
  const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) return { error: NextResponse.json({ error: "Not signed in." }, { status: 401 }) };
  const supabase = getSupabaseRouteClient(token);
  const { data: userData, error: userErr } = await supabase.auth.getUser();
  if (userErr || !userData?.user) return { error: NextResponse.json({ error: "Not signed in." }, { status: 401 }) };
  const { data: profile } = await supabase.from("profiles").select("role").eq("id", userData.user.id).maybeSingle();
  if (!profile || !REVIEWER_ROLES.includes(profile.role)) {
    return { error: NextResponse.json({ error: "Only verification staff or a system admin can run bulk AI scouting." }, { status: 403 }) };
  }
  return { user: userData.user };
}

async function loadProspects(admin, ids) {
  const out = [];
  for (let i = 0; i < ids.length; i += 200) {
    const part = ids.slice(i, i + 200);
    const { data, error } = await admin.from("prospects").select(PROSPECT_COLS).in("id", part);
    if (error) throw error;
    out.push(...(data || []));
  }
  return out;
}

function classify(p, redo) {
  if (!assessProspect(p).enough) return "thin";
  if (p.ai_evaluated_at && !redo) return "already";
  return "eligible";
}

async function pool(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

export async function POST(req) {
  try {
    const auth = await authorize(req);
    if (auth.error) return auth.error;

    const body = await req.json().catch(() => ({}));
    const mode = body.mode === "run" ? "run" : "preview";
    const redo = !!body.redo;
    const ids = [...new Set((Array.isArray(body.ids) ? body.ids : []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
    if (!ids.length) return NextResponse.json({ error: "No prospects were chosen." }, { status: 400 });

    const admin = getSupabaseAdminClient();

    if (mode === "preview") {
      if (ids.length > MAX_PREVIEW) {
        return NextResponse.json({ error: `Choose ${MAX_PREVIEW} players or fewer at a time.` }, { status: 400 });
      }
      const rows = await loadProspects(admin, ids);
      const eligible = [];
      const thin = [];
      const already = [];
      for (const p of rows) {
        const c = classify(p, redo);
        if (c === "eligible") eligible.push(p.id);
        else if (c === "thin") thin.push(p.id);
        else already.push(p.id);
      }
      return NextResponse.json({ eligible, thin, already, missing: ids.length - rows.length });
    }

    // mode === "run"
    if (ids.length > MAX_RUN_BATCH) {
      return NextResponse.json({ error: `Send ${MAX_RUN_BATCH} players or fewer per request.` }, { status: 400 });
    }
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) {
      return NextResponse.json({ error: "AI scouting isn't configured yet -- ANTHROPIC_API_KEY is missing from the server environment." }, { status: 500 });
    }

    const rows = await loadProspects(admin, ids);
    const byId = new Map(rows.map((p) => [p.id, p]));
    const results = await pool(ids, CONCURRENCY, async (id) => {
      const p = byId.get(id);
      if (!p) return { id, status: "missing" };
      const c = classify(p, redo);
      if (c !== "eligible") return { id, status: c };
      try {
        const r = await scoutOne(apiKey, buildFactSheet(p));
        const evaluatedAt = new Date().toISOString();
        const { error: upErr } = await admin
          .from("prospects")
          .update({ ai_summary: r.summary, ai_sleeper_flag: r.sleeper, ai_sleeper_reason: r.sleeper ? r.sleeper_reason : null, ai_evaluated_at: evaluatedAt })
          .eq("id", id);
        if (upErr) {
          console.error("Bulk AI save failed", id, upErr);
          return { id, status: "error", error: "Could not save the result." };
        }
        return { id, status: "done", summary: r.summary, sleeper: r.sleeper, sleeper_reason: r.sleeper ? r.sleeper_reason : null, evaluated_at: evaluatedAt };
      } catch (e) {
        return { id, status: "error", error: e.message || "AI error." };
      }
    });
    return NextResponse.json({ results });
  } catch (err) {
    console.error("Bulk AI scouting error", err);
    return NextResponse.json({ error: "Could not run AI scouting right now. Please try again." }, { status: 500 });
  }
}
