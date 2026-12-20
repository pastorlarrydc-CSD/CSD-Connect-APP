"use client";

// Bounce Desk -- every email address that bounced, in one place, with a way to fix it.
//
//   * The list comes from what Resend reports (the webhook records each bounce; "Sync from Resend"
//     asks Resend for anything the webhook missed) plus the bounces logged by Bounce Intake.
//   * Each bounce shows WHY it bounced in plain English, and a "Fix" panel with ranked replacement
//     addresses, a mail-server check, ready-made searches, and an edit form.
//   * "Ask the AD": when a coach uses a personal email, the school's athletic director can tell us who
//     the coach is and which email to use. The button queues a short email to the AD (it sends nothing
//     by itself); the AD's one-minute answer comes back onto the row, ready to use.
//   * Every row shows the OTHER ways to reach the school (AD email, coach cell, school office, coach X,
//     Facebook), and the Fix panel can save the coach's X and Facebook or mark "no social media found".
//     A filter shows the schools with no other way in, or no social media looked up yet.
//   * A fixed address moves along: Open -> Fixed -> Queued -> Re-sent. Queueing sends nothing; real
//     sending still happens from Check-in Emails, in small batches.
//
// Data goes through /api/admin/bounce-desk (reviewer-only).
import { useState, useEffect, useCallback } from "react";
import Link from "next/link";
import { getSupabaseBrowserClient } from "@/lib/supabase/client";
import { useAuth } from "@/lib/auth-context";

const n = (x) => Number(x || 0).toLocaleString("en-US");
const VACANT_SOURCE = "Head Coach Unassigned (vacant)";
const NOEMAIL_SOURCE = "Coach email missing (none on file)";
const STAGES = [
  { key: "open", label: "Open", color: "#b3261e", hint: "Still has the address that bounced" },
  { key: "fixed", label: "Fixed", color: "#b8860b", hint: "New address saved, not emailed yet" },
  { key: "queued", label: "Queued", color: "#1c5fb3", hint: "Waiting in a campaign to be sent" },
  { key: "resent", label: "Re-sent", color: "#1e7145", hint: "A new email went to the corrected address" },
  { key: "confirmed", label: "Kept", color: "#5b6b86", hint: "Checked and correct. The bounce was a delivery block" },
  { key: "closed", label: "Closed", color: "#8a8f9c", hint: "School closed or no football program. Nothing to fix" },
];
const CONF = { high: ["#1e7145", "#e6f0ea"], medium: ["#8a6a12", "#fdf0d5"], low: ["#697386", "#eef0f3"] };
const HOW = [
  ["found", "Found it on a school page"],
  ["confirmed", "Confirmed by phone or by the coach"],
  ["guess", "Pattern guess (not confirmed)"],
  ["ad_reply", "Told to us by the AD or the coach (Ask-the-AD reply)"],
  ["other", "Typed in by hand"],
];

function when(s) {
  if (!s) return "";
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}
function csvCell(v) {
  const s = String(v == null ? "" : v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export default function BounceDeskPage() {
  const supabase = getSupabaseBrowserClient();
  const { profile } = useAuth();
  const canReview = profile?.role === "verifier" || profile?.role === "sysadmin";

  const [data, setData] = useState(null);
  const [q, setQ] = useState("");
  const [qLive, setQLive] = useState("");
  const [state, setState] = useState("");
  const [stage, setStage] = useState("open");
  const [source, setSource] = useState("checkin");
  const [sort, setSort] = useState("recent");
  const [askF, setAskF] = useState("all");
  const [routeF, setRouteF] = useState("all");
  const [bulk, setBulk] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState("");
  const [openKey, setOpenKey] = useState("");

  const authedFetch = useCallback(
    async (url, init = {}) => {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      return fetch(url, { ...init, headers: { ...(init.headers || {}), Authorization: `Bearer ${session?.access_token}`, "Content-Type": "application/json" } });
    },
    [supabase]
  );

  const post = useCallback(
    async (action, extra = {}) => {
      const res = await authedFetch("/api/admin/bounce-desk", { method: "POST", body: JSON.stringify({ action, ...extra }) });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(j.error || "Something went wrong.");
      return j;
    },
    [authedFetch]
  );

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const qs = new URLSearchParams({ source, stage, state, q: qLive, sort, ask: askF, route: routeF });
      const res = await authedFetch(`/api/admin/bounce-desk?${qs.toString()}`);
      const j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(j.error || "Could not load the list.");
      setData(j);
    } catch (e) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  }, [authedFetch, source, stage, state, qLive, sort, askF, routeF]);

  useEffect(() => {
    if (canReview) load();
  }, [canReview, load]);
  useEffect(() => {
    const t = setTimeout(() => setQLive(q.trim()), 350);
    return () => clearTimeout(t);
  }, [q]);

  async function syncResend() {
    setBusy("sync");
    setError("");
    setNotice("");
    try {
      const j = await post("sync_resend");
      const parts = Object.entries(j.stats || {}).map(([k, v]) => `${n(v)} ${k}`);
      setNotice(
        j.note ||
          `Checked ${n(j.checked)} emails in Resend (${n(j.matched)} are check-in emails: ${parts.join(", ") || "none"}). ${
            j.found.length ? `Found ${n(j.found.length)} bounce${j.found.length === 1 ? "" : "s"} the webhook had missed.` : "No missed bounces."
          }`
      );
      await load();
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy("");
    }
  }

  async function queueFixed(campaignId) {
    setBusy(`queue-${campaignId}`);
    setError("");
    setNotice("");
    try {
      const res = await authedFetch("/api/admin/checkin", { method: "POST", body: JSON.stringify({ action: "requeue_corrected", campaign_id: campaignId, dry_run: false }) });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(j.error || "Could not queue them.");
      setNotice(`Queued ${n(j.queued)} corrected ${j.queued === 1 ? "address" : "addresses"} in "${j.campaign_name}" (${j.test_mode ? "test mode" : "LIVE"}). Nothing was sent. Go to Check-in Emails to send them in a small batch.`);
      await load();
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy("");
    }
  }

  // Ask the ADs about every open head-coach row on screen. First a dry run that only counts.
  async function askBulk(dryRun) {
    const items = (data?.rows || []).filter((r) => r.stage === "open" && r.field === "hc_email").map((r) => ({ school_id: r.school_id, bounced: r.bounced_email }));
    if (!items.length) return setError("No open head-coach rows on screen. Set Stage to Open first.");
    setBusy("bulk");
    setError("");
    setNotice("");
    try {
      const j = await post("ask_ad_bulk", { items, dry_run: dryRun });
      if (dryRun) {
        setBulk(j);
      } else {
        setBulk(null);
        setNotice(
          `Queued ${n(j.queued)} email${j.queued === 1 ? "" : "s"} to athletic directors in "${j.campaign_name}" (${j.test_mode ? "TEST MODE: nothing goes to a real AD yet" : "LIVE"})${j.reminders ? `, including ${n(j.reminders)} reminder${j.reminders === 1 ? "" : "s"}` : ""}. Nothing was sent. Open Check-in Emails to preview and send them in a small batch.`
        );
        await load();
      }
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy("");
    }
  }

  function exportCsv() {
    const rows = (data?.rows || []).filter((r) => r.stage === "open");
    const head = ["School", "City", "State", "Coach", "Bounced address", "Why", "Coach cell", "School office", "AD", "AD email", "Athletics site"];
    const lines = [head.join(",")].concat(
      rows.map((r) => [r.school, r.city, r.state, r.vacant ? "" : r.coach, r.vacant ? "" : r.bounced_email, r.reason.headline, r.hc_cell, r.hc_office, r.ad_name, r.ad_email, r.athletics_url].map(csvCell).join(","))
    );
    const blob = new Blob([lines.join("\n")], { type: "text/csv" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `open-bounces-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  const totals = data?.counts || { open: 0, fixed: 0, queued: 0, resent: 0, confirmed: 0, closed: 0, total: 0 };
  const done = totals.fixed + totals.queued + totals.resent + totals.confirmed;
  const workable = totals.total - totals.closed;
  const pct = workable > 0 ? Math.round((done / workable) * 100) : 0;

  if (!canReview) return <div className="view"><p>Only verification staff or a system admin can use the Bounce Desk.</p></div>;

  return (
    <div className="view">
      <Link href="/admin" style={{ fontSize: 13 }}>← Back to Admin</Link>
      <div className="view-header">
        <div>
          <h1>Bounce Desk</h1>
          <p>Every address that bounced, why it bounced, and the quickest way to find the right one. Nothing is emailed from this page.</p>
        </div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <button type="button" className="btn btn-sm btn-gold" disabled={!!busy} onClick={syncResend}>{busy === "sync" ? "Asking Resend..." : "Sync from Resend"}</button>
          <button type="button" className="btn btn-sm" onClick={exportCsv} disabled={!data}>Export open list (CSV)</button>
          <Link href="/admin/checkin" className="btn btn-sm">Check-in Emails</Link>
          <Link href="/admin/bounce-intake" className="btn btn-sm">Bounce Intake</Link>
        </div>
      </div>

      {error && <div className="notice danger" style={{ marginBottom: 12 }}>{error}</div>}
      {notice && <div className="notice info" style={{ marginBottom: 12 }}>{notice}</div>}

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(170px,1fr))", gap: 14, marginBottom: 12 }}>
        {STAGES.map((s) => (
          <button
            key={s.key}
            type="button"
            className="card stat-card"
            onClick={() => setStage(stage === s.key ? "all" : s.key)}
            style={{ textAlign: "left", borderTop: `4px solid ${s.color}`, outline: stage === s.key ? `2px solid ${s.color}` : "none", cursor: "pointer" }}
          >
            <span className="label">{s.label}</span>
            <span className="num" style={{ color: s.color }}>{n(totals[s.key])}</span>
            <span className="sub">{s.hint}</span>
          </button>
        ))}
      </div>
      <div style={{ marginBottom: 14 }}>
        <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, color: "#697386", marginBottom: 3 }}>
          <span>{pct}% of these bounces are handled (new address or confirmed correct)</span>
          <span>{n(done)} of {n(workable)}{totals.closed ? ` (${n(totals.closed)} closed schools not counted)` : ""}</span>
        </div>
        <div style={{ height: 8, background: "#eef0f3", borderRadius: 6, overflow: "hidden" }}>
          <div style={{ width: `${pct}%`, height: "100%", background: "#1e7145" }} />
        </div>
      </div>

      {(() => {
        const ac = data?.ask_counts || { none: 0, queued: 0, waiting: 0, answered: 0 };
        const chips = [
          ["answered", `AD answered (${n(ac.answered)})`, "#1e7145"],
          ["waiting", `Asked, waiting (${n(ac.waiting)})`, "#8a6a12"],
          ["queued", `Queued to send (${n(ac.queued)})`, "#1c5fb3"],
          ["none", `Not asked yet (${n(ac.none)})`, "#5b6b86"],
        ];
        return (
          <div className="card" style={{ padding: 12, marginBottom: 12 }}>
            <div style={{ fontSize: 13, marginBottom: 6 }}>
              <strong>Ask the AD.</strong> Many coaches use a personal email that bounces. The athletic director usually knows the coach and the email they check. One tap queues a short email to the AD (nothing is sent from here), and the answer lands on the row, ready to use.
            </div>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
              {chips.map(([k, label, color]) => (
                <button key={k} type="button" className="btn btn-sm" onClick={() => { setAskF(askF === k ? "all" : k); setStage("open"); }} style={askF === k ? { outline: `2px solid ${color}` } : {}}>
                  <span style={{ color }}>{label}</span>
                </button>
              ))}
              {(() => {
                const v = (data?.sources || []).find((s) => s.name === VACANT_SOURCE);
                return v ? (
                  <button type="button" className="btn btn-sm" onClick={() => { setSource(VACANT_SOURCE); setStage("open"); setAskF("all"); setState(""); setQ(""); }} style={source === VACANT_SOURCE ? { outline: "2px solid #8a6a12" } : {}}>
                    <span style={{ color: "#8a6a12" }}>Head Coach Unassigned ({n(v.n)})</span>
                  </button>
                ) : null;
              })()}
              {(() => {
                const v = (data?.sources || []).find((s) => s.name === NOEMAIL_SOURCE);
                return v ? (
                  <button type="button" className="btn btn-sm" onClick={() => { setSource(NOEMAIL_SOURCE); setStage("open"); setAskF("all"); setState(""); setQ(""); }} style={source === NOEMAIL_SOURCE ? { outline: "2px solid #8a6a12" } : {}}>
                    <span style={{ color: "#8a6a12" }}>Coach, no email on file ({n(v.n)})</span>
                  </button>
                ) : null;
              })()}
              <button type="button" className="btn btn-sm btn-primary" disabled={!!busy} onClick={() => askBulk(true)}>{busy === "bulk" ? "Checking..." : "Ask the ADs for the open rows shown"}</button>
            </div>
            {bulk && (
              <div style={{ marginTop: 10, fontSize: 13 }}>
                <div>
                  <strong>{n(bulk.eligible.length)}</strong> AD email{bulk.eligible.length === 1 ? "" : "s"} can be queued{bulk.eligible.some((e) => e.reminder) ? ` (${n(bulk.eligible.filter((e) => e.reminder).length)} of them reminders)` : ""}. <strong>{n(bulk.skipped.length)}</strong> skipped.
                </div>
                {bulk.eligible.length > 0 && (
                  <div style={{ margin: "6px 0", color: "#3c4658" }}>
                    {bulk.eligible.slice(0, 40).map((e) => `${e.school} → ${e.ad_email}`).join("; ")}
                    {bulk.eligible.length > 40 ? `; and ${n(bulk.eligible.length - 40)} more` : ""}
                  </div>
                )}
                {bulk.skipped.length > 0 && (
                  <details style={{ margin: "6px 0" }}>
                    <summary style={{ cursor: "pointer" }}>Why {n(bulk.skipped.length)} were skipped</summary>
                    <div style={{ color: "#697386" }}>{bulk.skipped.slice(0, 80).map((e) => <div key={e.school_id}>{e.school}: {e.why}</div>)}</div>
                  </details>
                )}
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                  {bulk.eligible.length > 0 && <button type="button" className="btn btn-sm btn-primary" disabled={!!busy} onClick={() => askBulk(false)}>Queue {n(bulk.eligible.length)} (sends nothing)</button>}
                  <button type="button" className="btn btn-sm" onClick={() => setBulk(null)}>Never mind</button>
                </div>
              </div>
            )}
          </div>
        );
      })()}

      {(data?.ready_campaigns || []).map((c) => (
        <div key={c.campaign_id} className="notice" style={{ marginBottom: 12, display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
          <span><strong>{n(c.n)}</strong> corrected {c.n === 1 ? "address is" : "addresses are"} ready to put back in line for the check-in email.</span>
          <button type="button" className="btn btn-sm btn-primary" disabled={!!busy} onClick={() => queueFixed(c.campaign_id)}>{busy === `queue-${c.campaign_id}` ? "Queuing..." : "Queue them (sends nothing)"}</button>
        </div>
      ))}

      {(data?.domains || []).length > 0 && (
        <div className="card" style={{ padding: 12, marginBottom: 12 }}>
          <div style={{ fontSize: 13, marginBottom: 6 }}><strong>Same-district clusters.</strong> Several dead addresses on one domain usually means the district changed how it builds addresses, or moved to a new domain. Fix the pattern once and the rest follow.</div>
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            {data.domains.map((d) => (
              <button key={d.domain} type="button" className="btn btn-sm" onClick={() => { setQ(d.domain); setStage("open"); }}>
                {d.domain} <strong>{d.count}</strong>
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="filters">
        <div className="field" style={{ flex: "1 1 220px" }}>
          <label>Search</label>
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="School, coach, city, address, or domain" style={{ width: "100%" }} />
        </div>
        <div className="field">
          <label>State</label>
          <select value={state} onChange={(e) => setState(e.target.value)}>
            <option value="">All</option>
            {(data?.states || []).map((s) => <option key={s} value={s}>{s}</option>)}
          </select>
        </div>
        <div className="field">
          <label>Stage</label>
          <select value={stage} onChange={(e) => setStage(e.target.value)}>
            <option value="all">All</option>
            {STAGES.map((s) => <option key={s.key} value={s.key}>{s.label}</option>)}
          </select>
        </div>
        <div className="field">
          <label>Sort</label>
          <select value={sort} onChange={(e) => setSort(e.target.value)}>
            <option value="recent">Newest first</option>
            <option value="school">School A to Z</option>
            <option value="school_desc">School Z to A</option>
            <option value="state">State, then school A to Z</option>
            <option value="coach">Coach last name A to Z</option>
          </select>
        </div>
        <div className="field">
          <label>AD asked?</label>
          <select value={askF} onChange={(e) => setAskF(e.target.value)}>
            <option value="all">All</option>
            <option value="none">Not asked yet</option>
            <option value="queued">Queued to send</option>
            <option value="waiting">Asked, waiting</option>
            <option value="answered">AD answered</option>
          </select>
        </div>
        <div className="field">
          <label>Other ways in</label>
          <select value={routeF} onChange={(e) => { setRouteF(e.target.value); if (e.target.value !== "all") setStage("open"); }}>
            <option value="all">All</option>
            <option value="none">No other way in ({n(data?.route_counts?.none)})</option>
            <option value="nosocial">No X, Facebook or Instagram looked up yet ({n(data?.route_counts?.nosocial)})</option>
          </select>
        </div>
        <div className="field">
          <label>Where it bounced</label>
          <select value={source} onChange={(e) => setSource(e.target.value)}>
            <option value="checkin">Check-in emails (Resend)</option>
            <option value="all">Everything</option>
            {(data?.sources || []).filter((s) => s.name !== "Coach check-in").map((s) => <option key={s.name} value={s.name}>{s.name} ({n(s.n)})</option>)}
          </select>
        </div>
      </div>

      {loading && !data && <p>Loading...</p>}
      {data && data.matched === 0 && <div className="empty-state">Nothing matches. {stage === "open" ? "No open bounces here." : ""}</div>}
      {data && data.matched > data.shown && <div className="notice" style={{ marginBottom: 10 }}>Showing the first {n(data.shown)} of {n(data.matched)}. Narrow it with the search or a state.</div>}

      {(data?.rows || []).map((r) => (
        <Row
          key={r.key}
          row={r}
          open={openKey === r.key}
          onToggle={() => setOpenKey(openKey === r.key ? "" : r.key)}
          post={post}
          authedFetch={authedFetch}
          onSaved={async (msg) => { setNotice(msg); setOpenKey(""); await load(); }}
          onError={setError}
        />
      ))}
    </div>
  );
}

function Chip({ text, fg, bg }) {
  return <span style={{ display: "inline-block", padding: "2px 8px", borderRadius: 20, fontSize: 11, fontWeight: 700, color: fg, background: bg, whiteSpace: "nowrap" }}>{text}</span>;
}

// The other ways to reach this school besides the coach's email. Green = we have it; gray = we don't.
// The X, Facebook and Instagram chips open the profile in a new tab when we have the link.
function RouteChips({ r }) {
  const rt = r.routes || {};
  const on = { fg: "#1e7145", bg: "#e6f0ea" };
  const off = { fg: "#8a93a3", bg: "#f1f2f5" };
  const pill = (text, has, href) => {
    const c = has ? on : off;
    const style = { display: "inline-block", padding: "1px 7px", borderRadius: 20, fontSize: 11, fontWeight: 700, color: c.fg, background: c.bg, whiteSpace: "nowrap", textDecoration: "none" };
    if (has && href) return <a key={text} href={href} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()} style={style}>{text}</a>;
    return <span key={text} style={style}>{has ? "" : "no "}{text}</span>;
  };
  return (
    <div style={{ display: "flex", gap: 4, flexWrap: "wrap", alignItems: "center", marginTop: 4 }}>
      {pill("AD email", rt.ad)}
      {pill("cell", rt.cell)}
      {pill("office", rt.office)}
      {pill("X", rt.x, rt.x_url)}
      {pill("Facebook", rt.fb, rt.fb_url)}
      {pill("Instagram", rt.ig, rt.ig_url)}
      {r.social_not_available && !rt.x && !rt.fb && !rt.ig && <span style={{ fontSize: 11, color: "#697386" }}>(checked: no social media found)</span>}
      {rt.none && <span style={{ fontSize: 11, fontWeight: 700, color: "#b3261e" }}>No other way in</span>}
    </div>
  );
}

function Row({ row: r, open, onToggle, post, authedFetch, onSaved, onError }) {
  const stg = STAGES.find((s) => s.key === r.stage) || STAGES[0];
  const [info, setInfo] = useState(null);
  const [loadingInfo, setLoadingInfo] = useState(false);
  const [form, setForm] = useState(null);
  const [how, setHow] = useState("found");
  const [saving, setSaving] = useState(false);
  const [site, setSite] = useState(null);
  const [siteBusy, setSiteBusy] = useState(false);

  useEffect(() => {
    if (!open || info || loadingInfo) return;
    setLoadingInfo(true);
    post("candidates", { school_id: r.school_id, field: r.field, bounced: r.bounced_email, reason: r.raw_reason || (r.source === "Coach check-in" ? "" : "hard bounce") })
      .then((j) => {
        setInfo(j);
        setForm({
          hc_first_name: r.vacant ? "" : j.school.hc_first_name, hc_last_name: r.vacant ? "" : j.school.hc_last_name, hc_cell: j.school.hc_cell, hc_office: j.school.hc_office,
          ad_name: j.school.ad_name, ad_email: r.field === "ad_email" ? "" : j.school.ad_email,
          hc_twitter: j.school.hc_twitter || "", hc_facebook: j.school.hc_facebook || "", hc_instagram: j.school.hc_instagram || "", hudl_team_url: j.school.hudl_team_url || "", social_none: !!j.school.social_not_available,
          email: r.stage === "open" ? "" : r.current_email,
        });
      })
      .catch((e) => onError(e.message))
      .finally(() => setLoadingInfo(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const set = (k, v) => setForm((f) => ({ ...f, [k]: v }));
  const use = (email, source) => {
    set("email", email);
    if (source === "district-pattern" || source === "pattern-longshot") setHow("guess");
    else if (source === "site") setHow("found");
    else setHow("other");
  };

  async function findOnSite() {
    setSiteBusy(true);
    try {
      const res = await authedFetch("/api/admin/needs-review/find-email", { method: "POST", body: JSON.stringify({ school_id: r.school_id }) });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(j.error || "Could not read the school's pages.");
      setSite(j);
    } catch (e) {
      onError(e.message);
    } finally {
      setSiteBusy(false);
    }
  }

  async function save() {
    if (!form) return;
    const fields = { hc_first_name: form.hc_first_name, hc_last_name: form.hc_last_name, hc_cell: form.hc_cell, hc_office: form.hc_office, ad_name: form.ad_name };
    const emailBlank = !clean(form.email);
    // Adding just the AD (name and/or email) is allowed with the email box left empty; the bounced address is then left alone.
    const s0 = (info && info.school) || {};
    const adChanged = clean(form.ad_name) !== clean(s0.ad_name) || (r.field !== "ad_email" && clean(form.ad_email) !== clean(s0.ad_email));
    // A vacant school keeps "Head Coach Unassigned" until a real name is typed (blank boxes must not wipe it).
    if (r.vacant && !clean(form.hc_first_name) && !clean(form.hc_last_name)) { delete fields.hc_first_name; delete fields.hc_last_name; }
    if (!emailBlank) fields[r.field] = form.email;
    if (r.field !== "ad_email") fields.ad_email = form.ad_email;
    // Social media: only send what you actually changed, so an old odd value is never rejected by accident.
    let socialChanged = false;
    if (clean(form.hc_twitter) !== clean(s0.hc_twitter)) { fields.hc_twitter = form.hc_twitter; socialChanged = true; }
    if (clean(form.hc_facebook) !== clean(s0.hc_facebook)) { fields.hc_facebook = form.hc_facebook; socialChanged = true; }
    if (clean(form.hc_instagram) !== clean(s0.hc_instagram)) { fields.hc_instagram = form.hc_instagram; socialChanged = true; }
    if (clean(form.hudl_team_url) !== clean(s0.hudl_team_url)) { fields.hudl_team_url = form.hudl_team_url; socialChanged = true; }
    if (!!form.social_none !== !!s0.social_not_available) { fields.social_not_available = !!form.social_none; socialChanged = true; }
    if (emailBlank && !adChanged && !socialChanged) return onError("Type or pick the new email address first, or use \"No working address\". To add only the athletic director, the coach's X, Facebook or Instagram, or the Hudl page, fill those boxes in and save.");
    if (!emailBlank && r.stage === "open" && !r.vacant && clean(form.email).toLowerCase() === r.bounced_email) return onError("That is the same address that bounced. If you checked and it is correct, use \"This address is correct: keep it\".");
    setSaving(true);
    try {
      const j = await post("save", { school_id: r.school_id, field: r.field, bounced: r.bounced_email, how, fields });
      const shared = j.shared_email?.length ? ` Heads-up: that address is also on ${j.shared_email.map((s) => `${s.name} (${s.city}, ${s.state})`).join("; ")}.` : "";
      await onSaved(`Saved ${r.school}. ${j.lifted_flag ? "Its Needs Review flag was lifted, so it can be re-sent. " : ""}Changed: ${j.changed.join(", ")}.${shared}`);
    } catch (e) {
      onError(e.message);
    } finally {
      setSaving(false);
    }
  }

  const ask = r.ask || null;
  const answered = ask && ask.answer && ask.answer.status === "pending" ? ask.answer : null;
  const sentDays = ask && ask.sent_at ? Math.floor((Date.now() - Date.parse(ask.sent_at)) / 86400000) : null;

  async function askAd(isReminder) {
    setSaving(true);
    try {
      const j = await post("ask_ad", { school_id: r.school_id, bounced: r.bounced_email });
      await onSaved(
        `Queued ${isReminder ? "a reminder" : "the email"} to ${r.ad_name || "the AD"} (${r.ad_email}) for ${r.school} in "${j.campaign_name}" (${j.test_mode ? "TEST MODE: nothing goes to a real AD yet" : "LIVE"}). Nothing was sent. Open Check-in Emails to preview and send it.`
      );
    } catch (e) {
      onError(e.message);
    } finally {
      setSaving(false);
    }
  }

  function useAnswer() {
    const p = answered?.proposed || {};
    setForm((f) => ({
      ...f,
      email: p.hc_email || f.email,
      hc_first_name: p.hc_first_name || f.hc_first_name,
      hc_last_name: p.hc_last_name || f.hc_last_name,
      hc_cell: p.hc_cell || f.hc_cell,
      hc_twitter: p.hc_twitter || f.hc_twitter,
      hc_facebook: p.hc_facebook || f.hc_facebook,
      hc_instagram: p.hc_instagram || f.hc_instagram,
      social_none: p.hc_twitter || p.hc_facebook || p.hc_instagram ? false : f.social_none,
    }));
    setHow("ad_reply");
  }

  async function closeNoFootball() {
    if (!window.confirm(`Mark ${r.school} closed as "no football program"? It stays in the database (not deleted) and leaves the lists.`)) return;
    setSaving(true);
    try {
      await post("close_school", { school_id: r.school_id, category: "football_discontinued", reason: "No Football Program" });
      await onSaved(`Closed ${r.school} as no football program.`);
    } catch (e) {
      onError(e.message);
    } finally {
      setSaving(false);
    }
  }

  async function keepIt() {
    if (!window.confirm(`Keep ${r.bounced_email} on ${r.school}? Only do this if you checked that it is the right address (athletics site, a phone call). The bounce will be marked confirmed.`)) return;
    setSaving(true);
    try {
      await post("confirm_same", { school_id: r.school_id, field: r.field, bounced: r.bounced_email });
      await onSaved(`Kept ${r.bounced_email} on ${r.school} and marked the bounce as checked and correct. That address will still be skipped by email sends, so reach this coach by phone or text, or ask the school's tech staff to allow our email.`);
    } catch (e) {
      onError(e.message);
    } finally {
      setSaving(false);
    }
  }

  async function removeIt() {
    if (!window.confirm(`Take ${r.bounced_email} off ${r.school}? The school will be flagged Needs Review so someone finds a working address.`)) return;
    setSaving(true);
    try {
      await post("remove", { school_id: r.school_id, field: r.field, bounced: r.bounced_email });
      await onSaved(`Removed the dead address from ${r.school} and flagged it Needs Review.`);
    } catch (e) {
      onError(e.message);
    } finally {
      setSaving(false);
    }
  }

  const inp = { width: "100%", boxSizing: "border-box", border: "1px solid #dde1e7", borderRadius: 7, padding: "7px 9px" };
  return (
    <div className="card" style={{ padding: 0, marginBottom: 8, borderLeft: `4px solid ${stg.color}` }}>
      <div onClick={onToggle} style={{ padding: "10px 14px", display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap", cursor: "pointer" }}>
        <div style={{ flex: "1 1 260px", minWidth: 0 }}>
          <div style={{ fontWeight: 700 }}>{r.school} <span style={{ fontWeight: 500, color: "#697386" }}>· {r.city ? `${r.city}, ` : ""}{r.state}</span></div>
          <div style={{ fontSize: 12.5, color: "#3c4658" }}>
            {r.field === "ad_email" ? `AD ${r.ad_name || ""}` : r.vacant ? "No head coach on file" : r.coach || "No coach name"} ·{" "}
            {r.noemail ? (
              <span style={{ color: "#8a6a12" }}>no email on file</span>
            ) : r.vacant ? (
              <span style={{ color: "#8a6a12" }}>{r.bounced_email ? `old address ${r.bounced_email} may belong to a former coach` : "no email on file"}</span>
            ) : (
              <span style={{ textDecoration: "line-through", color: "#93261e" }}>{r.bounced_email}</span>
            )}
            {r.stage !== "open" && <> → <strong>{r.current_email}</strong></>}
          </div>
          <RouteChips r={r} />
        </div>
        {answered ? (
          <Chip text="AD answered" fg="#fff" bg="#1e7145" />
        ) : ask && (ask.status === "queued" || ask.status === "sending") ? (
          <Chip text="AD email queued" fg="#1c5fb3" bg="#e6eefb" />
        ) : ask && ask.status === "sent" ? (
          <Chip text={`AD asked ${when(ask.sent_at)}`} fg="#8a6a12" bg="#fdf0d5" />
        ) : null}
        <Chip text={r.reason.headline} fg="#3c4658" bg="#eef0f3" />
        <Chip text={stg.label} fg="#fff" bg={stg.color} />
        <span style={{ fontSize: 12, color: "#697386", minWidth: 44 }}>{when(r.when)}</span>
        <span style={{ fontSize: 12, color: "#1c4f8f", fontWeight: 700 }}>{open ? "Close" : r.stage === "open" ? "Fix" : "Edit"}</span>
      </div>

      {open && (
        <div style={{ borderTop: "1px solid #eef0f3", padding: 14, background: "#fbfbfd" }}>
          {loadingInfo && <p style={{ margin: 0 }}>Checking the mail server and looking for replacements...</p>}
          {info && form && (
            <div style={{ display: "grid", gap: 14 }}>
              <div style={{ fontSize: 13 }}>
                <div><strong>{r.reason.headline}.</strong> {info.reason_meaning}</div>
                {info.reason_todo && <div style={{ color: "#3c4658" }}>{info.reason_todo}</div>}
                {r.is_closed && <div style={{ color: "#93261e" }}>This school is marked closed.</div>}
                {!r.vacant && !r.noemail && (
                <div style={{ marginTop: 4, color: info.bounced_domain_has_mail_server === false ? "#93261e" : "#697386" }}>
                  {info.bounced_domain_has_mail_server === false
                    ? `${r.domain} has no mail server. The domain is mistyped, retired, or the school moved to a new one.`
                    : info.bounced_domain_has_mail_server === true
                    ? `${r.domain} does take mail, so the mailbox itself is the problem.`
                    : `Could not check ${r.domain}.`}
                  {info.diagnosis.map((d) => ` ${d}`)}
                </div>
                )}
                {info.insight && <div style={{ marginTop: 4, color: "#1c4f8f" }}>{info.insight}</div>}
              </div>

              {r.field === "hc_email" && r.stage === "open" && (
                <div style={{ border: "1px solid #dfe7f3", background: "#f6f9fe", borderRadius: 10, padding: 12 }}>
                  <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 4 }}>Ask the athletic director</div>
                  {answered && answered.kind === "update" && (
                    <div style={{ fontSize: 13 }}>
                      <div style={{ color: "#1e7145", fontWeight: 700 }}>
                        {answered.proposed?.submitted_by === "coach" ? "The head coach" : answered.name || "The AD or school staff"} answered {when(answered.at)}:
                      </div>
                      <div style={{ margin: "4px 0" }}>
                        <strong>{[answered.proposed?.hc_first_name || r.hc_first_name, answered.proposed?.hc_last_name || r.hc_last_name].filter(Boolean).join(" ")}</strong> · {answered.proposed?.hc_email}
                        {answered.proposed?.hc_cell ? ` · cell ${answered.proposed.hc_cell}` : ""}
                        {answered.proposed?.hc_twitter ? ` · X ${answered.proposed.hc_twitter.replace(/^https?:\/\/(www\.)?x\.com\//, "@")}` : ""}
                        {answered.proposed?.hc_facebook ? " · Facebook link included" : ""}
                        {answered.proposed?.hc_instagram ? " · Instagram link included" : ""}
                      </div>
                      {answered.note && <div style={{ color: "#3c4658" }}>"{answered.note}"</div>}
                      <button type="button" className="btn btn-sm btn-primary" style={{ marginTop: 6 }} onClick={useAnswer}>Use their answer (then Save below)</button>
                    </div>
                  )}
                  {answered && answered.kind === "nofootball" && (
                    <div style={{ fontSize: 13 }}>
                      <div style={{ color: "#8a6a12", fontWeight: 700 }}>{answered.name || "The AD or school staff"} says there is no football program this season.</div>
                      {answered.note && <div style={{ color: "#3c4658", margin: "4px 0" }}>"{answered.note}"</div>}
                      <button type="button" className="btn btn-sm btn-danger" disabled={saving} style={{ marginTop: 6 }} onClick={closeNoFootball}>Close this school: no football program</button>
                    </div>
                  )}
                  {!answered && !r.ad_email && <div style={{ fontSize: 13, color: "#697386" }}>No athletic director email on file for this school. Try the searches below.</div>}
                  {!answered && r.ad_email && (!ask || ["bounced", "failed", "skipped"].includes(ask.status)) && (
                    <div style={{ fontSize: 13 }}>
                      {ask && ask.status === "bounced" ? (
                        <div style={{ color: "#93261e" }}>The email to {r.ad_email} bounced too. Find the AD's current address, or call the school office.</div>
                      ) : (
                        <>
                          <div style={{ color: "#3c4658", marginBottom: 6 }}>
                            {r.ad_name || "The athletic director"} ({r.ad_email}) can tell us who the coach is and which email to use. This queues a short email; nothing is sent from here.
                          </div>
                          <button type="button" className="btn btn-sm btn-primary" disabled={saving} onClick={() => askAd(false)}>Ask {r.ad_name || "the AD"}</button>
                        </>
                      )}
                    </div>
                  )}
                  {!answered && ask && (ask.status === "queued" || ask.status === "sending") && (
                    <div style={{ fontSize: 13, color: "#3c4658" }}>
                      Queued to {ask.to}. It goes out when you send it from <Link href="/admin/checkin" style={{ color: "#1c4f8f" }}>Check-in Emails</Link> (the "AD handoff - Bounce Desk" campaign; in test mode only you get a copy).
                    </div>
                  )}
                  {!answered && ask && ask.status === "sent" && (
                    <div style={{ fontSize: 13, color: "#3c4658" }}>
                      Sent to {ask.to}{sentDays != null ? `, ${sentDays} day${sentDays === 1 ? "" : "s"} ago` : ""}. No answer yet.
                      {sentDays != null && sentDays >= 4 && !ask.reminded && (
                        <div><button type="button" className="btn btn-sm" disabled={saving} style={{ marginTop: 6 }} onClick={() => askAd(true)}>Queue a reminder</button></div>
                      )}
                      {ask.reminded && sentDays != null && sentDays >= 4 && <div style={{ color: "#8a6a12" }}>A reminder already went out. A phone call to the school office is the next step.</div>}
                    </div>
                  )}
                </div>
              )}

              <div>
                <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 6 }}>Best guesses {info.domain_staff_count > 0 && <span style={{ fontWeight: 500, color: "#697386" }}>(learned from {n(info.domain_staff_count)} other staff on {r.domain})</span>}</div>
                {info.candidates.length === 0 && <div className="empty-state">No good guess. Use the searches below.</div>}
                {info.candidates.map((c) => (
                  <div key={c.email} style={{ display: "flex", gap: 8, alignItems: "center", padding: "5px 0", borderBottom: "1px solid #eef0f3", flexWrap: "wrap" }}>
                    <Chip text={c.confidence} fg={CONF[c.confidence][0]} bg={CONF[c.confidence][1]} />
                    <strong style={{ fontSize: 13 }}>{c.email}</strong>
                    <span style={{ fontSize: 12, color: "#697386", flex: "1 1 240px" }}>{c.why}</span>
                    <button type="button" className="btn btn-sm" onClick={() => use(c.email, c.source)}>Use this</button>
                  </div>
                ))}
              </div>

              <div>
                <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 6 }}>Look it up</div>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
                  {info.links.map((l) => (
                    <a key={l.label} className="btn btn-sm" href={l.url} target="_blank" rel="noopener noreferrer">{l.label}</a>
                  ))}
                  {r.field === "hc_email" && (
                    <button type="button" className="btn btn-sm btn-primary" onClick={findOnSite} disabled={siteBusy}>{siteBusy ? "Reading the school's pages..." : "Read the school's staff pages for me (email, X, Facebook and Instagram)"}</button>
                  )}
                </div>
                {site && (
                  <div style={{ marginTop: 8, fontSize: 13 }}>
                    {(site.social?.x?.length > 0 || site.social?.facebook?.length > 0 || site.social?.instagram?.length > 0) && (
                      <div style={{ marginBottom: 8 }}>
                        <div style={{ fontWeight: 700, marginBottom: 2 }}>X, Facebook and Instagram it found <span style={{ fontWeight: 500, color: "#697386" }}>(suggestions only: open each one to check it is really {site.coach || "the coach"})</span></div>
                        {[...(site.social.x || []), ...(site.social.facebook || []), ...(site.social.instagram || [])].map((c) => (
                          <div key={c.url} style={{ display: "flex", gap: 8, alignItems: "center", padding: "4px 0", flexWrap: "wrap" }}>
                            <Chip text={c.platform === "x" ? "X" : c.platform === "instagram" ? "Instagram" : "Facebook"} fg="#3c4658" bg="#eef0f3" />
                            <a href={c.url} target="_blank" rel="noopener noreferrer" style={{ fontWeight: 700, wordBreak: "break-all" }}>{c.url.replace(/^https?:\/\/(www\.)?/, "")}</a>
                            {c.name_match && <Chip text="coach's name appears" fg="#1e7145" bg="#e6f0ea" />}
                            {c.school_match && <Chip text="school's name appears" fg="#1e7145" bg="#e6f0ea" />}
                            {!c.name_match && <Chip text="coach's name not seen: could be the school's page" fg="#8a6a12" bg="#fdf0d5" />}
                            <span style={{ fontSize: 12, color: "#697386", flex: "1 1 200px" }}>{c.title ? `${c.title}` : c.snippet}</span>
                            <button type="button" className="btn btn-sm" onClick={() => { set(c.platform === "x" ? "hc_twitter" : c.platform === "instagram" ? "hc_instagram" : "hc_facebook", c.url); set("social_none", false); }}>Use this</button>
                          </div>
                        ))}
                      </div>
                    )}
                    {site.candidates?.length ? (
                      site.candidates.map((c) => (
                        <div key={c.email} style={{ display: "flex", gap: 8, alignItems: "center", padding: "4px 0", flexWrap: "wrap" }}>
                          <strong>{c.email}</strong>
                          <span style={{ fontSize: 12, color: "#697386", flex: "1 1 240px" }}>{c.strength === "strong" ? "Printed next to the coach's name" : "Found on a page"}{c.line ? `: "${String(c.line).slice(0, 110)}"` : ""}</span>
                          <button type="button" className="btn btn-sm" onClick={() => use(c.email, "site")}>Use this</button>
                        </div>
                      ))
                    ) : (
                      <div className="empty-state">No email printed next to {site.coach || "the coach"}'s name on the pages checked. {site.pattern_hint?.note || ""}</div>
                    )}
                  </div>
                )}
              </div>

              <div>
                <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 6 }}>Correct the record</div>
                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(190px,1fr))", gap: 8 }}>
                  <label style={{ fontSize: 12 }}>Coach first name<input style={inp} value={form.hc_first_name} onChange={(e) => set("hc_first_name", e.target.value)} /></label>
                  <label style={{ fontSize: 12 }}>Coach last name<input style={inp} value={form.hc_last_name} onChange={(e) => set("hc_last_name", e.target.value)} /></label>
                  <label style={{ fontSize: 12, gridColumn: "span 2" }}>
                    New {r.field === "ad_email" ? "AD" : "head coach"} email
                    <input style={{ ...inp, borderColor: "#1c5fb3", fontWeight: 700 }} value={form.email} onChange={(e) => set("email", e.target.value)} placeholder="name@school.org" />
                  </label>
                  <label style={{ fontSize: 12 }}>Coach cell<input style={inp} value={form.hc_cell} onChange={(e) => set("hc_cell", e.target.value)} /></label>
                  <label style={{ fontSize: 12 }}>School office<input style={inp} value={form.hc_office} onChange={(e) => set("hc_office", e.target.value)} /></label>
                  <label style={{ fontSize: 12 }}>AD name<input style={inp} value={form.ad_name} onChange={(e) => set("ad_name", e.target.value)} /></label>
                  {r.field !== "ad_email" && <label style={{ fontSize: 12 }}>AD email<input style={inp} value={form.ad_email} onChange={(e) => set("ad_email", e.target.value)} /></label>}
                  <label style={{ fontSize: 12 }}>Coach on X<input style={inp} value={form.hc_twitter} onChange={(e) => { set("hc_twitter", e.target.value); if (clean(e.target.value)) set("social_none", false); }} placeholder="@CoachName or x.com/CoachName" /></label>
                  <label style={{ fontSize: 12 }}>Facebook<input style={inp} value={form.hc_facebook} onChange={(e) => { set("hc_facebook", e.target.value); if (clean(e.target.value)) set("social_none", false); }} placeholder="facebook.com/PageName" /></label>
                  <label style={{ fontSize: 12 }}>Instagram<input style={inp} value={form.hc_instagram} onChange={(e) => { set("hc_instagram", e.target.value); if (clean(e.target.value)) set("social_none", false); }} placeholder="@handle or instagram.com/name" /></label>
                  <label style={{ fontSize: 12 }}>Hudl team page<input style={inp} value={form.hudl_team_url || ""} onChange={(e) => set("hudl_team_url", e.target.value)} placeholder="hudl.com/team/… or fan.hudl.com/…" /></label>
                </div>
                <label style={{ display: "flex", gap: 6, alignItems: "center", fontSize: 12, marginTop: 8, color: clean(form.hc_twitter) || clean(form.hc_facebook) || clean(form.hc_instagram) ? "#9aa3b2" : "#3c4658" }}>
                  <input type="checkbox" checked={!!form.social_none} disabled={!!(clean(form.hc_twitter) || clean(form.hc_facebook) || clean(form.hc_instagram))} onChange={(e) => set("social_none", e.target.checked)} />
                  I looked and found no X, Facebook or Instagram for this coach (the school stops showing as "not looked up")
                </label>
                <div style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 10, flexWrap: "wrap" }}>
                  <label style={{ fontSize: 12 }}>
                    How do you know?{" "}
                    <select value={how} onChange={(e) => setHow(e.target.value)} style={{ border: "1px solid #dde1e7", borderRadius: 7, padding: "6px 8px" }}>
                      {HOW.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
                    </select>
                  </label>
                  <button type="button" className="btn btn-primary" disabled={saving} onClick={save}>{saving ? "Saving..." : "Save the correction"}</button>
                  {r.stage === "open" && !r.vacant && !r.noemail && <button type="button" className="btn btn-sm" disabled={saving} onClick={keepIt}>This address is correct: keep it</button>}
                  {r.stage === "open" && !r.vacant && !r.noemail && <button type="button" className="btn btn-danger btn-sm" disabled={saving} onClick={removeIt}>No working address: remove it</button>}
                </div>
                <div style={{ fontSize: 12, color: "#697386", marginTop: 6 }}>
                  Saving logs every change in the school's history. A guess is marked unverified. The new address is emailed only after you queue it and send from Check-in Emails. If it bounces too, it lands back here.
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function clean(v) {
  return String(v == null ? "" : v).trim();
}
