// app/api/admin/checkin/schedule/route.js
//
// Settings for scheduled Check-in sending (see lib/checkinSchedule.js and
// app/api/cron/send-scheduled-checkins/route.js).
//
// GET  -> { schedule, summary, campaigns: [{ id, name, state_filter, status, test_mode, queued, sent, by_zone, template fields }],
//           sent_today, cap_today, ramp_days, breaker: { level, rate, sample, bounced, tripped, tripped_rate, ... },
//           last_run, open_now: [state...], released: [state...] }
// POST { action: "save", schedule, confirm }  -> saves the settings. Turning scheduled sending ON with at least
//        one campaign ticked needs confirm: true, because from then on emails go out without a click.
// POST { action: "clear_breaker" }            -> "Resume" after the bounce breaker stopped sending; the breaker then
//        only looks at emails sent after this moment.
//
// Reviewer-only (verifier / sysadmin). Settings are rows in the existing system_settings table.
import { NextResponse } from "next/server";
import { getSupabaseRouteClient } from "@/lib/supabase/routeClient";
import { getSupabaseAdminClient } from "@/lib/supabase/admin";
import { REVIEWER_ROLES } from "@/lib/checkin";
import {
  SCHEDULE_KEY,
  SCHEDULE_LAST_KEY,
  SCHEDULE_STATE_KEY,
  DEFAULT_SCHEDULE,
  STATE_TZ,
  normalizeSchedule,
  describeSchedule,
  stateWindowOpen,
  tzOf,
  baseCap,
  breakerLevel,
  releasedStates,
  startOfUtcDay,
  todayStr,
} from "@/lib/checkinSchedule";

const IN_CHUNK = 150;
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
    return { error: NextResponse.json({ error: "Only verification staff or a system admin can change the send schedule." }, { status: 403 }) };
  }
  return { user: userData.user };
}

const ZONE_LABEL = { "America/New_York": "Eastern", "America/Chicago": "Central", "America/Denver": "Mountain", "America/Phoenix": "Arizona", "America/Los_Angeles": "Pacific", "America/Anchorage": "Alaska", "Pacific/Honolulu": "Hawaii" };

async function readState(admin) {
  const { data } = await admin.from("system_settings").select("value").eq("key", SCHEDULE_STATE_KEY).maybeSingle();
  return data?.value && typeof data.value === "object" ? data.value : {};
}
async function writeState(admin, value, userId) {
  const { error } = await admin.from("system_settings").upsert([{ key: SCHEDULE_STATE_KEY, value, updated_at: new Date().toISOString(), updated_by: userId || null }], { onConflict: "key" });
  if (error) throw error;
}

export async function GET(req) {
  try {
    const auth = await authorize(req);
    if (auth.error) return auth.error;
    const admin = getSupabaseAdminClient();

    const { data: setting } = await admin.from("system_settings").select("value").eq("key", SCHEDULE_KEY).maybeSingle();
    const schedule = normalizeSchedule(setting?.value || DEFAULT_SCHEDULE);
    const { data: lastRow } = await admin.from("system_settings").select("value").eq("key", SCHEDULE_LAST_KEY).maybeSingle();
    const state = await readState(admin);

    const { data: camps, error: kErr } = await admin
      .from("checkin_campaigns")
      .select("id,name,state_filter,status,test_mode,created_at,from_email,reply_to,footer_address,base_url,subject,intro")
      .order("id", { ascending: false })
      .limit(60);
    if (kErr) throw kErr;
    const campaigns = [];
    for (const c of camps || []) {
      const { count: queued } = await admin.from("checkin_sends").select("id", { count: "exact", head: true }).eq("campaign_id", c.id).eq("status", "queued");
      const { count: sent } = await admin.from("checkin_sends").select("id", { count: "exact", head: true }).eq("campaign_id", c.id).in("status", ["sent", "bounced"]);
      const byZone = {};
      if (c.state_filter) {
        if (queued) byZone[ZONE_LABEL[tzOf(c.state_filter)] || "Eastern"] = queued;
      } else if (queued) {
        const { data: q } = await admin.from("checkin_sends").select("school_id").eq("campaign_id", c.id).eq("status", "queued").limit(1000);
        const stateById = new Map();
        for (const part of chunk(Array.from(new Set((q || []).map((r) => r.school_id))), IN_CHUNK)) {
          const { data: sc } = await admin.from("schools").select("id,state").in("id", part);
          (sc || []).forEach((s) => stateById.set(s.id, s.state));
        }
        (q || []).forEach((r) => {
          const z = ZONE_LABEL[tzOf(stateById.get(r.school_id))] || "Eastern";
          byZone[z] = (byZone[z] || 0) + 1;
        });
      }
      campaigns.push({
        id: c.id,
        name: c.name,
        state_filter: c.state_filter,
        status: c.status,
        test_mode: c.test_mode,
        queued: queued || 0,
        sent: sent || 0,
        by_zone: byZone,
        from_email: c.from_email,
        reply_to: c.reply_to,
        footer_address: c.footer_address,
        base_url: c.base_url,
        subject: c.subject,
        intro: c.intro,
      });
    }

    const now = new Date();
    const today = todayStr(now);
    const COACH_ONLY = "to_field.is.null,to_field.neq.ad_email"; // everything except Ask-the-AD emails (those have their own lane)
    const dayStart = startOfUtcDay(now).toISOString();
    const { count: sentToday } = await admin.from("checkin_sends").select("id", { count: "exact", head: true }).or(COACH_ONLY).in("status", ["sent", "bounced"]).gte("sent_at", dayStart);
    const { count: adSentToday } = await admin.from("checkin_sends").select("id", { count: "exact", head: true }).eq("to_field", "ad_email").in("status", ["sent", "bounced"]).gte("sent_at", dayStart);
    const { count: adBounced72 } = await admin.from("checkin_sends").select("id", { count: "exact", head: true }).eq("to_field", "ad_email").eq("status", "bounced").gte("sent_at", new Date(now.getTime() - 72 * 3600 * 1000).toISOString());
    const adLane = { sent_today: adSentToday || 0, cap: schedule.ad_cap, bounced_72h: adBounced72 || 0, paused: schedule.ad_cap > 0 && (adBounced72 || 0) >= schedule.ad_stop_bounces };
    const rampDays = (Array.isArray(state.ramp_days) ? state.ramp_days : []).filter((d) => d >= (schedule.ramp.from || "") && d < today).length;
    const capToday = baseCap(schedule, rampDays);

    // Bounce breaker: what do the last 72 hours look like (since the last Resume)?
    const sinceMs = Math.max(now.getTime() - 72 * 3600 * 1000, state.cleared_at ? new Date(state.cleared_at).getTime() : 0);
    const since = new Date(sinceMs).toISOString();
    const ids = schedule.campaign_ids.length ? schedule.campaign_ids : [0];
    const { count: sample } = await admin.from("checkin_sends").select("id", { count: "exact", head: true }).in("campaign_id", ids).or(COACH_ONLY).in("status", ["sent", "bounced"]).gte("sent_at", since);
    const { count: bouncedN } = await admin.from("checkin_sends").select("id", { count: "exact", head: true }).in("campaign_id", ids).or(COACH_ONLY).eq("status", "bounced").gte("sent_at", since);
    const lv = breakerLevel({ sample: sample || 0, bounced: bouncedN || 0 }, schedule.breaker);
    const tripped = Boolean(state.tripped_at && (!state.cleared_at || state.cleared_at < state.tripped_at));
    const breaker = { ...lv, tripped, tripped_at: state.tripped_at || null, tripped_rate: state.tripped_rate ?? null, tripped_sample: state.tripped_sample ?? null, tripped_bounced: state.tripped_bounced ?? null };

    const openNow = Object.keys(STATE_TZ).filter((st) => stateWindowOpen(st, schedule, now));
    const released = schedule.waves.length ? Array.from(releasedStates(schedule.waves, today).keys()) : [];

    return NextResponse.json({ schedule, summary: describeSchedule(schedule), campaigns, sent_today: sentToday || 0, ad_lane: adLane, cap_today: capToday, ramp_days: rampDays, breaker, last_run: lastRow?.value || null, open_now: openNow, released, today });
  } catch (err) {
    console.error("checkin schedule GET error", err);
    return NextResponse.json({ error: "Could not load the schedule." }, { status: 500 });
  }
}

export async function POST(req) {
  try {
    const auth = await authorize(req);
    if (auth.error) return auth.error;
    const admin = getSupabaseAdminClient();
    const body = await req.json().catch(() => ({}));

    if (body.action === "clear_breaker") {
      const state = await readState(admin);
      await writeState(admin, { ...state, cleared_at: new Date().toISOString() }, auth.user.id);
      return NextResponse.json({ ok: true });
    }
    if (body.action !== "save") return NextResponse.json({ error: "Unknown action." }, { status: 400 });

    const schedule = normalizeSchedule(body.schedule);
    if (schedule.enabled && schedule.campaign_ids.length === 0) {
      return NextResponse.json({ error: "Tick at least one campaign for auto-send before turning the schedule on." }, { status: 400 });
    }
    if (schedule.enabled) {
      const { data: camps } = await admin.from("checkin_campaigns").select("id,name,test_mode").in("id", schedule.campaign_ids);
      const testOnes = (camps || []).filter((c) => c.test_mode !== false);
      if (testOnes.length > 0) {
        return NextResponse.json({ error: `${testOnes.map((c) => c.name).join(", ")} is still in test mode. Turn real sending on for it on the Check-in page first; the scheduler never sends test-mode campaigns.` }, { status: 400 });
      }
      if (body.confirm !== true) {
        return NextResponse.json({ error: "Confirm that you want emails to go out automatically.", needs_confirm: true }, { status: 400 });
      }
    }

    // The ramp counts from the day it was switched on; switching it off forgets the start so it begins fresh next time.
    const { data: prevRow } = await admin.from("system_settings").select("value").eq("key", SCHEDULE_KEY).maybeSingle();
    const prev = normalizeSchedule(prevRow?.value);
    if (schedule.ramp.on) {
      if (!prev.ramp.on || !schedule.ramp.from) schedule.ramp.from = prev.ramp.on && prev.ramp.from ? prev.ramp.from : todayStr();
    } else {
      schedule.ramp.from = "";
    }
    if (!prev.ramp.on && schedule.ramp.on) {
      const state = await readState(admin);
      await writeState(admin, { ...state, ramp_days: [] }, auth.user.id);
    }

    const { error } = await admin.from("system_settings").upsert([{ key: SCHEDULE_KEY, value: schedule, updated_at: new Date().toISOString(), updated_by: auth.user.id }], { onConflict: "key" });
    if (error) throw error;
    return NextResponse.json({ ok: true, schedule, summary: describeSchedule(schedule) });
  } catch (err) {
    console.error("checkin schedule POST error", err);
    return NextResponse.json({ error: "Could not save the schedule." }, { status: 500 });
  }
}
