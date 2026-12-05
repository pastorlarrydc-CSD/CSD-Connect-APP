// lib/checkinSchedule.js
//
// Scheduled sending for Check-in emails. The queue already exists (checkin_sends rows with status
// "queued"); the scheduler only decides WHEN a queued row is allowed to go out:
//   * only on the days you choose (default Tue, Wed, Thu),
//   * only inside a window of the COACH'S local time (default 9:00 to 12:00), so a Texas coach and a
//     Washington coach each get the email in their own morning,
//   * never more than a daily cap in any 24 hours (default 40) so a young sending domain warms up
//     steadily instead of in a burst.
//
// Pure helpers only (no database, no network) so they are easy to test. The settings live in the
// existing system_settings table under SCHEDULE_KEY; the cron route is
// app/api/cron/send-scheduled-checkins/route.js.

export const SCHEDULE_KEY = "checkin_schedule";
export const SCHEDULE_LAST_KEY = "checkin_schedule_last";

export const DEFAULT_SCHEDULE = {
  enabled: false,
  days: [2, 3, 4], // 0 = Sunday ... 6 = Saturday, in the coach's local time
  start_hour: 9, // window opens at this local hour
  end_hour: 12, // ...and closes before this local hour
  daily_cap: 40, // most real emails in any rolling 24 hours (all campaigns, manual sends included)
  campaign_ids: [], // only these campaigns are ever sent by the scheduler
};

export const MAX_DAILY_CAP = 150;
export const RUN_LIMIT = 55; // one cron run sends at most this many (it has to finish inside the 60s limit)

// Each state's main time zone. A few states are split between zones; the larger share wins.
const ET = "America/New_York";
const CT = "America/Chicago";
const MT = "America/Denver";
const PT = "America/Los_Angeles";
export const STATE_TZ = {
  CT: ET, DE: ET, DC: ET, FL: ET, GA: ET, IN: ET, KY: ET, ME: ET, MD: ET, MA: ET, MI: ET, NH: ET, NJ: ET, NY: ET, NC: ET, OH: ET, PA: ET, RI: ET, SC: ET, VT: ET, VA: ET, WV: ET,
  AL: CT, AR: CT, IL: CT, IA: CT, KS: CT, LA: CT, MN: CT, MS: CT, MO: CT, NE: CT, ND: CT, OK: CT, SD: CT, TN: CT, TX: CT, WI: CT,
  CO: MT, ID: MT, MT: MT, NM: MT, UT: MT, WY: MT, AZ: "America/Phoenix",
  CA: PT, NV: PT, OR: PT, WA: PT,
  AK: "America/Anchorage",
  HI: "Pacific/Honolulu",
};
export const tzOf = (state) => STATE_TZ[String(state || "").toUpperCase()] || ET;

const WEEKDAYS = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

// The clock where a state is right now: { hour: 0-23, weekday: 0-6 }.
export function localParts(date, tz) {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "numeric", hourCycle: "h23", weekday: "short" }).formatToParts(date);
  const hour = Number(parts.find((p) => p.type === "hour")?.value);
  const weekday = WEEKDAYS[parts.find((p) => p.type === "weekday")?.value];
  return { hour: hour === 24 ? 0 : hour, weekday };
}

export function normalizeSchedule(raw) {
  const r = raw && typeof raw === "object" ? raw : {};
  const num = (v, lo, hi, d) => {
    const x = Math.round(Number(v));
    return Number.isFinite(x) ? Math.min(Math.max(x, lo), hi) : d;
  };
  const days = Array.from(new Set((Array.isArray(r.days) ? r.days : DEFAULT_SCHEDULE.days).map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))).sort();
  let start = num(r.start_hour, 5, 20, DEFAULT_SCHEDULE.start_hour);
  let end = num(r.end_hour, 6, 21, DEFAULT_SCHEDULE.end_hour);
  if (end <= start) end = Math.min(start + 1, 21);
  return {
    enabled: r.enabled === true,
    days: days.length ? days : DEFAULT_SCHEDULE.days,
    start_hour: start,
    end_hour: end,
    daily_cap: num(r.daily_cap, 1, MAX_DAILY_CAP, DEFAULT_SCHEDULE.daily_cap),
    campaign_ids: Array.from(new Set((Array.isArray(r.campaign_ids) ? r.campaign_ids : []).map(Number).filter((x) => Number.isFinite(x) && x > 0))),
  };
}

// Is it inside the chosen days and hours where this state's coaches are?
export function stateWindowOpen(state, sched, now = new Date()) {
  const { hour, weekday } = localParts(now, tzOf(state));
  return sched.days.includes(weekday) && hour >= sched.start_hour && hour < sched.end_hour;
}

// Given queued rows ({ id, campaign_id, state, ... }), the ones allowed out right now, in queue order,
// at most `limit` of them. Rows with an unknown state use Eastern time.
export function pickDue(rows, sched, now, limit) {
  const open = new Map();
  const isOpen = (st) => {
    const k = String(st || "").toUpperCase();
    if (!open.has(k)) open.set(k, stateWindowOpen(k, sched, now));
    return open.get(k);
  };
  const sorted = (rows || []).filter((r) => isOpen(r.state)).sort((a, b) => a.campaign_id - b.campaign_id || a.id - b.id);
  // Take one school from each open state in turn so a big state can't use up the whole run.
  const lanes = new Map();
  sorted.forEach((r) => {
    const k = String(r.state || "").toUpperCase();
    if (!lanes.has(k)) lanes.set(k, []);
    lanes.get(k).push(r);
  });
  const out = [];
  const max = Math.max(limit, 0);
  while (out.length < max && Array.from(lanes.values()).some((l) => l.length > 0)) {
    for (const lane of lanes.values()) {
      if (lane.length > 0 && out.length < max) out.push(lane.shift());
    }
  }
  return out;
}

// About a third of the daily cap goes out per run, so the East's morning doesn't use the whole day's allowance
// before the West's morning begins.
export const perRunLimit = (sched) => Math.min(RUN_LIMIT, Math.max(Math.ceil(sched.daily_cap / 3), 1));

// How many more emails the daily cap allows right now.
export const capRemaining = (sched, sentLast24h) => Math.max(sched.daily_cap - Number(sentLast24h || 0), 0);

// Plain-English line for the settings page.
export function describeSchedule(s) {
  const names = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const h = (x) => `${((x + 11) % 12) + 1}${x < 12 ? "am" : "pm"}`;
  return `${s.days.map((d) => names[d]).join(", ")} between ${h(s.start_hour)} and ${h(s.end_hour)} in each coach's own time zone, up to ${s.daily_cap} emails per 24 hours.`;
}

// The four daily cron times (UTC). Each lands in the 9 to 10am local hour of one zone whether or not
// daylight saving is in effect; the route then checks every school's own clock, so a run only ever
// sends to states whose window is open at that moment.
export const CRON_UTC_HOURS = [14, 15, 16, 17, 18];
