// app/api/cron/send-scheduled-checkins/route.js
//
// Releases queued Check-in emails at the times set on /admin/checkin/schedule.
//
// Runs eight times a day, 11:00 to 18:00 UTC (see vercel.json), so every US time zone gets a run inside its early-morning window. Each run:
//   1. reads the schedule from system_settings; does nothing unless "enabled" is on,
//   2. checks the BOUNCE CIRCUIT BREAKER: if too many of the recent sends bounced it slows down (half the day's
//      allowance) or stops completely until you press Resume on the schedule page,
//   3. works out how many emails today's allowance still permits (a fixed daily cap, or the RAMP that grows by
//      itself on every day that sent; real sends since midnight UTC from every campaign count, bounced ones too),
//   4. looks at the queued rows of the campaigns YOU ticked for auto-send (never a test-mode campaign), only for
//      states whose rollout wave has started and whose local day and hour are inside the window,
//   5. sends up to the allowance, earlier waves first, personal mailboxes before school-district ones, using the
//      same last-look checks as the manual Send button (unsubscribed or bounced addresses are skipped) and the
//      same claim step so nothing can go out twice.
//   6. "Ask the AD" emails (to_field "ad_email") run in their OWN lane: their own daily allowance (ad_cap), their own
//      stop (ad_stop_bounces bounces in 72 hours pauses only that lane) and, when switched on, ONE automatic reminder
//      after 4 days with no answer. They never use the coaches' allowance and never trip the coaches' bounce breaker.
// The result of every run is saved in system_settings so the schedule page can show it.
//
// Same CRON_SECRET Bearer-header auth (plus ?secret= for a browser smoke test) as every other cron route.
import { NextResponse } from "next/server";
import { getSupabaseAdminClient } from "@/lib/supabase/admin";
import { normEmail, buildEmail, sendViaResend, makeToken, AD_ASK_CAMPAIGN, AD_REMIND_DAYS, AD_ASK_REPEAT_DAYS } from "@/lib/checkin";
import { dueReminders } from "@/lib/adReminders";
import { guardSend, GUARD_COLS } from "@/lib/sendGuard";
import {
  SCHEDULE_KEY,
  SCHEDULE_LAST_KEY,
  SCHEDULE_STATE_KEY,
  PERSONAL_OR_FILTER,
  normalizeSchedule,
  pickDue,
  capRemaining,
  perRunLimit,
  baseCap,
  breakerLevel,
  slowedCap,
  releasedStates,
  stateWindowOpen,
  startOfUtcDay,
  todayStr,
  isAdLane,
} from "@/lib/checkinSchedule";

export const maxDuration = 60;

const SEND_GAP_MS = 600; // Resend's default limit is 2 requests per second
const TIME_BUDGET_MS = 48000;
const IN_CHUNK = 150;
const BREAKER_WINDOW_HOURS = 72;
const COACH_ONLY = "to_field.is.null,to_field.neq.ad_email"; // PostgREST filter: every send that is not an Ask-the-AD email
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function chunk(arr, n) {
  const out = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}

async function saveSetting(admin, key, value) {
  try {
    await admin.from("system_settings").upsert([{ key, value, updated_at: new Date().toISOString() }], { onConflict: "key" });
  } catch (e) {
    console.error(`send-scheduled-checkins: could not save ${key}`, e);
  }
}
const saveLast = (admin, payload) => saveSetting(admin, SCHEDULE_LAST_KEY, { at: new Date().toISOString(), ...payload });

// Queue the ONE reminder an Ask-the-AD email is due after the wait with no answer (rules in lib/adReminders.js). Returns how many were queued.
async function queueDueReminders(admin, camp, limit, now) {
  const asks = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await admin.from("checkin_sends").select("id,school_id,to_email,status,sent_at,created_at,responded_at,snapshot").eq("campaign_id", camp.id).eq("to_field", "ad_email").order("id", { ascending: true }).range(from, from + 999);
    if (error) throw error;
    asks.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  if (!asks.length) return 0;
  const answered = new Set();
  for (const part of chunk(asks.map((a) => a.id), IN_CHUNK)) {
    const { data, error } = await admin.from("checkin_responses").select("send_id,kind,status").in("send_id", part);
    if (error) throw error;
    (data || []).forEach((r) => {
      if (["update", "nofootball"].includes(r.kind) && r.status !== "dismissed") answered.add(r.send_id);
    });
  }
  const schoolById = new Map();
  for (const part of chunk(Array.from(new Set(asks.map((a) => a.school_id))), IN_CHUNK)) {
    const { data, error } = await admin.from("schools").select(GUARD_COLS).in("id", part);
    if (error) throw error;
    (data || []).forEach((s) => schoolById.set(s.id, s));
  }
  const unsub = new Set();
  for (const part of chunk(Array.from(new Set(asks.map((a) => normEmail(a.to_email)))), IN_CHUNK)) {
    const { data, error } = await admin.from("email_unsubscribes").select("email").in("email", part);
    if (error) throw error;
    (data || []).forEach((u) => unsub.add(normEmail(u.email)));
  }
  const due = dueReminders({ asks, answeredSendIds: answered, schoolById, unsub, now: now.getTime(), remindDays: AD_REMIND_DAYS, repeatDays: AD_ASK_REPEAT_DAYS, limit });
  if (!due.length) return 0;
  const records = due.map((d) => ({ campaign_id: camp.id, school_id: d.school_id, token: makeToken(), to_email: d.to_email, to_field: "ad_email", snapshot: d.snapshot, status: "queued" }));
  for (const part of chunk(records, 100)) {
    const { error } = await admin.from("checkin_sends").insert(part);
    if (error) throw error;
  }
  return records.length;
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
    const today = todayStr(now);
    const { data: stateRow } = await admin.from("system_settings").select("value").eq("key", SCHEDULE_STATE_KEY).maybeSingle();
    const state = stateRow?.value && typeof stateRow.value === "object" ? stateRow.value : {};
    const rampDays = (Array.isArray(state.ramp_days) ? state.ramp_days : []).filter((d) => typeof d === "string" && d >= (sched.ramp.from || "") && d < today);

    // ---- circuit breaker: how did the recent sends do?
    let level = "ok";
    if (sched.breaker.on) {
      if (state.tripped_at && (!state.cleared_at || state.cleared_at < state.tripped_at)) {
        await saveLast(admin, { sent: 0, failed: 0, skipped: 0, note: `Stopped by the bounce breaker (${state.tripped_rate}% of ${state.tripped_sample} recent emails bounced). Look at the bounces, then press Resume on the schedule page.`, breaker: "stop" });
        return NextResponse.json({ sent: 0, note: "Stopped by the bounce breaker.", breaker: "stop" });
      }
      const sinceMs = Math.max(now.getTime() - BREAKER_WINDOW_HOURS * 3600 * 1000, state.cleared_at ? new Date(state.cleared_at).getTime() : 0);
      const since = new Date(sinceMs).toISOString();
      const { count: sample, error: sErr } = await admin.from("checkin_sends").select("id", { count: "exact", head: true }).in("campaign_id", sched.campaign_ids).or(COACH_ONLY).in("status", ["sent", "bounced"]).gte("sent_at", since);
      if (sErr) throw sErr;
      const { count: bouncedN, error: bErr } = await admin.from("checkin_sends").select("id", { count: "exact", head: true }).in("campaign_id", sched.campaign_ids).or(COACH_ONLY).eq("status", "bounced").gte("sent_at", since);
      if (bErr) throw bErr;
      const lv = breakerLevel({ sample, bounced: bouncedN }, sched.breaker);
      level = lv.level;
      if (lv.level === "stop") {
        await saveSetting(admin, SCHEDULE_STATE_KEY, { ...state, tripped_at: now.toISOString(), tripped_rate: lv.rate, tripped_sample: lv.sample, tripped_bounced: lv.bounced });
        await saveLast(admin, { sent: 0, failed: 0, skipped: 0, note: `STOPPED: ${lv.bounced} of the last ${lv.sample} emails bounced (${lv.rate}%, limit ${sched.breaker.stop_pct}%). Nothing more goes out until you press Resume on the schedule page.`, breaker: "stop" });
        return NextResponse.json({ sent: 0, breaker: "stop", rate: lv.rate });
      }
    }

    // ---- today's allowance
    let cap = baseCap(sched, rampDays.length);
    if (level === "slow") cap = slowedCap(cap);
    const dayStart = startOfUtcDay(now).toISOString();
    const { count: sentToday, error: cErr } = await admin.from("checkin_sends").select("id", { count: "exact", head: true }).or(COACH_ONLY).in("status", ["sent", "bounced"]).gte("sent_at", dayStart);
    if (cErr) throw cErr;
    // The AD lane: its own allowance, and its own stop when too many AD emails bounced lately.
    const { count: adSentToday, error: aErr } = await admin.from("checkin_sends").select("id", { count: "exact", head: true }).eq("to_field", "ad_email").in("status", ["sent", "bounced"]).gte("sent_at", dayStart);
    if (aErr) throw aErr;
    const adSince = new Date(now.getTime() - BREAKER_WINDOW_HOURS * 3600 * 1000).toISOString();
    const { count: adBounced, error: abErr } = await admin.from("checkin_sends").select("id", { count: "exact", head: true }).eq("to_field", "ad_email").eq("status", "bounced").gte("sent_at", adSince);
    if (abErr) throw abErr;
    const adPaused = sched.ad_cap > 0 && (adBounced || 0) >= sched.ad_stop_bounces;
    const adNote = sched.ad_cap > 0 ? ` AD emails: ${adSentToday || 0} of ${sched.ad_cap} today${adPaused ? `, PAUSED (${adBounced} bounced in the last 72 hours)` : ""}.` : "";
    const coachRoom = capRemaining(cap, sentToday);
    const adRoom = adPaused ? 0 : capRemaining(sched.ad_cap, adSentToday);
    if (coachRoom <= 0 && adRoom <= 0) {
      await saveLast(admin, { sent: 0, failed: 0, skipped: 0, note: `Today's allowance of ${cap} is used (${sentToday} sent so far today).${level === "slow" ? " Halved because bounces are above the slow-down level." : ""}${adNote}`, cap, breaker: level });
      return NextResponse.json({ sent: 0, note: "Today's allowance reached." });
    }
    const runLimit = coachRoom > 0 ? Math.min(coachRoom, perRunLimit(cap)) : 0;
    const adRunLimit = adRoom > 0 ? Math.min(adRoom, perRunLimit(sched.ad_cap)) : 0;

    // ---- campaigns that could send right now: ticked, real (not test mode), not paused/done, state released and its window open
    const { data: camps, error: kErr } = await admin.from("checkin_campaigns").select("*").in("id", sched.campaign_ids);
    if (kErr) throw kErr;
    // One automatic reminder for Ask-the-AD emails nobody answered (only when switched on, and only for a real, unpaused AD campaign).
    let remindersQueued = 0;
    const adCamp = (camps || []).find((c) => c.name === AD_ASK_CAMPAIGN && c.test_mode === false && c.status !== "paused" && c.from_email && c.base_url);
    if (sched.ad_auto_remind && adCamp && adRunLimit > 0) {
      remindersQueued = await queueDueReminders(admin, adCamp, adRunLimit, now);
      if (remindersQueued > 0 && adCamp.status === "done") {
        await admin.from("checkin_campaigns").update({ status: "draft" }).eq("id", adCamp.id);
        adCamp.status = "draft";
      }
    }
    const live = (camps || []).filter((c) => c.test_mode === false && c.status !== "paused" && c.status !== "done" && c.from_email && c.base_url);
    if (live.length === 0) {
      await saveLast(admin, { sent: 0, failed: 0, skipped: 0, note: "None of the ticked campaigns can send right now (test mode, paused, or finished)." });
      return NextResponse.json({ sent: 0, note: "No eligible campaign." });
    }
    const campById = new Map(live.map((c) => [c.id, c]));
    const released = sched.waves.length ? releasedStates(sched.waves, today) : null;
    const eligible = live.filter((c) => {
      const st = String(c.state_filter || "").toUpperCase();
      if (!st) return true; // no single state (e.g. a mixed campaign): checked row by row below
      return stateWindowOpen(st, sched, now) && (!released || released.has(st));
    });
    if (eligible.length === 0) {
      await saveLast(admin, { sent: 0, failed: 0, skipped: 0, note: "No ticked campaign is inside its send window and wave right now.", cap, breaker: level });
      return NextResponse.json({ sent: 0, note: "No campaign is open right now." });
    }

    // ---- candidates: a few queued rows per eligible campaign, personal mailboxes first
    const pool = [];
    let waiting = 0;
    for (const c of eligible) {
      const { count: q } = await admin.from("checkin_sends").select("id", { count: "exact", head: true }).eq("campaign_id", c.id).eq("status", "queued");
      waiting += q || 0;
      if (!q) continue;
      const need = Math.min(Math.max(runLimit, adRunLimit), q);
      const { data: personal, error: pErr } = await admin.from("checkin_sends").select("*").eq("campaign_id", c.id).eq("status", "queued").or(PERSONAL_OR_FILTER).order("id", { ascending: true }).limit(need);
      if (pErr) throw pErr;
      let got = personal || [];
      if (got.length < need) {
        const { data: rest, error: rErr } = await admin.from("checkin_sends").select("*").eq("campaign_id", c.id).eq("status", "queued").order("id", { ascending: true }).limit(need);
        if (rErr) throw rErr;
        const have = new Set(got.map((r) => r.id));
        got = got.concat((rest || []).filter((r) => !have.has(r.id))).slice(0, need);
      }
      pool.push(...got.map((r) => ({ ...r, state: String(c.state_filter || "").toUpperCase() })));
    }
    if (pool.length === 0) {
      await saveLast(admin, { sent: 0, failed: 0, skipped: 0, note: "Nothing is queued in the campaigns that are open right now.", cap, breaker: level });
      return NextResponse.json({ sent: 0, note: "Nothing queued." });
    }
    // Campaigns without a single state: look the state up per school.
    const needState = pool.filter((r) => !r.state);
    if (needState.length) {
      const stateById = new Map();
      for (const part of chunk(Array.from(new Set(needState.map((r) => r.school_id))), IN_CHUNK)) {
        const { data, error } = await admin.from("schools").select("id,state").in("id", part);
        if (error) throw error;
        (data || []).forEach((s) => stateById.set(s.id, s.state));
      }
      needState.forEach((r) => {
        r.state = String(stateById.get(r.school_id) || "").toUpperCase();
      });
    }

    // Coaches and AD emails are picked separately, each from its own allowance.
    const due = pickDue(pool.filter((r) => !isAdLane(r)), sched, now, runLimit).concat(pickDue(pool.filter(isAdLane), sched, now, adRunLimit));
    if (due.length === 0) {
      await saveLast(admin, { sent: 0, failed: 0, skipped: 0, note: `No queued school is inside its send window and wave right now (${waiting} waiting).`, waiting, cap, breaker: level });
      return NextResponse.json({ sent: 0, waiting, note: "No school inside its window right now." });
    }

    // Last look: unsubscribed or bounced since the campaign was built.
    let rows = due;
    const skippedNow = [];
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

    // Last look at the school's record: if the address changed since this was queued the email is held (the new address
    // has not been checked); if only a name or phone changed the saved details are refreshed so the greeting is right.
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
    let sentAd = 0;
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
        if (isAdLane(r)) sentAd++;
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

    // The ramp grows on days that sent something.
    if (sent - sentAd > 0 && !(Array.isArray(state.ramp_days) && state.ramp_days.includes(today))) {
      const days = (Array.isArray(state.ramp_days) ? state.ramp_days : []).concat(today).slice(-60);
      await saveSetting(admin, SCHEDULE_STATE_KEY, { ...state, ramp_days: days });
    }

    // Finish campaigns with nothing left queued.
    for (const id of new Set(rows.map((r) => r.campaign_id))) {
      const { count } = await admin.from("checkin_sends").select("id", { count: "exact", head: true }).eq("campaign_id", id).eq("status", "queued");
      if (!count) await admin.from("checkin_campaigns").update({ status: "done" }).eq("id", id);
    }

    const note = stopped ? `Stopped: ${stopped}` : `Sent ${sent}${failed ? `, ${failed} failed` : ""}${skippedNow.length ? `, ${skippedNow.length} skipped (bounced, unsubscribed or changed)` : ""}.${sentAd ? ` ${sentAd} of them to athletic directors.` : ""}${remindersQueued ? ` ${remindersQueued} AD reminder${remindersQueued === 1 ? "" : "s"} queued.` : ""}${level === "slow" ? " Allowance halved: bounces are above the slow-down level." : ""}${adNote}`;
    await saveLast(admin, { sent, failed, skipped: skippedNow.length, by_state: byState, note, waiting: Math.max(waiting - sent, 0), cap, breaker: level });
    return NextResponse.json({ sent, failed, skipped: skippedNow.length, by_state: byState, stopped, breaker: level });
  } catch (err) {
    console.error("send-scheduled-checkins error", err);
    return NextResponse.json({ error: "The scheduled send failed. See the logs." }, { status: 500 });
  }
}
