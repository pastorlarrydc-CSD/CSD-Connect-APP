"use client";

// Bounce Intake -- paste the undeliverable addresses from a send (pulled out of the bounce
// notices / a PST export) and turn them into work in the database in one pass.
//
//   1. Paste the list (any text; every email address in it is picked up) and name the send.
//   2. "Check the list": every address is matched to its school(s), sorted into a cause
//      (cut-off address, bounced before, new, closed ...), and each open school gets a
//      "try this address" guess built from how the rest of that district's coaches are addressed.
//   3. "Log & flag": one bounce record per school, and each open school that still carries the
//      bounced address goes into Needs Review. No coach email is ever changed here.
//   4. "Send to AI lookup" starts a Coach-Info "bounced emails" run for those schools; every
//      suggestion it finds still waits for a manual Apply click.
//
// Data and writes go through /api/admin/bounce-intake (reviewer-only). The page keeps the pasted
// text and send name in this browser so a reload does not lose them.
import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { getSupabaseBrowserClient } from "@/lib/supabase/client";
import { useAuth } from "@/lib/auth-context";
import { CATEGORIES, CATEGORY_LABEL, CATEGORY_COLOR, CATEGORY_ORDER, csvSafe } from "@/lib/bounceIntake";

const SAVED_KEY = "csdBounceIntake:v1";
const PAGE_SIZE = 40;

function readSaved() {
  if (typeof window === "undefined") return {};
  try {
    return JSON.parse(window.localStorage.getItem(SAVED_KEY) || "{}") || {};
  } catch (_) {
    return {};
  }
}
function writeSaved(patch) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(SAVED_KEY, JSON.stringify({ ...readSaved(), ...patch }));
  } catch (_) {
    /* blocked or full -- the page just will not remember */
  }
}

const n = (x) => Number(x || 0).toLocaleString("en-US");
const todayStr = () => new Date().toISOString().slice(0, 10);
const fmtCell = (v) => {
  const d = String(v || "").replace(/\D/g, "").slice(-10);
  return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : String(v || "");
};

function SchoolLine({ s }) {
  return (
    <div style={{ fontSize: 13, padding: "5px 0", borderTop: "1px solid #eef0f3" }}>
      <strong>{s.name}</strong> <span style={{ color: "#697386" }}>· {s.city}, {s.state}</span>{" "}
      <Link href={`/schools/${s.id}`} target="_blank" rel="noopener noreferrer" style={{ fontSize: 12 }}>
        Open profile
      </Link>
      {s.is_closed && <span className="badge" style={{ marginLeft: 6, color: "#697386", background: "#6973861a" }}>Closed</span>}
      {s.needs_review && <span className="badge" style={{ marginLeft: 6, color: "#8a6100", background: "#8a61001a" }}>Already in Needs Review</span>}
      {s.replaced && <span className="badge" style={{ marginLeft: 6, color: "#1e7145", background: "#1e71451a" }}>Email changed since</span>}
      <div style={{ fontSize: 12.5, color: "#697386" }}>
        Coach on file: {s.coach || "(none)"} · Email on file now: {s.email_now || "(none)"}
        {s.cell ? ` · Cell ${fmtCell(s.cell)}` : ""}
        {s.office ? ` · Office ${fmtCell(s.office)}` : ""}
        {s.phone ? ` · School ${fmtCell(s.phone)}` : ""}
      </div>
      {(s.ad_name || s.ad_email) && (
        <div style={{ fontSize: 12.5, color: "#697386" }}>
          AD: {s.ad_name || "(name not on file)"}
          {s.ad_email ? ` · ${s.ad_email}` : ""}
        </div>
      )}
      {s.prior.length > 0 && (
        <div style={{ fontSize: 12.5, color: "#c2540a" }}>
          Bounced before: {s.prior.map((p) => `${p.date}${p.confirmed ? " (kept as confirmed)" : ""}`).join(", ")}
        </div>
      )}
      <div style={{ fontSize: 12, display: "flex", gap: 10, flexWrap: "wrap" }}>
        {s.website && (
          <a href={s.website} target="_blank" rel="noopener noreferrer">
            School site
          </a>
        )}
        {s.athletics_url && (
          <a href={s.athletics_url} target="_blank" rel="noopener noreferrer">
            Athletics site
          </a>
        )}
        {s.maxpreps_url && (
          <a href={s.maxpreps_url} target="_blank" rel="noopener noreferrer">
            MaxPreps
          </a>
        )}
      </div>
    </div>
  );
}

function BounceCard({ row, included, canInclude, copied, onToggle, onCopy }) {
  const color = CATEGORY_COLOR[row.category] || "#697386";
  return (
    <div data-place-row={row.email} className="card" style={{ marginBottom: 10, padding: "12px 14px", opacity: included || !canInclude ? 1 : 0.55 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          <strong style={{ fontSize: 15, wordBreak: "break-all" }}>{row.email}</strong>
          <button type="button" className="btn btn-sm" onClick={() => onCopy(`e-${row.email}`, row.email)}>
            {copied === `e-${row.email}` ? "Copied!" : "Copy"}
          </button>
          <span className="badge" style={{ color, background: `${color}1a`, fontWeight: 600 }}>
            {CATEGORY_LABEL[row.category]}
          </span>
          {row.tags.map((t) => (
            <span key={t} className="badge" style={{ color: "#3c4658", background: "#eef0f3" }}>
              {t}
            </span>
          ))}
        </div>
        {canInclude && (
          <label style={{ fontSize: 12.5, display: "flex", gap: 6, alignItems: "center" }}>
            <input type="checkbox" checked={included} onChange={() => onToggle(row.email)} /> Include
          </label>
        )}
      </div>

      <div style={{ fontSize: 13, margin: "6px 0 4px" }}>{row.note}</div>

      {row.suggestion && (
        <div style={{ fontSize: 13, margin: "4px 0 6px", padding: "6px 9px", background: "#eaf1fc", border: "1px solid #c7dafa", borderRadius: 8 }}>
          Try: <strong style={{ wordBreak: "break-all" }}>{row.suggestion.email}</strong>{" "}
          <button type="button" className="btn btn-sm" onClick={() => onCopy(`s-${row.email}`, row.suggestion.email)}>
            {copied === `s-${row.email}` ? "Copied!" : "Copy"}
          </button>
          <span style={{ color: "#697386", fontSize: 12 }}>
            {" "}
            · {row.suggestion.pattern}, matches {row.suggestion.support} of {row.suggestion.matched} coaches on this domain
            {row.suggestion.confidence === "low" ? " (thin evidence -- test before relying on it)" : ""}
          </span>
        </div>
      )}
      {row.fixed_email && !row.suggestion && (
        <div style={{ fontSize: 13, margin: "4px 0 6px", padding: "6px 9px", background: "#eaf1fc", border: "1px solid #c7dafa", borderRadius: 8 }}>
          Try: <strong style={{ wordBreak: "break-all" }}>{row.fixed_email}</strong>{" "}
          <button type="button" className="btn btn-sm" onClick={() => onCopy(`f-${row.email}`, row.fixed_email)}>
            {copied === `f-${row.email}` ? "Copied!" : "Copy"}
          </button>
        </div>
      )}

      {row.schools.length === 0 ? <div style={{ fontSize: 12.5, color: "#697386" }}>No school record carries this address.</div> : row.schools.map((s) => <SchoolLine key={`${s.id}-${s.field}`} s={s} />)}
    </div>
  );
}

export default function BounceIntakePage() {
  const supabase = getSupabaseBrowserClient();
  const router = useRouter();
  const { user, profile } = useAuth();
  const canReview = profile?.role === "verifier" || profile?.role === "sysadmin";

  const saved = useRef(readSaved()).current;
  const [text, setText] = useState(typeof saved.text === "string" ? saved.text : "");
  const [label, setLabel] = useState(typeof saved.label === "string" ? saved.label : "");
  const [sentDate, setSentDate] = useState(typeof saved.sentDate === "string" && saved.sentDate ? saved.sentDate : todayStr());
  const [bounceType, setBounceType] = useState("hard");
  const [flagOn, setFlagOn] = useState(true);

  const [data, setData] = useState(null); // { rows, summary, raw_count }
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState("");
  const [tab, setTab] = useState("all");
  const [shown, setShown] = useState(PAGE_SIZE);
  const [skip, setSkip] = useState(() => new Set());
  const [confirming, setConfirming] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [result, setResult] = useState(null);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState("");
  const [copied, setCopied] = useState("");
  const copyTimer = useRef(null);
  useEffect(() => () => clearTimeout(copyTimer.current), []);

  useEffect(() => writeSaved({ text, label, sentDate }), [text, label, sentDate]);

  const authedFetch = useCallback(
    async (url, init = {}) => {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      return fetch(url, { ...init, headers: { ...(init.headers || {}), Authorization: `Bearer ${session?.access_token}`, "Content-Type": "application/json" } });
    },
    [supabase]
  );

  async function checkList() {
    setChecking(true);
    setError("");
    setResult(null);
    setConfirming(false);
    setSendError("");
    try {
      const res = await authedFetch("/api/admin/bounce-intake", { method: "POST", body: JSON.stringify({ action: "preview", text, sent_date: sentDate }) });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Could not check the list.");
      setData(json);
      setSkip(new Set());
      setTab("all");
      setShown(PAGE_SIZE);
    } catch (err) {
      setError(err.message);
    } finally {
      setChecking(false);
    }
  }

  function toggleSkip(email) {
    setConfirming(false);
    setSkip((prev) => {
      const next = new Set(prev);
      if (next.has(email)) next.delete(email);
      else next.add(email);
      return next;
    });
  }

  const rows = data?.rows || [];
  const counts = useMemo(() => {
    const c = { all: rows.length };
    CATEGORY_ORDER.forEach((k) => (c[k] = 0));
    rows.forEach((r) => (c[r.category] += 1));
    return c;
  }, [rows]);
  const visible = useMemo(() => (tab === "all" ? rows : rows.filter((r) => r.category === tab)), [rows, tab]);
  const plan = useMemo(() => {
    let log = 0;
    let flag = 0;
    rows.forEach((r) => {
      if (skip.has(r.email)) return;
      r.schools.forEach((s) => {
        log += 1;
        if (s.flaggable) flag += 1;
      });
    });
    return { log, flag: flagOn && bounceType === "hard" ? flag : 0 };
  }, [rows, skip, flagOn, bounceType]);

  async function commit() {
    setCommitting(true);
    setError("");
    try {
      const res = await authedFetch("/api/admin/bounce-intake", {
        method: "POST",
        body: JSON.stringify({ action: "commit", text, sent_date: sentDate, label, bounce_type: bounceType, flag: flagOn, skip: Array.from(skip) }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Could not log the bounces.");
      setResult(json);
      setConfirming(false);
    } catch (err) {
      setError(err.message);
      setConfirming(false);
    } finally {
      setCommitting(false);
    }
  }

  // Same hand-off Dead Email Recovery uses: one Coach-Info run scoped to exactly these schools,
  // candidate_mode "bounce_recovery" (every suggestion waits for a manual Apply click).
  async function sendToAi() {
    const list = result?.ai_schools || [];
    if (list.length === 0) return;
    setSending(true);
    setSendError("");
    try {
      const { data: runRow, error: runErr } = await supabase
        .from("coach_info_batch_runs")
        .insert({ status: "collecting", state_filter: null, requested_count: list.length, created_by: user.id, candidate_mode: "bounce_recovery" })
        .select()
        .single();
      if (runErr) throw runErr;
      const { error: itemsErr } = await supabase.from("coach_info_batch_items").insert(list.map((r) => ({ batch_run_id: runRow.id, school_id: r.school_id })));
      if (itemsErr) throw itemsErr;
      const eventIds = list.flatMap((r) => r.event_ids || []);
      if (eventIds.length > 0) {
        const { error: bounceErr } = await supabase.from("email_bounce_events").update({ reviewed: true, reviewed_at: new Date().toISOString(), reviewed_by: user.id }).in("id", eventIds);
        if (bounceErr) console.error("Could not mark the bounce events reviewed for this run", bounceErr);
      }
      router.push(`/admin/batch-coach-info?run=${runRow.id}`);
    } catch (err) {
      setSendError(err.message || "Could not start the AI lookup run.");
    } finally {
      setSending(false);
    }
  }

  function copyText(key, value) {
    try {
      navigator.clipboard.writeText(value);
    } catch (_) {
      /* clipboard blocked -- nothing to do */
    }
    setCopied(key);
    clearTimeout(copyTimer.current);
    copyTimer.current = setTimeout(() => setCopied(""), 1500);
  }

  function downloadCsv() {
    const header = ["What it is", "Bounced email", "School", "City", "State", "Head coach on file", "Email on file now", "Try this address", "How sure", "Coach cell", "Coach office", "School phone", "AD", "AD email", "Bounced before", "Verification", "School site", "Athletics site", "MaxPreps", "What to do", "Included in log", "School id"];
    const lines = [header];
    rows.forEach((r) => {
      const base = (s) => [
        CATEGORY_LABEL[r.category],
        r.email,
        s?.name || "",
        s?.city || "",
        s?.state || "",
        s?.coach || "",
        s?.email_now || "",
        r.suggestion?.email || r.fixed_email || "",
        r.suggestion ? `${r.suggestion.pattern}; ${r.suggestion.support} of ${r.suggestion.matched}${r.suggestion.confidence === "low" ? "; thin evidence" : ""}` : "",
        s?.cell ? fmtCell(s.cell) : "",
        s?.office ? fmtCell(s.office) : "",
        s?.phone ? fmtCell(s.phone) : "",
        s?.ad_name || "",
        s?.ad_email || "",
        s?.prior?.length ? s.prior.map((p) => p.date).join("; ") : "",
        s?.verification_status || "",
        s?.website || "",
        s?.athletics_url || "",
        s?.maxpreps_url || "",
        r.note,
        skip.has(r.email) ? "No" : "Yes",
        s?.id || "",
      ];
      if (r.schools.length === 0) lines.push(base(null));
      else r.schools.forEach((s) => lines.push(base(s)));
    });
    const csv = lines.map((l) => l.map((c) => `"${csvSafe(c).replace(/"/g, '""')}"`).join(",")).join("\r\n");
    const blob = new Blob(["﻿" + csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `bounce-worklist-${sentDate}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  if (!canReview) {
    return (
      <div className="view">
        <div className="notice danger">Only verification staff or a system admin can open Bounce Intake.</div>
      </div>
    );
  }

  const nothingToLog = plan.log === 0;

  return (
    <div className="view">
      <Link href="/admin" className="btn btn-sm" style={{ marginBottom: 12, display: "inline-flex" }}>
        ← Back to Admin
      </Link>
      <div className="view-header">
        <div>
          <h1>Bounce Intake</h1>
          <p>
            Paste the undeliverable addresses from a send. Each one is matched to its school, sorted by likely cause, and given a "try this address" guess from how that district addresses its other coaches. Then log
            them and flag the schools for review in one step. Nothing here changes an email address.
          </p>
        </div>
      </div>

      <div className="card" style={{ marginBottom: 14 }}>
        <div className="form-field">
          <label htmlFor="bi-text">Bounced addresses (paste anything -- every email address in it is picked up)</label>
          <textarea
            id="bi-text"
            value={text}
            onChange={(e) => setText(e.target.value)}
            rows={8}
            placeholder={"jsmith@example.k12.ca.us\nmjones@district.org\n..."}
            style={{ border: "1px solid #dde1e7", borderRadius: 8, padding: "9px 11px", width: "100%", fontSize: 13 }}
          />
        </div>
        <div style={{ display: "flex", gap: 14, flexWrap: "wrap", alignItems: "flex-end" }}>
          <div className="form-field" style={{ marginBottom: 0, minWidth: 260, flex: 1 }}>
            <label htmlFor="bi-label">Name of this send</label>
            <input id="bi-label" value={label} onChange={(e) => setLabel(e.target.value)} placeholder="California send 12/1/26" />
          </div>
          <div className="form-field" style={{ marginBottom: 0 }}>
            <label htmlFor="bi-date">Date sent</label>
            <input id="bi-date" type="date" value={sentDate} onChange={(e) => setSentDate(e.target.value)} />
          </div>
          <div className="form-field" style={{ marginBottom: 0 }}>
            <label htmlFor="bi-type">Bounce type</label>
            <select id="bi-type" value={bounceType} onChange={(e) => setBounceType(e.target.value)}>
              <option value="hard">Hard (address does not exist)</option>
              <option value="soft">Soft (mailbox full, temporary)</option>
            </select>
          </div>
          <label style={{ fontSize: 13, display: "flex", gap: 6, alignItems: "center", paddingBottom: 8 }}>
            <input type="checkbox" checked={flagOn} onChange={(e) => setFlagOn(e.target.checked)} disabled={bounceType === "soft"} /> Flag schools for review
          </label>
          <button type="button" className="btn btn-primary" onClick={checkList} disabled={checking || text.trim().length < 5}>
            {checking ? "Checking…" : "Check the list"}
          </button>
        </div>
      </div>

      {error && (
        <div className="notice danger" style={{ marginBottom: 14 }}>
          {error}
        </div>
      )}

      {data && (
        <>
          <div className="card" style={{ marginBottom: 12, padding: "12px 14px" }}>
            <div style={{ fontSize: 14 }}>
              <strong>{n(data.summary.addresses)}</strong> addresses found · <strong>{n(data.summary.schools)}</strong> school records matched ·{" "}
              <strong>{n(counts.unmatched + counts.own)}</strong> with no school to log
            </div>
            <div style={{ fontSize: 12.5, color: "#697386", marginTop: 4 }}>
              With your Include boxes: <strong>{n(plan.log)}</strong> bounce records to log
              {flagOn && bounceType === "hard" ? (
                <>
                  , <strong>{n(plan.flag)}</strong> schools to flag for review
                </>
              ) : null}
              .
            </div>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 10, alignItems: "center" }}>
              {!result && !confirming && (
                <button type="button" className="btn btn-gold" onClick={() => setConfirming(true)} disabled={nothingToLog || committing || !label.trim()}>
                  Log the bounces{plan.flag > 0 ? " & flag schools" : ""}
                </button>
              )}
              {!result && confirming && (
                <>
                  <span style={{ fontSize: 13 }}>
                    Log <strong>{n(plan.log)}</strong> bounces{plan.flag > 0 ? <> and flag <strong>{n(plan.flag)}</strong> schools</> : null} as "{label.trim()}"?
                  </span>
                  <button type="button" className="btn btn-gold" onClick={commit} disabled={committing}>
                    {committing ? "Working…" : "Yes, do it"}
                  </button>
                  <button type="button" className="btn" onClick={() => setConfirming(false)} disabled={committing}>
                    Cancel
                  </button>
                </>
              )}
              {!label.trim() && !result && <span style={{ fontSize: 12, color: "#8a6100" }}>Name the send above to enable logging.</span>}
              <button type="button" className="btn" onClick={downloadCsv}>
                Download worklist (CSV)
              </button>
            </div>
          </div>

          {result && (
            <div className="notice info" style={{ marginBottom: 12 }}>
              <div>
                Logged <strong>{n(result.logged)}</strong> bounce records
                {result.already_logged > 0 ? ` (${n(result.already_logged)} were already logged for this date and were skipped)` : ""}
                {result.flag_requested ? <>; flagged <strong>{n(result.flagged)}</strong> schools for review</> : "; no schools were flagged"}.
              </div>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 8 }}>
                {(result.ai_schools || []).length > 0 && (
                  <button type="button" className="btn btn-primary btn-sm" onClick={sendToAi} disabled={sending}>
                    {sending ? "Starting…" : `Send ${n(result.ai_schools.length)} schools to AI lookup`}
                  </button>
                )}
                <Link href="/admin/dead-email-recovery" className="btn btn-sm">
                  Dead Email Recovery
                </Link>
                <Link href="/admin/needs-review" className="btn btn-sm">
                  Needs Review
                </Link>
              </div>
              {sendError && <div style={{ color: "#93261e", marginTop: 6 }}>{sendError}</div>}
              <div style={{ fontSize: 12, marginTop: 6 }}>The AI lookup never applies anything by itself -- every suggested email waits for your Apply click.</div>
            </div>
          )}

          <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 12 }}>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                setTab("all");
                setShown(PAGE_SIZE);
              }}
              style={tab === "all" ? { background: "#0b5fff", borderColor: "#0b5fff", color: "#fff" } : undefined}
            >
              All ({n(counts.all)})
            </button>
            {CATEGORIES.filter((c) => counts[c.key] > 0).map((c) => (
              <button
                key={c.key}
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  setTab(c.key);
                  setShown(PAGE_SIZE);
                }}
                style={tab === c.key ? { background: "#0b5fff", borderColor: "#0b5fff", color: "#fff" } : undefined}
              >
                {c.label} ({n(counts[c.key])})
              </button>
            ))}
          </div>

          {visible.length === 0 ? (
            <div className="empty-state">Nothing in this view.</div>
          ) : (
            <>
              {visible.slice(0, shown).map((r) => (
                <BounceCard key={r.email} row={r} included={!skip.has(r.email)} canInclude={r.schools.length > 0} copied={copied} onToggle={toggleSkip} onCopy={copyText} />
              ))}
              {visible.length > shown && (
                <button type="button" className="btn btn-sm" onClick={() => setShown((x) => x + PAGE_SIZE)}>
                  Show {Math.min(PAGE_SIZE, visible.length - shown)} more ({n(visible.length - shown)} left in this view)
                </button>
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}
