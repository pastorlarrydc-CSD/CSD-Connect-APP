"use client";

// Check-in Send Schedule -- let queued Check-in emails go out by themselves on the days and hours you
// choose, in each coach's own time zone, with a daily allowance that RAMPS UP by itself, state-by-state
// ROLLOUT WAVES, and a bounce CIRCUIT BREAKER that slows or stops sending if too many emails bounce.
// Also on this page: build one campaign per state in one go, and queue one reminder for schools that never answered.
//
// Nothing is sent unless the schedule is ON and the campaign is ticked here; test-mode campaigns are never sent.
// Settings and status come from /api/admin/checkin/schedule; the sending itself is the cron job at
// /api/cron/send-scheduled-checkins (runs five times a day); campaigns are built with /api/admin/checkin.
import { useState, useEffect, useCallback } from "react";
import Link from "next/link";
import { getSupabaseBrowserClient } from "@/lib/supabase/client";
import { useAuth } from "@/lib/auth-context";
import { parseWaves, wavesToText, rampForecast } from "@/lib/checkinSchedule";

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const n = (x) => Number(x || 0).toLocaleString("en-US");
const hourLabel = (h) => `${((h + 11) % 12) + 1}:00 ${h < 12 ? "am" : "pm"}`;
const HOURS = Array.from({ length: 16 }, (_, i) => i + 6); // 6am .. 9pm

// The pre-Christmas plan: states whose seasons are over first (Ohio and Indiana), then Florida, Georgia and
// California after their state finals (Dec 12), then the rest. Texas waits until January (its finals run to Dec 19).
const PLAN_WAVES = ["2026-12-07: OH, IN", "2026-12-14: FL, GA", "2026-12-14: CA", "2026-12-14: AZ, MI, IL, PA, WI, MN, NJ, MO, KS, IA, NE, KY"].join("\n");
const PLAN_STATES = "OH, IN, FL, GA, CA";

// Plain and personal, in the style of the Bcc email that has always drawn answers. The greeting, the link line,
// Larry's sign-off, the logo and the unsubscribe footer are added around this text by the email builder.
const DEFAULT_INTRO =
  "We are preparing our data reports on the 2027 (and 28/29) prospects for the college coaches.  If you have a prospect sheet you can send over, I will make sure it is included for the college coaches.  This can help you particularly with the lower division prospects as we do a lot of work with the smaller schools! Also, if you have an updated cell phone you'd like to include for the recruiters, let me know!\n\n**For over 40 years, Collegiate Sports Data has been committed to helping high school athletes, and we have never charged a player, a parent, or a school.**";
const DEFAULT_REMIND_INTRO =
  "Following up on my note from last week. If you have a prospect sheet for 2027 (or 2028 and 2029), reply with it attached and I will make sure it gets to the college coaches. Even a quick list of names and cell numbers helps.";

function ago(ts) {
  if (!ts) return "";
  const m = Math.round((Date.now() - new Date(ts).getTime()) / 60000);
  if (m < 2) return "just now";
  if (m < 90) return `${m} minutes ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} hours ago` : `${Math.round(h / 24)} days ago`;
}

const card = { padding: "12px 14px", marginBottom: 12 };
const hint = { fontSize: 12.5, color: "#697386", margin: "2px 0 6px" };
const input = { border: "1px solid #dde1e7", borderRadius: 7, padding: "5px 8px" };

export default function CheckinSchedulePage() {
  const supabase = getSupabaseBrowserClient();
  const { profile } = useAuth();
  const canReview = profile?.role === "verifier" || profile?.role === "sysadmin";

  const [data, setData] = useState(null);
  const [sched, setSched] = useState(null);
  const [wavesText, setWavesText] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  // campaign builder
  const [bStates, setBStates] = useState(PLAN_STATES);
  const [bIntro, setBIntro] = useState(DEFAULT_INTRO);
  const [bLive, setBLive] = useState(true);
  const [bLog, setBLog] = useState([]);
  const [bRunning, setBRunning] = useState(false);

  // reminders
  const [remDays, setRemDays] = useState(4);
  const [remIntro, setRemIntro] = useState(DEFAULT_REMIND_INTRO);
  const [remind, setRemind] = useState({}); // campaign id -> preview/result
  const [remBusy, setRemBusy] = useState(0);
  const [resumeAsk, setResumeAsk] = useState(false);

  const authedFetch = useCallback(
    async (url, init = {}) => {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      return fetch(url, { ...init, headers: { ...(init.headers || {}), Authorization: `Bearer ${session?.access_token}`, "Content-Type": "application/json" } });
    },
    [supabase]
  );
  const checkin = useCallback(
    async (action, payload) => {
      const res = await authedFetch("/api/admin/checkin", { method: "POST", body: JSON.stringify({ action, ...payload }) });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(j.error || "That did not work.");
      return j;
    },
    [authedFetch]
  );

  const load = useCallback(
    async (keepEdits = false) => {
      setError("");
      try {
        const res = await authedFetch("/api/admin/checkin/schedule");
        const j = await res.json();
        if (!res.ok) throw new Error(j.error || "Could not load the schedule.");
        setData(j);
        if (!keepEdits) {
          setSched(j.schedule);
          setWavesText(wavesToText(j.schedule.waves));
        }
      } catch (e) {
        setError(e.message);
      }
    },
    [authedFetch]
  );
  useEffect(() => {
    if (canReview) load();
  }, [canReview, load]);

  async function save() {
    setError("");
    setNotice("");
    const parsed = parseWaves(wavesText);
    if (parsed.errors.length) {
      setError(parsed.errors.join(" "));
      return;
    }
    setBusy(true);
    try {
      const res = await authedFetch("/api/admin/checkin/schedule", { method: "POST", body: JSON.stringify({ action: "save", schedule: { ...sched, waves: parsed.waves }, confirm }) });
      const j = await res.json();
      if (!res.ok) throw new Error(j.error || "Could not save.");
      setNotice(sched.enabled ? "Saved. Scheduled sending is ON." : "Saved. Scheduled sending is OFF.");
      setConfirm(false);
      await load();
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  async function resume() {
    setBusy(true);
    setError("");
    try {
      const res = await authedFetch("/api/admin/checkin/schedule", { method: "POST", body: JSON.stringify({ action: "clear_breaker" }) });
      const j = await res.json();
      if (!res.ok) throw new Error(j.error || "Could not resume.");
      setResumeAsk(false);
      setNotice("Resumed. The bounce check now only looks at emails sent from this moment on.");
      await load(true);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  async function buildCampaigns() {
    setError("");
    setNotice("");
    const states = Array.from(new Set(bStates.split(/[\s,;]+/).map((x) => x.trim().toUpperCase()).filter(Boolean)));
    if (!states.length || states.some((s) => !/^[A-Z]{2}$/.test(s))) {
      setError("Type two-letter state codes separated by commas, like OH, IN, FL.");
      return;
    }
    const tpl = (data.campaigns || []).find((c) => c.from_email && c.base_url && c.footer_address && c.state_filter);
    if (!tpl) {
      setError("No earlier campaign to copy the sender settings from. Build one state on the Check-in page first.");
      return;
    }
    setBRunning(true);
    setBLog([`Sender settings copied from "${tpl.name}".`]);
    const log = (line) => setBLog((l) => [...l, line]);
    const newIds = [];
    const today = new Date().toISOString().slice(0, 10);
    try {
      for (const st of states) {
        const dup = (data.campaigns || []).find((c) => c.state_filter === st && c.status !== "done" && c.queued > 0 && !/-- (reminder|corrections)$/.test(c.name));
        if (dup) {
          log(`${st}: skipped, "${dup.name}" already has ${n(dup.queued)} queued.`);
          if (dup.test_mode === false) newIds.push(dup.id);
          continue;
        }
        log(`${st}: building...`);
        const made = await checkin("create", {
          state: st,
          name: `${st} check-in ${today}`,
          intro: bIntro,
          from_email: tpl.from_email,
          reply_to: tpl.reply_to || "",
          footer_address: tpl.footer_address,
          base_url: tpl.base_url,
        });
        const id = made.campaign.id;
        let live = false;
        if (bLive) {
          await checkin("set_test_mode", { campaign_id: id, test_mode: false, confirm: true });
          live = true;
          newIds.push(id);
        }
        log(`${st}: ${n(made.will_send)} schools queued${live ? ", real sending ON" : ", still in test mode"} (${n(made.skipped)} skipped).`);
      }
      if (newIds.length) setSched((s) => ({ ...s, campaign_ids: Array.from(new Set([...(s.campaign_ids || []), ...newIds])) }));
      log(newIds.length ? "Done. The new campaigns are ticked below. Press Save schedule to keep them." : "Done.");
      await load(true);
    } catch (e) {
      log(`Stopped: ${e.message}`);
      setError(e.message);
      await load(true);
    } finally {
      setBRunning(false);
    }
  }

  async function reminderPreview(c) {
    setRemBusy(c.id);
    setError("");
    try {
      const j = await checkin("requeue_reminder", { campaign_id: c.id, days: remDays, dry_run: true });
      setRemind((r) => ({ ...r, [c.id]: j }));
    } catch (e) {
      setError(e.message);
    } finally {
      setRemBusy(0);
    }
  }
  async function reminderQueue(c) {
    setRemBusy(c.id);
    setError("");
    try {
      const j = await checkin("requeue_reminder", { campaign_id: c.id, days: remDays, dry_run: false, intro: remIntro });
      setRemind((r) => ({ ...r, [c.id]: j }));
      if (j.campaign_id && j.test_mode === false) setSched((s) => ({ ...s, campaign_ids: Array.from(new Set([...(s.campaign_ids || []), j.campaign_id])) }));
      setNotice(j.test_mode === false ? `Queued ${n(j.queued)} reminders and ticked "${j.campaign_name}". Press Save schedule to keep the tick.` : `Queued ${n(j.queued)} reminders in "${j.campaign_name}" (still in test mode).`);
      await load(true);
    } catch (e) {
      setError(e.message);
    } finally {
      setRemBusy(0);
    }
  }

  if (!canReview) {
    return (
      <div className="view">
        <div className="notice danger">Only verification staff or a system admin can open the send schedule.</div>
      </div>
    );
  }
  if (!sched || !data) {
    return (
      <div className="view">
        {error ? <div className="notice danger">{error}</div> : <div className="empty-state">Loading the schedule…</div>}
      </div>
    );
  }

  const set = (patch) => setSched((s) => ({ ...s, ...patch }));
  const setRamp = (patch) => setSched((s) => ({ ...s, ramp: { ...s.ramp, ...patch } }));
  const setBreaker = (patch) => setSched((s) => ({ ...s, breaker: { ...s.breaker, ...patch } }));
  const toggleDay = (d) => set({ days: sched.days.includes(d) ? sched.days.filter((x) => x !== d) : [...sched.days, d].sort() });
  const toggleCampaign = (id) => set({ campaign_ids: sched.campaign_ids.includes(id) ? sched.campaign_ids.filter((x) => x !== id) : [...sched.campaign_ids, id] });
  const usePlan = () => {
    setSched((s) => ({
      ...s,
      days: [1, 2, 3, 4, 5],
      start_hour: 6,
      end_hour: 10,
      ramp: { ...s.ramp, on: true, start: 100, growth: 25, max: 200 },
      breaker: { on: true, stop_pct: 6, slow_pct: 4, min_sample: 30 },
    }));
    setWavesText(PLAN_WAVES);
    setNotice("Plan filled in below. Review it, build the campaigns (step 6), tick them, then Save.");
  };

  const last = data.last_run;
  const br = data.breaker;
  const parsedWaves = parseWaves(wavesText);
  const waveDateOf = (st) => {
    const w = parsedWaves.waves.find((x) => x.states.includes(String(st || "").toUpperCase()));
    return w ? w.date : null;
  };
  const queuedTicked = data.campaigns.filter((c) => sched.campaign_ids.includes(c.id)).reduce((a, c) => a + c.queued, 0);
  const forecast = rampForecast(sched.ramp, 10);
  const forecastTotal = forecast.reduce((a, b) => a + b, 0);
  const pill = { border: "1px solid #dde1e7", borderRadius: 999, padding: "5px 12px", background: "#fff", cursor: "pointer", fontSize: 13 };
  const pillOn = { ...pill, background: "#0b5fff", borderColor: "#0b5fff", color: "#fff" };
  const levelColor = br.level === "stop" ? "#b42318" : br.level === "slow" ? "#b54708" : "#067647";
  const remindable = data.campaigns.filter((c) => c.sent > 0 && c.state_filter && c.test_mode === false && !/-- (reminder|corrections)$/.test(c.name));

  return (
    <div className="view">
      <Link href="/admin/checkin" className="btn btn-sm" style={{ marginBottom: 12, display: "inline-flex" }}>
        ← Back to Check-in Emails
      </Link>
      <div className="view-header">
        <div>
          <h1>Send Schedule</h1>
          <p>Queued check-in emails go out by themselves in each coach's own morning, a few at a time, growing each day, and stop on their own if too many bounce.</p>
        </div>
      </div>

      {error && <div className="notice danger" style={{ marginBottom: 12 }}>{error}</div>}
      {notice && <div className="notice" style={{ marginBottom: 12 }}>{notice}</div>}

      {br.tripped && (
        <div className="notice danger" style={{ marginBottom: 12 }}>
          <strong>Sending is STOPPED by the bounce breaker.</strong> {n(br.tripped_bounced)} of the last {n(br.tripped_sample)} emails bounced ({br.tripped_rate}%; your limit is {sched.breaker.stop_pct}%). Nothing goes out until you look at the bounces (Bounce Desk) and resume.
          <div style={{ marginTop: 8 }}>
            {!resumeAsk ? (
              <button type="button" className="btn btn-sm" onClick={() => setResumeAsk(true)}>Resume sending…</button>
            ) : (
              <>
                <span style={{ fontSize: 13, marginRight: 8 }}>Resume only after you know why they bounced. Continue?</span>
                <button type="button" className="btn btn-sm btn-primary" disabled={busy} onClick={resume}>Yes, resume</button>{" "}
                <button type="button" className="btn btn-sm" onClick={() => setResumeAsk(false)}>Not yet</button>
              </>
            )}
          </div>
        </div>
      )}

      <div className="card" style={card}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
          <div>
            <strong style={{ fontSize: 16 }}>Scheduled sending is {data.schedule.enabled ? "ON" : "OFF"}</strong>
            <div style={{ fontSize: 12.5, color: "#697386" }}>{data.schedule.enabled ? data.summary : "Nothing goes out by itself until you turn it on below."}</div>
          </div>
          <div style={{ fontSize: 13 }}>
            Sent today: <strong>{n(data.sent_today)}</strong> of <strong>{n(data.cap_today)}</strong> allowed
            {data.schedule.ramp.on ? <span style={{ color: "#697386" }}> (ramp, day {n(data.ramp_days + 1)})</span> : null}
          </div>
        </div>
        {data.ad_lane && data.schedule.ad_cap > 0 && (
          <div style={{ fontSize: 12.5, marginTop: 8, paddingTop: 8, borderTop: "1px solid #eef0f3" }}>
            <strong style={{ color: data.ad_lane.paused ? "#b42318" : "inherit" }}>AD emails today: {n(data.ad_lane.sent_today)} of {n(data.ad_lane.cap)}</strong>
            {data.ad_lane.paused ? ` · PAUSED: ${n(data.ad_lane.bounced_72h)} AD emails bounced in the last 72 hours. Fix those addresses in the Bounce Desk; the lane restarts by itself as they age out.` : ""}
            <span style={{ color: "#697386" }}> · Their own allowance, separate from the coaches' count above.</span>
          </div>
        )}
        <div style={{ fontSize: 12.5, marginTop: 8, paddingTop: 8, borderTop: "1px solid #eef0f3" }}>
          <strong style={{ color: levelColor }}>Bounce check: {br.sample ? `${n(br.bounced)} of ${n(br.sample)} recent emails bounced (${br.rate}%)` : "no recent sends yet"}</strong>
          {br.level === "slow" ? " · Over the slow-down level, so today's allowance is halved." : ""}
          <span style={{ color: "#697386" }}> · Slows at {data.schedule.breaker.slow_pct}%, stops at {data.schedule.breaker.stop_pct}% once {data.schedule.breaker.min_sample}+ emails are in.</span>
        </div>
        {last && (
          <div style={{ fontSize: 12.5, color: "#444", marginTop: 6 }}>
            Last run {ago(last.at)}: {last.note}
            {last.by_state && Object.keys(last.by_state).length > 0 ? ` (${Object.entries(last.by_state).map(([s, c]) => `${s} ${c}`).join(", ")})` : ""}
          </div>
        )}
        <div style={{ fontSize: 12.5, color: "#697386", marginTop: 6 }}>
          Windows open right now in: {data.open_now.length ? data.open_now.join(", ") : "no state (outside the chosen days and hours)"}
          {data.released.length ? ` · Waves started for: ${data.released.join(", ")}` : ""}
        </div>
      </div>

      <div className="card" style={{ ...card, background: "#f2f7ff" }}>
        <strong>Pre-Christmas plan, one click</strong>
        <div style={hint}>
          Mon to Fri, 6am to 10am in each coach's time zone. The daily allowance starts at 100 and grows 25% on each day that sends, up to 200. The bounce breaker is on. Ohio and Indiana go first (seasons over), Florida, Georgia and California start Dec 14 (after their state finals), Texas waits until January.
        </div>
        <button type="button" className="btn btn-sm btn-primary" onClick={usePlan}>Fill in the plan</button>
      </div>

      <div className="card" style={card}>
        <strong>1. Which days?</strong>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap", margin: "8px 0 14px" }}>
          {DAY_NAMES.map((d, i) => (
            <button key={d} type="button" style={sched.days.includes(i) ? pillOn : pill} onClick={() => toggleDay(i)}>
              {d}
            </button>
          ))}
        </div>

        <strong>2. What time of day?</strong>
        <div style={hint}>Always the coach's own local time, so a Texas coach and a Washington coach each get it in their own morning.</div>
        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginBottom: 14 }}>
          <select value={sched.start_hour} onChange={(e) => set({ start_hour: Number(e.target.value) })} style={input}>
            {HOURS.map((h) => (
              <option key={h} value={h}>{hourLabel(h)}</option>
            ))}
          </select>
          <span>to</span>
          <select value={sched.end_hour} onChange={(e) => set({ end_hour: Number(e.target.value) })} style={input}>
            {HOURS.concat([22]).map((h) => (
              <option key={h} value={h}>{hourLabel(h)}</option>
            ))}
          </select>
          <span style={{ fontSize: 12.5, color: "#697386" }}>Sending runs five times a day, so mornings are covered coast to coast.</span>
        </div>

        <strong>3. How many per day?</strong>
        <label style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 13, margin: "6px 0" }}>
          <input type="checkbox" checked={sched.ramp.on} onChange={(e) => setRamp({ on: e.target.checked })} />
          Ramp up automatically (recommended for a young sending domain)
        </label>
        {sched.ramp.on ? (
          <>
            <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap", fontSize: 13 }}>
              Start at
              <input type="number" min={1} max={300} value={sched.ramp.start} onChange={(e) => setRamp({ start: Number(e.target.value) })} style={{ ...input, width: 80 }} aria-label="Ramp start" />
              grow by
              <input type="number" min={0} max={100} value={sched.ramp.growth} onChange={(e) => setRamp({ growth: Number(e.target.value) })} style={{ ...input, width: 70 }} aria-label="Ramp growth percent" />
              % each sending day, up to
              <input type="number" min={1} max={300} value={sched.ramp.max} onChange={(e) => setRamp({ max: Number(e.target.value) })} style={{ ...input, width: 80 }} aria-label="Ramp maximum" />
            </div>
            <div style={hint}>
              Next sending days: {forecast.join(", ")}. About {n(forecastTotal)} emails over ten sending days. A day only counts once it actually sent something.
            </div>
          </>
        ) : (
          <>
            <div style={hint}>A fixed cap per day, counting every real send (manual ones too).</div>
            <input type="number" min={1} max={300} value={sched.daily_cap} onChange={(e) => set({ daily_cap: Number(e.target.value) })} style={{ ...input, width: 90 }} aria-label="Daily cap" />
          </>
        )}

        <div style={{ marginTop: 14 }}>
          <strong>4. Bounce breaker</strong>
          <label style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 13, margin: "6px 0" }}>
            <input type="checkbox" checked={sched.breaker.on} onChange={(e) => setBreaker({ on: e.target.checked })} />
            Protect my sending domain: slow down, then stop, if too many emails bounce
          </label>
          {sched.breaker.on && (
            <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap", fontSize: 13 }}>
              Halve the allowance above
              <input type="number" min={0} max={50} value={sched.breaker.slow_pct} onChange={(e) => setBreaker({ slow_pct: Number(e.target.value) })} style={{ ...input, width: 64 }} aria-label="Slow-down percent" />
              % and stop above
              <input type="number" min={1} max={50} value={sched.breaker.stop_pct} onChange={(e) => setBreaker({ stop_pct: Number(e.target.value) })} style={{ ...input, width: 64 }} aria-label="Stop percent" />
              %, judged on the last 72 hours once
              <input type="number" min={10} max={500} value={sched.breaker.min_sample} onChange={(e) => setBreaker({ min_sample: Number(e.target.value) })} style={{ ...input, width: 70 }} aria-label="Minimum emails" />
              emails are in.
            </div>
          )}
          <div style={hint}>Email services such as Resend start throttling or suspending senders whose bounce rate stays above about 4 to 5 percent, so a stop at 6 is already generous.</div>
        </div>

        <div style={{ marginTop: 14 }}>
          <strong>Emails to athletic directors (Ask the AD)</strong>
          <div style={hint}>Tick the "AD handoff - Bounce Desk" campaign in step 7 and these go out on the same days and hours, in their own lane: they never use up the coaches' allowance above, and a bad batch of AD addresses can't stop the coaches' emails.</div>
          <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap", fontSize: 13 }}>
            At most
            <input type="number" min={0} max={100} value={sched.ad_cap} onChange={(e) => set({ ad_cap: Number(e.target.value) })} style={{ ...input, width: 70 }} aria-label="AD emails per day" />
            AD emails a day (0 = never send them automatically). Pause this lane if
            <input type="number" min={1} max={50} value={sched.ad_stop_bounces} onChange={(e) => set({ ad_stop_bounces: Number(e.target.value) })} style={{ ...input, width: 64 }} aria-label="AD bounces that pause the lane" />
            of them bounce within 72 hours.
          </div>
          <label style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 13, margin: "8px 0 2px" }}>
            <input type="checkbox" checked={sched.ad_auto_remind === true} onChange={(e) => set({ ad_auto_remind: e.target.checked })} />
            Send ONE reminder automatically when an AD has not answered after 4 days
          </label>
          <div style={hint}>Each school gets at most one reminder. It is skipped if the AD answered, the school's details changed, or the AD asked not to be emailed. Reminders count toward the AD allowance above.</div>
        </div>
      </div>

      <div className="card" style={card}>
        <strong>5. Rollout waves: which states, starting when?</strong>
        <div style={hint}>
          One line per wave, in priority order: a date, a colon, and state codes. A state only sends once its date has arrived, earlier lines go first, and states on the same line take turns. {parsedWaves.waves.length === 0 && !wavesText.trim() ? "Leave this empty to send every ticked campaign with no holds." : "A state that is not on any line is held back."}
        </div>
        <textarea value={wavesText} onChange={(e) => setWavesText(e.target.value)} rows={5} style={{ ...input, width: "100%", fontFamily: "monospace", fontSize: 13 }} aria-label="Rollout waves" placeholder={"2026-12-07: OH, IN\n2026-12-14: FL, GA"} />
        {parsedWaves.errors.length > 0 && <div style={{ fontSize: 12.5, color: "#b42318", marginTop: 4 }}>{parsedWaves.errors.join(" ")}</div>}
      </div>

      <div className="card" style={card}>
        <strong>6. Build the campaigns for those states</strong>
        <div style={hint}>
          One campaign per state in one go, with the sender, reply-to and address copied from your latest campaign. Each one is built from today's data, so build only the states you will reach in the next two weeks.
        </div>
        <label style={{ fontSize: 13, display: "block", marginBottom: 6 }}>
          States to build
          <input value={bStates} onChange={(e) => setBStates(e.target.value)} style={{ ...input, width: "100%", marginTop: 3 }} aria-label="States to build" />
        </label>
        <div style={{ fontSize: 13, marginBottom: 8 }}>Subject line on every email (fixed): <strong>Question your you 2027 class - For Lower Division CSD reports!!</strong></div>
        <div style={{ fontSize: 13, marginBottom: 4 }}>The message (it is sent as a plain note from you; the greeting, "reply with your sheet," your sign-off and the footer are added automatically):</div>
        <textarea value={bIntro} onChange={(e) => setBIntro(e.target.value)} rows={9} style={{ ...input, width: "100%", marginBottom: 8 }} aria-label="Message" />
        <label style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 13, marginBottom: 8 }}>
          <input type="checkbox" checked={bLive} onChange={(e) => setBLive(e.target.checked)} />
          Turn real sending on for each new campaign (they still send only when scheduled sending is ON)
        </label>
        <button type="button" className="btn btn-sm btn-primary" disabled={bRunning} onClick={buildCampaigns}>
          {bRunning ? "Building…" : "Build campaigns"}
        </button>
        {bLog.length > 0 && (
          <div style={{ fontSize: 12.5, marginTop: 8, color: "#444" }}>
            {bLog.map((l, i) => (
              <div key={i}>{l}</div>
            ))}
          </div>
        )}
      </div>

      <div className="card" style={card}>
        <strong>7. Which campaigns may send automatically?</strong>
        <div style={{ fontSize: 12.5, color: "#697386", margin: "2px 0 8px" }}>
          Only ticked campaigns are touched. A campaign in test mode can't be ticked: switch it to real sending on the Check-in page first.
        </div>
        {data.campaigns.length === 0 && <div style={{ fontSize: 13 }}>No campaigns yet.</div>}
        {data.campaigns.map((c) => {
          const zones = Object.entries(c.by_zone).map(([z, k]) => `${z} ${k}`).join(", ");
          const disabled = c.test_mode !== false || (c.status === "done" && c.name !== "AD handoff - Bounce Desk"); // the AD campaign is marked done whenever its queue empties, and must stay tickable
          const wave = parsedWaves.waves.length && c.state_filter ? waveDateOf(c.state_filter) : null;
          const held = parsedWaves.waves.length > 0 && c.state_filter && !wave;
          return (
            <label key={c.id} style={{ display: "flex", gap: 8, alignItems: "flex-start", padding: "6px 0", borderTop: "1px solid #eef0f3", opacity: disabled ? 0.55 : 1 }}>
              <input type="checkbox" disabled={disabled} checked={sched.campaign_ids.includes(c.id)} onChange={() => toggleCampaign(c.id)} style={{ marginTop: 3 }} />
              <span style={{ fontSize: 13 }}>
                <strong>{c.name}</strong> <span style={{ color: "#697386" }}>· {c.state_filter || "all states"} · {c.status}{c.test_mode !== false ? " · TEST MODE" : ""}</span>
                <div style={{ fontSize: 12.5, color: "#697386" }}>
                  {n(c.queued)} queued{zones ? ` (${zones})` : ""}{c.sent ? ` · ${n(c.sent)} sent` : ""}
                  {wave ? ` · wave starts ${wave}` : ""}
                  {held ? " · HELD: not on any wave line" : ""}
                </div>
              </span>
            </label>
          );
        })}
      </div>

      <div className="card" style={card}>
        <strong>8. One reminder for schools that never answered</strong>
        <div style={hint}>
          Send it about a week after the first email. Left out automatically: anyone who answered, schools marked in the Player Data tracker, closed schools, bounced or unsubscribed addresses, and addresses that changed since. Reminders go through the same schedule, so tick the new reminder campaign and Save.
        </div>
        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", fontSize: 13, marginBottom: 6 }}>
          Asked at least
          <input type="number" min={2} max={30} value={remDays} onChange={(e) => setRemDays(Number(e.target.value))} style={{ ...input, width: 64 }} aria-label="Days since first email" />
          days ago
        </div>
        <textarea value={remIntro} onChange={(e) => setRemIntro(e.target.value)} rows={3} style={{ ...input, width: "100%", marginBottom: 8 }} aria-label="Reminder opening paragraph" />
        {remindable.length === 0 && <div style={{ fontSize: 13 }}>No campaign has sent anything yet.</div>}
        {remindable.map((c) => {
          const r = remind[c.id];
          return (
            <div key={c.id} style={{ padding: "6px 0", borderTop: "1px solid #eef0f3", fontSize: 13 }}>
              <strong>{c.name}</strong> <span style={{ color: "#697386" }}>· {n(c.sent)} sent</span>{" "}
              <button type="button" className="btn btn-sm" disabled={remBusy === c.id} onClick={() => reminderPreview(c)}>
                {remBusy === c.id ? "Checking…" : "Preview reminders"}
              </button>
              {r && r.dry_run && (
                <div style={{ marginTop: 4, color: "#444" }}>
                  <strong>{n(r.ready)}</strong> would get a reminder. Left out: {n(r.answered)} answered, {n(r.closed)} closed, {n(r.bounced_or_unsub)} bounced or unsubscribed, {n(r.address_changed)} address changed.
                  {r.ready > 0 && (
                    <div style={{ marginTop: 4 }}>
                      <button type="button" className="btn btn-sm btn-primary" disabled={remBusy === c.id} onClick={() => reminderQueue(c)}>
                        Queue these {n(r.ready)} reminders
                      </button>
                    </div>
                  )}
                </div>
              )}
              {r && !r.dry_run && <div style={{ marginTop: 4, color: "#067647" }}>Queued {n(r.queued)} in "{r.campaign_name}".</div>}
            </div>
          );
        })}
      </div>

      <div className="card" style={{ ...card, background: sched.enabled ? "#fff8e8" : "#f7f8fa" }}>
        <label style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 14, fontWeight: 600 }}>
          <input type="checkbox" checked={sched.enabled} onChange={(e) => set({ enabled: e.target.checked })} />
          Turn scheduled sending ON
        </label>
        {sched.enabled && (
          <>
            <div style={{ fontSize: 12.5, margin: "8px 0" }}>
              From the next window on, emails go out with no click from you: {sched.ramp.on ? `${sched.ramp.start} on the first day, growing ${sched.ramp.growth}% a day up to ${sched.ramp.max}` : `up to ${n(sched.daily_cap)} a day`}, to the {n(queuedTicked)} queued schools in the ticked campaigns, as each state's wave starts. Pause any campaign on the Check-in page, or untick it here, to stop it.
            </div>
            <label style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 13 }}>
              <input type="checkbox" checked={confirm} onChange={(e) => setConfirm(e.target.checked)} />
              I understand emails will be sent automatically.
            </label>
          </>
        )}
        <div style={{ marginTop: 10 }}>
          <button type="button" className="btn btn-primary" disabled={busy || (sched.enabled && !confirm)} onClick={save}>
            {busy ? "Saving…" : "Save schedule"}
          </button>
        </div>
      </div>
    </div>
  );
}
