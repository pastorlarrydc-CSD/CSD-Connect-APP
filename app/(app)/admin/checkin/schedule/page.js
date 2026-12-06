"use client";

// Check-in Send Schedule -- let queued Check-in emails go out by themselves on the days and hours you
// choose, in each coach's own time zone, up to a daily cap. Nothing is sent unless the schedule is ON and
// the campaign is ticked here; test-mode campaigns are never sent.
//
// Settings and status come from /api/admin/checkin/schedule; the sending itself is the cron job at
// /api/cron/send-scheduled-checkins (runs five times a day).
import { useState, useEffect, useCallback } from "react";
import Link from "next/link";
import { getSupabaseBrowserClient } from "@/lib/supabase/client";
import { useAuth } from "@/lib/auth-context";

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const n = (x) => Number(x || 0).toLocaleString("en-US");
const hourLabel = (h) => `${((h + 11) % 12) + 1}:00 ${h < 12 ? "am" : "pm"}`;
const HOURS = Array.from({ length: 16 }, (_, i) => i + 6); // 6am .. 9pm

function ago(ts) {
  if (!ts) return "";
  const m = Math.round((Date.now() - new Date(ts).getTime()) / 60000);
  if (m < 2) return "just now";
  if (m < 90) return `${m} minutes ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} hours ago` : `${Math.round(h / 24)} days ago`;
}

export default function CheckinSchedulePage() {
  const supabase = getSupabaseBrowserClient();
  const { profile } = useAuth();
  const canReview = profile?.role === "verifier" || profile?.role === "sysadmin";

  const [data, setData] = useState(null);
  const [sched, setSched] = useState(null);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const authedFetch = useCallback(
    async (url, init = {}) => {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      return fetch(url, { ...init, headers: { ...(init.headers || {}), Authorization: `Bearer ${session?.access_token}`, "Content-Type": "application/json" } });
    },
    [supabase]
  );

  const load = useCallback(async () => {
    setError("");
    try {
      const res = await authedFetch("/api/admin/checkin/schedule");
      const j = await res.json();
      if (!res.ok) throw new Error(j.error || "Could not load the schedule.");
      setData(j);
      setSched(j.schedule);
    } catch (e) {
      setError(e.message);
    }
  }, [authedFetch]);
  useEffect(() => {
    if (canReview) load();
  }, [canReview, load]);

  async function save() {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const res = await authedFetch("/api/admin/checkin/schedule", { method: "POST", body: JSON.stringify({ action: "save", schedule: sched, confirm }) });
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

  if (!canReview) {
    return (
      <div className="view">
        <div className="notice danger">Only verification staff or a system admin can open the send schedule.</div>
      </div>
    );
  }
  if (!sched) {
    return (
      <div className="view">
        {error ? <div className="notice danger">{error}</div> : <div className="empty-state">Loading the schedule…</div>}
      </div>
    );
  }

  const set = (patch) => setSched((s) => ({ ...s, ...patch }));
  const toggleDay = (d) => set({ days: sched.days.includes(d) ? sched.days.filter((x) => x !== d) : [...sched.days, d].sort() });
  const toggleCampaign = (id) => set({ campaign_ids: sched.campaign_ids.includes(id) ? sched.campaign_ids.filter((x) => x !== id) : [...sched.campaign_ids, id] });
  const last = data.last_run;
  const queuedTicked = data.campaigns.filter((c) => sched.campaign_ids.includes(c.id)).reduce((a, c) => a + c.queued, 0);
  const pill = { border: "1px solid #dde1e7", borderRadius: 999, padding: "5px 12px", background: "#fff", cursor: "pointer", fontSize: 13 };
  const pillOn = { ...pill, background: "#0b5fff", borderColor: "#0b5fff", color: "#fff" };

  return (
    <div className="view">
      <Link href="/admin/checkin" className="btn btn-sm" style={{ marginBottom: 12, display: "inline-flex" }}>
        ← Back to Check-in Emails
      </Link>
      <div className="view-header">
        <div>
          <h1>Send Schedule</h1>
          <p>Queued check-in emails go out by themselves in each coach's own morning, a few at a time, instead of all at once.</p>
        </div>
      </div>

      {error && <div className="notice danger" style={{ marginBottom: 12 }}>{error}</div>}
      {notice && <div className="notice" style={{ marginBottom: 12 }}>{notice}</div>}

      <div className="card" style={{ padding: "12px 14px", marginBottom: 12 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
          <div>
            <strong style={{ fontSize: 16 }}>Scheduled sending is {data.schedule.enabled ? "ON" : "OFF"}</strong>
            <div style={{ fontSize: 12.5, color: "#697386" }}>
              {data.schedule.enabled ? data.summary : "Nothing goes out by itself until you turn it on below."}
            </div>
          </div>
          <div style={{ fontSize: 13 }}>
            Sent in the last 24 hours: <strong>{n(data.sent_last_24h)}</strong> of <strong>{n(data.schedule.daily_cap)}</strong> allowed
          </div>
        </div>
        {last && (
          <div style={{ fontSize: 12.5, color: "#444", marginTop: 8, paddingTop: 8, borderTop: "1px solid #eef0f3" }}>
            Last run {ago(last.at)}: {last.note}
            {last.by_state && Object.keys(last.by_state).length > 0 ? ` (${Object.entries(last.by_state).map(([s, c]) => `${s} ${c}`).join(", ")})` : ""}
          </div>
        )}
        <div style={{ fontSize: 12.5, color: "#697386", marginTop: 6 }}>
          Windows open right now in: {data.open_now.length ? data.open_now.join(", ") : "no state (outside the chosen days and hours)"}
        </div>
      </div>

      <div className="card" style={{ padding: "12px 14px", marginBottom: 12 }}>
        <strong>1. Which days?</strong>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap", margin: "8px 0 14px" }}>
          {DAY_NAMES.map((d, i) => (
            <button key={d} type="button" style={sched.days.includes(i) ? pillOn : pill} onClick={() => toggleDay(i)}>
              {d}
            </button>
          ))}
        </div>

        <strong>2. What time of day?</strong>
        <div style={{ fontSize: 12.5, color: "#697386", margin: "2px 0 6px" }}>Always the coach's own local time, so a Texas coach and a Washington coach each get it in their own morning.</div>
        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginBottom: 14 }}>
          <select value={sched.start_hour} onChange={(e) => set({ start_hour: Number(e.target.value) })} style={{ border: "1px solid #dde1e7", borderRadius: 7, padding: "5px 8px" }}>
            {HOURS.map((h) => (
              <option key={h} value={h}>
                {hourLabel(h)}
              </option>
            ))}
          </select>
          <span>to</span>
          <select value={sched.end_hour} onChange={(e) => set({ end_hour: Number(e.target.value) })} style={{ border: "1px solid #dde1e7", borderRadius: 7, padding: "5px 8px" }}>
            {HOURS.concat([22]).map((h) => (
              <option key={h} value={h}>
                {hourLabel(h)}
              </option>
            ))}
          </select>
          <span style={{ fontSize: 12.5, color: "#697386" }}>Sending runs five times a day, so mornings are covered coast to coast.</span>
        </div>

        <strong>3. How many per day?</strong>
        <div style={{ fontSize: 12.5, color: "#697386", margin: "2px 0 6px" }}>
          A cap in any 24 hours, counting every real send (manual ones too). A newer sending domain does best with a steady 30 to 60 a day that you raise slowly.
        </div>
        <input
          type="number"
          min={1}
          max={150}
          value={sched.daily_cap}
          onChange={(e) => set({ daily_cap: Number(e.target.value) })}
          style={{ border: "1px solid #dde1e7", borderRadius: 7, padding: "5px 8px", width: 90 }}
          aria-label="Daily cap"
        />
      </div>

      <div className="card" style={{ padding: "12px 14px", marginBottom: 12 }}>
        <strong>4. Which campaigns may send automatically?</strong>
        <div style={{ fontSize: 12.5, color: "#697386", margin: "2px 0 8px" }}>
          Only ticked campaigns are touched. A campaign in test mode can't be ticked: switch it to real sending on the Check-in page first.
        </div>
        {data.campaigns.length === 0 && <div style={{ fontSize: 13 }}>No campaigns yet.</div>}
        {data.campaigns.map((c) => {
          const zones = Object.entries(c.by_zone).map(([z, k]) => `${z} ${k}`).join(", ");
          const disabled = c.test_mode !== false || c.status === "done";
          return (
            <label key={c.id} style={{ display: "flex", gap: 8, alignItems: "flex-start", padding: "6px 0", borderTop: "1px solid #eef0f3", opacity: disabled ? 0.55 : 1 }}>
              <input type="checkbox" disabled={disabled} checked={sched.campaign_ids.includes(c.id)} onChange={() => toggleCampaign(c.id)} style={{ marginTop: 3 }} />
              <span style={{ fontSize: 13 }}>
                <strong>{c.name}</strong> <span style={{ color: "#697386" }}>· {c.state_filter || "all states"} · {c.status}{c.test_mode !== false ? " · TEST MODE" : ""}</span>
                <div style={{ fontSize: 12.5, color: "#697386" }}>
                  {n(c.queued)} queued{zones ? ` (${zones})` : ""}
                </div>
              </span>
            </label>
          );
        })}
      </div>

      <div className="card" style={{ padding: "12px 14px", marginBottom: 12, background: sched.enabled ? "#fff8e8" : "#f7f8fa" }}>
        <label style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 14, fontWeight: 600 }}>
          <input type="checkbox" checked={sched.enabled} onChange={(e) => set({ enabled: e.target.checked })} />
          Turn scheduled sending ON
        </label>
        {sched.enabled && (
          <>
            <div style={{ fontSize: 12.5, margin: "8px 0" }}>
              From the next window on, up to {n(sched.daily_cap)} emails a day will go out to the {n(queuedTicked)} queued schools in the ticked campaigns, with no click from you. Pause any campaign on the Check-in page, or untick it here, to stop it.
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
