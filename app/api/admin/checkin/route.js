// app/api/admin/checkin/route.js
//
// Coach Check-in emails: build a campaign for a state, preview who would get it and who is
// skipped (and why), send a test to yourself, then send in small batches.
//
// POST /api/admin/checkin
//   { action: "preview", state, include_needs_review }
//   { action: "create",  state, name, subject, intro, from_email, reply_to, footer_address,
//                        base_url, include_needs_review }          -> campaign + one row per school
//   { action: "list" }                                              -> campaigns with counts
//   { action: "test",    campaign_id }                              -> one sample to YOUR address
//   { action: "send",    campaign_id, limit }                       -> next batch (test mode: 3 to YOU)
//   { action: "set_test_mode", campaign_id, test_mode, confirm }    -> turn real sending on/off
//   { action: "set_status", campaign_id, status }                   -> pause / resume / finish
//   { action: "requeue_corrected", campaign_id, dry_run }           -> bounced schools whose email was
//        fixed since: dry_run lists them; otherwise they are queued in a small "corrections" campaign
//   { action: "requeue_reminder", campaign_id, days, dry_run, subject, intro } -> schools sent this campaign `days`+
//        days ago that never answered: dry_run counts them; otherwise they are queued in a "-- reminder" campaign
//
// Reviewer-only (verifier / sysadmin). Never changes a school record. A new campaign starts in
// test mode: "send" then only emails the signed-in reviewer, and leaves every row queued.
import { NextResponse } from "next/server";
import { getSupabaseRouteClient } from "@/lib/supabase/routeClient";
import { getSupabaseAdminClient } from "@/lib/supabase/admin";
import {
  REVIEWER_ROLES,
  SKIP_LABEL,
  normEmail,
  validEmail,
  makeToken,
  trimBase,
  snapshotOf,
  pickRecipient,
  buildEmail,
  sendViaResend,
} from "@/lib/checkin";
import { guardSend, GUARD_COLS } from "@/lib/sendGuard";

export const maxDuration = 60;

const SCHOOL_COLS =
  "id,name,city,state,is_closed,hc_first_name,hc_last_name,hc_email,hc_cell,hc_office,ad_name,ad_email,needs_review";
const IN_CHUNK = 150;
const DEFAULT_BATCH = 40;
const MAX_BATCH = 80;
const SEND_GAP_MS = 600; // Resend's default limit is 2 requests per second
const TIME_BUDGET_MS = 48000;
const RECENT_DAYS = 45;

function chunk(arr, n) {
  const out = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function authorize(req) {
  const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) return { error: NextResponse.json({ error: "Not signed in." }, { status: 401 }) };
  const supabase = getSupabaseRouteClient(token);
  const { data: userData, error: userErr } = await supabase.auth.getUser();
  if (userErr || !userData?.user) return { error: NextResponse.json({ error: "Not signed in." }, { status: 401 }) };
  const { data: profile } = await supabase.from("profiles").select("role").eq("id", userData.user.id).maybeSingle();
  if (!profile || !REVIEWER_ROLES.includes(profile.role)) {
    return { error: NextResponse.json({ error: "Only verification staff or a system admin can use Check-in Emails." }, { status: 403 }) };
  }
  return { user: userData.user };
}

async function loadStateSchools(admin, state) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await admin
      .from("schools")
      .select(SCHOOL_COLS)
      .eq("state", state)
      .order("id", { ascending: true })
      .range(from, from + 999);
    if (error) throw error;
    out.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  return out;
}

// Sort every school in the state into "will send" or a skip reason.
async function plan(admin, state, includeNeedsReview) {
  const schools = await loadStateSchools(admin, state);
  const picks = schools.map((s) => ({ s, ...pickRecipient(s) }));
  const addrs = [...new Set(picks.map((p) => normEmail(p.to)).filter(Boolean))];
  const schoolIds = schools.map((s) => s.id);

  const bounced = new Set();
  for (const part of chunk(schoolIds, IN_CHUNK)) {
    const { data, error } = await admin
      .from("email_bounce_events")
      .select("school_id,bounced_email,bounce_type")
      .in("school_id", part);
    if (error) throw error;
    for (const e of data || []) if (e.bounce_type !== "soft") bounced.add(normEmail(e.bounced_email));
  }
  const unsub = new Set();
  for (const part of chunk(addrs, IN_CHUNK)) {
    const { data, error } = await admin.from("email_unsubscribes").select("email").in("email", part);
    if (error) throw error;
    for (const e of data || []) unsub.add(normEmail(e.email));
  }
  // Schools marked "received" (or "declined") in the player-data tracker are never emailed again.
  const gotSheet = new Set();
  for (const part of chunk(schoolIds, IN_CHUNK)) {
    const { data, error } = await admin.from("school_player_data").select("school_id,status").in("school_id", part);
    if (error) break;
    for (const e of data || []) if (e.status === "received" || e.status === "declined") gotSheet.add(e.school_id);
  }
  const since = new Date(Date.now() - RECENT_DAYS * 86400000).toISOString();
  const recent = new Set();
  for (const part of chunk(schoolIds, IN_CHUNK)) {
    const { data, error } = await admin
      .from("checkin_sends")
      .select("school_id")
      .in("school_id", part)
      .eq("status", "sent")
      .gte("created_at", since);
    if (error) throw error;
    for (const e of data || []) recent.add(e.school_id);
  }

  const seen = new Set();
  const rows = [];
  for (const p of picks) {
    const addr = normEmail(p.to);
    let skip = null;
    if (p.s.is_closed) skip = "closed";
    else if (gotSheet.has(p.s.id)) skip = "sheet_received";
    else if (!addr) skip = p.reason || "no_email";
    else if (unsub.has(addr)) skip = "unsubscribed";
    else if (bounced.has(addr)) skip = "bounced";
    else if (recent.has(p.s.id)) skip = "already_sent";
    else if (p.s.needs_review && !includeNeedsReview) skip = "needs_review";
    else if (seen.has(addr)) skip = "duplicate";
    if (!skip) seen.add(addr);
    rows.push({ school: p.s, to: p.to, field: p.field, skip });
  }
  return rows;
}

function summarize(rows) {
  const counts = {};
  let send = 0;
  for (const r of rows) {
    if (r.skip) counts[r.skip] = (counts[r.skip] || 0) + 1;
    else send++;
  }
  return {
    total: rows.length,
    will_send: send,
    skipped: rows.length - send,
    skip_counts: Object.entries(counts).map(([key, n]) => ({ key, label: SKIP_LABEL[key] || key, n })),
  };
}

function readCampaignFields(body) {
  const f = {
    name: String(body.name || "").trim().slice(0, 120),
    subject: String(body.subject || "").trim().slice(0, 200),
    intro: String(body.intro || "").trim().slice(0, 1200),
    from_email: String(body.from_email || "").trim().slice(0, 200),
    reply_to: String(body.reply_to || "").trim().slice(0, 200),
    footer_address: String(body.footer_address || "").trim().slice(0, 300),
    base_url: trimBase(body.base_url).slice(0, 200),
  };
  return f;
}

function fromAddressOk(from) {
  // Accepts "Name <a@b.com>" or "a@b.com".
  const m = String(from).match(/<([^>]+)>/);
  return validEmail(m ? m[1] : from);
}

export async function POST(req) {
  try {
    const auth = await authorize(req);
    if (auth.error) return auth.error;
    const admin = getSupabaseAdminClient();
    const body = await req.json().catch(() => ({}));
    const action = body.action;

    // ------------------------------------------------------------------ preview
    if (action === "preview") {
      const state = String(body.state || "").trim().toUpperCase();
      if (!/^[A-Z]{2}$/.test(state)) return NextResponse.json({ error: "Pick a state." }, { status: 400 });
      const rows = await plan(admin, state, Boolean(body.include_needs_review));
      const sample = rows
        .filter((r) => !r.skip)
        .slice(0, 5)
        .map((r) => ({ school: r.school.name, city: r.school.city, to: r.to, field: r.field }));
      return NextResponse.json({ state, ...summarize(rows), sample });
    }

    // ------------------------------------------------------------------ create
    if (action === "create") {
      const state = String(body.state || "").trim().toUpperCase();
      if (!/^[A-Z]{2}$/.test(state)) return NextResponse.json({ error: "Pick a state." }, { status: 400 });
      const f = readCampaignFields(body);
      if (!f.name) f.name = `${state} check-in ${new Date().toISOString().slice(0, 10)}`;
      if (!f.from_email || !fromAddressOk(f.from_email)) return NextResponse.json({ error: "Enter a sender address, like Larry DeVooght <larry@updates.collegiatesportsdata.com>." }, { status: 400 });
      if (f.reply_to && !validEmail(f.reply_to)) return NextResponse.json({ error: "The reply-to address doesn't look valid." }, { status: 400 });
      if (!f.footer_address) return NextResponse.json({ error: "Enter the mailing address for the email footer. Bulk email is required to show one." }, { status: 400 });
      if (!/^https:\/\//i.test(f.base_url)) return NextResponse.json({ error: "Enter the site address the links should point to, starting with https://" }, { status: 400 });

      const rows = await plan(admin, state, Boolean(body.include_needs_review));
      const { data: camp, error: cErr } = await admin
        .from("checkin_campaigns")
        .insert({ ...f, state_filter: state, test_mode: true, status: "draft", created_by: auth.user.id })
        .select("*")
        .single();
      if (cErr) throw cErr;

      const records = rows.map((r) => ({
        campaign_id: camp.id,
        school_id: r.school.id,
        token: makeToken(),
        to_email: r.to || "",
        to_field: r.field,
        snapshot: snapshotOf(r.school),
        status: r.skip ? "skipped" : "queued",
        skip_reason: r.skip || null,
      }));
      for (const part of chunk(records, 200)) {
        const { error } = await admin.from("checkin_sends").insert(part);
        if (error) throw error;
      }
      return NextResponse.json({ campaign: camp, ...summarize(rows) });
    }

    // ------------------------------------------------------------------ list
    if (action === "list") {
      const { data: camps, error } = await admin
        .from("checkin_campaigns")
        .select("*")
        .order("id", { ascending: false })
        .limit(20);
      if (error) throw error;
      const out = [];
      for (const c of camps || []) {
        const counts = {};
        for (const st of ["queued", "sending", "sent", "skipped", "failed", "bounced"]) {
          const { count, error: e2 } = await admin
            .from("checkin_sends")
            .select("id", { count: "exact", head: true })
            .eq("campaign_id", c.id)
            .eq("status", st);
          if (e2) throw e2;
          counts[st] = count || 0;
        }
        const { count: answered } = await admin
          .from("checkin_sends")
          .select("id", { count: "exact", head: true })
          .eq("campaign_id", c.id)
          .not("responded_at", "is", null);
        out.push({ ...c, counts, answered: answered || 0 });
      }
      const { count: pending } = await admin
        .from("checkin_responses")
        .select("id", { count: "exact", head: true })
        .eq("status", "pending");
      return NextResponse.json({ campaigns: out, pending_responses: pending || 0 });
    }

    // ------------------------------------------------------------------ campaign actions
    const campaignId = Number(body.campaign_id);
    if (!campaignId) return NextResponse.json({ error: "Missing campaign." }, { status: 400 });
    const { data: campaign, error: cErr } = await admin.from("checkin_campaigns").select("*").eq("id", campaignId).maybeSingle();
    if (cErr) throw cErr;
    if (!campaign) return NextResponse.json({ error: "Campaign not found." }, { status: 404 });

    if (action === "set_status") {
      const status = String(body.status || "");
      if (!["draft", "sending", "paused", "done"].includes(status)) return NextResponse.json({ error: "Unknown status." }, { status: 400 });
      const { error } = await admin.from("checkin_campaigns").update({ status }).eq("id", campaignId);
      if (error) throw error;
      return NextResponse.json({ ok: true });
    }

    if (action === "requeue_corrected") {
      const { data: bounced, error: bErr } = await admin
        .from("checkin_sends")
        .select("id,school_id,to_email,to_field,status")
        .eq("campaign_id", campaignId)
        .in("status", ["bounced", "failed"])
        .order("id", { ascending: true });
      if (bErr) throw bErr;
      const ids = [...new Set((bounced || []).map((b) => b.school_id))];
      const schools = new Map();
      for (const part of chunk(ids, IN_CHUNK)) {
        const { data, error } = await admin.from("schools").select(SCHOOL_COLS).in("id", part);
        if (error) throw error;
        for (const s of data || []) schools.set(s.id, s);
      }
      const bouncedAddrs = new Set();
      for (const part of chunk(ids, IN_CHUNK)) {
        const { data, error } = await admin.from("email_bounce_events").select("bounced_email,bounce_type").in("school_id", part);
        if (error) throw error;
        for (const e of data || []) if (e.bounce_type !== "soft") bouncedAddrs.add(normEmail(e.bounced_email));
      }

      const corrected = [];
      const waiting = [];
      const skipped = [];
      const seen = new Set();
      for (const b of bounced || []) {
        const sc = schools.get(b.school_id);
        if (!sc) continue;
        const now = normEmail(b.to_field === "ad_email" ? sc.ad_email : sc.hc_email);
        const label = { send_id: b.id, school_id: sc.id, school: sc.name, city: sc.city, old_email: b.to_email, new_email: now };
        if (sc.is_closed) { skipped.push({ ...label, why: "School is closed" }); continue; }
        if (!now || !validEmail(now)) { waiting.push({ ...label, why: "No valid email on file now" }); continue; }
        if (now === normEmail(b.to_email)) { waiting.push({ ...label, why: "Email not changed yet" }); continue; }
        if (bouncedAddrs.has(now)) { skipped.push({ ...label, why: "That address bounced before" }); continue; }
        const { data: un } = await admin.from("email_unsubscribes").select("email").eq("email", now).maybeSingle();
        if (un) { skipped.push({ ...label, why: "Asked not to be emailed" }); continue; }
        if (seen.has(`${sc.id}|${now}`)) continue;
        seen.add(`${sc.id}|${now}`);
        corrected.push({ ...label, field: b.to_field, school_row: sc });
      }

      const out = (list) => list.map(({ school_row, ...rest }) => rest);
      if (body.dry_run !== false || corrected.length === 0) {
        return NextResponse.json({ dry_run: true, ready: out(corrected), waiting: out(waiting), skipped: out(skipped) });
      }

      // A small follow-up campaign with the same settings, reused while it still has work in it.
      const childName = `${campaign.name} -- corrections`;
      let { data: child } = await admin
        .from("checkin_campaigns")
        .select("*")
        .eq("name", childName)
        .neq("status", "done")
        .order("id", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (!child) {
        const { data: made, error: mErr } = await admin
          .from("checkin_campaigns")
          .insert({
            name: childName,
            state_filter: campaign.state_filter,
            subject: campaign.subject,
            intro: campaign.intro,
            from_email: campaign.from_email,
            reply_to: campaign.reply_to,
            footer_address: campaign.footer_address,
            base_url: campaign.base_url,
            test_mode: campaign.test_mode,
            status: "draft",
            created_by: auth.user.id,
          })
          .select("*")
          .single();
        if (mErr) throw mErr;
        child = made;
      }
      const { data: existing } = await admin
        .from("checkin_sends")
        .select("school_id,to_email")
        .eq("campaign_id", child.id)
        .neq("status", "skipped");
      const have = new Set((existing || []).map((e) => `${e.school_id}|${normEmail(e.to_email)}`));
      const rows = corrected
        .filter((c) => !have.has(`${c.school_id}|${c.new_email}`))
        .map((c) => ({
          campaign_id: child.id,
          school_id: c.school_id,
          token: makeToken(),
          to_email: c.new_email,
          to_field: c.field,
          snapshot: snapshotOf(c.school_row),
          status: "queued",
        }));
      if (rows.length) {
        const { error } = await admin.from("checkin_sends").insert(rows);
        if (error) throw error;
      }
      return NextResponse.json({ dry_run: false, queued: rows.length, campaign_id: child.id, campaign_name: child.name, test_mode: child.test_mode, ready: out(corrected), waiting: out(waiting), skipped: out(skipped) });
    }

    // ------------------------------------------------------------------ reminders
    // One short follow-up for the schools that were sent this campaign at least `days` days ago and have not answered.
    // dry_run (default) only counts. Otherwise they are queued in a "-- reminder" campaign with the same sender settings.
    // Left out: anyone who answered (any campaign), schools marked "player data received/declined" in the tracker,
    // closed schools, addresses that bounced since, unsubscribed addresses, and addresses that changed since the send.
    if (action === "requeue_reminder") {
      if (/-- reminder$/.test(campaign.name) || /corrections$/.test(campaign.name)) return NextResponse.json({ error: "Pick the original campaign, not a reminder or corrections campaign." }, { status: 400 });
      const days = Math.min(Math.max(Math.round(Number(body.days)) || 4, 2), 30);
      const cutoff = new Date(Date.now() - days * 86400000).toISOString();
      const { data: sentRows, error: sErr } = await admin
        .from("checkin_sends")
        .select("id,school_id,to_email,to_field,sent_at,responded_at")
        .eq("campaign_id", campaignId)
        .eq("status", "sent")
        .is("responded_at", null)
        .lte("sent_at", cutoff)
        .order("id", { ascending: true })
        .limit(5000);
      if (sErr) throw sErr;
      const ids = [...new Set((sentRows || []).map((r) => r.school_id))];
      const { count: answeredHere } = await admin.from("checkin_sends").select("id", { count: "exact", head: true }).eq("campaign_id", campaignId).eq("status", "sent").not("responded_at", "is", null);

      // Schools that answered through any campaign, or are marked in the player-data tracker.
      const answered = new Set();
      for (const part of chunk(ids, IN_CHUNK)) {
        const { data, error } = await admin.from("checkin_sends").select("school_id").in("school_id", part).not("responded_at", "is", null);
        if (error) throw error;
        (data || []).forEach((r) => answered.add(r.school_id));
        const { data: pd, error: pdErr } = await admin.from("school_player_data").select("school_id").in("school_id", part);
        if (!pdErr) (pd || []).forEach((r) => answered.add(r.school_id)); // table may not exist yet; then nothing is excluded
      }
      const schools = new Map();
      const bouncedAddrs = new Set();
      for (const part of chunk(ids, IN_CHUNK)) {
        const { data, error } = await admin.from("schools").select(SCHOOL_COLS).in("id", part);
        if (error) throw error;
        for (const s of data || []) schools.set(s.id, s);
        const { data: be, error: bErr } = await admin.from("email_bounce_events").select("bounced_email,bounce_type").in("school_id", part);
        if (bErr) throw bErr;
        for (const e of be || []) if (e.bounce_type !== "soft") bouncedAddrs.add(normEmail(e.bounced_email));
      }
      const addrList = [...new Set((sentRows || []).map((r) => normEmail(r.to_email)))];
      const unsub = new Set();
      for (const part of chunk(addrList, IN_CHUNK)) {
        const { data, error } = await admin.from("email_unsubscribes").select("email").in("email", part);
        if (error) throw error;
        (data || []).forEach((u) => unsub.add(normEmail(u.email)));
      }

      const counts = { answered: answeredHere || 0, closed: 0, bounced_or_unsub: 0, address_changed: 0 };
      const ready = [];
      const seen = new Set();
      for (const r of sentRows || []) {
        const sc = schools.get(r.school_id);
        if (!sc) continue;
        if (answered.has(r.school_id)) { counts.answered++; continue; }
        if (sc.is_closed) { counts.closed++; continue; }
        const addr = normEmail(r.to_email);
        if (bouncedAddrs.has(addr) || unsub.has(addr)) { counts.bounced_or_unsub++; continue; }
        const nowAddr = normEmail(r.to_field === "ad_email" ? sc.ad_email : sc.hc_email);
        if (nowAddr !== addr) { counts.address_changed++; continue; }
        if (seen.has(`${sc.id}|${addr}`)) continue;
        seen.add(`${sc.id}|${addr}`);
        ready.push({ school_id: sc.id, school: sc.name, state: sc.state, to: r.to_email, field: r.to_field, school_row: sc });
      }
      const sample = ready.slice(0, 5).map((x) => ({ school: x.school, state: x.state, to: x.to }));
      if (body.dry_run !== false || ready.length === 0) {
        return NextResponse.json({ dry_run: true, days, ready: ready.length, ...counts, sample });
      }

      const childName = `${campaign.name} -- reminder`;
      let { data: child } = await admin.from("checkin_campaigns").select("*").eq("name", childName).neq("status", "done").order("id", { ascending: false }).limit(1).maybeSingle();
      if (!child) {
        const subject = String(body.subject || "").trim().slice(0, 200) || "Following up: your 2027 class ({state})";
        const intro = String(body.intro || "").trim().slice(0, 1200) || "Following up on my note from last week. If you have a prospect sheet for 2027 (or 2028 and 2029), reply with it attached and I will make sure it gets to the college coaches. Even a quick list of names and cell numbers helps.";
        const { data: made, error: mErr } = await admin
          .from("checkin_campaigns")
          .insert({
            name: childName,
            state_filter: campaign.state_filter,
            subject,
            intro,
            from_email: campaign.from_email,
            reply_to: campaign.reply_to,
            footer_address: campaign.footer_address,
            base_url: campaign.base_url,
            test_mode: campaign.test_mode,
            status: "draft",
            created_by: auth.user.id,
          })
          .select("*")
          .single();
        if (mErr) throw mErr;
        child = made;
      }
      const { data: existing } = await admin.from("checkin_sends").select("school_id,to_email").eq("campaign_id", child.id).neq("status", "skipped");
      const have = new Set((existing || []).map((e) => `${e.school_id}|${normEmail(e.to_email)}`));
      const rows = ready
        .filter((x) => !have.has(`${x.school_id}|${normEmail(x.to)}`))
        .map((x) => ({
          campaign_id: child.id,
          school_id: x.school_id,
          token: makeToken(),
          to_email: x.to,
          to_field: x.field,
          snapshot: snapshotOf(x.school_row),
          status: "queued",
        }));
      for (const part of chunk(rows, 200)) {
        const { error } = await admin.from("checkin_sends").insert(part);
        if (error) throw error;
      }
      return NextResponse.json({ dry_run: false, days, queued: rows.length, campaign_id: child.id, campaign_name: child.name, test_mode: child.test_mode, ...counts });
    }

    if (action === "set_test_mode") {
      const on = body.test_mode !== false;
      if (!on && body.confirm !== true) return NextResponse.json({ error: "Turning off test mode needs confirmation." }, { status: 400 });
      const { error } = await admin.from("checkin_campaigns").update({ test_mode: on }).eq("id", campaignId);
      if (error) throw error;
      return NextResponse.json({ ok: true, test_mode: on });
    }

    if (action === "test" || action === "send") {
      const apiKey = process.env.RESEND_API_KEY;
      if (!apiKey) return NextResponse.json({ error: "RESEND_API_KEY is not set in Vercel." }, { status: 500 });
      if (!campaign.from_email || !campaign.base_url) return NextResponse.json({ error: "This campaign is missing its sender or site address." }, { status: 400 });
      const myEmail = auth.user.email;
      if (!myEmail) return NextResponse.json({ error: "Your login has no email address to send the test to." }, { status: 400 });

      const realRun = action === "send" && !campaign.test_mode;
      const limit = realRun ? Math.min(Math.max(Number(body.limit) || DEFAULT_BATCH, 1), MAX_BATCH) : action === "test" ? 1 : 3;

      const { data: queued, error: qErr } = await admin
        .from("checkin_sends")
        .select("*")
        .eq("campaign_id", campaignId)
        .eq("status", "queued")
        .order("id", { ascending: true })
        .limit(limit);
      if (qErr) throw qErr;
      if (!queued || queued.length === 0) {
        if (realRun) await admin.from("checkin_campaigns").update({ status: "done" }).eq("id", campaignId);
        return NextResponse.json({ sent: 0, failed: 0, remaining: 0, note: "Nothing left in the queue." });
      }

      let rows = queued;
      const skippedNow = [];
      if (realRun) {
        // Last look before sending: someone may have unsubscribed or bounced since the campaign was built.
        const addrs = [...new Set(rows.map((r) => normEmail(r.to_email)))];
        const { data: un } = await admin.from("email_unsubscribes").select("email").in("email", addrs);
        const unsub = new Set((un || []).map((u) => normEmail(u.email)));
        const { data: bo } = await admin.from("email_bounce_events").select("bounced_email,bounce_type,manually_confirmed_at").in("school_id", rows.map((r) => r.school_id));
        // An address you re-checked and confirmed on the Bounce Desk is not treated as bounced.
        const bounced = new Set((bo || []).filter((b) => b.bounce_type !== "soft" && !b.manually_confirmed_at).map((b) => normEmail(b.bounced_email)));
        // A coach who already sent player data (or declined) is not emailed again.
        const { data: pd } = await admin.from("school_player_data").select("school_id,status").in("school_id", rows.map((r) => r.school_id));
        const gotSheet = new Set((pd || []).filter((p) => p.status === "received" || p.status === "declined").map((p) => p.school_id));
        rows = rows.filter((r) => {
          const a = normEmail(r.to_email);
          const why = gotSheet.has(r.school_id) ? "sheet_received" : unsub.has(a) ? "unsubscribed" : bounced.has(a) ? "bounced" : null;
          if (why) skippedNow.push({ id: r.id, why });
          return !why;
        });
        for (const sk of skippedNow) await admin.from("checkin_sends").update({ status: "skipped", skip_reason: sk.why }).eq("id", sk.id);
        // Last look at the school's record: if the address changed since this was queued the email is held (the new
        // address has not been checked); if only a name or phone changed the saved details are refreshed.
        if (rows.length) {
          const schoolById = new Map();
          for (const part of chunk(Array.from(new Set(rows.map((r) => r.school_id))), IN_CHUNK)) {
            const { data: sc, error: scErr } = await admin.from("schools").select(GUARD_COLS).in("id", part);
            if (scErr) throw scErr;
            (sc || []).forEach((s) => schoolById.set(s.id, s));
          }
          const keep = [];
          for (const r of rows) {
            const g = guardSend(r, schoolById.get(r.school_id));
            if (g.action === "hold") {
              skippedNow.push({ id: r.id, why: g.reason });
              await admin.from("checkin_sends").update({ status: "skipped", skip_reason: g.reason }).eq("id", r.id).eq("status", "queued");
              continue;
            }
            if (g.action === "refresh") {
              r.snapshot = g.snapshot;
              await admin.from("checkin_sends").update({ snapshot: g.snapshot }).eq("id", r.id);
            }
            keep.push(r);
          }
          rows = keep;
        }
        // Claim the rows so a double click can't send them twice.
        if (rows.length) {
          const { data: claimed, error: clErr } = await admin
            .from("checkin_sends")
            .update({ status: "sending" })
            .in("id", rows.map((r) => r.id))
            .eq("status", "queued")
            .select("id");
          if (clErr) throw clErr;
          const ok = new Set((claimed || []).map((c) => c.id));
          rows = rows.filter((r) => ok.has(r.id));
        }
        await admin.from("checkin_campaigns").update({ status: "sending" }).eq("id", campaignId);
      }

      const started = Date.now();
      let sent = 0;
      let failed = 0;
      let stopped = null;
      const errors = [];
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        if (Date.now() - started > TIME_BUDGET_MS) {
          if (realRun) await admin.from("checkin_sends").update({ status: "queued" }).in("id", rows.slice(i).map((x) => x.id));
          break;
        }
        const msg = buildEmail({
          campaign,
          snapshot: r.snapshot || {},
          token: r.token,
          toField: r.to_field,
          testPrefix: realRun ? "" : "[TEST] ",
        });
        const res = await sendViaResend({
          apiKey,
          from: campaign.from_email,
          to: realRun ? r.to_email : myEmail,
          replyTo: campaign.reply_to || undefined,
          subject: msg.subject,
          html: msg.html,
          text: msg.text,
          headers: msg.headers,
        });
        if (res.ok) {
          sent++;
          if (realRun) {
            await admin.from("checkin_sends").update({ status: "sent", resend_message_id: res.id, sent_at: new Date().toISOString(), error: null }).eq("id", r.id);
          }
        } else {
          failed++;
          if (errors.length < 5) errors.push(res.error);
          if (realRun) await admin.from("checkin_sends").update({ status: res.hard ? "queued" : "failed", error: res.error }).eq("id", r.id);
          if (res.hard) {
            stopped = res.error;
            if (realRun) await admin.from("checkin_sends").update({ status: "queued" }).in("id", rows.slice(i + 1).map((x) => x.id));
            break;
          }
        }
        if (i < rows.length - 1) await sleep(SEND_GAP_MS);
      }

      const { count: remaining } = await admin
        .from("checkin_sends")
        .select("id", { count: "exact", head: true })
        .eq("campaign_id", campaignId)
        .eq("status", "queued");
      if (realRun && !remaining) await admin.from("checkin_campaigns").update({ status: "done" }).eq("id", campaignId);
      return NextResponse.json({
        mode: realRun ? "real" : "test",
        sent,
        failed,
        skipped: skippedNow.length,
        remaining: remaining || 0,
        stopped,
        errors,
        sent_to: realRun ? undefined : myEmail,
      });
    }

    return NextResponse.json({ error: "Unknown action." }, { status: 400 });
  } catch (e) {
    return NextResponse.json({ error: e.message || "Something went wrong." }, { status: 500 });
  }
}
