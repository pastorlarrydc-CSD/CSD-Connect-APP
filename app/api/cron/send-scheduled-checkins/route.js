// app/api/cron/send-scheduled-checkins/route.js
//
// Releases queued Check-in emails at the times set on /admin/checkin/schedule.
//
// Runs five times a day (see vercel.json). Each run:
//   1. reads the schedule from system_settings; does nothing unless "enabled" is on,
//   2. works out how many emails the daily cap still allows (real sends in the last 24 hours, from every
//      campaign, count against it),
//   3. looks at the queued rows of the campaigns YOU ticked for auto-send (never a test-mode campaign),
//   4. keeps only the schools whose own local day and hour are inside the window (a Texas school uses
//      Central time, Washington uses Pacific, and so on),
//   5. sends up to the cap, using the same last-look checks as the manual Send button (unsubscribed or
//      bounced addresses are skipped) and the same claim step so nothing can go out twice.
// The result of every run is saved in system_settings so the schedule page can show it.
//
// Same CRON_SECRET Bearer-header auth (plus ?secret= for a browser smoke test) as every other cron route.
import { NextResponse } from "next/server";
import { getSupabaseAdminClient } from "@/lib/supabase/admin";
import { normEmail, buildEmail, sendViaResend } from "@/lib/checkin";
import { SCHEDULE_KEY, SCHEDULE_LAST_KEY, normalizeSchedule, pickDue, capRemaining, perRunLimit } from "@/lib/checkinSchedule";

export const maxDuration = 60;

const SEND_GAP_MS = 600; // Resend's default limit is 2 requests per second
const TIME_BUDGET_MS = 48000;
const IN_CHUNK = 150;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function chunk(arr, n) {
  const out = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}

async function saveLast(admin, payload) {
  try {
    await admin.from("system_settings").upsert([{ key: SCHEDULE_LAST_KEY, value: { at: new Date().toISOString(), ...payload }, updated_at: new Date().toISOString() }], { onConflict: "key" });
  } catch (e) {
    console.error("send-scheduled-checkins: could not save last run", e);
  }
}

export async function GET(req) {
  const authHeader = req.headers.get("authorization") || "";
  const { searchParams } = new URL(req.url);
  const querySecret = searchParams.get("secret") || "";
  const expected = process.env.CRON_SECRET;
  const authorized = !!expected && (authHeader === `Bearer ${expected}` || querySecret === expected);
  if (!authorized) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) return NextResponse.json({ error: "RESEND_API_KEY is not set." }, { status: 500 });
  const admin = getSupabaseAdminClient();

  try {
    const { data: setting } = await admin.from("system_settings").select("value").eq("key", SCHEDULE_KEY).maybeSingle();
    const sched = normalizeSchedule(setting?.value);
    if (!sched.enabled || sched.campaign_ids.length === 0) {
      return NextResponse.json({ skipped: true, reason: "Scheduled sending is off, or no campaign is ticked for auto-send." });
    }
    const now = new Date();

    // Daily cap: every real send in the last 24 hours counts.
    const since = new Date(now.getTime() - 24 * 3600 * 1000).toISOString();
    const { count: sentLast24h, error: cErr } = await admin.from("checkin_sends").select("id", { count: "exact", head: true }).eq("status", "sent").gte("sent_at", since);
    if (cErr) throw cErr;
    const room = capRemaining(sched, sentLast24h);
    if (room <= 0) {
      await saveLast(admin, { sent: 0, failed: 0, skipped: 0, note: `Daily cap of ${sched.daily_cap} reached (${sentLast24h} sent in the last 24 hours).` });
      return NextResponse.json({ sent: 0, note: "Daily cap reached." });
    }

    // Eligible campaigns: ticked, real (not test mode), not paused/done.
    const { data: camps, error: kErr } = await admin.from("checkin_campaigns").select("*").in("id", sched.campaign_ids);
    if (kErr) throw kErr;
    const live = (camps || []).filter((c) => c.test_mode === false && c.status !== "paused" && c.status !== "done" && c.from_email && c.base_url);
    if (live.length === 0) {
      await saveLast(admin, { sent: 0, failed: 0, skipped: 0, note: "None of the ticked campaigns can send right now (test mode, paused, or finished)." });
      return NextResponse.json({ sent: 0, note: "No eligible campaign." });
    }
    const campById = new Map(live.map((c) => [c.id, c]));

    const { data: queued, error: qErr } = await admin
      .from("checkin_sends")
      .select("*")
      .in("campaign_id", live.map((c) => c.id))
      .eq("status", "queued")
      .order("id", { ascending: true })
      .limit(600);
    if (qErr) throw qErr;
    if (!queued || queued.length === 0) {
      await saveLast(admin, { sent: 0, failed: 0, skipped: 0, note: "Nothing is queued in the ticked campaigns." });
      return NextResponse.json({ sent: 0, note: "Nothing queued." });
    }

    // Which state is each school in?
    const stateById = new Map();
    for (const part of chunk(Array.from(new Set(queued.map((r) => r.school_id))), IN_CHUNK)) {
      const { data, error } = await admin.from("schools").select("id,state").in("id", part);
      if (error) throw error;
      (data || []).forEach((s) => stateById.set(s.id, s.state));
    }
    const withState = queued.map((r) => ({ ...r, state: stateById.get(r.school_id) || "" }));
    const due = pickDue(withState, sched, now, Math.min(room, perRunLimit(sched)));
    if (due.length === 0) {
      await saveLast(admin, { sent: 0, failed: 0, skipped: 0, note: `No queued school is inside its send window right now (${queued.length} waiting).`, waiting: queued.length });
      return NextResponse.json({ sent: 0, waiting: queued.length, note: "No school inside its window right now." });
    }

    // Last look: unsubscribed or bounced since the campaign was built.
    let rows = due;
    const skippedNow = [];
    const addrs = [...new Set(rows.map((r) => normEmail(r.to_email)))];
    const { data: un } = await admin.from("email_unsubscribes").select("email").in("email", addrs);
    const unsub = new Set((un || []).map((u) => normEmail(u.email)));
    const { data: bo } = await admin.from("email_bounce_events").select("bounced_email,bounce_type").in("school_id", rows.map((r) => r.school_id));
    const bounced = new Set((bo || []).filter((b) => b.bounce_type !== "soft").map((b) => normEmail(b.bounced_email)));
    rows = rows.filter((r) => {
      const a = normEmail(r.to_email);
      const why = unsub.has(a) ? "unsubscribed" : bounced.has(a) ? "bounced" : null;
      if (why) skippedNow.push({ id: r.id, why });
      return !why;
    });
    for (const sk of skippedNow) await admin.from("checkin_sends").update({ status: "skipped", skip_reason: sk.why }).eq("id", sk.id);

    // Claim the rows so a second run (or a manual click) can't send them twice.
    if (rows.length) {
      const { data: claimed, error: clErr } = await admin.from("checkin_sends").update({ status: "sending" }).in("id", rows.map((r) => r.id)).eq("status", "queued").select("id");
      if (clErr) throw clErr;
      const ok = new Set((claimed || []).map((c) => c.id));
      rows = rows.filter((r) => ok.has(r.id));
    }
    for (const id of new Set(rows.map((r) => r.campaign_id))) await admin.from("checkin_campaigns").update({ status: "sending" }).eq("id", id);

    const started = Date.now();
    let sent = 0;
    let failed = 0;
    let stopped = null;
    const byState = {};
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (Date.now() - started > TIME_BUDGET_MS) {
        await admin.from("checkin_sends").update({ status: "queued" }).in("id", rows.slice(i).map((x) => x.id));
        break;
      }
      const campaign = campById.get(r.campaign_id);
      const msg = buildEmail({ campaign, snapshot: r.snapshot || {}, token: r.token, toField: r.to_field, testPrefix: "" });
      const res = await sendViaResend({ apiKey, from: campaign.from_email, to: r.to_email, replyTo: campaign.reply_to || undefined, subject: msg.subject, html: msg.html, text: msg.text, headers: msg.headers });
      if (res.ok) {
        sent++;
        byState[r.state] = (byState[r.state] || 0) + 1;
        await admin.from("checkin_sends").update({ status: "sent", resend_message_id: res.id, sent_at: new Date().toISOString(), error: null }).eq("id", r.id);
      } else {
        failed++;
        await admin.from("checkin_sends").update({ status: res.hard ? "queued" : "failed", error: res.error }).eq("id", r.id);
        if (res.hard) {
          stopped = res.error;
          await admin.from("checkin_sends").update({ status: "queued" }).in("id", rows.slice(i + 1).map((x) => x.id));
          break;
        }
      }
      if (i < rows.length - 1) await sleep(SEND_GAP_MS);
    }

    // Finish campaigns with nothing left queued.
    for (const id of new Set(rows.map((r) => r.campaign_id))) {
      const { count } = await admin.from("checkin_sends").select("id", { count: "exact", head: true }).eq("campaign_id", id).eq("status", "queued");
      if (!count) await admin.from("checkin_campaigns").update({ status: "done" }).eq("id", id);
    }

    const note = stopped ? `Stopped: ${stopped}` : `Sent ${sent}${failed ? `, ${failed} failed` : ""}${skippedNow.length ? `, ${skippedNow.length} skipped (bounced or unsubscribed)` : ""}.`;
    await saveLast(admin, { sent, failed, skipped: skippedNow.length, by_state: byState, note, waiting: Math.max(queued.length - sent, 0) });
    return NextResponse.json({ sent, failed, skipped: skippedNow.length, by_state: byState, stopped });
  } catch (err) {
    console.error("send-scheduled-checkins error", err);
    return NextResponse.json({ error: "The scheduled send failed. See the logs." }, { status: 500 });
  }
}
