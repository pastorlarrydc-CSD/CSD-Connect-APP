// app/(app)/admin/needs-review/page.js
"use client";

import { useState, useEffect, useCallback, useRef, Suspense } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { getSupabaseBrowserClient } from "@/lib/supabase/client";
import { useAuth } from "@/lib/auth-context";
import { EDIT_FIELDS, EDIT_LABELS, BACKUP_FIELDS, BACKUP_LABELS, linkableUrl, staleEmailInfo, backupRoute } from "@/lib/needsReviewEdit";

// Same six states Batch Coach-Info Discovery treats as priority recruiting
// states (kept as a local const there too, so mirroring that here).
const PRIORITY_STATES = ["TX", "FL", "GA", "CA", "OH", "IN"];

// Why a school is in the queue. A school flagged with needs_review = true
// carries a needs_review_note saying why; the two notes this tool writes
// itself are recognized by their wording so they get their own filter.
// Everything else flagged by hand is "flagged"; a school with no flag that
// simply never had its coach fields re-checked is "never".
const REASONS = {
  paste: { label: "Paste-match", color: "#8a4b00", bg: "#fff1de" },
  unchecked: { label: "Unchecked sheet", color: "#a02b8f", bg: "#f9e8f6" },
  flagged: { label: "Flagged", color: "#b3261e", bg: "#fdeeed" },
  never: { label: "Never checked", color: "#697386", bg: "#eef0f3" },
};
const REASON_ORDER = ["paste", "unchecked", "flagged", "never"];

// Most schools one click will queue for an AI web check. Keeps a single run
// (and its search + AI cost) small enough to sanity-check before doing more.
const AI_SEND_CAP = 100;
// How many schools' web sources are fetched at once while a run is being
// prepared (same number Batch Coach-Info uses for its own Fetch Sources).
const AI_FETCH_CONCURRENCY = 8;

// Plain-English status for an AI verification run in the banner.
const RUN_STATUS_TEXT = {
  collecting: "Queued — web sources not fetched yet",
  submitted: "Sent to the AI — results usually arrive within a few hours",
  processing: "The AI is working on it — results usually arrive within a few hours",
  ready: "Finished — results ready to collect",
};

async function runWithConcurrency(items, limit, worker) {
  let next = 0;
  async function runNext() {
    const i = next++;
    if (i >= items.length) return;
    await worker(items[i], i);
    return runNext();
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, runNext));
}
// Most rows "Edit all shown" opens at once.
const EDIT_ALL_CAP = 40;
// Rows saved at the same time by "Save all changed".
const SAVE_CONCURRENCY = 3;

// What the AI web check (a Batch Coach-Info run queued from this page, or any
// other run that included the school) found, read against the school's
// current on-file coach -- see lib/needsReviewAi.js. ai_check is null when
// the school has never been in a run.
const AI_FILTERS = {
  ai_matched: { label: "AI matched", test: (s) => !!s.ai_check?.confirmable },
  ai_review: { label: "AI: look closer", test: (s) => !!s.ai_check && ["differs", "name_ok", "no_result"].includes(s.ai_check.status) || (!!s.ai_check && s.ai_check.status === "matches" && !s.ai_check.confirmable) },
  ai_pending: { label: "AI check in progress", test: (s) => s.ai_check?.status === "pending" },
  ai_none: { label: "Not AI-checked", test: (s) => !s.ai_check },
};
const AI_FILTER_ORDER = ["ai_matched", "ai_review", "ai_pending", "ai_none"];

// Backup-route filters: how else can we reach the school if the coach's email
// fails? A "route" is a usable AD email (not just the coach's own address), the
// coach's cell, or an X / Facebook link -- see backupRoute() in
// lib/needsReviewEdit.js.
const BACKUP_FILTERS = {
  no_backup: { label: "No backup route", test: (s) => backupRoute(s).count === 0 },
  has_ad: { label: "Has AD email", test: (s) => backupRoute(s).has.ad },
};
const BACKUP_FILTER_ORDER = ["no_backup", "has_ad"];

// Schools flagged because their head-coach email hard-bounced (the HS Coach
// Newsletter #1 send, 9/23/26) -- the flag's own note says so. Lets the queue
// be narrowed to just those, so "Send to AI verification" only sends them.
const isHardBounceFlag = (s) => /hard-bounced/i.test(String(s?.needs_review_note || ""));

// Small evidence line under the AI check: how fresh the proof is and whether
// the second look found a conflict. Nothing renders for results from before
// these checks existed.
function EvidenceBadges({ ai }) {
  if (!ai) return null;
  const ev = ai.evidence;
  const sp = ai.second_pass;
  const items = [];
  if (sp && sp.verdict === "contradicted") {
    items.push(
      <span key="sp" style={{ color: "#b3261e", fontWeight: 700 }} title={sp.conflicting_quote ? `"${sp.conflicting_quote}"` : sp.reason}>
        ⚠ Second look found a conflict{sp.conflicting_name ? `: ${sp.conflicting_name}` : ""}
      </span>
    );
  }
  if (ev) {
    const fresh = ev.freshness || "undated";
    const color = fresh === "current" ? "#1e7145" : fresh === "undated" ? "#8a6100" : "#b3261e";
    const label = fresh === "current" ? "Current-season proof" : fresh === "older" ? "Last season's page" : fresh === "stale" ? "Stale page" : "Undated page";
    items.push(
      <span key="fr" style={{ color }} title={ev.date ? `Dated: ${ev.date}` : "No date shown in the source"}>
        {label}
      </span>
    );
    if (ev.quote_verified === false) items.push(<span key="q" style={{ color: "#b3261e" }}>quote not found on page</span>);
    if (ev.email_verified === false && ev.email_on_file_only) items.push(<span key="e" style={{ color: "#8a6100" }}>email on file, not re-confirmed</span>);
    else if (ev.email_verified === false) items.push(<span key="e" style={{ color: "#b3261e" }}>email not on page</span>);
  }
  if (items.length === 0) return null;
  return (
    <div style={{ fontSize: 11, display: "flex", flexDirection: "column", gap: 1, marginTop: 3 }}>{items}</div>
  );
}

function AiCheckCell({ ai }) {
  const inner = <AiCheckCellInner ai={ai} />;
  if (!ai || ai.status === "pending") return inner;
  return (
    <div>
      {inner}
      <EvidenceBadges ai={ai} />
    </div>
  );
}

function AiCheckCellInner({ ai }) {
  if (!ai) return <span style={{ color: "#a2a9b6" }}>—</span>;
  if (ai.status === "pending") {
    return <span style={{ fontSize: 12, color: "#697386" }}>In progress (run #{ai.run_id})</span>;
  }
  if (ai.confirmable) {
    return (
      <span className="badge" style={{ color: "#1e7145", background: "#e9f5ee", fontWeight: 700 }} title={`Same coach and email as on file, high confidence (run #${ai.run_id})`}>
        ✓ AI matched
      </span>
    );
  }
  if (ai.status === "matches") {
    return (
      <span style={{ fontSize: 12, color: "#8a6d3b" }} title={`Run #${ai.run_id}`}>
        Matches on file, but only {ai.confidence || "low"} confidence
      </span>
    );
  }
  if (ai.status === "name_ok") {
    return (
      <span style={{ fontSize: 12, color: "#8a6d3b" }} title={`Run #${ai.run_id}`}>
        Same coach — email {ai.suggestedEmail ? `differs (${ai.suggestedEmail})` : "not confirmed"}
      </span>
    );
  }
  if (ai.status === "differs") {
    return (
      <span style={{ fontSize: 12, color: "#b3261e", fontWeight: 600 }} title={`Run #${ai.run_id}`}>
        AI found a different coach: {ai.suggestedName}
      </span>
    );
  }
  return <span style={{ fontSize: 12, color: "#697386" }}>AI found nothing usable</span>;
}

// The school's own athletics site (falling back to its general website) as a
// new-tab link, so the staff page can be pulled up and the coach's email
// confirmed without leaving the queue.
function SchoolSiteLink({ school }) {
  const ath = linkableUrl(school?.athletics_url);
  const web = ath ? null : linkableUrl(school?.website);
  const href = ath || web;
  if (!href) return <div style={{ color: "#9aa1ab", fontStyle: "italic", fontSize: 11.5 }}>No athletics URL on file</div>;
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" title={href} style={{ color: "#0b5fff", fontWeight: 600, fontSize: 12, textDecoration: "underline" }}>
      {ath ? "Athletics site ↗" : "School website ↗ (no athletics URL)"}
    </a>
  );
}

// The "how else can we reach them" strip under each school: the athletic
// director's email, the coach's X and Facebook, each a link when we have it and
// a grey "+ add" chip when we don't. Clicking any chip (or "edit") opens a small
// form to add or fix them in place. Saving only changes those four fields -- it
// never clears the school's flag or marks it verified. A school with none of
// AD email / cell / X / Facebook gets a red "No backup route" tag.
function BackupStrip({ school, onSave }) {
  const r = backupRoute(school);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [d, setD] = useState({ ad_name: "", ad_email: "", hc_twitter: "", hc_facebook: "", hc_instagram: "" });

  const openForm = () => {
    setD({
      ad_name: school.ad_name || "",
      ad_email: school.ad_email || "",
      hc_twitter: school.hc_twitter || "",
      hc_facebook: school.hc_facebook || "",
      hc_instagram: school.hc_instagram || "",
    });
    setErr("");
    setOpen(true);
  };
  const submit = async () => {
    setBusy(true);
    setErr("");
    try {
      await onSave(school.id, d);
      setOpen(false);
    } catch (e) {
      setErr(e.message || "Could not save.");
    } finally {
      setBusy(false);
    }
  };

  const chip = { display: "inline-flex", alignItems: "center", gap: 4, padding: "1px 8px", borderRadius: 999, fontSize: 11.5, fontWeight: 600, textDecoration: "none", border: "1px solid transparent", lineHeight: 1.6 };
  const have = { ...chip, color: "#1e7145", background: "#eaf6ee", borderColor: "#cfe6d7" };
  const miss = { ...chip, color: "#7b8494", background: "#f3f4f6", borderColor: "#e2e5ea", cursor: "pointer", fontWeight: 500 };
  const input = { width: "100%", fontSize: 12, padding: "3px 6px", border: "1px solid #cfd5de", borderRadius: 6, boxSizing: "border-box" };

  return (
    <div style={{ marginTop: 4 }}>
      <div style={{ display: "flex", gap: 5, flexWrap: "wrap", alignItems: "center" }}>
        {r.adEmail ? (
          <a href={`mailto:${r.adEmail}`} style={have} title={`Athletic director: ${school.ad_name || ""} ${r.adEmail}`.trim()}>
            ✉ AD{school.ad_name ? `: ${school.ad_name}` : ""}
          </a>
        ) : school.ad_name ? (
          <span style={{ ...miss, color: "#8a6100", background: "#fff7e0", borderColor: "#f0dfa8" }} onClick={openForm} title="We have the AD's name but no email — click to add it">
            AD: {school.ad_name} (no email)
          </span>
        ) : (
          <span style={miss} onClick={openForm} title="Add the athletic director">+ AD</span>
        )}
        {r.x ? (
          <a href={r.x} target="_blank" rel="noopener noreferrer" style={have} title={r.x}>X ↗</a>
        ) : (
          <span style={miss} onClick={openForm} title="Add the coach's X (Twitter)">+ X</span>
        )}
        {r.fb ? (
          <a href={r.fb} target="_blank" rel="noopener noreferrer" style={have} title={r.fb}>Facebook ↗</a>
        ) : (
          <span style={miss} onClick={openForm} title="Add the coach's Facebook page">+ Facebook</span>
        )}
        {r.ig ? (
          <a href={r.ig} target="_blank" rel="noopener noreferrer" style={have} title={r.ig}>Instagram ↗</a>
        ) : (
          <span style={miss} onClick={openForm} title="Add the coach's Instagram">+ Instagram</span>
        )}
        {r.count === 0 && (
          <span style={{ ...chip, color: "#b3261e", background: "#fdeeed", borderColor: "#f4c9c5" }} title="No AD email, cell, X, Facebook or Instagram on file — the coach's email is the only way to reach this school.">
            No backup route
          </span>
        )}
        {!open && (
          <button type="button" onClick={openForm} style={{ background: "none", border: "none", color: "#0b5fff", fontSize: 11.5, cursor: "pointer", padding: 0, textDecoration: "underline" }}>
            edit
          </button>
        )}
      </div>
      {open && (
        <div style={{ marginTop: 6, padding: 8, background: "#f8fafc", border: "1px solid #e2e5ea", borderRadius: 8, maxWidth: 340 }}>
          <div style={{ display: "grid", gridTemplateColumns: "84px 1fr", gap: "5px 8px", alignItems: "center", fontSize: 11.5, color: "#697386" }}>
            <label>AD name</label>
            <input style={input} value={d.ad_name} onChange={(e) => setD({ ...d, ad_name: e.target.value })} />
            <label>AD email</label>
            <input style={input} value={d.ad_email} onChange={(e) => setD({ ...d, ad_email: e.target.value })} placeholder="name@school.org" />
            <label>Coach on X</label>
            <input style={input} value={d.hc_twitter} onChange={(e) => setD({ ...d, hc_twitter: e.target.value })} placeholder="@handle or x.com link" />
            <label>Facebook</label>
            <input style={input} value={d.hc_facebook} onChange={(e) => setD({ ...d, hc_facebook: e.target.value })} placeholder="facebook.com/…" />
            <label>Instagram</label>
            <input style={input} value={d.hc_instagram} onChange={(e) => setD({ ...d, hc_instagram: e.target.value })} placeholder="@handle or instagram.com/…" />
          </div>
          {err && <div style={{ color: "#b3261e", fontSize: 11.5, marginTop: 5 }}>{err}</div>}
          <div style={{ marginTop: 7, display: "flex", gap: 6, alignItems: "center" }}>
            <button className="btn btn-sm" onClick={submit} disabled={busy}>{busy ? "Saving…" : "Save contacts"}</button>
            <button className="btn btn-sm" onClick={() => setOpen(false)} disabled={busy}>Cancel</button>
            <span style={{ fontSize: 11, color: "#9aa1ab" }}>Doesn&apos;t clear the flag.</span>
          </div>
        </div>
      )}
    </div>
  );
}

function reasonOf(s) {
  if (!s.flagged_needs_review) return "never";
  const note = s.needs_review_note || "";
  if (/comparing a pasted list/i.test(note)) return "paste";
  if (/unchecked sheet/i.test(note)) return "unchecked";
  return "flagged";
}

function pctColor(pct) {
  if (pct >= 50) return "#1e7145"; // var(--green)
  if (pct >= 20) return "#b8860b"; // var(--amber)
  return "#b3261e"; // var(--red)
}

function CoverageBar({ pct }) {
  return (
    <div style={{ width: "100%", background: "#eef0f3", borderRadius: 999, height: 8 }}>
      <div
        style={{
          width: `${Math.min(pct, 100)}%`,
          background: pctColor(pct),
          height: 8,
          borderRadius: 999,
        }}
      />
    </div>
  );
}

const LAST_STATE_KEY = "needsReviewLastState";

// Where you were, per state: open Quick Fix editors (with what you typed), the
// filter chip you had on, and the school you last clicked in. Kept in this
// browser (not just this tab) so leaving for another website, closing the tab,
// or a browser restart still puts you back exactly where you were.
const VIEW_KEY = "csdNeedsReview:v1";
const VIEW_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const PRIORITY_ONLY_KEY = "csdNeedsReviewPriorityOnly";
const VALID_FILTERS = ["all", "flagged", "bounce", ...REASON_ORDER, ...AI_FILTER_ORDER, ...BACKUP_FILTER_ORDER];

function readViewState(state) {
  try {
    const all = JSON.parse(window.localStorage.getItem(VIEW_KEY) || "{}");
    const v = all && all[state];
    if (!v || typeof v !== "object") return null;
    if (v.savedAt && Date.now() - v.savedAt > VIEW_MAX_AGE_MS) return null;
    return v;
  } catch {
    return null;
  }
}

function writeViewState(state, patch) {
  try {
    const all = JSON.parse(window.localStorage.getItem(VIEW_KEY) || "{}") || {};
    const next = { ...(all[state] || {}), ...patch, savedAt: Date.now() };
    // Don't keep empty entries around.
    if (!Object.keys(next.drafts || {}).length) delete next.drafts;
    if (!next.reasonFilter || next.reasonFilter === "all") delete next.reasonFilter;
    all[state] = next;
    // Forget states untouched for a week so this never grows.
    Object.keys(all).forEach((k) => {
      if (all[k]?.savedAt && Date.now() - all[k].savedAt > VIEW_MAX_AGE_MS) delete all[k];
    });
    window.localStorage.setItem(VIEW_KEY, JSON.stringify(all));
  } catch {}
}

// "123 Main St, Suite 4, Chicago, IL 60601" -- whatever parts are on file.
// Shown under each school name so same-named schools are easy to tell apart.
function schoolAddressLine(s) {
  const cityState = [s.city, [s.state, s.zip].filter(Boolean).join(" ")].filter(Boolean).join(", ");
  return [s.addr1, s.addr2, cityState].filter((x) => x && String(x).trim()).join(", ");
}

function NeedsReviewPageInner() {
  const supabase = getSupabaseBrowserClient();
  const { profile, user } = useAuth();
  const canReview = profile?.role === "verifier" || profile?.role === "sysadmin";
  const searchParams = useSearchParams();
  // Lets State Progress's "Review →" link (on the new Marked Reviewed
  // column) jump straight into this state's queue instead of landing on
  // the state-picker list.
  const stateFromUrl = searchParams.get("state");

  const [states, setStates] = useState([]);
  const [loadingStates, setLoadingStates] = useState(true);
  const [selectedState, setSelectedState] = useState(null);
  const [schools, setSchools] = useState([]);
  const [loadingSchools, setLoadingSchools] = useState(false);
  const [reviewedToday, setReviewedToday] = useState(0);
  const [totalInQueue, setTotalInQueue] = useState(0);
  // "all" | "flagged" (every flagged school) | one of REASON_ORDER
  const [reasonFilter, setReasonFilter] = useState("all");
  // AI web-check actions (see sendToAi / confirmAiMatched below).
  const [aiBusy, setAiBusy] = useState(false);
  const [aiNote, setAiNote] = useState(null); // { kind: "info" | "danger", text, runId? }
  // AI verification runs still in flight for the state on screen (queued,
  // sent, or finished-but-not-collected), plus the live step of whichever run
  // this tab is currently preparing: { runId, step: "fetch" | "submit" | "check" | "collect", done, total }.
  const [aiRuns, setAiRuns] = useState([]);
  const [aiStep, setAiStep] = useState(null);
  const [confirmingId, setConfirmingId] = useState(null);
  // Quick Fix: any number of rows can be open at once. editDrafts is a
  // {schoolId: {field: value, __clearEmail}} map (a row is open exactly when it
  // has an entry); editErrors / rowNotes are per-row messages.
  const [editDrafts, setEditDrafts] = useState({});
  const [editErrors, setEditErrors] = useState({});
  const [rowNotes, setRowNotes] = useState({});
  // Per-row "Confirmed accurate" refusals: { [schoolId]: { message, stale } }.
  // Shown on the row itself (not only in the bar at the top of the page, which
  // is easy to miss when scrolled down the queue). stale = true offers the
  // "Confirm anyway" button.
  const [confirmErrors, setConfirmErrors] = useState({});
  const [savingIds, setSavingIds] = useState({});
  const [saveAllProgress, setSaveAllProgress] = useState(null); // { done, total }
  const [aiNotesOpen, setAiNotesOpen] = useState({}); // schoolId -> true while "Why?" is open
  // "Find email on staff pages" results per school: { loading, error, data }
  const [emailFinds, setEmailFinds] = useState({});
  const [priorityOnly, setPriorityOnly] = useState(true);
  const [error, setError] = useState("");
  // Set after a save when the email just entered is already on another open
  // school: { school, email, others: [{id,name,city,state}] }. Shown as a banner.
  const [sharedNotice, setSharedNotice] = useState(null);
  // Which state's saved view has been put back (so nothing is written to
  // storage until the restore has happened, and a failed load never wipes it).
  const [viewReadyFor, setViewReadyFor] = useState(null);
  const anchorRef = useRef(null);
  const pendingScrollRef = useRef(false);

  const authedFetch = useCallback(
    async (url, options = {}) => {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      return fetch(url, {
        ...options,
        headers: {
          ...(options.headers || {}),
          Authorization: `Bearer ${session?.access_token}`,
        },
      });
    },
    [supabase]
  );

  const loadStates = useCallback(async () => {
    setLoadingStates(true);
    setError("");
    try {
      const res = await authedFetch("/api/admin/needs-review");
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Could not load state coverage.");
      setStates(json.states || []);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoadingStates(false);
    }
  }, [authedFetch]);

  useEffect(() => {
    if (canReview) loadStates();
  }, [canReview, loadStates]);

  const loadState = useCallback(
    async (state) => {
      setSelectedState(state);
      // Remember the state this browser last worked in, so coming back to
      // Needs Review later (from the Admin page, a bookmark, a new tab) opens
      // straight into it instead of the state picker. "All states" clears it.
      try {
        window.localStorage.setItem(LAST_STATE_KEY, state);
      } catch {}
      // Keep the state in the address bar, so a reload or the Back button lands
      // right back in this queue instead of the state picker.
      try {
        const u = new URL(window.location.href);
        if (u.searchParams.get("state") !== state) {
          u.searchParams.set("state", state);
          window.history.replaceState(window.history.state, "", u.toString());
        }
      } catch {}
      setReasonFilter("all");
      setViewReadyFor(null);
      pendingScrollRef.current = false;
      setAiNote(null);
      setEditDrafts({});
      setEditErrors({});
      setRowNotes({});
      setConfirmErrors({});
      setLoadingSchools(true);
      setError("");
      try {
        const res = await authedFetch(`/api/admin/needs-review?state=${state}`);
        const json = await res.json();
        if (!res.ok) throw new Error(json.error || "Could not load this state's queue.");
        setSchools(json.schools || []);
        // Put back where you were: open edits (and what was typed), the filter
        // chip, and the school you last clicked in.
        try {
          const view = readViewState(state);
          if (view) {
            const here = new Set((json.schools || []).map((x) => Number(x.id)));
            const saved = view.drafts && typeof view.drafts === "object" ? view.drafts : {};
            const keep = {};
            Object.keys(saved).forEach((id) => {
              if (here.has(Number(id))) keep[id] = saved[id];
            });
            if (Object.keys(keep).length) setEditDrafts(keep);
            if (VALID_FILTERS.includes(view.reasonFilter)) setReasonFilter(view.reasonFilter);
            if (view.anchor && here.has(Number(view.anchor))) {
              anchorRef.current = view.anchor;
              pendingScrollRef.current = true;
            }
          }
        } catch {}
        setViewReadyFor(state);
        setTotalInQueue(json.total_in_queue ?? (json.schools || []).length);
        setReviewedToday(json.reviewed_today || 0);
      } catch (err) {
        setError(err.message);
      } finally {
        setLoadingSchools(false);
      }
    },
    [authedFetch]
  );

  useEffect(() => {
    // Skip when the queue for this state is already on screen (loadState itself
    // writes ?state= into the address bar) -- reloading would wipe open edits.
    if (canReview && stateFromUrl && stateFromUrl.toUpperCase() !== selectedState) loadState(stateFromUrl.toUpperCase());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canReview, stateFromUrl]);

  // No ?state= in the address bar (opened from the Admin page, a bookmark, a
  // new tab): reopen the state worked in last. Runs once per page load, and
  // never after the person has clicked "All states" on purpose (that clears
  // the remembered state).
  const triedLastState = useRef(false);
  useEffect(() => {
    if (!canReview || triedLastState.current) return;
    triedLastState.current = true;
    if (stateFromUrl) return;
    try {
      const last = (window.localStorage.getItem(LAST_STATE_KEY) || "").toUpperCase();
      if (/^[A-Z]{2}$/.test(last)) loadState(last);
    } catch {}
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canReview]);

  // Save the view (open edits + typed text, filter chip) as you go, so nothing
  // typed is lost and you can pick up exactly where you left off.
  useEffect(() => {
    if (!selectedState || loadingSchools || viewReadyFor !== selectedState) return;
    writeViewState(selectedState, { drafts: editDrafts, reasonFilter });
  }, [editDrafts, reasonFilter, selectedState, loadingSchools, viewReadyFor]);

  // Remember the school you were last working on (clicked or typed in) so coming
  // back scrolls straight to it.
  const rememberSchool = (id) => {
    anchorRef.current = id;
    if (selectedState) writeViewState(selectedState, { anchor: id });
  };

  // Once the queue has drawn after a visit, scroll back to that school (once).
  useEffect(() => {
    if (loadingSchools || !pendingScrollRef.current || viewReadyFor !== selectedState) return;
    pendingScrollRef.current = false;
    const id = anchorRef.current;
    if (!id) return;
    setTimeout(() => {
      const el = document.getElementById(`nr-row-${id}`);
      if (el) el.scrollIntoView({ block: "center" });
    }, 300);
  }, [loadingSchools, viewReadyFor, selectedState, schools.length]);

  // The "priority states only" checkbox is remembered too.
  const [prioLoaded, setPrioLoaded] = useState(false);
  useEffect(() => {
    try {
      const v = window.localStorage.getItem(PRIORITY_ONLY_KEY);
      if (v === "0") setPriorityOnly(false);
    } catch {}
    setPrioLoaded(true);
  }, []);
  useEffect(() => {
    if (!prioLoaded) return;
    try {
      window.localStorage.setItem(PRIORITY_ONLY_KEY, priorityOnly ? "1" : "0");
    } catch {}
  }, [priorityOnly, prioLoaded]);

  // A school just left the queue (confirmed, or saved and cleared): drop its
  // row, any open editor, and move the state's counters.
  const dropClearedSchool = (schoolId) => {
    setSchools((prev) => prev.filter((s) => s.id !== schoolId));
    setEditDrafts((prev) => {
      const { [schoolId]: _drop, ...rest } = prev;
      return rest;
    });
    setTotalInQueue((prev) => Math.max(0, prev - 1));
    setReviewedToday((prev) => prev + 1);
    setStates((prev) =>
      prev.map((s) =>
        s.state === selectedState
          ? {
              ...s,
              ever_reviewed: s.ever_reviewed + 1,
              never_reviewed: s.never_reviewed - 1,
              pct_reviewed: ((100 * (s.ever_reviewed + 1)) / s.total_schools).toFixed(1),
            }
          : s
      )
    );
  };

  // aiItemId (optional): confirm because the AI web check matched -- the
  // server re-checks that and logs it as an AI lookup, not a human confirm.
  // Returns true on success so the bulk "Confirm AI-matched" loop can stop
  // on the first failure.
  const confirmAccurate = async (schoolId, aiItemId = null, overrideStale = false) => {
    setConfirmingId(schoolId);
    setError("");
    setConfirmErrors((prev) => {
      const { [schoolId]: _drop, ...rest } = prev;
      return rest;
    });
    let json = {};
    try {
      const payload = { school_id: schoolId };
      if (aiItemId) payload.ai_item_id = aiItemId;
      if (overrideStale) payload.override_stale = true;
      const res = await authedFetch("/api/admin/needs-review/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || "Could not save this confirmation.");

      dropClearedSchool(schoolId);
      return true;
    } catch (err) {
      if (aiItemId) {
        // Bulk "Confirm AI-matched" loop: keep the message in the bar at the top.
        setError(err.message);
      } else {
        // A single-row click: show the reason right on that row.
        setConfirmErrors((prev) => ({ ...prev, [schoolId]: { message: err.message, stale: json.code === "stale_email" } }));
      }
      return false;
    } finally {
      setConfirmingId(null);
    }
  };

  // Runs from this tool for the state on screen that haven't been collected
  // yet. Read straight from the table so the banner survives a reload, a
  // closed tab, or a run that was started on another day.
  const loadAiRuns = useCallback(
    async (state) => {
      if (!state) {
        setAiRuns([]);
        return;
      }
      try {
        const { data, error: runsErr } = await supabase
          .from("coach_info_batch_runs")
          .select("id,status,requested_count,fetched_count,created_at")
          .eq("candidate_mode", "re_verify")
          .contains("state_filter", [state])
          .in("status", ["collecting", "submitted", "processing", "ready"])
          .order("id", { ascending: false })
          .limit(8);
        if (runsErr) throw runsErr;
        setAiRuns(data || []);
      } catch (_) {
        setAiRuns([]);
      }
    },
    [supabase]
  );

  useEffect(() => {
    if (canReview && selectedState) loadAiRuns(selectedState);
  }, [canReview, selectedState, loadAiRuns]);

  // Re-reads the queue (so AI check results show up) WITHOUT touching any
  // Quick Fix edits that are open.
  const refreshQueue = async () => {
    if (!selectedState) return;
    const res = await authedFetch(`/api/admin/needs-review?state=${selectedState}`);
    const json = await res.json();
    if (!res.ok) throw new Error(json.error || "Could not refresh the queue.");
    setSchools(json.schools || []);
    setTotalInQueue(json.total_in_queue ?? (json.schools || []).length);
    setReviewedToday(json.reviewed_today || 0);
  };

  // Steps 2 and 3 of the one-click flow: fetch each queued school's web
  // sources, then submit the run to the AI. Safe to run again on a run that
  // stopped part-way -- it only fetches items still pending, and submit only
  // takes a run that hasn't been sent yet.
  const prepareAndSubmitRun = async (runId) => {
    setAiBusy(true);
    setError("");
    try {
      const { data: pending, error: pendErr } = await supabase.from("coach_info_batch_items").select("id").eq("batch_run_id", runId).eq("fetch_status", "pending");
      if (pendErr) throw pendErr;
      const toFetch = pending || [];
      let done = 0;
      setAiStep({ runId, step: "fetch", done: 0, total: toFetch.length });
      await runWithConcurrency(toFetch, AI_FETCH_CONCURRENCY, async (item) => {
        try {
          await authedFetch("/api/admin/batch-coach-info/fetch-item", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ itemId: item.id }),
          });
        } catch (_) {
          // an item that fails here is simply left out of the submit
        }
        done += 1;
        setAiStep({ runId, step: "fetch", done, total: toFetch.length });
      });
      setAiStep({ runId, step: "submit", done: 0, total: 0 });
      const res = await authedFetch(`/api/admin/batch-coach-info/${runId}/submit`, { method: "POST" });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || "Could not submit this run to the AI.");
      setAiNote({
        kind: "info",
        runId,
        text: `Run #${runId} is with the AI: ${json.submitted_count ?? "your"} school${json.submitted_count === 1 ? "" : "s"} submitted. Results usually arrive within a few hours and are collected automatically overnight — or click "Check & collect" in the banner below any time. Then the AI check column fills in and the matches can be confirmed in one click.`,
      });
    } catch (err) {
      setAiNote({ kind: "danger", text: `${err.message || "Could not finish preparing this run."} The run is saved — click "Fetch sources & submit" in the banner to try again.` });
    } finally {
      setAiStep(null);
      setAiBusy(false);
      loadAiRuns(selectedState);
    }
  };

  // One button for a run that's already with the AI: ask whether it's done,
  // and if it is, collect the results and refresh the queue.
  const checkAndCollectRun = async (runId) => {
    setAiBusy(true);
    setAiNote(null);
    setError("");
    try {
      setAiStep({ runId, step: "check", done: 0, total: 0 });
      const res = await authedFetch(`/api/admin/batch-coach-info/${runId}/check-status`);
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || "Could not check this run.");
      if (json.processing_status !== "ended") {
        const counts = json.request_counts;
        const left = counts && typeof counts.processing === "number" ? ` (${counts.processing} still being worked on)` : "";
        setAiNote({ kind: "info", text: `Run #${runId} isn't finished yet${left}. Check again in a little while — it's also collected automatically overnight.` });
        return;
      }
      setAiStep({ runId, step: "collect", done: 0, total: 0 });
      const cRes = await authedFetch(`/api/admin/batch-coach-info/${runId}/collect`, { method: "POST" });
      const cJson = await cRes.json().catch(() => ({}));
      if (!cRes.ok) throw new Error(cJson.error || "Could not collect this run's results.");
      await refreshQueue();
      setAiNote({
        kind: "info",
        text: `Run #${runId} collected: ${cJson.succeeded ?? 0} result${cJson.succeeded === 1 ? "" : "s"}${cJson.failed ? `, ${cJson.failed} with no answer` : ""}. The AI check column is updated — use the "AI matched" filter and "Confirm AI-matched" for the easy ones, and Quick Fix for the rest.`,
      });
    } catch (err) {
      setAiNote({ kind: "danger", text: err.message || "Could not check this run." });
    } finally {
      setAiStep(null);
      setAiBusy(false);
      loadAiRuns(selectedState);
    }
  };

  // Queues the given schools into a new Batch Coach-Info Discovery run
  // (candidate_mode "re_verify": the open, identity-confirming search, so a
  // coach who has since been replaced gets found rather than re-confirmed).
  // Same insert Import & Reconcile and the Batch Coach-Info page itself use.
  // Then carries straight on (prepareAndSubmitRun): web sources fetched for
  // each school, the run submitted to the AI batch. Schools already queued or
  // checked are skipped by the caller.
  const sendToAi = async (list) => {
    const picked = list.slice(0, AI_SEND_CAP);
    if (!picked.length || !user) return;
    setAiBusy(true);
    setAiNote(null);
    setError("");
    try {
      const { data: runRow, error: runErr } = await supabase
        .from("coach_info_batch_runs")
        .insert({ status: "collecting", state_filter: [selectedState], requested_count: picked.length, created_by: user.id, candidate_mode: "re_verify" })
        .select()
        .single();
      if (runErr) throw runErr;
      for (let i = 0; i < picked.length; i += 200) {
        const rows = picked.slice(i, i + 200).map((s) => ({ batch_run_id: runRow.id, school_id: s.id }));
        const { error: itemsErr } = await supabase.from("coach_info_batch_items").insert(rows);
        if (itemsErr) throw itemsErr;
      }
      const queued = new Set(picked.map((s) => s.id));
      setSchools((prev) => prev.map((s) => (queued.has(s.id) ? { ...s, ai_check: { status: "pending", run_id: runRow.id, run_status: "collecting", confirmable: false } } : s)));
      // Straight on to the web search + submit -- the old flow stopped here
      // and made you finish on the Batch Coach-Info page.
      setAiBusy(false);
      await prepareAndSubmitRun(runRow.id);
      return;
    } catch (err) {
      setAiNote({ kind: "danger", text: err.message || "Could not queue these schools." });
    }
    setAiBusy(false);
  };

  // Confirms every school in the list whose AI check matched the on-file
  // coach and email at high confidence. One at a time (each call is
  // re-verified on the server) and stops at the first failure.
  const confirmAiMatched = async (list) => {
    if (!list.length) return;
    setAiBusy(true);
    setAiNote(null);
    let done = 0;
    for (const s of list) {
      // eslint-disable-next-line no-await-in-loop
      const ok = await confirmAccurate(s.id, s.ai_check.item_id);
      if (!ok) break;
      done += 1;
    }
    setAiNote({ kind: done === list.length ? "info" : "danger", text: `Confirmed ${done} of ${list.length} AI-matched school${list.length === 1 ? "" : "s"}.${done < list.length ? " Stopped at the first error shown above." : ""}` });
    setAiBusy(false);
  };

  // ---- Quick Fix (multi-row) -------------------------------------------
  // Opens with each field showing what's on file, EXCEPT an email that still
  // looks like the previous coach's: that one starts empty (the on-file value
  // stays visible as the placeholder) so a stale address isn't carried
  // forward by habit.
  const draftFromSchool = (s) => {
    const draft = {};
    EDIT_FIELDS.forEach((f) => {
      draft[f] = (s[f] || "").toString();
    });
    BACKUP_FIELDS.forEach((f) => {
      draft[f] = (s[f] || "").toString();
    });
    if (staleEmailInfo(s)) draft.hc_email = "";
    return draft;
  };
  const isEditing = (s) => Object.prototype.hasOwnProperty.call(editDrafts, s.id);
  // "Changed" = a field, or the remove-email box, differs from how the editor
  // opened. Save all only writes changed rows, so opening 40 editors and
  // pressing Save all can't quietly confirm 40 schools nobody looked at.
  const isDirty = (s) => {
    const d = editDrafts[s.id];
    if (!d) return false;
    if (d.__clearEmail) return true;
    const base = draftFromSchool(s);
    if (EDIT_FIELDS.some((f) => (d[f] || "").trim() !== (base[f] || "").trim())) return true;
    // Backup boxes only count when the draft actually carries them (a draft
    // saved in this browser before they existed has no such keys).
    return BACKUP_FIELDS.some((f) => Object.prototype.hasOwnProperty.call(d, f) && (d[f] || "").trim() !== (base[f] || "").trim());
  };
  const toggleEdit = (s) => {
    if (isEditing(s)) {
      closeEdit(s.id);
      return;
    }
    setEditDrafts((prev) => ({ ...prev, [s.id]: draftFromSchool(s) }));
    setEditErrors((prev) => {
      const { [s.id]: _drop, ...rest } = prev;
      return rest;
    });
  };
  const closeEdit = (id) => {
    setEditDrafts((prev) => {
      const { [id]: _drop, ...rest } = prev;
      return rest;
    });
    setEditErrors((prev) => {
      const { [id]: _drop, ...rest } = prev;
      return rest;
    });
  };
  const updateDraft = (id, field, value) => setEditDrafts((prev) => ({ ...prev, [id]: { ...(prev[id] || {}), [field]: value } }));
  // What the AI web check found that differs from what's on file, as
  // [{field, value, estimated}] -- the fields Quick Fix can fill in one click.
  const aiFindings = (s) => {
    const sg = s.ai_suggestion;
    if (!sg) return [];
    return EDIT_FIELDS.filter((f) => (sg[f] || "").trim() && (sg[f] || "").trim() !== (s[f] || "").trim()).map((f) => ({
      field: f,
      value: sg[f].trim(),
      estimated: f === "hc_email" && sg.hc_email_estimated,
    }));
  };
  // Reads the school's own staff pages for an email printed next to the coach
  // (app/api/admin/needs-review/find-email). Read-only: nothing is saved until
  // "Use this" fills the Email box and the row is saved like any other edit.
  const findEmail = async (s) => {
    setEmailFinds((prev) => ({ ...prev, [s.id]: { loading: true } }));
    try {
      const res = await authedFetch("/api/admin/needs-review/find-email", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ school_id: s.id }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || "Could not search the staff pages.");
      setEmailFinds((prev) => ({ ...prev, [s.id]: { data: json } }));
    } catch (err) {
      setEmailFinds((prev) => ({ ...prev, [s.id]: { error: err.message } }));
    }
  };
  const useFoundEmail = (s, email) => {
    setEmailDraft(s, email);
  };
  const setEmailDraft = (s, email) =>
    setEditDrafts((prev) => ({ ...prev, [s.id]: { ...(prev[s.id] || {}), hc_email: email, __clearEmail: false } }));
  const useAiField = (s, field) => {
    const f = aiFindings(s).find((x) => x.field === field);
    if (!f) return;
    // A different email than what the draft started with is also no longer the
    // "remove the old email" case, so untick that.
    setEditDrafts((prev) => ({ ...prev, [s.id]: { ...(prev[s.id] || {}), [field]: f.value, ...(field === "hc_email" ? { __clearEmail: false } : {}) } }));
  };
  // Fills every AI finding except a pattern-guessed email, which has to be
  // chosen on its own.
  const useAiAll = (s) => {
    const list = aiFindings(s).filter((x) => !x.estimated);
    if (!list.length) return;
    setEditDrafts((prev) => {
      const next = { ...(prev[s.id] || {}) };
      list.forEach((x) => {
        next[x.field] = x.value;
        if (x.field === "hc_email") next.__clearEmail = false;
      });
      return { ...prev, [s.id]: next };
    });
  };
  const openEditAllShown = () => {
    const targets = shownSchools.slice(0, EDIT_ALL_CAP);
    setEditDrafts((prev) => {
      const next = { ...prev };
      targets.forEach((s) => {
        if (!Object.prototype.hasOwnProperty.call(next, s.id)) next[s.id] = draftFromSchool(s);
      });
      return next;
    });
  };
  const closeAllEdits = () => {
    setEditDrafts({});
    setEditErrors({});
  };

  // Saves a school's backup contacts (AD name/email, coach's X, Facebook, Instagram) through
  // POST /api/admin/needs-review. Updates the row in place; the school stays in
  // the queue with its flag untouched.
  const saveBackup = async (schoolId, fields) => {
    const res = await authedFetch("/api/admin/needs-review", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ school_id: schoolId, fields }),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json.error || "Could not save these contacts.");
    setSchools((prev) => prev.map((x) => (x.id === schoolId ? { ...x, ...json.school } : x)));
    return json;
  };

  // Saves one school through /api/admin/needs-review/save. A save that
  // clears the school drops it from the queue; one the server holds back
  // (a previous coach's email still on the record, a changed coach with no
  // confirmed email, an email removed with nothing replacing it) is saved,
  // stays in the queue still flagged, and shows why.
  const saveRow = async (s) => {
    const d = editDrafts[s.id] || {};
    setSavingIds((prev) => ({ ...prev, [s.id]: true }));
    setEditErrors((prev) => {
      const { [s.id]: _drop, ...rest } = prev;
      return rest;
    });
    try {
      const fields = {};
      [...EDIT_FIELDS, ...BACKUP_FIELDS].forEach((f) => {
        const v = (d[f] || "").trim();
        if (v) fields[f] = v;
      });
      const res = await authedFetch("/api/admin/needs-review/save", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ school_id: s.id, fields, clear_email: Boolean(d.__clearEmail) }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || "Could not save this school.");
      if (Array.isArray(json.shared_email) && json.shared_email.length > 0) {
        setSharedNotice({ school: s.name, email: json.school?.hc_email || "", others: json.shared_email });
      }
      if (json.cleared) {
        dropClearedSchool(s.id);
        return true;
      }
      setSchools((prev) => prev.map((x) => (x.id === s.id ? { ...x, ...json.school, flagged_needs_review: true, needs_review_note: x.flagged_needs_review ? x.needs_review_note : json.reason } : x)));
      setRowNotes((prev) => ({ ...prev, [s.id]: `Saved, but still flagged: ${json.reason}` }));
      closeEdit(s.id);
      return true;
    } catch (err) {
      setEditErrors((prev) => ({ ...prev, [s.id]: err.message || "Could not save this school." }));
      return false;
    } finally {
      setSavingIds((prev) => {
        const { [s.id]: _drop, ...rest } = prev;
        return rest;
      });
    }
  };

  const saveAllChanged = async () => {
    const targets = shownSchools.filter((s) => isEditing(s) && isDirty(s));
    if (!targets.length) return;
    setError("");
    setSaveAllProgress({ done: 0, total: targets.length });
    let done = 0;
    let failed = 0;
    let next = 0;
    const worker = async () => {
      while (next < targets.length) {
        const s = targets[next];
        next += 1;
        // eslint-disable-next-line no-await-in-loop
        const ok = await saveRow(s);
        if (!ok) failed += 1;
        done += 1;
        setSaveAllProgress({ done, total: targets.length });
      }
    };
    await Promise.all(Array.from({ length: Math.min(SAVE_CONCURRENCY, targets.length) }, worker));
    setSaveAllProgress(null);
    if (failed > 0) setError(`Saved ${targets.length - failed} of ${targets.length} edited schools. The ${failed} that failed are still open with their error.`);
  };

  if (!canReview) {
    return (
      <div className="view">
        <div className="notice danger">The Needs Review queue is limited to Verification Staff and System Admins.</div>
      </div>
    );
  }

  const visibleStates = priorityOnly ? states.filter((s) => PRIORITY_STATES.includes(s.state)) : states;
  // Live "how many are left" counters -- the whole point of a queue is
  // knowing when you're done with it, not just what % complete it is.
  const totalRemaining = visibleStates.reduce((sum, s) => sum + (s.never_reviewed || 0), 0);
  const selectedStateSummary = selectedState ? states.find((s) => s.state === selectedState) : null;
  const remainingInSelectedState = selectedStateSummary ? selectedStateSummary.never_reviewed : schools.length;
  // Per-reason counts and the filtered list for the queue table.
  const reasonCounts = { paste: 0, unchecked: 0, flagged: 0, never: 0 };
  schools.forEach((s) => {
    reasonCounts[reasonOf(s)] += 1;
  });
  const flaggedCount = reasonCounts.paste + reasonCounts.unchecked + reasonCounts.flagged;
  const bounceCount = schools.filter(isHardBounceFlag).length;
  const aiCounts = {};
  AI_FILTER_ORDER.forEach((k) => {
    aiCounts[k] = schools.filter(AI_FILTERS[k].test).length;
  });
  const backupCounts = {};
  BACKUP_FILTER_ORDER.forEach((k) => {
    backupCounts[k] = schools.filter(BACKUP_FILTERS[k].test).length;
  });
  const shownSchools = schools.filter((s) => {
    if (reasonFilter === "all") return true;
    if (BACKUP_FILTERS[reasonFilter]) return BACKUP_FILTERS[reasonFilter].test(s);
    if (reasonFilter === "flagged") return reasonOf(s) !== "never";
    if (reasonFilter === "bounce") return isHardBounceFlag(s);
    if (AI_FILTERS[reasonFilter]) return AI_FILTERS[reasonFilter].test(s);
    return reasonOf(s) === reasonFilter;
  });
  // What the two AI buttons act on: whatever the current filter is showing.
  const aiSendable = shownSchools.filter((s) => !s.ai_check);
  const aiConfirmable = shownSchools.filter((s) => s.ai_check?.confirmable);
  const openEditCount = shownSchools.filter(isEditing).length;
  const dirtyEditCount = shownSchools.filter((s) => isEditing(s) && isDirty(s)).length;

  return (
    <div className="view">
      <Link href="/admin" className="btn btn-sm" style={{ marginBottom: 12, display: "inline-flex" }}>
        ← Back to Admin
      </Link>
      <div className="view-header">
        <div>
          <h1>Needs Review</h1>
          <p>
            Schools that need a second look, by state: ones someone flagged for review (with the reason shown) come first, then schools whose
            coach name, email, cell, or office phone has never been specifically re-checked since import.
          </p>
          <p>
            <Link href="/admin/shared-email" className="btn btn-sm btn-gold">Shared Email: one coach email on two schools</Link>
          </p>
        </div>
      </div>

      {sharedNotice && (
        <div className="notice" style={{ marginBottom: 14, background: "#fff1de", color: "#8a4b00" }}>
          Saved {sharedNotice.school}, but heads up: {sharedNotice.email} is also on{" "}
          {sharedNotice.others.map((o) => `${o.name} (${o.city}, ${o.state})`).join("; ")}. One of them may be wrong.{" "}
          <Link href="/admin/shared-email">Open Shared Email</Link>{" "}
          <button className="btn btn-sm" style={{ marginLeft: 8 }} onClick={() => setSharedNotice(null)}>Dismiss</button>
        </div>
      )}
      {error && (
        <div className="notice danger" style={{ marginBottom: 14 }}>
          {error}
        </div>
      )}

      {!selectedState && (
        <div className="card" style={{ marginBottom: 14 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
            <h3 style={{ margin: 0 }}>Coverage by state</h3>
            <label style={{ fontSize: 13, display: "flex", gap: 6, alignItems: "center" }}>
              <input type="checkbox" checked={priorityOnly} onChange={(e) => setPriorityOnly(e.target.checked)} />
              Priority recruiting states only ({PRIORITY_STATES.join(", ")})
            </label>
          </div>

          {!loadingStates && visibleStates.length > 0 && (
            <div style={{ fontSize: 12.5, color: "#697386", marginTop: 8 }}>
              <strong style={{ color: totalRemaining > 0 ? "#b3261e" : "#1e7145" }}>{totalRemaining.toLocaleString()}</strong>{" "}
              {totalRemaining === 1 ? "school" : "schools"} still left to verify{priorityOnly ? " across the priority states" : ""}.
            </div>
          )}

          {loadingStates ? (
            <div className="empty-state">Loading…</div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 10 }}>
              {visibleStates.map((s) => (
                <div
                  key={s.state}
                  onClick={() => loadState(s.state)}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 14,
                    padding: "9px 10px",
                    border: "1px solid #e3e6ea",
                    borderRadius: 8,
                    cursor: "pointer",
                  }}
                >
                  <span style={{ width: 34, fontWeight: 700 }}>{s.state}</span>
                  <span style={{ width: 150, fontSize: 12.5, color: "#697386" }}>
                    {s.ever_reviewed}/{s.total_schools} checked
                    {s.never_reviewed > 0 && <span style={{ color: "#b3261e", fontWeight: 600 }}> · {s.never_reviewed} left</span>}
                  </span>
                  <span style={{ flex: 1 }}>
                    <CoverageBar pct={parseFloat(s.pct_reviewed)} />
                  </span>
                  <span style={{ width: 54, textAlign: "right", fontSize: 12.5, fontWeight: 700 }}>
                    {s.pct_reviewed}%
                  </span>
                  {s.is_priority_state && (
                    <span className="badge" style={{ color: "#1c5fb3", background: "#e7effc" }}>
                      ICP
                    </span>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {selectedState && (
        <div className="card" style={{ marginBottom: 14 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10, flexWrap: "wrap", gap: 8 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
              <h3 style={{ margin: 0 }}>{selectedState} — review queue</h3>
              {!loadingSchools && (
                <span
                  className="badge"
                  style={{
                    color: remainingInSelectedState > 0 ? "#b3261e" : "#1e7145",
                    background: remainingInSelectedState > 0 ? "#fdeeed" : "#e9f5ee",
                    fontWeight: 700,
                  }}
                >
                  {remainingInSelectedState} left to verify
                </span>
              )}
              {!loadingSchools && reviewedToday > 0 && (
                <span className="badge" style={{ color: "#1e7145", background: "#e9f5ee", fontWeight: 700 }}>
                  ✓ {reviewedToday} confirmed today
                </span>
              )}
            </div>
            <button className="btn btn-sm" onClick={() => { setSelectedState(null); try { window.localStorage.removeItem(LAST_STATE_KEY); } catch {} try { window.history.replaceState(window.history.state, "", window.location.pathname); } catch {} }}>
              ← All states
            </button>
          </div>

          {loadingSchools ? (
            <div className="empty-state">Loading…</div>
          ) : schools.length === 0 ? (
            <div className="empty-state">
              Nothing left to check in {selectedState} — nice.
              {reviewedToday > 0 && (
                <div style={{ marginTop: 6, fontSize: 12.5, color: "#1e7145", fontWeight: 600 }}>✓ {reviewedToday} confirmed today.</div>
              )}
            </div>
          ) : (
            <>
            {totalInQueue > schools.length && (
              <div className="notice danger" style={{ marginBottom: 10, fontSize: 12.5 }}>
                Showing the first {schools.length.toLocaleString()} of {totalInQueue.toLocaleString()} schools in this state&apos;s queue (flagged ones first). Confirm some and reload to
                bring the rest up.
              </div>
            )}
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 10, alignItems: "center" }}>
              <button className={`btn btn-sm ${reasonFilter === "all" ? "btn-gold" : ""}`} onClick={() => setReasonFilter("all")}>
                All ({schools.length})
              </button>
              {flaggedCount > 0 && (
                <button className={`btn btn-sm ${reasonFilter === "flagged" ? "btn-gold" : ""}`} onClick={() => setReasonFilter("flagged")}>
                  All flagged ({flaggedCount})
                </button>
              )}
              {bounceCount > 0 && (
                <button className={`btn btn-sm ${reasonFilter === "bounce" ? "btn-gold" : ""}`} onClick={() => setReasonFilter("bounce")} title="Schools flagged because their head coach email hard-bounced in the 9/23 newsletter send.">
                  Hard bounce ({bounceCount})
                </button>
              )}
              {REASON_ORDER.filter((r) => reasonCounts[r] > 0).map((r) => (
                <button key={r} className={`btn btn-sm ${reasonFilter === r ? "btn-gold" : ""}`} onClick={() => setReasonFilter(r)}>
                  {REASONS[r].label} ({reasonCounts[r]})
                </button>
              ))}
              {AI_FILTER_ORDER.filter((k) => aiCounts[k] > 0 && (k !== "ai_none" || aiCounts[k] < schools.length)).map((k) => (
                <button key={k} className={`btn btn-sm ${reasonFilter === k ? "btn-gold" : ""}`} onClick={() => setReasonFilter(k)}>
                  {AI_FILTERS[k].label} ({aiCounts[k]})
                </button>
              ))}
              {BACKUP_FILTER_ORDER.filter((k) => backupCounts[k] > 0).map((k) => (
                <button
                  key={k}
                  className={`btn btn-sm ${reasonFilter === k ? "btn-gold" : ""}`}
                  onClick={() => setReasonFilter(k)}
                  title={k === "no_backup" ? "Schools where the coach's email is the only way to reach them: no AD email, no cell, no X, no Facebook, no Instagram." : "Schools with an athletic director email on file that is not just the coach's own address."}
                >
                  {BACKUP_FILTERS[k].label} ({backupCounts[k]})
                </button>
              ))}
              {reasonFilter !== "all" && (
                <span style={{ fontSize: 12, color: "#697386" }}>
                  Showing {shownSchools.length} of {schools.length}
                </span>
              )}
            </div>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 10, alignItems: "center" }}>
              <button
                className="btn btn-sm"
                disabled={aiBusy || aiSendable.length === 0}
                onClick={() => sendToAi(aiSendable)}
                title="One click: queues these schools, searches the web for each one's current head coach, and submits them to the AI. Keep this tab open for a couple of minutes while the searches run. Searches and AI time are charged."
              >
                {aiStep?.step === "fetch"
                  ? `Searching the web… ${aiStep.done} of ${aiStep.total}`
                  : aiStep?.step === "submit"
                  ? "Sending to the AI…"
                  : aiBusy
                  ? "Working…"
                  : `Send ${Math.min(aiSendable.length, AI_SEND_CAP)}${aiSendable.length > AI_SEND_CAP ? ` of ${aiSendable.length}` : ""} to AI verification`}
              </button>
              <button
                className="btn btn-sm"
                style={aiConfirmable.length ? { background: "#1e7145", color: "#fff", borderColor: "#1e7145" } : undefined}
                disabled={aiBusy || aiConfirmable.length === 0}
                onClick={() => confirmAiMatched(aiConfirmable)}
                title="Confirms the schools whose AI web check found the same coach and email as on file, at high confidence. Logged as an AI lookup."
              >
                {`Confirm ${aiConfirmable.length} AI-matched`}
              </button>
              <Link href="/admin/batch-coach-info" className="btn btn-sm">
                Open Batch Coach-Info →
              </Link>
            </div>
            {aiNote && (
              <div className={`notice ${aiNote.kind === "danger" ? "danger" : "info"}`} style={{ marginBottom: 10, fontSize: 12.5 }}>
                {aiNote.text}
              </div>
            )}
            {aiRuns.length > 0 && (
              <div style={{ marginBottom: 10, padding: "8px 10px", border: "1px solid #d7e3f3", background: "#f6f9fd", borderRadius: 8, fontSize: 12.5 }}>
                <div style={{ fontWeight: 600, marginBottom: 4 }}>AI verification runs in progress</div>
                {aiRuns.map((r) => {
                  const mine = aiStep && aiStep.runId === r.id;
                  return (
                    <div key={r.id} style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", padding: "3px 0" }}>
                      <span>
                        <strong>Run #{r.id}</strong> · {r.requested_count} school{r.requested_count === 1 ? "" : "s"} · {RUN_STATUS_TEXT[r.status] || r.status}
                      </span>
                      {r.status === "collecting" ? (
                        <button className="btn btn-sm" disabled={aiBusy} onClick={() => prepareAndSubmitRun(r.id)}>
                          {mine && aiStep.step === "fetch" ? `Searching… ${aiStep.done} of ${aiStep.total}` : mine ? "Sending…" : "Fetch sources & submit"}
                        </button>
                      ) : (
                        <button className="btn btn-sm" disabled={aiBusy} onClick={() => checkAndCollectRun(r.id)}>
                          {mine && aiStep.step === "check" ? "Checking…" : mine && aiStep.step === "collect" ? "Collecting…" : "Check & collect"}
                        </button>
                      )}
                    </div>
                  );
                })}
                <div style={{ color: "#697386", fontSize: 11.5, marginTop: 2 }}>Anything the AI finishes is also collected automatically overnight; results then show in the AI check column.</div>
              </div>
            )}
            <div
              style={{
                position: "sticky",
                top: 0,
                zIndex: 5,
                display: "flex",
                alignItems: "center",
                flexWrap: "wrap",
                gap: 8,
                marginBottom: 8,
                padding: "8px 10px",
                background: openEditCount > 0 ? "#eef4fb" : "#f8fafc",
                border: `1px solid ${openEditCount > 0 ? "#cfe0f2" : "#e3e6ea"}`,
                borderRadius: 8,
                fontSize: 12.5,
              }}
            >
              <button className="btn btn-sm" disabled={shownSchools.length === 0 || !!saveAllProgress} onClick={openEditAllShown}>
                Edit all shown ({Math.min(shownSchools.length, EDIT_ALL_CAP)})
              </button>
              {openEditCount > 0 ? (
                <>
                  <span>
                    <strong>{openEditCount}</strong> open · <strong>{dirtyEditCount}</strong> changed
                  </span>
                  <button className="btn btn-gold btn-sm" disabled={!!saveAllProgress || dirtyEditCount === 0} onClick={saveAllChanged}>
                    {saveAllProgress ? `Saving ${saveAllProgress.done} of ${saveAllProgress.total}…` : `Save all changed (${dirtyEditCount})`}
                  </button>
                  <button className="btn btn-sm" disabled={!!saveAllProgress} onClick={closeAllEdits}>
                    Close all
                  </button>
                  <span style={{ color: "#9aa1ab", fontSize: 11.5 }}>
                    A save counts as your review: the school is marked verified and leaves the queue, unless its email still looks like the previous coach&apos;s. Save all only writes rows you changed.
                  </span>
                </>
              ) : (
                <span style={{ color: "#9aa1ab", fontSize: 11.5 }}>Open Quick Fix on several schools, check each on its athletics site, then save them all at once.</span>
              )}
            </div>
            <table>
              <thead>
                <tr>
                  <th>School</th>
                  <th>Coach</th>
                  <th>Email</th>
                  <th>Cell</th>
                  <th>Office</th>
                  <th>Status</th>
                  <th>AI check</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {shownSchools.map((s) => {
                  const stale = staleEmailInfo(s);
                  const findings = aiFindings(s);
                  const draft = editDrafts[s.id] || {};
                  const editing = isEditing(s);
                  const saving = !!savingIds[s.id];
                  return [
                  <tr key={s.id} id={`nr-row-${s.id}`} onClickCapture={() => rememberSchool(s.id)} onFocusCapture={() => rememberSchool(s.id)}>
                    <td>
                      <Link href={`/schools/${s.id}`} target="_blank" rel="noopener noreferrer" title="Opens in a new tab so this queue stays open">{s.name}</Link>
                      {s.is_co_op === "Yes" && (
                        <span className="badge" style={{ marginLeft: 6, color: "#5b3fa6", background: "#efe9fb", fontWeight: 700 }} title="Co-op / combined program">Co-op</span>
                      )}
                      <div style={{ fontSize: 11.5, color: "#697386" }}>{schoolAddressLine(s)}</div>
                      <div style={{ marginTop: 3 }}>
                        <SchoolSiteLink school={s} />
                      </div>
                      <BackupStrip school={s} onSave={saveBackup} />
                      {s.flagged_needs_review && s.needs_review_note && (
                        <div style={{ fontSize: 11.5, color: "#8a6d3b", fontStyle: "italic", marginTop: 2, maxWidth: 340 }}>{s.needs_review_note}</div>
                      )}
                    </td>
                    <td>
                      {s.hc_first_name || s.hc_last_name ? (
                        `${s.hc_first_name ?? ""} ${s.hc_last_name ?? ""}`.trim()
                      ) : (
                        <span style={{ color: "#a2a9b6" }}>—</span>
                      )}
                    </td>
                    <td>
                      {s.hc_email || <span style={{ color: "#a2a9b6" }}>—</span>}
                      {stale && (
                        <div style={{ fontSize: 11.5, color: "#b3261e", fontWeight: 600, maxWidth: 220 }}>⚠ Looks like the previous coach&apos;s email ({stale.priorLast})</div>
                      )}
                      {findings.find((x) => x.field === "hc_email") && (
                        <div style={{ fontSize: 11.5, color: "#1e7145", maxWidth: 220, wordBreak: "break-all" }}>
                          AI found: {findings.find((x) => x.field === "hc_email").value}
                          {findings.find((x) => x.field === "hc_email").estimated ? " (guess)" : ""}
                        </div>
                      )}
                    </td>
                    <td>{s.hc_cell || <span style={{ color: "#a2a9b6" }}>—</span>}</td>
                    <td>{s.hc_office || <span style={{ color: "#a2a9b6" }}>—</span>}</td>
                    <td>
                      {/* Every row here is guaranteed never_reviewed=true -- the API now
                          filters out anything already confirmed, so this queue only ever
                          shows what's actually still outstanding. */}
                      <span className="badge" style={{ color: REASONS[reasonOf(s)].color, background: REASONS[reasonOf(s)].bg }}>
                        {REASONS[reasonOf(s)].label}
                      </span>
                    </td>
                    <td>
                      <AiCheckCell ai={s.ai_check} />
                    </td>
                    <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                      <button
                        className="btn btn-sm"
                        style={editing ? { background: "#0b5fff", borderColor: "#0b5fff", color: "#fff", marginRight: 6 } : { marginRight: 6 }}
                        onClick={() => toggleEdit(s)}
                        disabled={saving || !!saveAllProgress}
                        title="Fix the coach name, email or phones right here, then save"
                      >
                        {editing ? "Editing…" : "Edit"}
                      </button>
                      <button
                        className="btn btn-sm"
                        style={{ background: "#1e7145", color: "#fff", borderColor: "#1e7145" }}
                        onClick={() => confirmAccurate(s.id)}
                        disabled={confirmingId === s.id || saving}
                        title={stale ? "The email on file still looks like the previous coach's — Edit it first, or use Confirm anyway if you have checked it" : undefined}
                      >
                        {confirmingId === s.id ? "Saving…" : "Confirmed accurate"}
                      </button>
                    </td>
                  </tr>,
                  confirmErrors[s.id] && !editing && (
                    <tr key={`confirm-err-${s.id}`}>
                      <td colSpan={8} style={{ fontSize: 12.5, color: "#b3261e", paddingTop: 0 }}>
                        <strong>Not confirmed:</strong> {confirmErrors[s.id].message}
                        {confirmErrors[s.id].stale && (
                          <button
                            className="btn btn-sm"
                            style={{ marginLeft: 10 }}
                            onClick={() => confirmAccurate(s.id, null, true)}
                            disabled={confirmingId === s.id}
                            title="Use this only after checking that this email really is the current coach's. It is logged as an override."
                          >
                            {confirmingId === s.id ? "Saving…" : "Confirm anyway"}
                          </button>
                        )}
                      </td>
                    </tr>
                  ),
                  rowNotes[s.id] && !editing && (
                    <tr key={`note-${s.id}`}>
                      <td colSpan={8} style={{ fontSize: 12, color: "#8a6d3b", paddingTop: 0 }}>
                        {rowNotes[s.id]}
                      </td>
                    </tr>
                  ),
                  editing && (
                    <tr key={`edit-${s.id}`} style={{ background: "#f8fafc" }} onClickCapture={() => rememberSchool(s.id)} onFocusCapture={() => rememberSchool(s.id)}>
                      <td colSpan={8} style={{ padding: "10px 8px 14px" }}>
                        <div style={{ fontSize: 11.5, fontWeight: 600, color: "#697386", marginBottom: 8, display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
                          <span>Quick Fix — {s.name}</span>
                          <SchoolSiteLink school={s} />
                        </div>
                        {s.ai_suggestion && (
                          <div style={{ marginBottom: 10, padding: "8px 10px", background: "#f0f7f2", border: "1px solid #cfe6d7", borderRadius: 8, fontSize: 12.5 }}>
                            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginBottom: findings.length ? 6 : 0 }}>
                              <strong style={{ color: "#1e7145" }}>AI web check</strong>
                              <span style={{ color: "#697386", fontSize: 11.5 }}>
                                run #{s.ai_suggestion.run_id}
                                {s.ai_suggestion.mode ? ` (${String(s.ai_suggestion.mode).replace(/_/g, " ")})` : ""}
                                {s.ai_suggestion.confidence ? ` · ${s.ai_suggestion.confidence} confidence` : ""}
                              </span>
                              {findings.length === 0 && <span style={{ color: "#697386" }}>— found nothing different from what's on file.</span>}
                              {findings.some((x) => !x.estimated) && (
                                <button className="btn btn-sm" onClick={() => useAiAll(s)} style={{ marginLeft: "auto" }}>
                                  Use all
                                </button>
                              )}
                            </div>
                            {findings.map((x) => {
                              const filled = (draft[x.field] || "").trim() === x.value;
                              return (
                                <div key={x.field} style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", padding: "2px 0" }}>
                                  <span style={{ width: 90, color: "#697386" }}>{EDIT_LABELS[x.field]}</span>
                                  <span style={{ fontWeight: 600, wordBreak: "break-all" }}>{x.value}</span>
                                  {s[x.field] ? <span style={{ color: "#9aa1ab" }}>(on file: {s[x.field]})</span> : null}
                                  {x.estimated && <span style={{ color: "#8a6100", fontWeight: 600 }}>pattern-estimated, never seen on a page</span>}
                                  {filled ? (
                                    <span style={{ color: "#1e7145", fontWeight: 600 }}>✓ filled in</span>
                                  ) : (
                                    <button className="btn btn-sm" onClick={() => useAiField(s, x.field)}>
                                      Use this
                                    </button>
                                  )}
                                </div>
                              );
                            })}
                            {s.ai_suggestion.second_pass && s.ai_suggestion.second_pass.verdict === "contradicted" && (
                              <div style={{ marginTop: 6, padding: "6px 8px", background: "#fdeeed", border: "1px solid #f3c9c5", borderRadius: 6, color: "#8c1d18" }}>
                                <strong>Second look found a conflict</strong>
                                {s.ai_suggestion.second_pass.conflicting_name ? ` (${s.ai_suggestion.second_pass.conflicting_name})` : ""}: {s.ai_suggestion.second_pass.reason}
                                {s.ai_suggestion.second_pass.conflicting_quote && <div style={{ fontStyle: "italic", marginTop: 2 }}>&ldquo;{s.ai_suggestion.second_pass.conflicting_quote}&rdquo;</div>}
                              </div>
                            )}
                            {s.ai_suggestion.evidence && (
                              <div style={{ marginTop: 6, color: "#4a5568" }}>
                                <span style={{ color: "#697386" }}>Proof the AI showed: </span>
                                {s.ai_suggestion.evidence.quote ? (
                                  <span style={{ fontStyle: "italic" }}>
                                    &ldquo;{s.ai_suggestion.evidence.quote}&rdquo;
                                    {s.ai_suggestion.evidence.quote_verified === true && <span style={{ color: "#1e7145", fontStyle: "normal" }}> ✓ found on the page</span>}
                                    {s.ai_suggestion.evidence.quote_verified === false && <span style={{ color: "#b3261e", fontStyle: "normal" }}> ✗ not found on the page</span>}
                                  </span>
                                ) : (
                                  <span style={{ color: "#b3261e" }}>none given</span>
                                )}
                                {s.ai_suggestion.evidence.url && (
                                  <>
                                    {" "}
                                    <a href={linkableUrl(s.ai_suggestion.evidence.url)} target="_blank" rel="noopener noreferrer" style={{ fontSize: 11.5 }}>
                                      open source ↗
                                    </a>
                                  </>
                                )}
                                <div style={{ fontSize: 11.5, marginTop: 2, color: s.ai_suggestion.evidence.freshness === "current" ? "#1e7145" : "#8a6100" }}>
                                  {s.ai_suggestion.evidence.freshness === "current"
                                    ? "Current-season evidence"
                                    : s.ai_suggestion.evidence.freshness === "older"
                                    ? "Only last season's evidence"
                                    : s.ai_suggestion.evidence.freshness === "stale"
                                    ? "Evidence is more than a season old"
                                    : "No dated evidence shown"}
                                  {s.ai_suggestion.evidence.date ? ` · page dated ${s.ai_suggestion.evidence.date}` : ""}
                                  {s.ai_suggestion.evidence.recency_date ? ` · activity dated ${s.ai_suggestion.evidence.recency_date}` : ""}
                                </div>
                              </div>
                            )}
                            {s.ai_suggestion.notes && (
                              <div style={{ marginTop: 4 }}>
                                <button
                                  type="button"
                                  onClick={() => setAiNotesOpen((prev) => ({ ...prev, [s.id]: !prev[s.id] }))}
                                  style={{ background: "none", border: "none", padding: 0, color: "#5b7fb5", fontSize: 11.5, cursor: "pointer", textDecoration: "underline" }}
                                >
                                  {aiNotesOpen[s.id] ? "Hide reasoning" : "Why?"}
                                </button>
                                {aiNotesOpen[s.id] && <div style={{ marginTop: 2, fontStyle: "italic", color: "#697386" }}>&ldquo;{s.ai_suggestion.notes}&rdquo;{s.ai_suggestion.source ? ` — ${s.ai_suggestion.source}` : ""}</div>}
                              </div>
                            )}
                          </div>
                        )}
                        {(s.hc_first_name || s.hc_last_name) && (
                          <div style={{ marginBottom: 10, padding: "8px 10px", background: "#f7f8fb", border: "1px solid #e3e6ea", borderRadius: 8, fontSize: 12.5 }}>
                            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                              <strong style={{ color: "#3b4a63" }}>Staff-page email finder</strong>
                              <span style={{ color: "#697386", fontSize: 11.5 }}>Reads this school&apos;s own pages for an address printed next to {s.hc_first_name} {s.hc_last_name}. Never guesses.</span>
                              <button className="btn btn-sm" style={{ marginLeft: "auto" }} disabled={!!emailFinds[s.id]?.loading} onClick={() => findEmail(s)}>
                                {emailFinds[s.id]?.loading ? "Reading pages…" : emailFinds[s.id]?.data ? "Search again" : "Find email on staff pages"}
                              </button>
                            </div>
                            {emailFinds[s.id]?.error && <div style={{ color: "#b3261e", marginTop: 6 }}>{emailFinds[s.id].error}</div>}
                            {emailFinds[s.id]?.data && (
                              <div style={{ marginTop: 6 }}>
                                {emailFinds[s.id].data.candidates.length === 0 && (
                                  <div style={{ color: "#697386" }}>
                                    No address for {emailFinds[s.id].data.coach} was found on the pages read ({emailFinds[s.id].data.pages_checked.filter((p) => p.ok).length} readable). Try the athletics site link above.
                                  </div>
                                )}
                                {emailFinds[s.id].data.candidates.map((c) => {
                                  const filled = (draft.hc_email || "").trim().toLowerCase() === c.email.toLowerCase();
                                  return (
                                    <div key={c.email} style={{ padding: "4px 0", borderTop: "1px solid #eceff3" }}>
                                      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                                        <span style={{ fontWeight: 600, wordBreak: "break-all" }}>{c.email}</span>
                                        <span style={{ color: c.strength === "strong" ? "#1e7145" : "#8a6100", fontSize: 11.5, fontWeight: 600 }}>{c.strength === "strong" ? "found next to the coach's name" : "possible match"}</span>
                                        {c.same_as_on_file && <span style={{ color: "#697386", fontSize: 11.5 }}>(same as on file)</span>}
                                        {c.generic && <span style={{ color: "#b3261e", fontSize: 11.5 }}>general mailbox</span>}
                                        {c.off_domain && <span style={{ color: "#8a6100", fontSize: 11.5 }}>not on the school&apos;s domain</span>}
                                        {filled ? (
                                          <span style={{ color: "#1e7145", fontWeight: 600 }}>✓ filled in</span>
                                        ) : (
                                          <button className="btn btn-sm" onClick={() => useFoundEmail(s, c.email)}>
                                            Use this
                                          </button>
                                        )}
                                      </div>
                                      <div style={{ fontStyle: "italic", color: "#697386", fontSize: 11.5 }}>
                                        &ldquo;…{c.context}…&rdquo;{" "}
                                        {c.url && (
                                          <a href={linkableUrl(c.url)} target="_blank" rel="noopener noreferrer" style={{ fontStyle: "normal" }}>
                                            open page ↗
                                          </a>
                                        )}
                                      </div>
                                    </div>
                                  );
                                })}
                                {emailFinds[s.id].data.pattern_hint && (
                                  <div style={{ marginTop: 4, fontSize: 11.5, color: "#8a6100" }}>
                                    Hint only: other staff here use {emailFinds[s.id].data.pattern_hint.pattern} (for example {emailFinds[s.id].data.pattern_hint.example}). That is not this coach&apos;s email and is never applied.
                                  </div>
                                )}
                              </div>
                            )}
                          </div>
                        )}
                        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(190px, 1fr))", gap: 8 }}>
                          {EDIT_FIELDS.map((f) => (
                            <label key={f} style={{ fontSize: 11.5, color: "#697386" }}>
                              {EDIT_LABELS[f]}
                              <input
                                value={draft[f] || ""}
                                onChange={(e) => updateDraft(s.id, f, e.target.value)}
                                style={{ width: "100%", marginTop: 2, fontSize: 12.5 }}
                                placeholder={s[f] || ""}
                              />
                            </label>
                          ))}
                        </div>
                        <div style={{ marginTop: 10, fontSize: 11.5, fontWeight: 600, color: "#697386" }}>
                          Backup contacts — in case the coach&apos;s email can&apos;t be confirmed
                        </div>
                        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(190px, 1fr))", gap: 8, marginTop: 4 }}>
                          {BACKUP_FIELDS.map((f) => (
                            <label key={f} style={{ fontSize: 11.5, color: "#697386" }}>
                              {BACKUP_LABELS[f]}
                              <input
                                value={draft[f] || ""}
                                onChange={(e) => updateDraft(s.id, f, e.target.value)}
                                style={{ width: "100%", marginTop: 2, fontSize: 12.5 }}
                                placeholder={f === "hc_twitter" ? "@handle or x.com link" : f === "hc_facebook" ? "facebook.com/…" : f === "hc_instagram" ? "@handle or instagram.com/…" : f === "ad_email" ? "name@school.org" : ""}
                              />
                            </label>
                          ))}
                        </div>
                        {stale && (
                          <label style={{ display: "block", marginTop: 8, fontSize: 12, color: "#8a6100" }}>
                            <input type="checkbox" checked={Boolean(draft.__clearEmail)} onChange={(e) => updateDraft(s.id, "__clearEmail", e.target.checked)} style={{ marginRight: 6 }} />
                            Remove the previous coach&apos;s email ({s.hc_email}) — it contains {stale.priorLast}. Type the current coach&apos;s email in the Email box to replace it, or tick this to clear it.
                          </label>
                        )}
                        {editErrors[s.id] && (
                          <div className="notice danger" style={{ marginTop: 8, fontSize: 12.5 }}>
                            {editErrors[s.id]}
                          </div>
                        )}
                        <div style={{ display: "flex", gap: 6, marginTop: 10, alignItems: "center", flexWrap: "wrap" }}>
                          <button className="btn btn-gold btn-sm" disabled={saving || !!saveAllProgress} onClick={() => saveRow(s)}>
                            {saving ? "Saving…" : "Save & confirm this row"}
                          </button>
                          <button className="btn btn-sm" disabled={saving || !!saveAllProgress} onClick={() => closeEdit(s.id)}>
                            Cancel
                          </button>
                          <span style={{ fontSize: 11, color: "#9aa1ab" }}>Blank fields are left as they are. Saving marks this school reviewed.</span>
                        </div>
                      </td>
                    </tr>
                  ),
                  ];
                })}
              </tbody>
            </table>
            {shownSchools.length === 0 && <div className="empty-state">No schools match this filter.</div>}
            </>
          )}

          {/* Repeats the counter after the table too, so it's visible without
              scrolling back up once the list runs longer than one screen. */}
          {!loadingSchools && schools.length > 0 && (
            <div style={{ marginTop: 10, fontSize: 12.5, color: "#697386" }}>
              <strong style={{ color: "#b3261e" }}>{remainingInSelectedState}</strong> left to verify in {selectedState}
              {reviewedToday > 0 && (
                <>
                  {" "}
                  · <strong style={{ color: "#1e7145" }}>✓ {reviewedToday}</strong> confirmed today
                </>
              )}
              .
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export default function NeedsReviewPage() {
  return (
    <Suspense fallback={<div className="view"><div className="empty-state">Loading…</div></div>}>
      <NeedsReviewPageInner />
    </Suspense>
  );
}
