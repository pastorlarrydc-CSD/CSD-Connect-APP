// app/api/admin/email-checks/route.js
//
// The Email Checks page: keeps a record of which addresses have been checked with ZeroBounce.
//
// POST { action: "overview" }
//        -> counts of every school's current coach and AD address by check state. Writes nothing.
// POST { action: "preview", rows: [{email,status,zb,sub}] }
//        -> what saving these results would do. Writes nothing.
// POST { action: "apply", rows: [...] }
//        -> saves each address's check (date + result), and sends INVALID addresses that are on a school's record
//           right now to the Bounce Desk (unless that school already has an open row for it), with a change-log row each.
//           Valid, catch-all and unknown results are only recorded; nothing in the school records changes.
//
// Same sign-in rule as the Bounce Desk: verification staff and system admins only.
import { NextResponse } from "next/server";
import { getSupabaseRouteClient } from "@/lib/supabase/routeClient";
import { getSupabaseAdminClient } from "@/lib/supabase/admin";
import { normEmail } from "@/lib/checkin";
import { buildPlan, overview, normalizeStatus, looksLikeEmail, MAX_ROWS } from "@/lib/emailChecks";

export const maxDuration = 60;
export const dynamic = "force-dynamic";

const REVIEWER_ROLES = ["verifier", "sysadmin"];
const PAGE = 1000;
const SHOW = 300;
const SCHOOL_COLS = "id,name,city,state,hc_email,ad_email,hc_first_name,hc_last_name";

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

const loadSchools = (admin) => readAll(() => admin.from("schools").select(SCHOOL_COLS).or("is_closed.is.null,is_closed.eq.false").order("id"));

async function loadOpenEvents(admin) {
  const rows = await readAll(() => admin.from("email_bounce_events").select("school_id,email_field,bounced_email,bounce_type").eq("reviewed", false).order("id"));
  return rows.filter((e) => e.bounce_type !== "soft");
}

// Clean the rows the page sent: lower-case address, a status we know, a plausible address.
function cleanRows(raw) {
  if (!Array.isArray(raw) || raw.length === 0) throw Object.assign(new Error("There are no results to save."), { status: 400 });
  if (raw.length > MAX_ROWS) throw Object.assign(new Error(`That is more than ${MAX_ROWS.toLocaleString("en-US")} rows. Please split the file.`), { status: 400 });
  const rows = [];
  for (const r of raw) {
    const email = normEmail(r && r.email);
    const st = normalizeStatus(r && (r.zb || r.status));
    if (!looksLikeEmail(email) || !st) continue;
    rows.push({ email, status: st.status, zb: st.zb, sub: String((r && r.sub) || "").trim().toLowerCase().slice(0, 80) });
  }
  if (rows.length === 0) throw Object.assign(new Error("None of those rows had a usable email address and result."), { status: 400 });
  return rows;
}

async function makePlan(admin, body) {
  const rows = cleanRows(body.rows);
  const [schools, openEvents] = await Promise.all([loadSchools(admin), loadOpenEvents(admin)]);
  return buildPlan({ rows, schools, openEvents });
}

async function overviewAction(admin) {
  const schools = await loadSchools(admin);
  const checkRows = await readAll(() => admin.from("email_validations").select("email,status,checked_at").order("email"));
  const checks = new Map(checkRows.map((c) => [normEmail(c.email), c]));
  const last = checkRows.reduce((m, c) => (c.checked_at > m ? c.checked_at : m), "");
  return { ok: true, saved_checks: checkRows.length, last_checked_at: last || null, ...overview({ schools, checks }) };
}

async function previewAction(admin, body) {
  const plan = await makePlan(admin, body);
  return { ok: true, summary: plan.summary, to_bounce: plan.toBounce.slice(0, SHOW) };
}

async function applyAction(admin, user, body) {
  const plan = await makePlan(admin, body);
  const now = new Date().toISOString();
  const day = now.slice(0, 10);

  // 1. Save every address's check (the newest result replaces an older one).
  const checkRows = plan.unique.map((r) => ({
    email: r.email,
    status: r.status,
    zb_status: r.zb,
    zb_sub_status: r.sub || null,
    source: `ZeroBounce upload ${day}`,
    checked_at: now,
    checked_by: user.id,
  }));
  for (const part of chunk(checkRows, 500)) {
    const { error } = await admin.from("email_validations").upsert(part, { onConflict: "email" });
    if (error) throw error;
  }

  // 2. Invalid addresses that are on a school record right now go to the Bounce Desk.
  const events = plan.toBounce.map((b) => ({
    school_id: b.school_id,
    email_field: b.field,
    bounced_email: b.address,
    bounce_type: "hard",
    source: `ZeroBounce - ${b.zb} (checked ${day})`,
    detected_at: now,
    reviewed: false,
    created_by: user.id,
  }));
  for (const part of chunk(events, 100)) {
    const { error } = await admin.from("email_bounce_events").insert(part);
    if (error) throw error;
  }
  const logRows = plan.toBounce.map((b) => ({
    school_id: b.school_id,
    field_name: "email_validation",
    old_value: null,
    new_value: b.zb,
    source: `ZeroBounce upload, sent to Bounce Desk (${day})`,
    changed_by: user.id,
  }));
  for (const part of chunk(logRows, 100)) {
    const { error } = await admin.from("school_change_log").insert(part);
    if (error) throw error;
  }

  return { ok: true, saved: checkRows.length, summary: plan.summary, sent_to_bounce_desk: events.length };
}

export async function POST(req) {
  try {
    const auth = await authorize(req);
    if (auth.error) return auth.error;
    const body = await req.json().catch(() => ({}));
    const admin = getSupabaseAdminClient();
    if (body.action === "overview") return NextResponse.json(await overviewAction(admin));
    if (body.action === "preview") return NextResponse.json(await previewAction(admin, body));
    if (body.action === "apply") return NextResponse.json(await applyAction(admin, auth.user, body));
    return NextResponse.json({ error: "Unknown action." }, { status: 400 });
  } catch (e) {
    if (e && e.status) return NextResponse.json({ error: e.message }, { status: e.status });
    console.error("email-checks error", e);
    return NextResponse.json({ error: "Something went wrong. Please try again." }, { status: 500 });
  }
}
