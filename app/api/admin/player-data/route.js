// app/api/admin/player-data/route.js
//
// Player-data tracker: mark off the schools whose coach sent you their player data.
// One row per school in public.school_player_data (no row = nothing received yet).
//
// GET  /api/admin/player-data?scope=contacted|marked|all&state=XX&status=any|none|received|partial|declined&q=&page=1
//   -> { rows, total, page, page_size, summary: { received, partial, declined, contacted, by_state: [...] }, state_total }
//        scope "contacted" = schools that were sent a check-in email (the usual list to work through)
//        scope "marked"    = schools already marked
//        scope "all"       = every open school (needs a state or a search)
// POST /api/admin/player-data
//   { action: "set",   school_id, status, received_on, player_count, how, notes }
//   { action: "clear", school_id }
//   { action: "bulk_mark", text, apply }   paste emails (or coach names), one per line or comma-separated.
//        apply=false -> preview: who matches, who does not.  apply=true -> mark the matches received and skip
//        any check-in emails still queued for them.
//
// Reviewer-only (verifier / sysadmin). Admin client for the reads and writes; never changes the schools table.
import { NextResponse } from "next/server";
import { getSupabaseRouteClient } from "@/lib/supabase/routeClient";
import { getSupabaseAdminClient } from "@/lib/supabase/admin";

const REVIEWER_ROLES = ["verifier", "sysadmin"];
const STATUSES = ["received", "partial", "declined"];
const HOWS = ["email", "checkin_link", "text", "other"];
const PAGE = 1000;
const PAGE_SIZE = 40;
const IN_CHUNK = 150;
const SCHOOL_COLS = "id,name,city,state,hc_first_name,hc_last_name,hc_email,is_closed";

function chunk(arr, n) {
  const out = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}
async function fetchAll(build) {
  const out = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await build(from, from + PAGE - 1);
    if (error) throw error;
    out.push(...(data || []));
    if (!data || data.length < PAGE) break;
  }
  return out;
}
async function authorize(req) {
  const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) return { error: NextResponse.json({ error: "Not signed in." }, { status: 401 }) };
  const supabase = getSupabaseRouteClient(token);
  const { data: userData, error: userErr } = await supabase.auth.getUser();
  if (userErr || !userData?.user) return { error: NextResponse.json({ error: "Not signed in." }, { status: 401 }) };
  const { data: profile } = await supabase.from("profiles").select("role").eq("id", userData.user.id).maybeSingle();
  if (!profile || !REVIEWER_ROLES.includes(profile.role)) {
    return { error: NextResponse.json({ error: "Only verification staff or a system admin can use the player-data tracker." }, { status: 403 }) };
  }
  return { user: userData.user };
}

async function schoolsByIds(admin, ids) {
  const out = [];
  for (const part of chunk(ids, IN_CHUNK)) {
    const { data, error } = await admin.from("schools").select(SCHOOL_COLS).in("id", part);
    if (error) throw error;
    out.push(...(data || []));
  }
  return out;
}

export async function GET(req) {
  try {
    const auth = await authorize(req);
    if (auth.error) return auth.error;
    const admin = getSupabaseAdminClient();
    const sp = new URL(req.url).searchParams;
    const scope = ["contacted", "marked", "all"].includes(sp.get("scope")) ? sp.get("scope") : "contacted";
    const state = /^[A-Za-z]{2}$/.test(sp.get("state") || "") ? sp.get("state").toUpperCase() : "";
    const statusFilter = ["any", "none", ...STATUSES].includes(sp.get("status")) ? sp.get("status") : "any";
    const q = (sp.get("q") || "").trim().toLowerCase();
    const page = Math.max(Number(sp.get("page")) || 1, 1);

    // What has been marked, and which schools were sent a check-in.
    const tracker = await fetchAll((a, b) => admin.from("school_player_data").select("*").order("school_id").range(a, b));
    const trackerById = new Map(tracker.map((t) => [t.school_id, t]));
    const sends = await fetchAll((a, b) =>
      admin.from("checkin_sends").select("school_id,sent_at,responded_at,response_kind").eq("status", "sent").order("id").range(a, b)
    );
    const contactInfo = new Map();
    sends.forEach((s) => {
      const prev = contactInfo.get(s.school_id) || { sent_at: null, responded_at: null, response_kind: null };
      if (!prev.sent_at || (s.sent_at && s.sent_at > prev.sent_at)) prev.sent_at = s.sent_at;
      if (s.responded_at && (!prev.responded_at || s.responded_at > prev.responded_at)) {
        prev.responded_at = s.responded_at;
        prev.response_kind = s.response_kind;
      }
      contactInfo.set(s.school_id, prev);
    });

    // Summary: by state for everything marked or contacted.
    const summaryIds = Array.from(new Set([...trackerById.keys(), ...contactInfo.keys()]));
    const summarySchools = await schoolsByIds(admin, summaryIds);
    const stateOf = new Map(summarySchools.map((s) => [s.id, s.state]));
    const byState = new Map();
    const bump = (st, key) => {
      if (!st) return;
      if (!byState.has(st)) byState.set(st, { state: st, contacted: 0, received: 0, partial: 0, declined: 0 });
      byState.get(st)[key] += 1;
    };
    contactInfo.forEach((_, id) => bump(stateOf.get(id), "contacted"));
    trackerById.forEach((t, id) => bump(stateOf.get(id), t.status));
    const summary = {
      received: tracker.filter((t) => t.status === "received").length,
      partial: tracker.filter((t) => t.status === "partial").length,
      declined: tracker.filter((t) => t.status === "declined").length,
      contacted: contactInfo.size,
      by_state: Array.from(byState.values()).sort((a, b) => b.received + b.partial - (a.received + a.partial) || b.contacted - a.contacted),
    };

    // The list itself.
    let candidates = [];
    if (scope === "all") {
      if (!state && q.length < 3) return NextResponse.json({ rows: [], total: 0, page, page_size: PAGE_SIZE, summary, note: "Pick a state or type at least 3 letters of a school name." });
      candidates = await fetchAll((a, b) => {
        let query = admin.from("schools").select(SCHOOL_COLS).eq("is_closed", false).order("id").range(a, b);
        if (state) query = query.eq("state", state);
        if (q) query = query.ilike("name", `%${q.replace(/[\\%_,()]/g, " ")}%`);
        return query;
      });
    } else {
      const ids = scope === "marked" ? Array.from(trackerById.keys()) : Array.from(contactInfo.keys());
      candidates = (await schoolsByIds(admin, ids)).filter((s) => !s.is_closed);
    }
    let rows = candidates.filter((s) => {
      if (state && s.state !== state) return false;
      if (q && scope !== "all") {
        const hay = [s.name, s.city, s.hc_first_name, s.hc_last_name].filter(Boolean).join(" ").toLowerCase();
        if (!hay.includes(q)) return false;
      }
      const t = trackerById.get(s.id);
      if (statusFilter === "none") return !t;
      if (statusFilter !== "any") return t && t.status === statusFilter;
      return true;
    });
    rows.sort((a, b) => String(a.state).localeCompare(String(b.state)) || String(a.name).localeCompare(String(b.name)));
    const total = rows.length;
    rows = rows.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE).map((s) => {
      const t = trackerById.get(s.id) || null;
      const c = contactInfo.get(s.id) || null;
      return {
        id: s.id,
        name: s.name,
        city: s.city,
        state: s.state,
        coach: [s.hc_first_name, s.hc_last_name].filter(Boolean).join(" "),
        contact: c,
        mark: t ? { status: t.status, received_on: t.received_on, player_count: t.player_count, how: t.how, notes: t.notes || "", updated_at: t.updated_at } : null,
      };
    });

    let stateTotal = null;
    if (state) {
      const { count } = await admin.from("schools").select("id", { count: "exact", head: true }).eq("state", state).eq("is_closed", false);
      stateTotal = count || 0;
    }
    return NextResponse.json({ rows, total, page, page_size: PAGE_SIZE, summary, state_total: stateTotal });
  } catch (err) {
    console.error("player-data GET error", err);
    const missing = String(err?.message || err?.code || "").match(/school_player_data|42P01/);
    return NextResponse.json(
      { error: missing ? "The player-data table has not been created yet. Ask Claude to add it." : "Could not load the tracker. Please try again.", needs_table: Boolean(missing) },
      { status: 500 }
    );
  }
}

const EMAIL_RE = /[A-Za-z0-9._%+'-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const MAX_LIST = 300;

// Turn pasted text into entries: an email address, or (when a line has no "@") a coach name.
function parseList(text) {
  const seen = new Set();
  const out = [];
  for (const raw of String(text || "").split(/[\n\r,;]+/)) {
    const line = raw.trim();
    if (!line) continue;
    const m = line.match(EMAIL_RE);
    if (m) {
      const email = m[0].toLowerCase();
      if (!seen.has(email)) { seen.add(email); out.push({ kind: "email", value: email, input: m[0] }); }
    } else {
      const name = line.replace(/[<>]/g, "").replace(/\s+/g, " ").trim();
      if (name.length >= 3 && !seen.has(name.toLowerCase())) { seen.add(name.toLowerCase()); out.push({ kind: "name", value: name, input: name }); }
    }
  }
  return out;
}

async function bulkMark(admin, user, body) {
  const entries = parseList(body.text);
  if (!entries.length) return NextResponse.json({ error: "Paste at least one email address or coach name." }, { status: 400 });
  if (entries.length > MAX_LIST) return NextResponse.json({ error: `Please paste ${MAX_LIST} or fewer at a time.` }, { status: 400 });

  const matched = [];
  const unmatched = [];
  const matchedIds = new Set();

  // Emails: exact match (ignoring capitals) on the head-coach email.
  const emails = entries.filter((e) => e.kind === "email");
  const byEmail = new Map();
  for (const part of chunk(emails, 40)) {
    const orFilter = part.map((e) => `hc_email.ilike.${e.value}`).join(",");
    const { data, error } = await admin.from("schools").select(SCHOOL_COLS).or(orFilter);
    if (error) throw error;
    for (const s of data || []) {
      const key = String(s.hc_email || "").trim().toLowerCase();
      if (!byEmail.has(key)) byEmail.set(key, []);
      byEmail.get(key).push(s);
    }
  }
  for (const e of emails) {
    const hits = (byEmail.get(e.value) || []).filter((s) => !s.is_closed);
    if (!hits.length) { unmatched.push({ input: e.input, reason: "No school has this head-coach email." }); continue; }
    for (const s of hits) { matched.push({ input: e.input, by: "email", id: s.id, name: s.name, city: s.city, state: s.state, coach: [s.hc_first_name, s.hc_last_name].filter(Boolean).join(" ") }); matchedIds.add(s.id); }
  }

  // Names: first + last name must match exactly one open school.
  for (const e of entries.filter((x) => x.kind === "name")) {
    const parts = e.value.split(" ");
    if (parts.length < 2) { unmatched.push({ input: e.input, reason: "Give a first and last name, or an email." }); continue; }
    const first = parts[0].replace(/[\\%_,()]/g, " ").trim();
    const last = parts[parts.length - 1].replace(/[\\%_,()]/g, " ").trim();
    const { data, error } = await admin.from("schools").select(SCHOOL_COLS).eq("is_closed", false).ilike("hc_first_name", first).ilike("hc_last_name", last).limit(5);
    if (error) throw error;
    const hits = (data || []).filter((s) => String(s.hc_first_name || "").trim().toLowerCase() === first.toLowerCase() && String(s.hc_last_name || "").trim().toLowerCase() === last.toLowerCase());
    if (hits.length === 1) {
      const s = hits[0];
      matched.push({ input: e.input, by: "name", id: s.id, name: s.name, city: s.city, state: s.state, coach: [s.hc_first_name, s.hc_last_name].filter(Boolean).join(" ") });
      matchedIds.add(s.id);
    } else {
      unmatched.push({ input: e.input, reason: hits.length === 0 ? "No coach with this name." : "More than one coach has this name. Use their email." });
    }
  }

  // What is already marked.
  const ids = Array.from(matchedIds);
  const existing = new Map();
  for (const part of chunk(ids, IN_CHUNK)) {
    const { data, error } = await admin.from("school_player_data").select("school_id,status").in("school_id", part);
    if (error) throw error;
    for (const r of data || []) existing.set(r.school_id, r.status);
  }
  const rows = matched.map((m) => ({ ...m, already: existing.get(m.id) === "received" }));
  const toMark = ids.filter((id) => existing.get(id) !== "received");

  if (!body.apply) {
    return NextResponse.json({ ok: true, preview: true, matched: rows, unmatched, to_mark: toMark.length, already_marked: ids.length - toMark.length });
  }

  const today = new Date().toISOString().slice(0, 10);
  const nowIso = new Date().toISOString();
  const markRows = toMark.map((id) => ({
    school_id: id, status: "received", received_on: today, player_count: null, how: null,
    notes: "Marked received from a pasted list", marked_by: user.id, updated_at: nowIso,
  }));
  for (const part of chunk(markRows, 100)) {
    const { error } = await admin.from("school_player_data").upsert(part, { onConflict: "school_id" });
    if (error) throw error;
  }
  // Take them out of any check-in campaign that has not sent to them yet.
  let skipped = 0;
  for (const part of chunk(ids, IN_CHUNK)) {
    const { data, error } = await admin.from("checkin_sends").update({ status: "skipped", skip_reason: "sheet_received" }).in("school_id", part).eq("status", "queued").select("id");
    if (error) throw error;
    skipped += (data || []).length;
  }
  return NextResponse.json({ ok: true, applied: true, marked: toMark.length, already_marked: ids.length - toMark.length, skipped_emails: skipped, unmatched });
}

export async function POST(req) {
  try {
    const auth = await authorize(req);
    if (auth.error) return auth.error;
    const admin = getSupabaseAdminClient();
    const body = await req.json().catch(() => ({}));

    if (body.action === "bulk_mark") return await bulkMark(admin, auth.user, body);

    const schoolId = Number(body.school_id);
    if (!Number.isFinite(schoolId) || schoolId <= 0) return NextResponse.json({ error: "Unknown school." }, { status: 400 });
    const { data: school, error: sErr } = await admin.from("schools").select("id").eq("id", schoolId).maybeSingle();
    if (sErr) throw sErr;
    if (!school) return NextResponse.json({ error: "That school was not found." }, { status: 404 });

    if (body.action === "clear") {
      const { error } = await admin.from("school_player_data").delete().eq("school_id", schoolId);
      if (error) throw error;
      return NextResponse.json({ ok: true });
    }

    if (body.action === "set") {
      if (!STATUSES.includes(body.status)) return NextResponse.json({ error: "Pick received, partial or declined." }, { status: 400 });
      let receivedOn = null;
      if (body.received_on) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(String(body.received_on))) return NextResponse.json({ error: "Use a date like 2026-12-05." }, { status: 400 });
        receivedOn = String(body.received_on);
      }
      let count = null;
      if (body.player_count !== "" && body.player_count != null) {
        count = Math.round(Number(body.player_count));
        if (!Number.isFinite(count) || count < 0 || count > 500) return NextResponse.json({ error: "The player count should be a number from 0 to 500." }, { status: 400 });
      }
      const how = HOWS.includes(body.how) ? body.how : null;
      const row = {
        school_id: schoolId,
        status: body.status,
        received_on: receivedOn,
        player_count: count,
        how,
        notes: String(body.notes || "").trim().slice(0, 1000) || null,
        marked_by: auth.user.id,
        updated_at: new Date().toISOString(),
      };
      const { error } = await admin.from("school_player_data").upsert([row], { onConflict: "school_id" });
      if (error) throw error;
      return NextResponse.json({ ok: true, mark: { status: row.status, received_on: row.received_on, player_count: row.player_count, how: row.how, notes: row.notes || "", updated_at: row.updated_at } });
    }

    return NextResponse.json({ error: "Unknown action." }, { status: 400 });
  } catch (err) {
    console.error("player-data POST error", err);
    return NextResponse.json({ error: "Could not save. Please try again." }, { status: 500 });
  }
}
