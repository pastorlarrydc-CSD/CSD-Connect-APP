// app/api/admin/bounce-desk/route.js
//
// The Bounce Desk: every address that bounced, in one list, with a way to fix it.
//
// GET  ?source=&state=&stage=&q=&sort=   -> the bounce list (check-in sends that Resend bounced, plus the
//                                           bounces logged by Bounce Intake and the nightly checks)
// POST { action: "candidates", school_id, field, bounced }
//                                         -> ranked replacement addresses + mail-server check (read-only)
// POST { action: "save", school_id, field, fields, how, bounced }
//                                         -> edit the school (logged in school_change_log) and close the bounce
// POST { action: "confirm_same", school_id, field, bounced }
//                                         -> the address was re-checked and is correct: keep it, mark the bounce confirmed
// POST { action: "remove", school_id, field, bounced }
//                                         -> take a dead address off the school
// POST { action: "sync_resend" }          -> ask Resend what happened to recent check-in emails and record
//                                           any bounce the webhook missed (same rules as the webhook)
//
// Reviewer-only (verifier / sysadmin). Uses only existing tables. Nothing is sent from here.
import { NextResponse } from "next/server";
import dns from "node:dns/promises";
import { getSupabaseRouteClient } from "@/lib/supabase/routeClient";
import { getSupabaseAdminClient } from "@/lib/supabase/admin";
import { NEEDS_REVIEW_CLEAR_FIELDS } from "@/lib/needsReview";
import { findSharedWarnings } from "@/lib/sharedEmail";
import { emailKey, domainOf, isPersonalDomain } from "@/lib/bounceIntake";
import { decodeReason, patternInsight, rankCandidates, diagnoseAddress, searchLinks, validAddress, parseResendTime } from "@/lib/bounceDesk";

export const maxDuration = 60;
export const dynamic = "force-dynamic";

const REVIEWER_ROLES = ["verifier", "sysadmin"];
const SCHOOL_COLS =
  "id,name,city,state,is_closed,hc_first_name,hc_last_name,hc_email,hc_cell,hc_office,ad_name,ad_email,needs_review,needs_review_note,athletics_url,website";
const IN_CHUNK = 150;
const MAX_ROWS = 600;
const CHECKIN_SOURCE = "Coach check-in";
const EDITABLE = ["hc_first_name", "hc_last_name", "hc_email", "hc_cell", "hc_office", "ad_name", "ad_email"];
const HOW_LABEL = {
  found: "found on a school page",
  confirmed: "confirmed by phone or by the coach",
  guess: "pattern guess, not confirmed",
  other: "edited by hand",
};
const FLAG_PREFIX = "Head coach email hard-bounced";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function chunk(arr, n) {
  const out = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}
const clean = (v) => String(v == null ? "" : v).trim();

async function authorize(req) {
  const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) return { error: NextResponse.json({ error: "Not signed in." }, { status: 401 }) };
  const supabase = getSupabaseRouteClient(token);
  const { data: userData, error: userErr } = await supabase.auth.getUser();
  if (userErr || !userData?.user) return { error: NextResponse.json({ error: "Not signed in." }, { status: 401 }) };
  const { data: profile } = await supabase.from("profiles").select("role").eq("id", userData.user.id).maybeSingle();
  if (!profile || !REVIEWER_ROLES.includes(profile.role)) {
    return { error: NextResponse.json({ error: "Only verification staff or a system admin can use the Bounce Desk." }, { status: 403 }) };
  }
  return { user: userData.user };
}

async function hasMailServer(domain) {
  if (!domain) return null;
  try {
    const recs = await Promise.race([
      dns.resolveMx(domain),
      new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 3500)),
    ]);
    return Array.isArray(recs) && recs.length > 0;
  } catch (e) {
    if (e && (e.code === "ENOTFOUND" || e.code === "ENODATA")) {
      // No MX record: a domain with an A record can still take mail, so check that before saying no.
      try {
        const a = await Promise.race([
          dns.resolve4(domain),
          new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 2500)),
        ]);
        return Array.isArray(a) && a.length > 0 ? true : false;
      } catch (_) {
        return false;
      }
    }
    return null; // could not tell
  }
}

// ------------------------------------------------------------------ GET: the list

async function loadList(admin, { source, state, stage, q, sort }) {
  // 1) check-in sends that bounced
  const { data: sends, error: sErr } = await admin
    .from("checkin_sends")
    .select("id,campaign_id,school_id,to_email,to_field,status,error,bounced_at,sent_at")
    .in("status", ["bounced", "failed"])
    .order("id", { ascending: false })
    .limit(2000);
  if (sErr) throw sErr;

  // 2) logged bounce events (hard only)
  const { data: events, error: eErr } = await admin
    .from("email_bounce_events")
    .select("id,school_id,email_field,bounced_email,bounce_type,source,detected_at,reviewed,reviewed_at,manually_confirmed_at")
    .neq("bounce_type", "soft")
    .order("detected_at", { ascending: false })
    .limit(4000);
  if (eErr) throw eErr;

  const rows = new Map(); // school|field|email -> row
  const sourcesSeen = new Map();
  for (const e of events || []) {
    const field = e.email_field === "ad_email" ? "ad_email" : "hc_email";
    const key = `${e.school_id}|${field}|${emailKey(e.bounced_email)}`;
    sourcesSeen.set(e.source || "Other", (sourcesSeen.get(e.source || "Other") || 0) + 1);
    if (rows.has(key)) {
      if (e.manually_confirmed_at) rows.get(key).confirmed = true;
      continue;
    }
    rows.set(key, {
      key, school_id: e.school_id, field, bounced_email: emailKey(e.bounced_email), source: e.source || "Other",
      when: e.detected_at, event_id: e.id, reviewed: !!e.reviewed, confirmed: !!e.manually_confirmed_at, raw_reason: "", campaign_id: null, send_id: null,
    });
  }
  for (const s of sends || []) {
    const field = s.to_field === "ad_email" ? "ad_email" : "hc_email";
    const key = `${s.school_id}|${field}|${emailKey(s.to_email)}`;
    const prev = rows.get(key);
    if (prev) {
      prev.campaign_id = prev.campaign_id || s.campaign_id;
      prev.send_id = prev.send_id || s.id;
      prev.raw_reason = prev.raw_reason || s.error || "";
      prev.checkin = true;
      continue;
    }
    rows.set(key, {
      key, school_id: s.school_id, field, bounced_email: emailKey(s.to_email), source: CHECKIN_SOURCE,
      when: s.bounced_at || s.sent_at, event_id: null, reviewed: false, raw_reason: s.error || "",
      campaign_id: s.campaign_id, send_id: s.id, checkin: true,
    });
  }

  let list = [...rows.values()];
  const sourceCounts = new Map();
  for (const r of list) sourceCounts.set(r.source, (sourceCounts.get(r.source) || 0) + 1);
  if (source === "checkin") list = list.filter((r) => r.checkin || r.source === CHECKIN_SOURCE);
  else if (source && source !== "all") list = list.filter((r) => r.source === source);

  // schools
  const ids = [...new Set(list.map((r) => r.school_id))];
  const schools = new Map();
  for (const part of chunk(ids, IN_CHUNK)) {
    const { data, error } = await admin.from("schools").select(SCHOOL_COLS).in("id", part);
    if (error) throw error;
    for (const s of data || []) schools.set(s.id, s);
  }
  // later sends to the corrected address
  const newer = new Map(); // school|email -> status
  for (const part of chunk(ids, IN_CHUNK)) {
    const { data, error } = await admin
      .from("checkin_sends")
      .select("school_id,to_email,status,id")
      .in("school_id", part)
      .in("status", ["queued", "sending", "sent"]);
    if (error) throw error;
    for (const s of data || []) newer.set(`${s.school_id}|${emailKey(s.to_email)}`, s.status);
  }

  const out = [];
  for (const r of list) {
    const sc = schools.get(r.school_id);
    if (!sc) continue;
    const current = emailKey(r.field === "ad_email" ? sc.ad_email : sc.hc_email);
    let st = r.confirmed ? "confirmed" : "open";
    if (current && current !== r.bounced_email) {
      const ns = newer.get(`${sc.id}|${current}`);
      st = ns === "sent" ? "resent" : ns ? "queued" : "fixed";
    }
    // A school that is closed (or has no football program) needs no new address.
    if (sc.is_closed) st = "closed";
    const reason = decodeReason(r.raw_reason || (r.source === CHECKIN_SOURCE ? "" : "hard bounce"));
    out.push({
      ...r,
      school: sc.name, city: sc.city, state: sc.state, is_closed: !!sc.is_closed,
      coach: `${sc.hc_first_name || ""} ${sc.hc_last_name || ""}`.trim(),
      hc_first_name: sc.hc_first_name || "", hc_last_name: sc.hc_last_name || "",
      hc_email: sc.hc_email || "", hc_cell: sc.hc_cell || "", hc_office: sc.hc_office || "",
      ad_name: sc.ad_name || "", ad_email: sc.ad_email || "",
      athletics_url: sc.athletics_url || "", website: sc.website || "",
      needs_review: !!sc.needs_review,
      current_email: current, domain: domainOf(r.bounced_email), stage: st,
      reason: { kind: reason.kind, headline: reason.headline },
    });
  }

  // counts (before the state / stage / search filters, so the tiles stay stable)
  const counts = { open: 0, fixed: 0, queued: 0, resent: 0, confirmed: 0, closed: 0, total: out.length };
  for (const r of out) counts[r.stage] += 1;
  const states = [...new Set(out.map((r) => r.state).filter(Boolean))].sort();

  // districts with several dead addresses on the same domain
  const byDomain = new Map();
  for (const r of out) if (r.stage === "open" && r.domain && !isPersonalDomain(r.domain)) byDomain.set(r.domain, (byDomain.get(r.domain) || 0) + 1);
  const domains = [...byDomain.entries()].filter(([, c]) => c >= 2).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([domain, count]) => ({ domain, count }));

  // campaigns that have fixed addresses waiting to be re-sent
  const readyByCampaign = new Map();
  for (const r of out) if (r.stage === "fixed" && r.campaign_id) readyByCampaign.set(r.campaign_id, (readyByCampaign.get(r.campaign_id) || 0) + 1);

  let view = out;
  if (state) view = view.filter((r) => r.state === state);
  if (stage && stage !== "all") view = view.filter((r) => r.stage === stage);
  if (q) {
    const needle = q.toLowerCase();
    view = view.filter((r) => [r.school, r.city, r.coach, r.bounced_email, r.current_email, r.ad_name, r.ad_email, r.state, r.domain].join(" ").toLowerCase().includes(needle));
  }
  const rank = { open: 0, fixed: 1, queued: 2, resent: 3, confirmed: 4, closed: 5 };
  const byText = (x, y) => String(x || "").localeCompare(String(y || ""), "en", { sensitivity: "base" });
  const lastName = (r) => r.hc_last_name || r.coach || "";
  if (sort === "school") view.sort((a, b) => byText(a.school, b.school) || byText(a.city, b.city));
  else if (sort === "school_desc") view.sort((a, b) => byText(b.school, a.school));
  else if (sort === "state") view.sort((a, b) => byText(a.state, b.state) || byText(a.school, b.school));
  else if (sort === "coach") view.sort((a, b) => (lastName(a) ? 0 : 1) - (lastName(b) ? 0 : 1) || byText(lastName(a), lastName(b)) || byText(a.school, b.school));
  else view.sort((a, b) => rank[a.stage] - rank[b.stage] || String(b.when || "").localeCompare(String(a.when || "")));
  return {
    counts,
    states,
    domains,
    ready_campaigns: [...readyByCampaign.entries()].map(([campaign_id, n]) => ({ campaign_id, n })),
    sources: [...sourceCounts.entries()].map(([name, n]) => ({ name, n })).sort((a, b) => b.n - a.n),
    shown: Math.min(view.length, MAX_ROWS),
    matched: view.length,
    rows: view.slice(0, MAX_ROWS),
  };
}

export async function GET(req) {
  try {
    const auth = await authorize(req);
    if (auth.error) return auth.error;
    const admin = getSupabaseAdminClient();
    const sp = new URL(req.url).searchParams;
    const data = await loadList(admin, {
      source: sp.get("source") || "checkin",
      state: clean(sp.get("state")).toUpperCase(),
      stage: sp.get("stage") || "all",
      q: clean(sp.get("q")).slice(0, 80),
      sort: sp.get("sort") || "recent",
    });
    return NextResponse.json(data);
  } catch (e) {
    console.error("bounce-desk list error", e);
    return NextResponse.json({ error: "Could not load the bounce list. Please try again." }, { status: 500 });
  }
}

// ------------------------------------------------------------------ POST

async function candidatesFor(admin, body) {
  const schoolId = Number(body.school_id);
  const field = body.field === "ad_email" ? "ad_email" : "hc_email";
  const bounced = emailKey(body.bounced);
  const { data: school } = await admin.from("schools").select(SCHOOL_COLS).eq("id", schoolId).maybeSingle();
  if (!school) throw Object.assign(new Error("School not found."), { status: 404 });
  const dom = domainOf(bounced);

  // other coaches who use the same email domain
  let domainCoaches = [];
  if (dom && !isPersonalDomain(dom)) {
    const { data } = await admin
      .from("schools")
      .select("id,hc_first_name,hc_last_name,hc_email")
      .ilike("hc_email", `%@${dom}`)
      .eq("is_closed", false)
      .neq("id", schoolId)
      .limit(80);
    domainCoaches = (data || []).map((s) => ({ first: s.hc_first_name, last: s.hc_last_name, email: s.hc_email }));
  }

  // earlier addresses recorded for this school
  const { data: logs } = await admin
    .from("school_change_log")
    .select("old_value,new_value")
    .eq("school_id", schoolId)
    .eq("field_name", field)
    .order("id", { ascending: false })
    .limit(20);
  const history = [];
  for (const l of logs || []) for (const v of [l.old_value, l.new_value]) if (v && validAddress(emailKey(v))) history.push(emailKey(v));

  // addresses never to suggest: ones that already bounced for this school
  const avoid = new Set();
  const { data: ev } = await admin.from("email_bounce_events").select("bounced_email").eq("school_id", schoolId).neq("bounce_type", "soft");
  for (const e of ev || []) avoid.add(emailKey(e.bounced_email));
  const { data: sd } = await admin.from("checkin_sends").select("to_email").eq("school_id", schoolId).in("status", ["bounced", "failed"]);
  for (const e of sd || []) avoid.add(emailKey(e.to_email));

  let candidates = rankCandidates({ school, field, bounced, domainCoaches, history, avoid });

  // opted out?
  if (candidates.length) {
    const { data: un } = await admin.from("email_unsubscribes").select("email").in("email", candidates.map((c) => c.email));
    const out = new Set((un || []).map((u) => emailKey(u.email)));
    candidates = candidates.filter((c) => !out.has(c.email));
  }

  // does each domain take mail at all?
  const domains = [...new Set([dom, ...candidates.map((c) => domainOf(c.email))].filter(Boolean))].slice(0, 8);
  const mx = {};
  await Promise.all(
    domains.map(async (d) => {
      mx[d] = isPersonalDomain(d) ? true : await hasMailServer(d);
    })
  );
  candidates = candidates
    .map((c) => {
      const ok = mx[domainOf(c.email)];
      if (ok === false) return { ...c, mx: false, score: Math.min(c.score, 15), confidence: "low", why: `${c.why} (This domain has no mail server, so it cannot work.)` };
      return { ...c, mx: ok };
    })
    .sort((a, b) => b.score - a.score);

  // the sender's history for this exact address, from the check-in sends
  return {
    school: {
      id: school.id, name: school.name, city: school.city, state: school.state,
      hc_first_name: school.hc_first_name || "", hc_last_name: school.hc_last_name || "", hc_email: school.hc_email || "",
      hc_cell: school.hc_cell || "", hc_office: school.hc_office || "", ad_name: school.ad_name || "", ad_email: school.ad_email || "",
    },
    bounced,
    reason_meaning: decodeReason(body.reason).meaning,
    reason_todo: decodeReason(body.reason).todo,
    bounced_domain_has_mail_server: mx[dom] ?? null,
    diagnosis: diagnoseAddress(body.bounced),
    insight: field === "ad_email" ? null : patternInsight({ bounced, first: school.hc_first_name, last: school.hc_last_name, domainCoaches }),
    domain_staff_count: domainCoaches.length,
    candidates,
    links: searchLinks({ school, field, bounced }),
  };
}

async function closeBounce(admin, { schoolId, field, bounced, userId, now }) {
  await admin
    .from("email_bounce_events")
    .update({ reviewed: true, reviewed_at: now, reviewed_by: userId })
    .eq("school_id", schoolId)
    .eq("email_field", field)
    .eq("bounced_email", bounced)
    .eq("reviewed", false);
}

async function saveEdit(admin, user, body) {
  const schoolId = Number(body.school_id);
  const field = body.field === "ad_email" ? "ad_email" : "hc_email";
  const how = HOW_LABEL[body.how] ? body.how : "other";
  const bounced = emailKey(body.bounced);
  const fields = body.fields && typeof body.fields === "object" ? body.fields : {};
  const { data: school } = await admin.from("schools").select(SCHOOL_COLS).eq("id", schoolId).maybeSingle();
  if (!school) throw Object.assign(new Error("School not found."), { status: 404 });

  const update = {};
  const changes = [];
  const source = `Bounce Desk - ${HOW_LABEL[how]}`;
  for (const f of EDITABLE) {
    if (!(f in fields)) continue;
    const v = clean(fields[f]);
    if (v === clean(school[f])) continue;
    if (v.length > 200) throw Object.assign(new Error(`${f} is too long.`), { status: 400 });
    if ((f === "hc_email" || f === "ad_email") && v && !validAddress(v)) throw Object.assign(new Error(`"${v}" doesn't look like an email address.`), { status: 400 });
    update[f] = v || null;
    changes.push({ school_id: schoolId, field_name: f, old_value: school[f] || null, new_value: v || null, source, changed_by: user.id });
  }
  if (!changes.length) {
    const typed = emailKey(fields[field]);
    if (bounced && typed && typed === bounced) {
      throw Object.assign(
        new Error("That is the same address that bounced, so there is nothing to change. If you confirmed it is correct (for example on the athletics site), use \"This address is correct: keep it\" instead."),
        { status: 400 }
      );
    }
    throw Object.assign(new Error("Nothing was changed."), { status: 400 });
  }

  const now = new Date().toISOString();
  const schoolUpdate = { ...update };
  const emailChanged = field in update && update[field];
  let liftedFlag = false;
  if (emailChanged) {
    // The hard-bounce flag was about the old address. A new address lifts it, so the school can be
    // re-sent. If the new address bounces too, the webhook flags the school again.
    if (field === "hc_email" && school.needs_review && String(school.needs_review_note || "").startsWith(FLAG_PREFIX)) {
      Object.assign(schoolUpdate, NEEDS_REVIEW_CLEAR_FIELDS);
      liftedFlag = true;
    }
    if (how === "guess") schoolUpdate.verification_status = "not_verified";
  }
  const { error: upErr } = await admin.from("schools").update(schoolUpdate).eq("id", schoolId);
  if (upErr) throw upErr;
  const { error: logErr } = await admin.from("school_change_log").insert(changes);
  if (logErr) throw logErr;
  if (emailChanged && bounced) await closeBounce(admin, { schoolId, field, bounced, userId: user.id, now });

  let shared = [];
  if (update.hc_email || update.ad_email) {
    try {
      shared = await findSharedWarnings(admin, update.hc_email || update.ad_email, schoolId);
    } catch (_) {
      shared = [];
    }
  }
  return { ok: true, changed: changes.map((c) => c.field_name), lifted_flag: liftedFlag, shared_email: shared.map((s) => ({ id: s.id, name: s.name, city: s.city, state: s.state })) };
}

// The address was re-checked (athletics site, a call) and is right: the bounce was a delivery problem
// at the school's end, not a wrong address. Stamp the bounce as manually confirmed and keep the address.
async function confirmSame(admin, user, body) {
  const schoolId = Number(body.school_id);
  const field = body.field === "ad_email" ? "ad_email" : "hc_email";
  const bounced = emailKey(body.bounced);
  const { data: school } = await admin.from("schools").select(SCHOOL_COLS).eq("id", schoolId).maybeSingle();
  if (!school) throw Object.assign(new Error("School not found."), { status: 404 });
  if (emailKey(school[field]) !== bounced) throw Object.assign(new Error("The email on file is no longer that address. Refresh the list."), { status: 409 });
  const now = new Date().toISOString();
  const { error } = await admin
    .from("email_bounce_events")
    .update({ reviewed: true, reviewed_at: now, reviewed_by: user.id, manually_confirmed_at: now, manually_confirmed_by: user.id })
    .eq("school_id", schoolId)
    .eq("email_field", field)
    .eq("bounced_email", bounced);
  if (error) throw error;
  const { error: logErr } = await admin.from("school_change_log").insert({
    school_id: schoolId, field_name: "bounce_confirmed", old_value: bounced, new_value: bounced,
    source: "Bounce Desk - address re-checked and confirmed correct (the bounce was a delivery block, not a bad address)", changed_by: user.id,
  });
  if (logErr) throw logErr;
  let lifted = false;
  if (field === "hc_email" && school.needs_review && String(school.needs_review_note || "").startsWith(FLAG_PREFIX)) {
    const { error: nrErr } = await admin.from("schools").update(NEEDS_REVIEW_CLEAR_FIELDS).eq("id", schoolId);
    if (nrErr) throw nrErr;
    lifted = true;
  }
  return { ok: true, lifted_flag: lifted };
}

async function removeAddress(admin, user, body) {
  const schoolId = Number(body.school_id);
  const field = body.field === "ad_email" ? "ad_email" : "hc_email";
  const bounced = emailKey(body.bounced);
  const { data: school } = await admin.from("schools").select(SCHOOL_COLS).eq("id", schoolId).maybeSingle();
  if (!school) throw Object.assign(new Error("School not found."), { status: 404 });
  if (emailKey(school[field]) !== bounced) throw Object.assign(new Error("The email on file is no longer that address. Refresh the list."), { status: 409 });
  const now = new Date().toISOString();
  const upd = { [field]: null };
  if (field === "hc_email") {
    upd.needs_review = true;
    upd.needs_review_note = "No working head coach email after a bounce -- call the school or find the coach's current address.";
    upd.needs_review_marked_at = now;
    upd.needs_review_marked_by = user.id;
    upd.verification_status = "not_verified";
  }
  const { error } = await admin.from("schools").update(upd).eq("id", schoolId);
  if (error) throw error;
  const { error: logErr } = await admin.from("school_change_log").insert({
    school_id: schoolId, field_name: field, old_value: school[field], new_value: null, source: "Bounce Desk - removed (no working address found)", changed_by: user.id,
  });
  if (logErr) throw logErr;
  await closeBounce(admin, { schoolId, field, bounced, userId: user.id, now });
  return { ok: true };
}

// Same rules as app/api/webhooks/resend/route.js
async function recordHardBounce(admin, send, message) {
  const addr = emailKey(send.to_email);
  const now = new Date().toISOString();
  await admin.from("checkin_sends").update({ status: "bounced", bounced_at: now, error: message || "Bounced (found by Resend sync)" }).eq("id", send.id);
  const { data: existing } = await admin.from("email_bounce_events").select("id").eq("school_id", send.school_id).eq("bounced_email", addr).limit(1);
  if (!existing || existing.length === 0) {
    await admin.from("email_bounce_events").insert({
      school_id: send.school_id, email_field: send.to_field, bounced_email: addr, bounce_type: "hard", source: CHECKIN_SOURCE, detected_at: now,
    });
  }
  if (send.to_field === "hc_email") {
    await admin
      .from("schools")
      .update({ needs_review: true, needs_review_note: `${FLAG_PREFIX} (Coach check-in): ${addr}`, needs_review_marked_at: now })
      .eq("id", send.school_id)
      .eq("needs_review", false)
      .eq("is_closed", false)
      .ilike("hc_email", addr);
  }
}

async function syncResend(admin) {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) throw Object.assign(new Error("RESEND_API_KEY is not set in Vercel."), { status: 500 });

  const since = new Date(Date.now() - 60 * 86400000).toISOString();
  const { data: sends, error } = await admin
    .from("checkin_sends")
    .select("id,school_id,to_email,to_field,status,resend_message_id,sent_at")
    .not("resend_message_id", "is", null)
    .in("status", ["sent", "bounced"])
    .gte("sent_at", since)
    .limit(5000);
  if (error) throw error;
  const byMsg = new Map((sends || []).map((s) => [s.resend_message_id, s]));
  if (byMsg.size === 0) return { checked: 0, matched: 0, found: [], stats: {}, note: "No check-in emails have been sent yet." };
  const oldest = Math.min(...(sends || []).map((s) => Date.parse(s.sent_at) || Date.now())) - 3600000;

  const stats = {};
  const found = [];
  let after = "";
  let seen = 0;
  let matched = 0;
  for (let page = 0; page < 8; page++) {
    const url = `https://api.resend.com/emails?limit=100${after ? `&after=${encodeURIComponent(after)}` : ""}`;
    let res;
    try {
      res = await fetch(url, { headers: { Authorization: `Bearer ${apiKey}` } });
    } catch (e) {
      throw Object.assign(new Error(`Could not reach Resend: ${e.message}`), { status: 502 });
    }
    if (res.status === 401 || res.status === 403) {
      throw Object.assign(
        new Error("Resend would not let this app read the sent-email list. The Resend key in Vercel may be a send-only key. The webhook still records bounces as they happen."),
        { status: 502 }
      );
    }
    if (res.status === 429) {
      await sleep(1500);
      page -= 1;
      continue;
    }
    if (!res.ok) throw Object.assign(new Error(`Resend answered ${res.status}.`), { status: 502 });
    const j = await res.json().catch(() => ({}));
    const items = Array.isArray(j.data) ? j.data : [];
    for (const it of items) {
      seen += 1;
      const ev = String(it.last_event || "unknown").toLowerCase();
      const send = byMsg.get(it.id);
      if (!send) continue;
      matched += 1;
      stats[ev] = (stats[ev] || 0) + 1;
      if (ev === "bounced" && send.status !== "bounced") {
        await recordHardBounce(admin, send, "Bounced (found by Resend sync; Resend gave no detail)");
        found.push({ school_id: send.school_id, email: emailKey(send.to_email) });
      } else if (ev === "complained") {
        await admin.from("email_unsubscribes").upsert({ email: emailKey(send.to_email), school_id: send.school_id, source: "spam complaint" }, { onConflict: "email" });
      }
    }
    const last = items[items.length - 1];
    if (!j.has_more || !last) break;
    if (parseResendTime(last.created_at) && parseResendTime(last.created_at) < oldest) break;
    after = last.id;
    await sleep(650);
  }
  return { checked: seen, matched, found, stats };
}

export async function POST(req) {
  try {
    const auth = await authorize(req);
    if (auth.error) return auth.error;
    const body = await req.json().catch(() => ({}));
    const admin = getSupabaseAdminClient();
    const action = body.action;
    if (action === "candidates") {
      if (!Number(body.school_id)) return NextResponse.json({ error: "school_id is required." }, { status: 400 });
      return NextResponse.json(await candidatesFor(admin, body));
    }
    if (action === "save") {
      if (!Number(body.school_id)) return NextResponse.json({ error: "school_id is required." }, { status: 400 });
      return NextResponse.json(await saveEdit(admin, auth.user, body));
    }
    if (action === "confirm_same") {
      if (!Number(body.school_id)) return NextResponse.json({ error: "school_id is required." }, { status: 400 });
      return NextResponse.json(await confirmSame(admin, auth.user, body));
    }
    if (action === "remove") {
      if (!Number(body.school_id)) return NextResponse.json({ error: "school_id is required." }, { status: 400 });
      return NextResponse.json(await removeAddress(admin, auth.user, body));
    }
    if (action === "sync_resend") return NextResponse.json(await syncResend(admin));
    return NextResponse.json({ error: "Unknown action." }, { status: 400 });
  } catch (e) {
    if (e && e.status) return NextResponse.json({ error: e.message }, { status: e.status });
    console.error("bounce-desk error", e);
    return NextResponse.json({ error: "Something went wrong. Please try again." }, { status: 500 });
  }
}
