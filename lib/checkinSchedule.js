// lib/checkinSchedule.js
//
// Scheduled sending for Check-in emails. The queue already exists (checkin_sends rows with status
// "queued"); the scheduler only decides WHEN a queued row is allowed to go out:
//   * only on the days you choose,
//   * only inside a window of the COACH'S local time (default 9:00 to 12:00), so a Texas coach and a
//     Washington coach each get the email in their own morning,
//   * never more than a daily cap, which can RAMP UP by itself day by day so a young sending domain warms
//     up steadily instead of in a burst,
//   * only to states whose ROLLOUT WAVE has started (for example Ohio and Indiana on Dec 7, Florida and
//     Georgia on Dec 14), earlier waves first,
//   * safest addresses first inside each state (personal mailboxes before school-district ones),
//   * and a bounce CIRCUIT BREAKER: if too many recent emails bounced, sending slows down, then stops until
//     you look at it and press Resume.
//
// Pure helpers only (no database, no network) so they are easy to test. The settings live in the
// existing system_settings table under SCHEDULE_KEY; the cron route is
// app/api/cron/send-scheduled-checkins/route.js.

export const SCHEDULE_KEY = "checkin_schedule";
export const SCHEDULE_LAST_KEY = "checkin_schedule_last";
export const SCHEDULE_STATE_KEY = "checkin_schedule_state"; // ramp days + breaker trip/clear marks (written by the cron and the page)

export const MAX_DAILY_CAP = 300;
export const RUN_LIMIT = 55; // one cron run sends at most this many (it has to finish inside the 60s limit)

export const DEFAULT_RAMP = { on: false, start: 100, growth: 25, max: 200, from: "" };
export const DEFAULT_BREAKER = { on: true, stop_pct: 6, slow_pct: 4, min_sample: 30 };

export const DEFAULT_SCHEDULE = {
  enabled: false,
  days: [2, 3, 4], // 0 = Sunday ... 6 = Saturday, in the coach's local time
  start_hour: 9, // window opens at this local hour
  end_hour: 12, // ...and closes before this local hour
  daily_cap: 40, // most real emails in one day (all campaigns, manual sends included) when the ramp is off
  campaign_ids: [], // only these campaigns are ever sent by the scheduler
  ramp: DEFAULT_RAMP,
  breaker: DEFAULT_BREAKER,
  waves: [], // [{ date: "2026-12-07", states: ["OH","IN"] }, ...]; empty = every state of a ticked campaign
  // "Ask the AD" emails (the Bounce Desk campaign) have their OWN lane: their own daily allowance, so they never use up the
  // coaches' allowance, and their own stop, so a bad batch of AD addresses can't trip the coaches' bounce breaker.
  ad_cap: 15, // most AD emails in one day (0 = the scheduler never sends them)
  ad_stop_bounces: 4, // pause the AD lane when this many AD emails bounced in the last 72 hours
  ad_auto_remind: false, // queue ONE reminder, after 4 days with no answer (the reminder then goes out inside the AD allowance)
};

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

// ---------------------------------------------------------------- dates
export const todayStr = (now = new Date()) => now.toISOString().slice(0, 10);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export function validDateStr(s) {
  if (!DATE_RE.test(String(s || ""))) return false;
  const d = new Date(`${s}T12:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}
export function startOfUtcDay(now = new Date()) {
  return new Date(`${todayStr(now)}T00:00:00.000Z`);
}

// ---------------------------------------------------------------- waves
// Text form, one wave per line, earliest priority first:
//   2026-12-07: OH, IN
//   2026-12-14: FL, GA
export function parseWaves(text) {
  const waves = [];
  const errors = [];
  String(text || "")
    .split(/\r?\n/)
    .forEach((raw, i) => {
      const line = raw.trim();
      if (!line) return;
      const m = line.match(/^(\d{4}-\d{2}-\d{2})\s*[:\-]\s*(.+)$/);
      if (!m || !validDateStr(m[1])) {
        errors.push(`Line ${i + 1}: start with a date like 2026-12-07, then a colon, then state codes.`);
        return;
      }
      const states = Array.from(new Set(m[2].split(/[\s,;]+/).map((x) => x.trim().toUpperCase()).filter(Boolean)));
      const bad = states.filter((x) => !/^[A-Z]{2}$/.test(x));
      if (bad.length || states.length === 0) {
        errors.push(`Line ${i + 1}: use two-letter state codes (like OH, IN). Not understood: ${bad.join(", ") || "(none given)"}.`);
        return;
      }
      waves.push({ date: m[1], states });
    });
  return { waves, errors };
}
export const wavesToText = (waves) => (Array.isArray(waves) ? waves : []).map((w) => `${w.date}: ${w.states.join(", ")}`).join("\n");

function normalizeWaves(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const w of raw.slice(0, 40)) {
    if (!w || !validDateStr(w.date) || !Array.isArray(w.states)) continue;
    const states = Array.from(new Set(w.states.map((s) => String(s || "").trim().toUpperCase()).filter((s) => /^[A-Z]{2}$/.test(s))));
    if (states.length) out.push({ date: w.date, states });
  }
  return out;
}

// state -> wave index (the earliest line, in list order, that has started by `today`).
// With no waves at all, nothing is held back and every state is wave 0.
export function releasedStates(waves, today) {
  const map = new Map();
  (waves || []).forEach((w, i) => {
    if (w.date > today) return;
    w.states.forEach((s) => {
      if (!map.has(s)) map.set(s, i);
    });
  });
  return map;
}

// ---------------------------------------------------------------- settings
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

  const rr = r.ramp && typeof r.ramp === "object" ? r.ramp : {};
  const rampStart = num(rr.start, 1, MAX_DAILY_CAP, DEFAULT_RAMP.start);
  const ramp = {
    on: rr.on === true,
    start: rampStart,
    growth: num(rr.growth, 0, 100, DEFAULT_RAMP.growth),
    max: Math.max(num(rr.max, 1, MAX_DAILY_CAP, DEFAULT_RAMP.max), rampStart),
    from: validDateStr(rr.from) ? rr.from : "",
  };
  const br = r.breaker && typeof r.breaker === "object" ? r.breaker : {};
  const stop = num(br.stop_pct, 1, 50, DEFAULT_BREAKER.stop_pct);
  const breaker = {
    on: br.on !== false,
    stop_pct: stop,
    slow_pct: Math.min(num(br.slow_pct, 0, 50, DEFAULT_BREAKER.slow_pct), stop),
    min_sample: num(br.min_sample, 10, 500, DEFAULT_BREAKER.min_sample),
  };
  return {
    enabled: r.enabled === true,
    days: days.length ? days : DEFAULT_SCHEDULE.days,
    start_hour: start,
    end_hour: end,
    daily_cap: num(r.daily_cap, 1, MAX_DAILY_CAP, DEFAULT_SCHEDULE.daily_cap),
    campaign_ids: Array.from(new Set((Array.isArray(r.campaign_ids) ? r.campaign_ids : []).map(Number).filter((x) => Number.isFinite(x) && x > 0))),
    ramp,
    breaker,
    waves: normalizeWaves(r.waves),
    ad_cap: num(r.ad_cap, 0, 100, DEFAULT_SCHEDULE.ad_cap),
    ad_stop_bounces: num(r.ad_stop_bounces, 1, 50, DEFAULT_SCHEDULE.ad_stop_bounces),
    ad_auto_remind: r.ad_auto_remind === true,
  };
}

// Is it inside the chosen days and hours where this state's coaches are?
export function stateWindowOpen(state, sched, now = new Date()) {
  const { hour, weekday } = localParts(now, tzOf(state));
  return sched.days.includes(weekday) && hour >= sched.start_hour && hour < sched.end_hour;
}

// ---------------------------------------------------------------- volume
// Today's allowance when the ramp is on: it starts at ramp.start and grows by ramp.growth percent for every
// earlier day that actually sent something, up to ramp.max. `activeDays` = how many earlier days sent.
export function rampCap(ramp, activeDays) {
  const k = Math.max(Number(activeDays) || 0, 0);
  const cap = Math.round(ramp.start * Math.pow(1 + ramp.growth / 100, k));
  return Math.min(Math.max(cap, 1), ramp.max);
}
export function rampForecast(ramp, n = 10) {
  return Array.from({ length: n }, (_, k) => rampCap(ramp, k));
}
// The cap for today before any slowdown from the breaker.
export function baseCap(sched, activeDays) {
  return sched.ramp.on ? rampCap(sched.ramp, activeDays) : sched.daily_cap;
}

// ---------------------------------------------------------------- circuit breaker
// sample = real sends in the recent window (delivered + bounced), bounced = how many of those bounced.
// Returns { level: "ok" | "slow" | "stop", rate (percent), sample, bounced }.
export function breakerLevel(stats, cfg) {
  const sample = Number(stats?.sample || 0);
  const bounced = Number(stats?.bounced || 0);
  const rate = sample > 0 ? (bounced / sample) * 100 : 0;
  const out = { level: "ok", rate: Math.round(rate * 10) / 10, sample, bounced };
  if (!cfg || cfg.on === false || sample < cfg.min_sample) return out;
  if (rate > cfg.stop_pct) out.level = "stop";
  else if (rate > cfg.slow_pct) out.level = "slow";
  return out;
}
// Slowdown halves the day's allowance.
export const slowedCap = (cap) => Math.max(Math.floor(cap / 2), 1);

// ---------------------------------------------------------------- who goes first
// Personal mailboxes (Gmail and the like) rarely bounce; school-district ones bounce far more. Send the safe ones first.
const PERSONAL_RE = /@(?:[a-z0-9-]+\.)*(gmail|googlemail|yahoo|ymail|outlook|hotmail|live|msn|icloud|me|aol|comcast|sbcglobal|att|verizon|cox|bellsouth|charter|earthlink|protonmail)\.(?:com|net)$/i;
export const isPersonalAddress = (email) => PERSONAL_RE.test(String(email || "").trim());
export const PERSONAL_OR_FILTER = ["gmail", "googlemail", "yahoo", "outlook", "hotmail", "icloud", "aol", "comcast", "sbcglobal", "att", "verizon", "cox", "bellsouth", "live", "msn", "me", "charter"]
  .map((d) => `to_email.ilike.%@${d}.%`)
  .join(",");

// Given queued rows ({ id, campaign_id, state, to_email, ... }), the ones allowed out right now, at most `limit`.
// Rules: the state's window must be open; if waves are set the state's wave must have started; earlier waves go
// first, states inside one wave take turns, and inside a state personal addresses go before the rest.
export function pickDue(rows, sched, now, limit) {
  const today = todayStr(now);
  const wave = sched.waves && sched.waves.length ? releasedStates(sched.waves, today) : null;
  const open = new Map();
  const isOpen = (st) => {
    const k = String(st || "").toUpperCase();
    if (!open.has(k)) open.set(k, stateWindowOpen(k, sched, now) && (!wave || wave.has(k)));
    return open.get(k);
  };
  const lanes = new Map(); // state -> rows
  (rows || [])
    .filter((r) => isOpen(r.state))
    .forEach((r) => {
      const k = String(r.state || "").toUpperCase();
      if (!lanes.has(k)) lanes.set(k, []);
      lanes.get(k).push(r);
    });
  for (const lane of lanes.values()) {
    lane.sort((a, b) => Number(isPersonalAddress(b.to_email)) - Number(isPersonalAddress(a.to_email)) || a.campaign_id - b.campaign_id || a.id - b.id);
  }
  const byWave = new Map(); // wave index -> [lane, ...]
  for (const [st, lane] of lanes) {
    const wi = wave ? wave.get(st) : 0;
    if (!byWave.has(wi)) byWave.set(wi, []);
    byWave.get(wi).push(lane);
  }
  const out = [];
  const max = Math.max(limit, 0);
  for (const wi of Array.from(byWave.keys()).sort((a, b) => a - b)) {
    const group = byWave.get(wi);
    while (out.length < max && group.some((l) => l.length > 0)) {
      for (const lane of group) {
        if (lane.length > 0 && out.length < max) out.push(lane.shift());
      }
    }
    if (out.length >= max) break;
  }
  return out;
}

// About a third of the day's cap goes out per run, so the East's morning doesn't use the whole day's allowance
// before the West's morning begins.
export const perRunLimit = (cap) => Math.min(RUN_LIMIT, Math.max(Math.ceil(Number(cap || 0) / 3), 1));

// How many more emails today's cap allows right now.
export const capRemaining = (cap, sentToday) => Math.max(Number(cap || 0) - Number(sentToday || 0), 0);

// Is this queued row an "Ask the AD" email (the AD lane) rather than a coach check-in?
export const isAdLane = (row) => Boolean(row && row.to_field === "ad_email");

// Plain-English line for the settings page.
export function describeSchedule(s) {
  const names = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const h = (x) => `${((x + 11) % 12) + 1}${x < 12 ? "am" : "pm"}`;
  const vol = s.ramp.on ? `starting at ${s.ramp.start} a day and growing ${s.ramp.growth}% each sending day up to ${s.ramp.max}` : `up to ${s.daily_cap} emails a day`;
  return `${s.days.map((d) => names[d]).join(", ")} between ${h(s.start_hour)} and ${h(s.end_hour)} in each coach's own time zone, ${vol}.`;
}

// Cron times (UTC). Each lands in the 9 to 10am local hour of one zone whether or not daylight saving is in effect;
// the route then checks every school's own clock, so a run only ever sends to states whose window is open at that moment.
export const CRON_UTC_HOURS = [14, 15, 16, 17, 18];
