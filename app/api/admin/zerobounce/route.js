// app/api/admin/zerobounce/route.js
//
// The ZeroBounce Results page.
//
// POST { action: "preview", text, move_held_not_listed, pull_ad_not_listed }
//        -> reads the pasted list of addresses ZeroBounce marked VALID and shows what would happen. Writes nothing.
// POST { action: "apply", text, move_held_not_listed, pull_ad_not_listed }
//        -> does it: held emails on the list go back in the queue (with the school's current coach details),
//           matching open Bounce Desk rows are marked confirmed valid, a change-log row is written for each, and,
//           only when ticked, held / queued-AD emails NOT on the list are sent to the Bounce Desk.
// POST { action: "scan_queue" }
//        -> lists queued emails (real campaigns only) whose address, coach or reason no longer matches the school.
// POST { action: "fix_queue", hold: true|false, refresh: true|false }
//        -> holds the ones pointing at an old address, and/or refreshes the saved names on the rest.
//
// Same sign-in rule as the Bounce Desk: verification staff and system admins only.
import { NextResponse } from "next/server";
import { getSupabaseRouteClient } from "@/lib/supabase/routeClient";
import { getSupabaseAdminClient } from "@/lib/supabase/admin";
import { normEmail, snapshotOf, isAdAsk } from "@/lib/checkin";
import { guardSend, GUARD_COLS } from "@/lib/sendGuard";
import { parseEmails, buildPlan, summarize, HELD_REASONS } from "@/lib/zeroBounce";

export const maxDuration = 60;
export const dynamic = "force-dynamic";

const REVIEWER_ROLES = ["verifier", "sysadmin"];
const IN_CHUNK = 150;
const PAGE = 1000;
const SHOW = 300; // rows of detail sent back per group
const SEND_COLS = "id,campaign_id,school_id,to_email,to_field,snapshot,status,skip_reason";

function chunk(arr, n) {
  const out = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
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
    return { error: NextResponse.json({ error: "Only verification staff or a system admin can use this page." }, { status: 403 }) };
  }
  return { user: userData.user };
}

// Read every row of a query in pages of 1,000 (a single read stops at 1,000).
async function readAll(makeQuery) {
  const out = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await makeQuery().range(from, from + PAGE - 1);
    if (error) throw error;
    out.push(...(data || []));
    if (!data || data.length < PAGE) break;
  }
  return out;
}

async function loadSchools(admin, ids) {
  const map = new Map();
  for (const part of chunk(Array.from(new Set(ids)), IN_CHUNK)) {
    const { data, error } = await admin.from("schools").select(GUARD_COLS).in("id", part);
    if (error) throw error;
    (data || []).forEach((s) => map.set(s.id, s));
  }
  return map;
}

async function inParallel(items, size, fn) {
  for (const part of chunk(items, size)) await Promise.all(part.map(fn));
}

// ---------- the pasted list ----------
async function loadForList(admin, valid) {
  const held = await readAll(() => admin.from("checkin_sends").select(SEND_COLS).eq("status", "skipped").in("skip_reason", HELD_REASONS).order("id"));
  const queuedAsks = (await readAll(() => admin.from("checkin_sends").select(SEND_COLS).eq("status", "queued").eq("to_field", "ad_email").order("id"))).filter((s) => isAdAsk(s.snapshot));
  const events = await readAll(() => admin.from("email_bounce_events").select("id,school_id,email_field,bounced_email,bounce_type,reviewed").eq("reviewed", false).order("id"));
  const openEvents = events.filter((e) => e.bounce_type !== "soft");
  const schoolIds = [...held.map((s) => s.school_id), ...queuedAsks.map((s) => s.school_id), ...openEvents.filter((e) => valid.has(normEmail(e.bounced_email))).map((e) => e.school_id)];
  const schoolById = await loadSchools(admin, schoolIds);

  const addrs = Array.from(valid);
  const unsub = new Set();
  for (const part of chunk(addrs, IN_CHUNK)) {
    const { data, error } = await admin.from("email_unsubscribes").select("email").in("email", part);
    if (error) throw error;
    (data || []).forEach((u) => unsub.add(normEmail(u.email)));
  }
  const gotSheet = new Set();
  for (const part of chunk(Array.from(new Set(held.map((s) => s.school_id))), IN_CHUNK)) {
    const { data, error } = await admin.from("school_player_data").select("school_id,status").in("school_id", part);
    if (error) throw error;
    (data || []).filter((p) => p.status === "received" || p.status === "declined").forEach((p) => gotSheet.add(p.school_id));
  }
  return { valid, held, queuedAsks, openEvents, schoolById, unsub, gotSheet };
}

const trim = (rows) => rows.slice(0, SHOW);
function previewBody(plan, options, listed) {
  return {
    summary: summarize(plan, options, listed),
    release: trim(plan.release),
    clear_only: trim(plan.clearOnly),
    blocked: trim(plan.blocked),
    held_not_listed: trim(plan.notListedHeld),
    ad_not_listed: trim(plan.adNotListed),
    unmatched: plan.unmatched.slice(0, SHOW),
  };
}

async function listPlan(admin, body) {
  const valid = new Set(parseEmails(body.text));
  if (valid.size === 0) throw Object.assign(new Error("No email addresses found in what you pasted."), { status: 400 });
  const data = await loadForList(admin, valid);
  const options = { moveHeldNotListed: body.move_held_not_listed === true, pullAdNotListed: body.pull_ad_not_listed === true };
  return { plan: buildPlan(data), data, options, listed: valid.size };
}

async function previewList(admin, body) {
  const { plan, options, listed } = await listPlan(admin, body);
  return { ok: true, ...previewBody(plan, options, listed) };
}

async function applyList(admin, user, body) {
  const { plan, data, options, listed } = await listPlan(admin, body);
  const now = new Date().toISOString();
  const day = now.slice(0, 10);
  const logRows = [];
  const result = { released: 0, cleared: 0, moved_held: 0, pulled_ads: 0, failed: 0 };

  // 1. Release the held emails whose address is on the list, with the school's current coach details.
  const eventIds = new Set();
  await inParallel(plan.release, 20, async (r) => {
    const school = data.schoolById.get(r.school_id);
    const send = data.held.find((s) => s.id === r.send_id);
    if (!school || !send) return;
    const { error, data: upd } = await admin
      .from("checkin_sends")
      .update({ status: "queued", skip_reason: null, to_email: r.address, snapshot: { ...(send.snapshot || {}), ...snapshotOf(school) } })
      .eq("id", send.id)
      .eq("status", "skipped")
      .select("id");
    if (error || !upd || upd.length === 0) {
      result.failed += 1;
      return;
    }
    result.released += 1;
    (r.event_ids || []).forEach((id) => eventIds.add(id));
    logRows.push({ school_id: r.school_id, field_name: "email_validation", old_value: null, new_value: "valid", source: `ZeroBounce valid, pasted list (${day})`, changed_by: user.id });
  });

  // 2. Open Bounce Desk rows for addresses on the list: confirmed valid.
  for (const r of plan.clearOnly) {
    (r.event_ids || []).forEach((id) => eventIds.add(id));
    result.cleared += 1;
    logRows.push({ school_id: r.school_id, field_name: "email_validation", old_value: null, new_value: "valid", source: `ZeroBounce valid, pasted list (${day})`, changed_by: user.id });
  }
  for (const part of chunk(Array.from(eventIds), IN_CHUNK)) {
    const { error } = await admin
      .from("email_bounce_events")
      .update({ manually_confirmed_at: now, manually_confirmed_by: user.id, reviewed: true, reviewed_at: now, reviewed_by: user.id })
      .in("id", part);
    if (error) throw error;
  }

  // 3. Optional: not on the list -> Bounce Desk.
  const newEvents = [];
  const haveEvent = (schoolId, field, addr) =>
    data.openEvents.some((e) => e.school_id === schoolId && (e.email_field || "hc_email") === field && normEmail(e.bounced_email) === normEmail(addr));
  if (options.moveHeldNotListed) {
    for (const r of plan.notListedHeld) {
      if (haveEvent(r.school_id, r.field, r.address)) continue;
      newEvents.push({ school_id: r.school_id, email_field: r.field, bounced_email: r.address, bounce_type: "hard", source: `ZeroBounce - not on the validated list, held ${day}`, detected_at: now, reviewed: false, created_by: user.id });
      result.moved_held += 1;
    }
  }
  if (options.pullAdNotListed) {
    await inParallel(plan.adNotListed, 20, async (r) => {
      const { data: upd, error } = await admin.from("checkin_sends").update({ status: "skipped", skip_reason: "held" }).eq("id", r.send_id).eq("status", "queued").select("id");
      if (error || !upd || upd.length === 0) return;
      result.pulled_ads += 1;
      if (!haveEvent(r.school_id, "ad_email", r.bounce_address)) {
        newEvents.push({ school_id: r.school_id, email_field: "ad_email", bounced_email: r.bounce_address, bounce_type: "hard", source: `AD email - not on the validated list, held ${day}`, detected_at: now, reviewed: false, created_by: user.id });
      }
    });
  }
  for (const part of chunk(newEvents, 100)) {
    const { error } = await admin.from("email_bounce_events").insert(part);
    if (error) throw error;
  }
  for (const part of chunk(logRows, 100)) {
    const { error } = await admin.from("school_change_log").insert(part);
    if (error) throw error;
  }
  return { ok: true, listed, ...result };
}

// ---------- the queue scan ----------
async function loadQueue(admin) {
  const { data: camps, error } = await admin.from("checkin_campaigns").select("id,name,test_mode");
  if (error) throw error;
  const live = new Map((camps || []).filter((c) => !c.test_mode).map((c) => [c.id, c.name]));
  const all = await readAll(() => admin.from("checkin_sends").select(SEND_COLS).eq("status", "queued").order("id"));
  const sends = all.filter((s) => live.has(s.campaign_id));
  const schoolById = await loadSchools(admin, sends.map((s) => s.school_id));
  const hold = [];
  const refresh = [];
  for (const s of sends) {
    const school = schoolById.get(s.school_id);
    const g = guardSend(s, school);
    if (g.action === "hold") {
      hold.push({
        send_id: s.id,
        campaign: live.get(s.campaign_id),
        school_id: s.school_id,
        school: school ? school.name : "",
        state: school ? school.state : "",
        queued_to: normEmail(s.to_email),
        school_now: school ? String((s.to_field === "ad_email" ? school.ad_email : school.hc_email) || "") : "",
        why: g.why,
        reason: g.reason,
      });
    } else if (g.action === "refresh") {
      refresh.push({ send_id: s.id, snapshot: g.snapshot });
    }
  }
  return { hold, refresh, queued: sends.length, test_mode_ignored: all.length - sends.length };
}

async function scanQueue(admin) {
  const q = await loadQueue(admin);
  return { ok: true, queued: q.queued, test_mode_ignored: q.test_mode_ignored, hold_count: q.hold.length, refresh_count: q.refresh.length, hold: trim(q.hold) };
}

async function fixQueue(admin, body) {
  const q = await loadQueue(admin);
  let held = 0;
  let refreshed = 0;
  if (body.hold === true) {
    await inParallel(q.hold, 20, async (h) => {
      const { data, error } = await admin.from("checkin_sends").update({ status: "skipped", skip_reason: h.reason }).eq("id", h.send_id).eq("status", "queued").select("id");
      if (!error && data && data.length) held += 1;
    });
  }
  if (body.refresh === true) {
    await inParallel(q.refresh, 20, async (r) => {
      const { data, error } = await admin.from("checkin_sends").update({ snapshot: r.snapshot }).eq("id", r.send_id).eq("status", "queued").select("id");
      if (!error && data && data.length) refreshed += 1;
    });
  }
  return { ok: true, held, refreshed };
}

export async function POST(req) {
  try {
    const auth = await authorize(req);
    if (auth.error) return auth.error;
    const body = await req.json().catch(() => ({}));
    const admin = getSupabaseAdminClient();
    if (body.action === "preview") return NextResponse.json(await previewList(admin, body));
    if (body.action === "apply") return NextResponse.json(await applyList(admin, auth.user, body));
    if (body.action === "scan_queue") return NextResponse.json(await scanQueue(admin));
    if (body.action === "fix_queue") return NextResponse.json(await fixQueue(admin, body));
    return NextResponse.json({ error: "Unknown action." }, { status: 400 });
  } catch (e) {
    if (e && e.status) return NextResponse.json({ error: e.message }, { status: e.status });
    console.error("zerobounce error", e);
    return NextResponse.json({ error: "Something went wrong. Please try again." }, { status: 500 });
  }
}
