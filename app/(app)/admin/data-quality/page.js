"use client";
import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import Link from "next/link";
import Papa from "papaparse";
import { getSupabaseBrowserClient } from "@/lib/supabase/client";
import { useAuth } from "@/lib/auth-context";
import { classifySchools, classifySchool, isBlank, hasFullCoachRecord } from "@/lib/dataQuality";
import { phoneDigits, socialHandleKey, resolveCoachNameAt, resolveFieldValueAt } from "@/lib/coachHistory";
import { NEEDS_REVIEW_CLEAR_FIELDS } from "@/lib/needsReview";

const PAGE_SIZE = 1000;
const DISPLAY_CAP = 200;
const BATCH_SIZE = 300;
const RECHECK_LIMIT = 2000;
// Matches the recency bonus bands in compute_school_confidence_score() --
// a verified school's confidence score starts losing its recency bonus
// past 180 days since last_verified_at (10 -> 5), and loses it entirely
// past 365 days (5 -> 0). This queue surfaces those schools before that
// decay happens quietly in the background.
const RECHECK_CUTOFF_DAYS = 180;
const RECHECK_STALE_DAYS = 365;
// Matches BATCH_SIZE in app/api/cron/recheck-schools -- the nightly sweep
// only ever pulls this many schools per run, oldest-checked first, so this
// preview shows exactly the batch that will run tonight, in the same order.
const RECHECK_BATCH_SIZE = 500;
// The nightly cron fires at "0 9 * * *" (see vercel.json) -- 9:00 AM UTC,
// which is 4:00 AM Central during Daylight Time and 3:00 AM Central during
// Standard Time. Just used for the plain-English schedule line below.
const RECHECK_SCHEDULE_LABEL = "every night at 4:00 AM Central (9:00 AM UTC — 3:00 AM Central once clocks fall back)";
// Today's List -- see its derivation near the render below. Capped well
// under a full scroll on purpose: the point is a daily list that's
// actually finishable, not another long queue.
const TODAYS_LIST_SIZE = 25;
const TODAYS_LIST_FLAG_CAP = 15;
// How far back the MaxPreps Opportunities report scans school_recheck_log
// looking for each school's most recent result -- roughly a week's worth
// of nightly runs at RECHECK_BATCH_SIZE. This is deliberately a "recent
// activity" report, not an exhaustive one: the point is surfacing schools
// the sweep JUST failed to confirm, not every school lacking a MaxPreps
// URL (most of the database, per the coverage stats above).
const MAXPREPS_OPP_LOG_SCAN = 4000;

// Caches the last scan's review queue (and current filter/sort) in
// sessionStorage so leaving this tab -- opening a school profile, an
// accidental refresh, anything short of closing the tab -- doesn't force
// a full ~14,600-school re-scan just to get back to where you were.
// "Open Profile" already opens in a new tab for the same reason; this is
// the safety net for everything else. Cleared automatically when the tab
// closes (sessionStorage), and always overwritten by an explicit
// Re-scan Database.
const SCAN_CACHE_KEY = "csd_dq_scan_cache_v1";
const SCAN_CACHE_STALE_MS = 6 * 60 * 60 * 1000; // 6 hours

// Same idea as SCAN_CACHE_KEY, for the "Find & Edit a School" search below
// -- the search box, its results, and whichever one (if any) has its Quick
// Fix editor open. Without this, leaving the tab (a back-button press, an
// accidental refresh -- "Open Profile" itself already opens in a new tab)
// meant losing the search and landing back on an empty box.
const FIND_SCHOOL_CACHE_KEY = "csd_dq_find_school_cache_v1";

// Same idea again, but for scroll position instead of data -- this whole
// page's window scroll, plus the Coach Change History list's own inner
// scrollbar (it's capped to a small box, see its overflow:auto container
// below). Every list on this page keeps reloading fine across a
// navigation away and back (that's what the two caches above are for),
// but the page itself always remounted at the very top -- so a specific
// record found by scrolling down a long list was lost every time you left
// for any reason (another item in the top nav, a back-button press) and
// had to be scrolled back down to from scratch. Session-scoped like the
// caches above: just "where was I," cleared when the tab closes.
const SCROLL_CACHE_KEY = "csd_dq_scroll_cache_v1";

// Same idea again, but for which of the two tabs (Coach-Change Radar vs
// Progress) was open, plus the Browse Schools by Coverage filter/state/
// search underneath it. The page always remounts on a navigation away and
// back (see SCROLL_CACHE_KEY above), which resets pageTab to its "radar"
// default -- so leaving the Progress tab to open a school (Browse Schools
// by Coverage's Open link, same tab) and pressing Back was dropping Larry
// back on the Radar tab instead of where he'd been working, with
// "Missing coach info" reset back to "All". Session-scoped like the
// caches above.
const PAGE_TAB_CACHE_KEY = "csd_dq_page_tab_cache_v1";

// Reads PAGE_TAB_CACHE_KEY synchronously, for use as a useState lazy
// initializer (see pageTab/coverageFilter/coverageStateFilter/coverageSearch
// below). The first version of this fix restored the cache from a
// useEffect after mount instead -- but that effect ran alongside another
// effect (the one that WRITES this same cache on every pageTab/filter
// change) that also fires on mount, and on mount it fires using the
// component's just-initialized "radar"/"all" defaults, not yet knowing
// about the restore that was about to happen in the same effects pass.
// That write landed after the restore's setPageTab/setCoverageFilter calls
// were scheduled, so it clobbered the cache back to the defaults right
// after every remount -- meaning the FIRST navigation away and back after
// any real remount always found nothing to restore. Reading synchronously
// during initial render (before any effect runs, and before that write
// effect ever fires) removes the race entirely.
function readPageTabCache() {
  try {
    const raw = sessionStorage.getItem(PAGE_TAB_CACHE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

// Today's List used to be recomputed live from flaggedQueue/needsRecheck on
// every render -- so the moment one row got fixed (Quick Fix, Confirm
// accurate, Mark Verified), it vanished from those source arrays and every
// row below it visibly jumped up to fill the gap, closing whatever editor
// was open on it mid-edit. Larry asked for the list (and the Quick Fix
// panel on any row in it) to just stay put while he works through it.
// QUICKFIX_CACHE_KEY freezes Today's List into a one-time "snapshot" (see
// buildTodaysSnapshot below) plus whichever row's Quick Fix editor is open
// and its in-progress draft -- session-scoped like the caches above, read
// synchronously at initial render for the same race-avoidance reason
// readPageTabCache is.
const QUICKFIX_CACHE_KEY = "csd_dq_quickfix_cache_v1";
function readQuickFixCache() {
  try {
    const raw = sessionStorage.getItem(QUICKFIX_CACHE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function fmtRelativeTime(date) {
  if (!date) return "";
  const seconds = Math.floor((Date.now() - date.getTime()) / 1000);
  if (seconds < 60) return "just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  const days = Math.floor(hours / 24);
  return `${days} day${days === 1 ? "" : "s"} ago`;
}

const FILTERS = [
  { key: "all", label: "All actionable issues" },
  { key: "no_contact", label: "No contact info" },
  { key: "bad_email", label: "Malformed email" },
  { key: "bad_cell", label: "Malformed cell" },
  { key: "bad_office", label: "Malformed office phone" },
  { key: "no_name", label: "No coach name" },
  { key: "no_email", label: "No email on file" },
];

const SORTS = [
  { key: "default", label: "Sort: Severity (default)" },
  { key: "confidence_asc", label: "Sort: Confidence, low → high" },
  { key: "confidence_desc", label: "Sort: Confidence, high → low" },
];

const EDIT_FIELDS = [
  ["hc_first_name", "First name"],
  ["hc_last_name", "Last name"],
  ["hc_email", "Email"],
  ["hc_cell", "Cell"],
  ["hc_office", "Office"],
  ["hc_twitter", "Twitter / X handle"],
  ["hc_facebook", "Facebook page/profile"],
  ["hc_instagram", "Instagram"],
  ["maxpreps_url", "MaxPreps URL"],
  ["athletics_url", "Athletics URL"],
];

// A flag opened by a nightly automated sweep always starts with one of
// these exact prefixes (see app/api/cron/recheck-schools and
// app/api/cron/coach-news-check) -- used to tell those apart from flags a
// coach raised by hand from a school profile page. Four prefixes because
// four independent automated checks open flags: the coach-name miss-streak
// check ("Automated nightly recheck..."), the weak-match streak check
// ("Automated weak-match recheck..."), the email format/domain sanity
// check ("Automated email check..."), and the Google-News coaching-change
// check ("Automated news check...").
const AUTOMATED_FLAG_PREFIXES = ["Automated nightly recheck", "Automated weak-match recheck", "Automated email check", "Automated news check"];
function isAutomatedFlag(reason) {
  return AUTOMATED_FLAG_PREFIXES.some((prefix) => (reason || "").startsWith(prefix));
}

// A Coach-Change Radar row counts as fully worked once its school passes
// hasFullCoachRecord (see lib/dataQuality.js -- shared with the daily
// digest email so the two can't drift apart on what "done" means).
// Checked against the school's CURRENT field values (joined live on every
// radar-page load), so it updates itself the moment those fields are
// saved elsewhere in the app -- no separate click required.
function isRadarRowAutoComplete(row) {
  return hasFullCoachRecord(row.schools);
}

// "Done" for every purpose below (tab counts, dimming, Hide Reviewed) --
// either an explicit Mark Reviewed click, or the auto-complete check above
// catching up on its own. Either one is enough; a row never needs both.
function isRadarRowDone(row) {
  return !!row.reviewed_at || isRadarRowAutoComplete(row);
}

// Every result code checkSchoolCoach can return (see lib/schoolRecheck.js),
// with how each shows up in the Coach-Change Radar report below -- label,
// filter option, and pill color. confirmed_weak is the same "found"
// outcome as confirmed, just lower confidence -- the coach's last name was
// on the page but their first name wasn't found nearby to back it up -- so
// it gets its own softer amber color rather than sharing confirmed's green
// or not_found's red.
const RADAR_RESULT_META = {
  confirmed: { label: "Confirmed", color: "#1a7f37", bg: "#e6f4ea" },
  confirmed_weak: { label: "Confirmed (low confidence)", color: "#8a6100", bg: "#fff4dc" },
  confirmed_maxpreps: { label: "Confirmed (MaxPreps)", color: "#1a7f37", bg: "#e6f4ea" },
  not_found: { label: "Not found", color: "#b3261e", bg: "#fbe9e7" },
  fetch_error: { label: "Could not load", color: "#8a6100", bg: "#fff4dc" },
  no_website: { label: "No website on file", color: "#697386", bg: "#f0f1f4" },
  no_coach_on_file: { label: "No coach on file", color: "#697386", bg: "#f0f1f4" },
};

const RADAR_FILTERS = [
  { key: "all", label: "All results" },
  { key: "not_found", label: "Not found" },
  { key: "fetch_error", label: "Could not load" },
  { key: "no_website", label: "No website on file" },
  { key: "no_coach_on_file", label: "No coach on file" },
  { key: "confirmed", label: "Confirmed" },
  { key: "confirmed_weak", label: "Confirmed (low confidence)" },
  { key: "confirmed_maxpreps", label: "Confirmed (MaxPreps)" },
];

// Every "source" string that can end up on a school_change_log row touching
// hc_first_name/hc_last_name/hc_email/hc_cell/hc_office -- see the Coach
// Change History card below. Anything not listed here still shows up, just
// with a plain gray badge carrying the raw source text, so a new write path
// never goes missing.
const COACH_CHANGE_SOURCE_META = {
  "Head coach change (manual)": { label: "Marked coach change", color: "#0b5fff", bg: "#e8f0ff" },
  "Data quality review (quick fix)": { label: "Quick fix", color: "#697386", bg: "#f0f1f4" },
  "School profile (quick fix)": { label: "Quick fix (school profile)", color: "#697386", bg: "#f0f1f4" },
  "Coach-submitted correction (approved)": { label: "Coach-submitted (approved)", color: "#1a7f37", bg: "#e6f4ea" },
  "Coach-submitted correction (approved, edited by verifier)": { label: "Coach-submitted, edited", color: "#1a7f37", bg: "#e6f4ea" },
  "Bulk correction upload (Data Quality)": { label: "Bulk upload", color: "#8a6100", bg: "#fff4dc" },
  "Bulk school update (CSV)": { label: "Bulk update tool", color: "#8a6100", bg: "#fff4dc" },
  "Batch AI lookup (high confidence, auto-applied)": { label: "Auto-applied — needs a look", color: "#b3261e", bg: "#fdeceb" },
};
// Every field this card tracks -- originally just the coach's name, now
// widened to cover email/cell/office too, since those are logged to
// school_change_log on every save exactly the same way and deserve the
// same dated, sortable history instead of going unseen.
const COACH_CHANGE_TRACKED_FIELDS = ["hc_first_name", "hc_last_name", "hc_email", "hc_cell", "hc_office", "hc_twitter", "hc_facebook"];
const COACH_CHANGE_FIELD_LABELS = {
  hc_first_name: "First name",
  hc_last_name: "Last name",
  hc_email: "Email",
  hc_cell: "Cell",
  hc_office: "Office",
  hc_twitter: "Twitter / X",
  hc_facebook: "Facebook",
};

// Quick-filter chips for Coach Change History -- Larry's specific ask was
// "just cell," but the same one-field-at-a-time need applies to any of the
// tracked fields, so this covers all of them rather than hardcoding only
// Cell. "name" and "social" group two related fields each (first/last,
// twitter/facebook) since either one changing is the same kind of event.
const COACH_CHANGE_QUICK_FILTERS = [
  { key: "all", label: "All" },
  { key: "hc_cell", label: "Cell", fields: ["hc_cell"] },
  { key: "hc_email", label: "Email", fields: ["hc_email"] },
  { key: "name", label: "Name", fields: ["hc_first_name", "hc_last_name"] },
  { key: "hc_office", label: "Office", fields: ["hc_office"] },
  { key: "social", label: "Social", fields: ["hc_twitter", "hc_facebook"] },
];

function fmtPhone(v) {
  if (!v) return "";
  const digits = String(v).replace(/\D/g, "");
  return digits.length === 10 ? `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}` : v;
}

// Same helper used on the school profile page (app/(app)/schools/[id]/page.js)
// -- lets a plain "example.com" saved without a scheme still open as a link.
function withProtocol(v) {
  const trimmed = (v || "").trim();
  if (!trimmed) return null;
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

// Find MaxPreps page / Find Athletics page / Suggest Coach Info (AI) / Find
// Social Media (in the Quick Fix editor below) all hit routes that make
// their own live web search and/or AI call -- a plain fetch() here has no
// timeout of its own, so if the backend ever stalls (a dropped connection,
// an upstream API hanging) the button would sit on "Searching…"/"Looking…"
// forever with no error, since nothing tells the browser to stop waiting.
// This aborts and surfaces a normal, recoverable error instead, past a
// generous ceiling well above how long any of these normally take. Set
// higher than the matching server-side timeout (see discover-coach-info's
// AI_TIMEOUT_MS) so the backend's own error message wins the race when
// it's the one that timed out. Same helper as the school profile page.
const DISCOVERY_FETCH_TIMEOUT_MS = 40000;
async function fetchWithTimeout(url, options = {}, timeoutMs = DISCOVERY_FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (err) {
    if (err.name === "AbortError") {
      throw new Error("This is taking longer than expected. Please try again in a moment.");
    }
    throw err;
  } finally {
    clearTimeout(timeout);
  }
}

// Same bands as the confidence-score readout on a school's profile page
// (app/(app)/schools/[id]/page.js) -- kept visually consistent so the
// color means the same thing everywhere it shows up.
function confidenceColor(score) {
  if (score >= 70) return "#1d7a4c";
  if (score >= 40) return "#a17a00";
  return "#b3312c";
}

export default function DataQualityPage() {
  const supabase = getSupabaseBrowserClient();
  const { user, profile } = useAuth();
  const canReview = profile?.role === "verifier" || profile?.role === "sysadmin";

  // Flagged-as-outdated queue -- loads automatically (unlike the full scan
  // below, which is opt-in) so stale records surface the moment someone
  // reports one, rather than waiting for the next manual scan. Populated by
  // both a coach's manual "flag as outdated" and the automated Coach-Change
  // Radar sweep, distinguished below by badge.
  const [flaggedQueue, setFlaggedQueue] = useState([]);
  const [loadingFlags, setLoadingFlags] = useState(true);
  const [flagActionId, setFlagActionId] = useState(null);
  const [flagActionError, setFlagActionError] = useState("");

  // Coach-Change Radar summary -- aggregate stats AND the underlying rows
  // from the nightly automated sweep's most recent run, pulled from
  // school_recheck_log (every row the sweep writes is tagged with a
  // "[Automated nightly sweep]" detail prefix so it can be told apart from
  // on-demand checks). radarRows backs both the browsable report table
  // below and the CSV export -- radarStats is just the summary card.
  const [radarStats, setRadarStats] = useState(null);
  const [radarRows, setRadarRows] = useState([]);
  const [loadingRadar, setLoadingRadar] = useState(true);
  const [radarFilter, setRadarFilter] = useState("all");
  const [radarExporting, setRadarExporting] = useState(false);
  const [radarExportError, setRadarExportError] = useState("");
  // "Mark Reviewed" -- an explicit, persisted way to know you've already
  // dealt with a given radar row, separate from whether the underlying
  // school record actually changed (fixing a dead website URL, or simply
  // confirming the data on file is already right, leaves no trace in
  // school_change_log at all, so that alone can't tell "handled" apart
  // from "haven't looked at it yet"). Stored on school_recheck_log itself
  // (reviewed_at/reviewed_by) so it survives a refresh, a new tab, or
  // coming back tomorrow -- not just local component state.
  // Defaults to true -- Larry's ask was specifically "once I mark it
  // confirmed/reviewed, I don't want to keep seeing it," and a checkbox
  // that resets to unchecked on every page load doesn't deliver that: a
  // row you just handled stays sitting in the list (dimmed, with a
  // checkmark, but still there) until you remember to flip this on again.
  // Defaulting it on means marking a row Reviewed -- or it auto-completing
  // because every field is now filled in -- immediately drops it out of
  // view, matching what "mark confirmed" is supposed to mean here. Still a
  // real checkbox: uncheck it any time to audit the full list, handled
  // rows included.
  const [radarHideReviewed, setRadarHideReviewed] = useState(true);
  const [radarReviewingId, setRadarReviewingId] = useState(null);
  // Per-row feedback for a Mark Reviewed click that didn't actually save --
  // e.g. a database permission gap that silently matches zero rows instead
  // of returning an error (this exact failure mode is what caused reviewed
  // marks to revert on refresh before school_recheck_log had an UPDATE
  // policy). Keyed by recheck_log row id, same shape as radarUrlErrors
  // below.
  const [radarReviewErrors, setRadarReviewErrors] = useState({});
  // Bulk "Mark all Confirmed handled" -- Confirmed rows mean the sweep
  // found the right coach already on the site, nothing to fix, so
  // clicking through them one at a time is pure busywork.
  const [radarBulkMarking, setRadarBulkMarking] = useState(false);
  const [radarBulkMarkError, setRadarBulkMarkError] = useState("");
  // Inline "fix this URL" editor on Could Not Load rows -- keyed by
  // recheck_log row id. radarUrlDrafts holds the in-progress text (only
  // written to once the field's been touched; falls back to the row's
  // last-checked URL otherwise), radarUrlSavingId is the one currently
  // saving, radarUrlErrors/radarUrlSavedIds drive the per-row feedback.
  const [radarUrlDrafts, setRadarUrlDrafts] = useState({});
  const [radarUrlSavingId, setRadarUrlSavingId] = useState(null);
  const [radarUrlErrors, setRadarUrlErrors] = useState({});
  const [radarUrlSavedIds, setRadarUrlSavedIds] = useState(new Set());

  // Progress tab -- a live, always-current answer to "where am I at on the
  // full 14,600-school sweep," separate from Coach-Change Radar (which is
  // about keeping already-good records from going stale, not building out
  // the ones that never had web-presence data at all). pageTab switches
  // between the two views on this same page; everything below only loads
  // once the Progress tab is actually opened.
  const [pageTab, setPageTab] = useState(() => readPageTabCache()?.pageTab || "radar"); // "radar" | "progress"
  const [progressStats, setProgressStats] = useState(null);
  const [progressToday, setProgressToday] = useState(null);
  const [progressPace, setProgressPace] = useState([]);
  const [progressBatchRuns, setProgressBatchRuns] = useState([]);
  const [loadingProgress, setLoadingProgress] = useState(false);
  // Browse-by-coverage -- Larry asked for a way to actually SEE which
  // schools are fully complete (or still missing something) rather than
  // just the aggregate percentages above; this reuses the exact same
  // per-school rows loadProgress() already pulls for the stat cards; no
  // extra query. "complete" here means hasFullCoachRecord() -- the same
  // all-4-dimensions definition Coach-Change Radar and the verifier
  // digest use, so this view can never quietly disagree with those about
  // what "done" means.
  const [progressSchools, setProgressSchools] = useState([]);
  const [coverageFilter, setCoverageFilter] = useState(() => readPageTabCache()?.coverageFilter || "all");
  const [coverageStateFilter, setCoverageStateFilter] = useState(() => readPageTabCache()?.coverageStateFilter || "");
  const [coverageSearch, setCoverageSearch] = useState(() => {
    const cached = readPageTabCache();
    return typeof cached?.coverageSearch === "string" ? cached.coverageSearch : "";
  });
  const [coverageExporting, setCoverageExporting] = useState(false);
  const [coverageExportError, setCoverageExportError] = useState("");
  const coverageBrowseRef = useRef(null);
  const [progressError, setProgressError] = useState("");
  const [progressLoadedAt, setProgressLoadedAt] = useState(null);

  // pageTab/coverageFilter/coverageStateFilter/coverageSearch above already
  // restore themselves from PAGE_TAB_CACHE_KEY at initial render (their
  // useState lazy initializers read readPageTabCache() directly) -- no
  // separate restore-on-mount effect needed, and importantly none of the
  // effect-ordering race that approach had. Keep that cache in sync with
  // whichever tab/filter is live right now.
  useEffect(() => {
    try {
      sessionStorage.setItem(
        PAGE_TAB_CACHE_KEY,
        JSON.stringify({ pageTab, coverageFilter, coverageStateFilter, coverageSearch })
      );
    } catch {
      // Storage full/unavailable -- the tab/filter just won't survive a
      // navigation away and back. Not worth surfacing an error for.
    }
  }, [pageTab, coverageFilter, coverageStateFilter, coverageSearch]);
  // On-demand Coach-Change News Check -- runs the same batch the nightly
  // cron does, right now, instead of waiting for the fixed schedule.
  const [runningNewsCheck, setRunningNewsCheck] = useState(false);
  const [newsCheckResult, setNewsCheckResult] = useState(null);
  const [newsCheckError, setNewsCheckError] = useState("");

  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState("");
  const [result, setResult] = useState(null); // { flagged, counts, totalFlagged, totalScanned }
  const [filter, setFilter] = useState("all");
  const [sortBy, setSortBy] = useState("default");

  // Lazy-initialized from QUICKFIX_CACHE_KEY (see that constant's comment)
  // so a same-tab remount -- Larry's browser occasionally navigating an
  // "Open Profile" link in the same tab instead of a new one, or a
  // browser-back press -- lands back with whichever row's editor was open,
  // and the in-progress edits still in it, instead of a blank page.
  const [editingId, setEditingId] = useState(() => readQuickFixCache()?.editingId ?? null);
  const [editValues, setEditValues] = useState(() => readQuickFixCache()?.editValues ?? {});
  const [saving, setSaving] = useState(null);
  const [saveError, setSaveError] = useState("");
  // Set only when the open editor was opened via "Mark Coach Change" rather
  // than plain "Quick Fix" -- holds the pre-change school row so the form
  // can show who the outgoing coach was and saveEdit can tag the write
  // distinctly in school_change_log (see COACH_CHANGE_SOURCE_META).
  const [coachChangeFrom, setCoachChangeFrom] = useState(() => readQuickFixCache()?.coachChangeFrom ?? null);
  // Set the moment saveEdit() succeeds, cleared by opening a different
  // editor or explicitly closing this one. Editing no longer auto-closes
  // the panel on save (see saveEdit) -- this drives the "✓ Saved" banner
  // that replaces the old silent close, so Larry can see the save landed
  // and keep working the same row (another AI lookup, a follow-up tweak)
  // before dismissing it himself.
  const [justSavedId, setJustSavedId] = useState(null);
  // Today's List's frozen snapshot -- see buildTodaysSnapshot below, and
  // QUICKFIX_CACHE_KEY's comment for why this needs to survive a same-tab
  // remount too. null until the first build (either restored from cache
  // here, or built fresh once flaggedQueue/needsRecheck finish loading).
  const [todaysSnapshot, setTodaysSnapshot] = useState(() => readQuickFixCache()?.todaysSnapshot ?? null);
  // A lighter-weight sibling to Quick Fix -- for a school found via search
  // or turned up by a scan where nothing actually needs to change, just a
  // "yes, I checked this, it's still right" without opening the editor.
  const [markingVerifiedId, setMarkingVerifiedId] = useState(null);
  const [markVerifiedError, setMarkVerifiedError] = useState("");
  const [scannedAt, setScannedAt] = useState(null);

  // Restore a cached scan (if any) on mount -- see SCAN_CACHE_KEY above.
  useEffect(() => {
    try {
      const raw = sessionStorage.getItem(SCAN_CACHE_KEY);
      if (!raw) return;
      const cached = JSON.parse(raw);
      if (cached?.result) {
        setResult(cached.result);
        setScannedAt(cached.scannedAt ? new Date(cached.scannedAt) : null);
      }
      if (cached?.filter) setFilter(cached.filter);
      if (cached?.sortBy) setSortBy(cached.sortBy);
    } catch {
      // Corrupt or unavailable cache -- fall back to the normal
      // "Click Scan Database" empty state, same as if none existed.
    }
  }, []);

  // Keep the cache in sync with the live queue -- every scan, Quick Fix,
  // Mark Verified, Mark Coach Change, and bulk upload/verify all flow
  // through setResult, so this effect alone covers all of them.
  useEffect(() => {
    if (!result) return;
    try {
      sessionStorage.setItem(SCAN_CACHE_KEY, JSON.stringify({ result, scannedAt: scannedAt ? scannedAt.toISOString() : null, filter, sortBy }));
    } catch {
      // Storage full/unavailable -- the queue still works for this tab,
      // it just won't survive a reload. Not worth surfacing an error for.
    }
  }, [result, scannedAt, filter, sortBy]);

  // MaxPreps URL auto-discovery -- only ever active for whichever single
  // row is currently being edited (editingId), same as editValues itself.
  const [discovering, setDiscovering] = useState(false);
  const [discoverError, setDiscoverError] = useState("");
  const [suggestions, setSuggestions] = useState([]);

  // Athletics site auto-discovery -- same idea as MaxPreps discovery above,
  // just pointed at app/api/schools/[id]/discover-athletics (see that route
  // for why the search isn't restricted to one domain the way MaxPreps is).
  // Same "one active row at a time" scoping.
  const [discoveringAthletics, setDiscoveringAthletics] = useState(false);
  const [discoverAthleticsError, setDiscoverAthleticsError] = useState("");
  const [athleticsSuggestions, setAthleticsSuggestions] = useState([]);

  // AI coach-info auto-fill -- same "one active row at a time" pattern as
  // MaxPreps discovery above, since only one row can be in edit mode.
  const [aiSuggesting, setAiSuggesting] = useState(false);
  const [aiSuggestError, setAiSuggestError] = useState("");
  const [aiSuggestInfo, setAiSuggestInfo] = useState(null); // {confidence, source, notes}
  const [discoveringSocial, setDiscoveringSocial] = useState(false);
  const [discoverSocialError, setDiscoverSocialError] = useState("");
  const [socialSuggestions, setSocialSuggestions] = useState({ twitter: [], facebook: [], instagram: [] });

  // Lets a reviewer bookmark a school to revisit later -- an uncertain AI
  // suggestion, a social link that might belong to the wrong person,
  // anything worth a second look that is not a "fix it right now" issue.
  // Independent of the Quick Fix editor (isEditing/editValues) -- this is
  // its own small inline form, keyed by school id like editingId is.
  const [reviewDraftId, setReviewDraftId] = useState(null);
  const [reviewDraftNote, setReviewDraftNote] = useState("");
  const [markingReviewId, setMarkingReviewId] = useState(null);
  const [markReviewError, setMarkReviewError] = useState("");
  const [reviewMarked, setReviewMarked] = useState([]);
  const [loadingReviewMarked, setLoadingReviewMarked] = useState(true);

  // "Find & Edit a School" -- a standalone lookup so any school can be
  // reopened for a Quick Fix at any time, not just ones currently flagged
  // or turned up by a scan. Shares editingId/editValues/saveEdit with the
  // other two lists above, so once a school shows up here, everything
  // (including MaxPreps discovery) works exactly the same way.
  const [schoolQuery, setSchoolQuery] = useState("");
  const [searchResults, setSearchResults] = useState([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState("");
  const [hasSearched, setHasSearched] = useState(false);

  // Restore the last "Find & Edit a School" search (and, if one was open,
  // its Quick Fix editor) on mount -- see FIND_SCHOOL_CACHE_KEY above.
  useEffect(() => {
    try {
      const raw = sessionStorage.getItem(FIND_SCHOOL_CACHE_KEY);
      if (!raw) return;
      const cached = JSON.parse(raw);
      if (cached?.schoolQuery) setSchoolQuery(cached.schoolQuery);
      if (Array.isArray(cached?.searchResults)) setSearchResults(cached.searchResults);
      if (cached?.hasSearched) setHasSearched(true);
      // Only reopen the editor if it belongs to one of the restored search
      // results -- editingId is shared with the Flagged and Scan Results
      // lists above, and neither of those is what's being restored here.
      if (cached?.editingId != null && Array.isArray(cached?.searchResults) && cached.searchResults.some((s) => s.id === cached.editingId)) {
        setEditingId(cached.editingId);
        setEditValues(cached.editValues || {});
        setCoachChangeFrom(cached.coachChangeFrom || null);
        setAiSuggestInfo(cached.aiSuggestInfo || null);
      }
    } catch {
      // Corrupt or unavailable cache -- fall back to the normal empty
      // search box, same as if none existed.
    }
  }, []);

  // Keep the cache in sync with the search box, its results, and whichever
  // one (if any) has its Quick Fix editor open. Only captures
  // editingId/editValues/coachChangeFrom/aiSuggestInfo when the open editor
  // actually belongs to a search result, so editing a Flagged or Scan
  // Results row elsewhere on this page doesn't get mistakenly saved here.
  useEffect(() => {
    try {
      const editingASearchResult = editingId != null && searchResults.some((s) => s.id === editingId);
      sessionStorage.setItem(
        FIND_SCHOOL_CACHE_KEY,
        JSON.stringify({
          schoolQuery,
          searchResults,
          hasSearched,
          editingId: editingASearchResult ? editingId : null,
          editValues: editingASearchResult ? editValues : null,
          coachChangeFrom: editingASearchResult ? coachChangeFrom : null,
          aiSuggestInfo: editingASearchResult ? aiSuggestInfo : null,
        })
      );
    } catch {
      // Storage full/unavailable -- search still works for this tab, it
      // just won't survive leaving and coming back. Not worth surfacing an
      // error for.
    }
  }, [schoolQuery, searchResults, hasSearched, editingId, editValues, coachChangeFrom, aiSuggestInfo]);

  // Data-quality scan CSV export/import -- lets Larry pull the whole
  // review queue into Excel/Sheets, fix records there, and bring the
  // corrections back in one batch instead of working the Quick Fix panel
  // row by row. Mirrors the matching + apply logic of the Bulk Update
  // Schools tool, scoped to whatever's currently in this queue.
  const [exportingIssues, setExportingIssues] = useState(false);
  const [exportIssuesError, setExportIssuesError] = useState("");
  const uploadInputRef = useRef(null);
  const [uploadFileName, setUploadFileName] = useState("");
  const [uploadParsing, setUploadParsing] = useState(false);
  const [uploadError, setUploadError] = useState("");
  const [uploadPreview, setUploadPreview] = useState([]); // [{id,name,city,state,fields:[{field,label,old,new}]}]
  const [uploadUnchanged, setUploadUnchanged] = useState(0);
  const [uploadUnmatched, setUploadUnmatched] = useState([]); // [{row,reason}]
  const [uploadApplying, setUploadApplying] = useState(false);
  const [uploadApplyError, setUploadApplyError] = useState("");
  const [uploadApplyStatus, setUploadApplyStatus] = useState("");
  const [uploadApplyResult, setUploadApplyResult] = useState(null); // {schools, fields}

  // Coach Change History -- every name/email/cell/office entry ever written
  // to school_change_log, however it got there (Quick Fix, the "Mark Coach
  // Change" button below, a bulk upload/update, or an approved
  // coach-submitted correction), grouped so several fields changed in one
  // save show as one dated entry instead of several. Defaults to newest
  // first; coachChangeSort flips that for whoever wants to work oldest-first
  // instead (e.g. clearing out a long-untouched backlog in order).
  const [coachChanges, setCoachChanges] = useState([]);
  const [loadingCoachChanges, setLoadingCoachChanges] = useState(true);
  const [coachChangeExporting, setCoachChangeExporting] = useState(false);
  const [coachChangeExportError, setCoachChangeExportError] = useState("");
  const [coachChangeSort, setCoachChangeSort] = useState("newest");
  // Quick-filter (see COACH_CHANGE_QUICK_FILTERS) -- "all" by default,
  // narrows the list below to just saves that touched one field/field-pair
  // (e.g. "Cell" -- Larry's original ask was specifically to be able to
  // pull just cell-number history and work through it on its own).
  const [coachChangeFieldFilter, setCoachChangeFieldFilter] = useState("all");
  // Every raw (ungrouped) school_change_log row this load pulled back,
  // keyed by school_id -- includes hc_first_name/hc_last_name rows since
  // COACH_CHANGE_TRACKED_FIELDS already covers them. Used by
  // resolveCoachNameAt (lib/coachHistory.js) to answer "who was the coach
  // when this cell/email/etc. entry happened," without a second query.
  const [coachChangeRawBySchool, setCoachChangeRawBySchool] = useState(new Map());

  // Cell Number Lookup -- reverse search: type in a phone number, see
  // every school (current or past) it's ever been recorded as the head
  // coach's cell for, with who that coach was at the time. Answers "who
  // does/did this number belong to" directly, which grouped-by-save
  // history above doesn't do on its own since a cell can outlive the save
  // that first recorded it by years, at a school you'd have no other
  // reason to pull up.
  const [cellLookupQuery, setCellLookupQuery] = useState("");
  const [cellLookupResults, setCellLookupResults] = useState(null); // null = no search run yet
  const [cellLookupLoading, setCellLookupLoading] = useState(false);
  const [cellLookupError, setCellLookupError] = useState("");

  // Duplicate Cell Numbers -- passive integrity check: the same number
  // currently listed as the LIVE cell at two or more different schools
  // right now. Usually means a coach moved schools and the old record
  // never got updated, or (less often) a shared department/office line
  // saved into the cell field by mistake. Loads automatically like every
  // other card here rather than waiting to be searched for.
  const [duplicateCells, setDuplicateCells] = useState([]);
  const [loadingDuplicateCells, setLoadingDuplicateCells] = useState(true);
  // Every currently-live hc_cell at an open school, grouped by digits-only
  // value -- the SAME grouping loadDuplicateCells already builds for itself
  // (see that function), just kept around unfiltered (including
  // digit-groups with only ONE school on them right now) instead of
  // discarded after the 2+-schools filter. The Coach Change Outreach List
  // below needs exactly this: "does a departed coach's old cell match any
  // school's CURRENT cell right now," which is true even when only one
  // other school currently has it -- a case Duplicate Cell Numbers
  // deliberately doesn't surface, since one school having a number isn't
  // an integrity problem, but IS exactly what outreach wants to find.
  const [liveCellsByDigits, setLiveCellsByDigits] = useState(new Map());

  // Coach Change Outreach List -- Larry's ask: when a school's head coach
  // changes, the OLD coach's cell number is worth keeping around, because
  // that same person often turns up as the head coach somewhere else --
  // and if their personal cell traveled with them, it'll show up as
  // another school's CURRENT live cell. This card surfaces that match (or
  // just the retained old cell on its own, if no match has shown up yet)
  // so Larry can copy the number and text the coach himself -- no Twilio
  // integration, per his own call not to set one up right now.
  const [outreachCopiedKey, setOutreachCopiedKey] = useState("");
  const [outreachExporting, setOutreachExporting] = useState(false);
  const [outreachExportError, setOutreachExportError] = useState("");

  // Social Handle Lookup -- same reverse search as Cell Number Lookup
  // above, for a Twitter/X or Facebook handle/URL instead of a phone
  // number. Searches both hc_twitter and hc_facebook at once (a typed
  // handle doesn't say which platform it's for) via socialHandleKey().
  const [socialLookupQuery, setSocialLookupQuery] = useState("");
  const [socialLookupResults, setSocialLookupResults] = useState(null); // null = no search run yet
  const [socialLookupLoading, setSocialLookupLoading] = useState(false);
  const [socialLookupError, setSocialLookupError] = useState("");

  // Duplicate Social Handles -- same passive integrity check as Duplicate
  // Cell Numbers above, for hc_twitter/hc_facebook. Twitter and Facebook
  // are tracked as separate groups (a Twitter handle and a Facebook URL
  // never collide with each other), each entry tagged with which platform.
  const [duplicateSocials, setDuplicateSocials] = useState([]);
  const [loadingDuplicateSocials, setLoadingDuplicateSocials] = useState(true);

  // My Recent Updates -- every field I've personally changed on a school,
  // from ANY source (Quick Fix, Mark Coach Change, a batch-review Apply
  // click, a bulk upload, editing a school profile directly, etc.), not
  // just the coach-contact fields Coach Change History narrows to. Grouped
  // the same way as coachChanges, but scoped to just my own changed_by so
  // this reads as a personal to-do list, and each entry can be individually
  // cleared ("Mark done"). Dismissing writes to a small companion table
  // (school_change_dismissals) and never touches school_change_log itself
  // -- it's a per-viewer preference, not a change to the audit trail, so
  // Coach Change History and this list can show the same underlying edit
  // without one affecting the other.
  const [myUpdates, setMyUpdates] = useState([]);
  const [loadingMyUpdates, setLoadingMyUpdates] = useState(true);
  const [dismissingUpdateKey, setDismissingUpdateKey] = useState(null);
  const [dismissUpdateError, setDismissUpdateError] = useState("");

  // Needs Re-check -- verified schools whose last_verified_at has aged past
  // the recency bands the confidence-score trigger cares about (see
  // RECHECK_CUTOFF_DAYS/RECHECK_STALE_DAYS above), oldest first, so staff
  // can re-confirm a listing before its score quietly decays.
  const [needsRecheck, setNeedsRecheck] = useState([]);
  const [loadingNeedsRecheck, setLoadingNeedsRecheck] = useState(true);
  const [recheckExporting, setRecheckExporting] = useState(false);
  const [recheckExportError, setRecheckExportError] = useState("");

  // CSV export state for the five list panels that didn't have a Download
  // CSV button yet: Flagged as Possibly Outdated, Duplicate Cell Numbers,
  // Duplicate Social Handles, Marked for Review, and My Recent Updates.
  const [flaggedExporting, setFlaggedExporting] = useState(false);
  const [flaggedExportError, setFlaggedExportError] = useState("");
  const [dupeCellsExporting, setDupeCellsExporting] = useState(false);
  const [dupeCellsExportError, setDupeCellsExportError] = useState("");
  const [dupeSocialsExporting, setDupeSocialsExporting] = useState(false);
  const [dupeSocialsExportError, setDupeSocialsExportError] = useState("");
  const [reviewMarkedExporting, setReviewMarkedExporting] = useState(false);
  const [reviewMarkedExportError, setReviewMarkedExportError] = useState("");
  const [myUpdatesExporting, setMyUpdatesExporting] = useState(false);
  const [myUpdatesExportError, setMyUpdatesExportError] = useState("");

  // Bulk Mark Verified -- for a batch that's already been confirmed some
  // other way (a trusted external roster, a phone-verified list) and just
  // needs marking, with no field changes to make. A much lighter cousin of
  // the CSV upload above: matches on school_id or school_name+state only,
  // writes nothing to school_change_log (nothing changed), and just flips
  // verification_status/last_verified_at.
  const bulkVerifyInputRef = useRef(null);
  const [bulkVerifyFileName, setBulkVerifyFileName] = useState("");
  const [bulkVerifyParsing, setBulkVerifyParsing] = useState(false);
  const [bulkVerifyError, setBulkVerifyError] = useState("");
  const [bulkVerifyMatched, setBulkVerifyMatched] = useState([]); // [{id,name,city,state}]
  const [bulkVerifyUnmatched, setBulkVerifyUnmatched] = useState([]); // [{row,reason}]
  const [bulkVerifyApplying, setBulkVerifyApplying] = useState(false);
  const [bulkVerifyApplyStatus, setBulkVerifyApplyStatus] = useState("");
  const [bulkVerifyApplyError, setBulkVerifyApplyError] = useState("");
  const [bulkVerifyApplyResult, setBulkVerifyApplyResult] = useState(null); // {count}

  // Upcoming Recheck Queue -- a preview of tonight's Coach-Change Radar
  // batch, pulled straight from the same school_recheck_priority view and
  // ordering the cron job itself uses, so this is exactly who gets checked
  // next. Lets Larry get ahead of it: fix a stale website URL before the
  // sweep runs against it, rather than only reacting after a miss.
  const [upcomingQueue, setUpcomingQueue] = useState([]);
  const [loadingUpcoming, setLoadingUpcoming] = useState(true);
  const [upcomingExporting, setUpcomingExporting] = useState(false);
  const [upcomingExportError, setUpcomingExportError] = useState("");
  // Coverage stats for that same eligibility rule (needs a coach last name
  // on file, plus a website or MaxPreps URL to actually check) -- shown
  // alongside the queue so it's obvious at a glance how much of the
  // database the sweep can even reach right now.
  const [coverageStats, setCoverageStats] = useState(null);
  const [loadingCoverage, setLoadingCoverage] = useState(true);

  // MaxPreps Opportunities -- schools whose most recent Coach-Change Radar
  // check came back not_found/fetch_error (the primary website check is
  // currently failing) and that have no MaxPreps URL on file to fall back
  // to. These are exactly the schools where adding one would make the
  // nightly sweep actually work again for them.
  const [maxprepsOpportunities, setMaxprepsOpportunities] = useState([]);
  const [loadingMaxprepsOpp, setLoadingMaxprepsOpp] = useState(true);
  const [maxprepsOppExporting, setMaxprepsOppExporting] = useState(false);
  const [maxprepsOppExportError, setMaxprepsOppExportError] = useState("");

  // Scroll-position memory -- see SCROLL_CACHE_KEY above. coachHistoryScrollRef
  // is the Coach Change History list's own scrollable box; scrollRestoredRef
  // just makes sure the restore below only ever fires once per visit to this
  // page, not every time some later action (Quick Fix, Mark Verified, a
  // re-check) happens to flip one of the loading flags back on.
  const coachHistoryScrollRef = useRef(null);
  const scrollRestoredRef = useRef(false);

  // True only once every section on this page has finished its initial
  // load. Restoring scroll any earlier -- while sections above Coach
  // Change History are still showing "Loading…" placeholders -- would land
  // short of the real target, since their content hasn't pushed everything
  // below it down to its final position yet.
  const allSectionsLoaded =
    !loadingFlags &&
    !loadingRadar &&
    !loadingReviewMarked &&
    !loadingCoachChanges &&
    !loadingDuplicateCells &&
    !loadingNeedsRecheck &&
    !loadingUpcoming &&
    !loadingCoverage &&
    !loadingMaxprepsOpp;

  useEffect(() => {
    if (!allSectionsLoaded || scrollRestoredRef.current) return;
    scrollRestoredRef.current = true;
    try {
      const raw = sessionStorage.getItem(SCROLL_CACHE_KEY);
      if (!raw) return;
      const cached = JSON.parse(raw);
      // Two rAFs give the browser a frame to finish painting this
      // now-fully-loaded page before we scroll it -- one isn't always
      // enough for the layout to have settled.
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          if (typeof cached?.windowY === "number") window.scrollTo(0, cached.windowY);
          if (typeof cached?.coachHistoryTop === "number" && coachHistoryScrollRef.current) {
            coachHistoryScrollRef.current.scrollTop = cached.coachHistoryTop;
          }
        });
      });
    } catch {
      // Corrupt or unavailable cache -- just leaves you at the top, same
      // as if none existed.
    }
  }, [allSectionsLoaded]);

  // Save on the way out -- runs as this effect's cleanup whenever the page
  // unmounts, which covers a full navigation away (top nav, browser back)
  // as well as just closing the tab.
  useEffect(() => {
    return () => {
      try {
        sessionStorage.setItem(
          SCROLL_CACHE_KEY,
          JSON.stringify({
            windowY: window.scrollY || window.pageYOffset || 0,
            coachHistoryTop: coachHistoryScrollRef.current ? coachHistoryScrollRef.current.scrollTop : 0,
          })
        );
      } catch {
        // Storage full/unavailable -- just means scroll position won't be
        // restored next time, not worth surfacing an error for.
      }
    };
  }, []);

  const loadFlags = useCallback(async () => {
    if (!canReview) {
      setLoadingFlags(false);
      return;
    }
    setLoadingFlags(true);
    const { data } = await supabase
      .from("school_flags")
      .select("*, schools(id,name,city,state,hc_first_name,hc_last_name,hc_email,hc_cell,hc_office,hc_twitter,hc_facebook,hc_instagram,needs_review,needs_review_note,needs_review_marked_at,maxpreps_url,athletics_url,website,verification_status,confidence_score), colleges:flagged_by_college_id(name)")
      .eq("status", "pending")
      .order("created_at", { ascending: true });
    setFlaggedQueue(data || []);
    setLoadingFlags(false);
  }, [supabase, canReview]);

  useEffect(() => {
    loadFlags();
  }, [loadFlags]);

  const loadRadarStats = useCallback(async () => {
    if (!canReview) {
      setLoadingRadar(false);
      return;
    }
    setLoadingRadar(true);
    // The sweep runs once a night; a 26-hour lookback comfortably covers
    // "last night's run" even if the schedule shifts slightly, without
    // pulling in more than one run's worth of rows.
    const since = new Date(Date.now() - 26 * 60 * 60 * 1000).toISOString();
    const { data } = await supabase
      .from("school_recheck_log")
      .select(
        "id, school_id, result, detail, website_checked, coach_name_checked, checked_at, reviewed_at, reviewed_by, schools(name,city,state,website,hc_first_name,hc_last_name,hc_email,athletics_url,maxpreps_url,hc_twitter,hc_facebook)"
      )
      .ilike("detail", "[Automated nightly sweep]%")
      .gte("checked_at", since)
      .order("checked_at", { ascending: false })
      .limit(2000);

    if (!data || data.length === 0) {
      setRadarStats({ checked: 0, lastRunAt: null, counts: {} });
      setRadarRows([]);
      setLoadingRadar(false);
      return;
    }
    const counts = {};
    data.forEach((row) => {
      counts[row.result] = (counts[row.result] || 0) + 1;
    });
    setRadarStats({ checked: data.length, lastRunAt: data[0].checked_at, counts });
    setRadarRows(data);
    setLoadingRadar(false);
  }, [supabase, canReview]);

  useEffect(() => {
    loadRadarStats();
  }, [loadRadarStats]);

  const loadCoachChanges = useCallback(async () => {
    if (!canReview) {
      setLoadingCoachChanges(false);
      return;
    }
    setLoadingCoachChanges(true);
    const { data } = await supabase
      .from("school_change_log")
      .select("id, school_id, field_name, old_value, new_value, source, changed_at, schools(name,city,state,hc_first_name,hc_last_name,hc_cell)")
      .in("field_name", COACH_CHANGE_TRACKED_FIELDS)
      .order("changed_at", { ascending: false })
      .limit(2000);

    // A single save writes each changed field (name, email, cell, office)
    // as its own row sharing the same changed_at (one insert statement, one
    // transaction timestamp) -- group them back into one entry per save.
    const groups = new Map();
    // Every row seen, per school -- see coachChangeRawBySchool above. Built
    // alongside the grouping loop rather than re-deriving it from groups
    // later, since this needs the raw ungrouped rows (resolveCoachNameAt
    // filters by field_name itself) and the query already has them all in
    // hand.
    const rawBySchool = new Map();
    (data || []).forEach((row) => {
      const key = `${row.school_id}|${row.changed_at}`;
      if (!groups.has(key)) {
        groups.set(key, { school_id: row.school_id, schools: row.schools, changed_at: row.changed_at, source: row.source, fields: [] });
      }
      groups.get(key).fields.push(row);
      if (!rawBySchool.has(row.school_id)) rawBySchool.set(row.school_id, []);
      rawBySchool.get(row.school_id).push(row);
    });
    setCoachChangeRawBySchool(rawBySchool);
    setCoachChanges(Array.from(groups.values()).sort((a, b) => new Date(b.changed_at) - new Date(a.changed_at)));
    setLoadingCoachChanges(false);
  }, [supabase, canReview]);

  useEffect(() => {
    loadCoachChanges();
  }, [loadCoachChanges]);

  // Duplicate Cell Numbers -- see its state declaration above. Pulls every
  // open school with a live cell number on file and groups by
  // digits-only value; anything shared by 2+ schools surfaces as a card.
  // Client-side grouping rather than a SQL query, since matching needs the
  // same digit-normalization phoneDigits() uses everywhere else here, and
  // this table is small enough (a few thousand schools with a cell on
  // file) that pulling it whole and grouping in JS is simpler than a
  // normalized generated column just for this.
  const loadDuplicateCells = useCallback(async () => {
    if (!canReview) {
      setLoadingDuplicateCells(false);
      return;
    }
    setLoadingDuplicateCells(true);
    // Read EVERY school with a cell, 1,000 rows at a time. A single unpaged read
    // stops at 1,000 of the ~3,800 cells on file, so most duplicates (and the
    // "may now be coaching at" matches on the Coach Change Outreach List) were
    // never seen -- this card showed 3 duplicates when there were about 24.
    const data = [];
    for (let from = 0; ; from += 1000) {
      const { data: page } = await supabase
        .from("schools")
        .select("id,name,city,state,hc_first_name,hc_last_name,hc_cell")
        .not("hc_cell", "is", null)
        .neq("hc_cell", "")
        .eq("is_closed", false)
        .order("id")
        .range(from, from + 999);
      data.push(...(page || []));
      if (!page || page.length < 1000) break;
    }
    const groups = new Map();
    (data || []).forEach((s) => {
      const digits = phoneDigits(s.hc_cell);
      if (digits.length < 7) return; // too short to trust as a real match
      if (!groups.has(digits)) groups.set(digits, []);
      groups.get(digits).push(s);
    });
    const dupes = Array.from(groups.entries())
      .filter(([, schools]) => new Set(schools.map((s) => s.id)).size >= 2)
      .map(([digits, schools]) => ({ digits, schools }));
    setDuplicateCells(dupes);
    // Kept unfiltered (see liveCellsByDigits above) for the Coach Change
    // Outreach List's own cross-reference, which cares about a match at
    // even one other school -- not just the 2+-schools case this card
    // itself flags as a duplicate.
    setLiveCellsByDigits(groups);
    setLoadingDuplicateCells(false);
  }, [supabase, canReview]);

  useEffect(() => {
    loadDuplicateCells();
  }, [loadDuplicateCells]);

  // Cell Number Lookup -- reverse search. Given a typed phone number,
  // finds every school whose CURRENT hc_cell matches (a plain query, since
  // "current" only needs today's schools rows) plus every historical
  // school_change_log entry (old or new value) that matches, then resolves
  // "who was the coach at the time" for each historical hit via
  // resolveCoachNameAt -- which needs that school's own full name-change
  // history, fetched as a second, narrower query scoped to just the
  // schools that actually matched (cheaper than pulling every school's
  // name history up front the way loadCoachChanges does for its own,
  // differently-scoped purpose).
  async function runCellLookup() {
    const digits = phoneDigits(cellLookupQuery);
    if (digits.length < 7) {
      setCellLookupError("Enter at least 7 digits of a phone number to search.");
      setCellLookupResults(null);
      return;
    }
    setCellLookupError("");
    setCellLookupLoading(true);
    try {
      const [{ data: liveMatches, error: liveErr }, { data: logMatches, error: logErr }] = await Promise.all([
        supabase.from("schools").select("id,name,city,state,hc_first_name,hc_last_name,hc_cell").not("hc_cell", "is", null).neq("hc_cell", ""),
        supabase
          .from("school_change_log")
          .select("id,school_id,old_value,new_value,changed_at,source,schools(name,city,state,hc_first_name,hc_last_name)")
          .eq("field_name", "hc_cell")
          .order("changed_at", { ascending: false })
          .limit(5000),
      ]);
      if (liveErr) throw liveErr;
      if (logErr) throw logErr;

      const liveHits = (liveMatches || [])
        .filter((s) => phoneDigits(s.hc_cell).includes(digits))
        .map((s) => ({
          key: `live-${s.id}`,
          school_id: s.id,
          schoolName: s.name,
          city: s.city,
          state: s.state,
          current: true,
          coachName: [s.hc_first_name, s.hc_last_name].filter(Boolean).join(" ").trim() || null,
          value: s.hc_cell,
          changed_at: null,
          source: null,
        }));
      const liveIds = new Set(liveHits.map((h) => h.school_id));

      const historyRawRows = (logMatches || []).filter((r) => phoneDigits(r.old_value).includes(digits) || phoneDigits(r.new_value).includes(digits));

      // Full name-change history for just the schools that actually
      // matched above, so resolveCoachNameAt can answer for a date well in
      // the past, not just "whoever the coach is today."
      const matchedSchoolIds = Array.from(new Set(historyRawRows.map((r) => r.school_id)));
      let nameLogBySchool = new Map();
      if (matchedSchoolIds.length > 0) {
        const { data: nameRows } = await supabase
          .from("school_change_log")
          .select("school_id,field_name,old_value,new_value,changed_at")
          .in("school_id", matchedSchoolIds)
          .in("field_name", ["hc_first_name", "hc_last_name"]);
        (nameRows || []).forEach((r) => {
          if (!nameLogBySchool.has(r.school_id)) nameLogBySchool.set(r.school_id, []);
          nameLogBySchool.get(r.school_id).push(r);
        });
      }

      const historyHits = historyRawRows
        // Skip a historical row that's really just describing the school's
        // CURRENT live number -- already covered by liveHits above, so
        // this avoids showing the same number twice for that school.
        .filter((r) => !(liveIds.has(r.school_id) && phoneDigits(r.new_value).includes(digits)))
        .map((r) => ({
          key: `hist-${r.id}`,
          school_id: r.school_id,
          schoolName: r.schools?.name,
          city: r.schools?.city,
          state: r.schools?.state,
          current: false,
          coachName: resolveCoachNameAt(nameLogBySchool.get(r.school_id) || [], r.changed_at, r.schools),
          value: phoneDigits(r.old_value).includes(digits) ? r.old_value : r.new_value,
          changed_at: r.changed_at,
          source: r.source,
        }));

      setCellLookupResults([...liveHits, ...historyHits].sort((a, b) => new Date(b.changed_at || Date.now()) - new Date(a.changed_at || Date.now())));
    } catch (err) {
      setCellLookupError(err.message || "Could not search cell numbers.");
      setCellLookupResults(null);
    } finally {
      setCellLookupLoading(false);
    }
  }

  // Duplicate Social Handles -- same idea as loadDuplicateCells above, run
  // once per platform since a Twitter handle and a Facebook URL are never
  // the same value. Pulls every open school (small enough, same as the
  // cell version, to grab whole and group client-side with
  // socialHandleKey()) and groups matches per field so the two platforms
  // never collide with each other.
  const loadDuplicateSocials = useCallback(async () => {
    if (!canReview) {
      setLoadingDuplicateSocials(false);
      return;
    }
    setLoadingDuplicateSocials(true);
    const { data } = await supabase
      .from("schools")
      .select("id,name,city,state,hc_first_name,hc_last_name,hc_twitter,hc_facebook")
      .eq("is_closed", false);
    const dupes = [];
    [["hc_twitter", "Twitter/X"], ["hc_facebook", "Facebook"]].forEach(([field, label]) => {
      const groups = new Map();
      (data || []).forEach((s) => {
        const key = socialHandleKey(s[field]);
        if (key.length < 3) return; // too short to trust as a real match
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(s);
      });
      Array.from(groups.entries())
        .filter(([, schools]) => new Set(schools.map((s) => s.id)).size >= 2)
        .forEach(([key, schools]) => dupes.push({ key: `${field}-${key}`, field, platform: label, value: schools[0][field], schools }));
    });
    setDuplicateSocials(dupes);
    setLoadingDuplicateSocials(false);
  }, [supabase, canReview]);

  useEffect(() => {
    loadDuplicateSocials();
  }, [loadDuplicateSocials]);

  // Social Handle Lookup -- reverse search, same shape as runCellLookup
  // above but checking both hc_twitter and hc_facebook (a typed handle
  // doesn't say which platform it's for, so both are searched and each
  // hit is tagged with which one matched).
  async function runSocialLookup() {
    const key = socialHandleKey(socialLookupQuery);
    if (key.length < 3) {
      setSocialLookupError("Enter at least 3 characters of a handle or URL to search.");
      setSocialLookupResults(null);
      return;
    }
    setSocialLookupError("");
    setSocialLookupLoading(true);
    try {
      const [{ data: liveMatches, error: liveErr }, { data: logMatches, error: logErr }] = await Promise.all([
        supabase.from("schools").select("id,name,city,state,hc_first_name,hc_last_name,hc_twitter,hc_facebook"),
        supabase
          .from("school_change_log")
          .select("id,school_id,field_name,old_value,new_value,changed_at,source,schools(name,city,state,hc_first_name,hc_last_name)")
          .in("field_name", ["hc_twitter", "hc_facebook"])
          .order("changed_at", { ascending: false })
          .limit(5000),
      ]);
      if (liveErr) throw liveErr;
      if (logErr) throw logErr;

      const liveHits = [];
      (liveMatches || []).forEach((s) => {
        [["hc_twitter", "Twitter/X"], ["hc_facebook", "Facebook"]].forEach(([field, label]) => {
          if (s[field] && socialHandleKey(s[field]).includes(key)) {
            liveHits.push({
              key: `live-${field}-${s.id}`,
              school_id: s.id,
              schoolName: s.name,
              city: s.city,
              state: s.state,
              current: true,
              platform: label,
              coachName: [s.hc_first_name, s.hc_last_name].filter(Boolean).join(" ").trim() || null,
              value: s[field],
              changed_at: null,
              source: null,
            });
          }
        });
      });
      // Same field on the same school, so a historical row describing the
      // school's CURRENT value isn't shown twice (once as the live hit,
      // once again as its own most-recent history entry).
      const liveFieldKeys = new Set(liveHits.map((h) => `${h.school_id}:${h.platform === "Twitter/X" ? "hc_twitter" : "hc_facebook"}`));

      const historyRawRows = (logMatches || []).filter((r) => socialHandleKey(r.old_value).includes(key) || socialHandleKey(r.new_value).includes(key));

      const matchedSchoolIds = Array.from(new Set(historyRawRows.map((r) => r.school_id)));
      let nameLogBySchool = new Map();
      if (matchedSchoolIds.length > 0) {
        const { data: nameRows } = await supabase
          .from("school_change_log")
          .select("school_id,field_name,old_value,new_value,changed_at")
          .in("school_id", matchedSchoolIds)
          .in("field_name", ["hc_first_name", "hc_last_name"]);
        (nameRows || []).forEach((r) => {
          if (!nameLogBySchool.has(r.school_id)) nameLogBySchool.set(r.school_id, []);
          nameLogBySchool.get(r.school_id).push(r);
        });
      }

      const historyHits = historyRawRows
        .filter((r) => !liveFieldKeys.has(`${r.school_id}:${r.field_name}`))
        .map((r) => ({
          key: `hist-${r.id}`,
          school_id: r.school_id,
          schoolName: r.schools?.name,
          city: r.schools?.city,
          state: r.schools?.state,
          current: false,
          platform: r.field_name === "hc_twitter" ? "Twitter/X" : "Facebook",
          coachName: resolveCoachNameAt(nameLogBySchool.get(r.school_id) || [], r.changed_at, r.schools),
          value: socialHandleKey(r.old_value).includes(key) ? r.old_value : r.new_value,
          changed_at: r.changed_at,
          source: r.source,
        }));

      setSocialLookupResults([...liveHits, ...historyHits].sort((a, b) => new Date(b.changed_at || Date.now()) - new Date(a.changed_at || Date.now())));
    } catch (err) {
      setSocialLookupError(err.message || "Could not search social handles.");
      setSocialLookupResults(null);
    } finally {
      setSocialLookupLoading(false);
    }
  }

  // Newest-first is the order coachChanges already comes in (see
  // loadCoachChanges above) -- oldest-first is just that list reversed,
  // recomputed on every render so flipping the dropdown needs no re-fetch.
  const sortedCoachChanges = coachChangeSort === "oldest" ? [...coachChanges].reverse() : coachChanges;

  // Applies the quick-filter chip (see COACH_CHANGE_QUICK_FILTERS) on top
  // of the sort above -- a save that touched several fields still shows if
  // ANY of them match, so e.g. filtering to "Cell" doesn't hide the email
  // that happened to change in that same save.
  const activeCoachChangeFilter = COACH_CHANGE_QUICK_FILTERS.find((f) => f.key === coachChangeFieldFilter) || COACH_CHANGE_QUICK_FILTERS[0];
  const filteredCoachChanges =
    activeCoachChangeFilter.key === "all"
      ? sortedCoachChanges
      : sortedCoachChanges.filter((g) => g.fields.some((f) => activeCoachChangeFilter.fields.includes(f.field_name)));

  // Quick lookup of the most recent coach-field change per school, built
  // from the same coachChanges log the Coach Change History card below
  // reads from. Lets every editable row -- Find & Edit a School, Needs
  // Re-check, Flagged, and the Review Queue -- show a "you already changed
  // this" badge, so working through a list doesn't risk re-entering a
  // coach that was already recorded (either via Mark Coach Change or a
  // Quick Fix that happened to touch a coach field). coachChanges already
  // comes back newest-first from loadCoachChanges, so the first entry seen
  // per school here is its most recent change.
  const recentCoachChangeBySchool = new Map();
  coachChanges.forEach((g) => {
    if (!recentCoachChangeBySchool.has(g.school_id)) recentCoachChangeBySchool.set(g.school_id, g);
  });

  // Coach Change Outreach List -- see liveCellsByDigits/outreachCopiedKey
  // above. One entry per school's MOST RECENT genuine coach turnover (a
  // save where hc_first_name or hc_last_name actually changed FROM a real
  // prior value -- filling in a name that was blank before doesn't count;
  // that's "entered for the first time," not "the coach changed"), with:
  //   - the departed coach's name and cell, reconstructed via
  //     resolveCoachNameAt/resolveFieldValueAt (lib/coachHistory.js) at
  //     one millisecond BEFORE this save's own changed_at -- so a cell
  //     that was ALSO updated in this exact same save (e.g. Mark Coach
  //     Change updating name and cell together) still resolves to the OLD
  //     cell, not the new one logged a millisecond "later" at the same
  //     timestamp.
  //   - the current coach's name and cell, straight off the school's live
  //     row (g.schools) -- correct as long as nothing's changed since,
  //     which holds here since this is that school's most recent logged
  //     change.
  //   - any OTHER school currently showing that same old cell live right
  //     now (liveCellsByDigits) -- the strongest signal the departed coach
  //     actually landed there as head coach.
  // Entries with no reconstructable old cell at all are skipped -- nothing
  // to copy or text in that case.
  const seenOutreachSchool = new Set();
  const coachChangeOutreach = [];
  coachChanges.forEach((g) => {
    if (seenOutreachSchool.has(g.school_id)) return; // only the most recent turnover per school
    const oldFirst = (g.fields.find((f) => f.field_name === "hc_first_name")?.old_value || "").trim();
    const newFirst = (g.fields.find((f) => f.field_name === "hc_first_name")?.new_value || "").trim();
    const oldLast = (g.fields.find((f) => f.field_name === "hc_last_name")?.old_value || "").trim();
    const newLast = (g.fields.find((f) => f.field_name === "hc_last_name")?.new_value || "").trim();
    const isRealTurnover =
      (oldFirst && oldFirst.toLowerCase() !== newFirst.toLowerCase()) || (oldLast && oldLast.toLowerCase() !== newLast.toLowerCase());
    if (!isRealTurnover) return;
    seenOutreachSchool.add(g.school_id);

    const rawRows = coachChangeRawBySchool.get(g.school_id) || [];
    const justBefore = new Date(g.changed_at).getTime() - 1;
    const departedName = resolveCoachNameAt(rawRows, justBefore, g.schools);
    const departedCell = resolveFieldValueAt(rawRows, "hc_cell", justBefore, g.schools?.hc_cell);
    if (!departedCell) return; // nothing to copy/text

    const digits = phoneDigits(departedCell);
    const elsewhere = digits.length >= 7 ? (liveCellsByDigits.get(digits) || []).filter((s) => s.id !== g.school_id) : [];

    coachChangeOutreach.push({
      key: `${g.school_id}|${g.changed_at}`,
      school_id: g.school_id,
      schools: g.schools,
      changed_at: g.changed_at,
      departedName,
      departedCell,
      newName: [g.schools?.hc_first_name, g.schools?.hc_last_name].filter(Boolean).join(" ").trim() || null,
      newCell: g.schools?.hc_cell || "",
      elsewhere,
    });
  });

  const loadMyUpdates = useCallback(async () => {
    if (!canReview || !user) {
      setLoadingMyUpdates(false);
      return;
    }
    setLoadingMyUpdates(true);
    const [{ data: changeRows }, { data: dismissedRows }] = await Promise.all([
      supabase
        .from("school_change_log")
        .select("id, school_id, field_name, old_value, new_value, source, changed_at, schools(name,city,state)")
        .eq("changed_by", user.id)
        .order("changed_at", { ascending: false })
        .limit(2000),
      supabase.from("school_change_dismissals").select("school_id, changed_at").eq("dismissed_by", user.id),
    ]);

    const dismissedKeys = new Set((dismissedRows || []).map((r) => `${r.school_id}|${r.changed_at}`));

    // Same one-entry-per-save grouping as loadCoachChanges above, but over
    // EVERY field school_change_log tracks (not narrowed to coach-contact
    // fields), since the point of this list is "everything I've touched,"
    // not just coach info. Anything already dismissed is dropped here so
    // it never flashes into view before disappearing.
    const groups = new Map();
    (changeRows || []).forEach((row) => {
      const key = `${row.school_id}|${row.changed_at}`;
      if (dismissedKeys.has(key)) return;
      if (!groups.has(key)) {
        groups.set(key, { school_id: row.school_id, schools: row.schools, changed_at: row.changed_at, source: row.source, fields: [] });
      }
      groups.get(key).fields.push(row);
    });
    setMyUpdates(Array.from(groups.values()).sort((a, b) => new Date(b.changed_at) - new Date(a.changed_at)));
    setLoadingMyUpdates(false);
  }, [supabase, canReview, user]);

  useEffect(() => {
    loadMyUpdates();
  }, [loadMyUpdates]);

  // Clears one update event off "My Recent Updates" -- see
  // school_change_dismissals above. Purely a personal checklist action:
  // the school's record and its school_change_log rows are untouched, this
  // just hides the entry from this list from now on.
  async function dismissUpdate(group) {
    if (!user) return;
    const key = `${group.school_id}|${group.changed_at}`;
    setDismissUpdateError("");
    setDismissingUpdateKey(key);
    try {
      const { error } = await supabase
        .from("school_change_dismissals")
        .insert({ school_id: group.school_id, changed_at: group.changed_at, dismissed_by: user.id });
      // A duplicate-key error (23505) just means this was already
      // dismissed -- e.g. a second click landing before the list
      // re-rendered -- either way it's safe to drop from view.
      if (error && error.code !== "23505") throw error;
      setMyUpdates((prev) => prev.filter((g) => `${g.school_id}|${g.changed_at}` !== key));
    } catch (err) {
      setDismissUpdateError(err.message || "Could not clear this update. Please try again.");
    } finally {
      setDismissingUpdateKey(null);
    }
  }

  const loadNeedsRecheck = useCallback(async () => {
    if (!canReview) {
      setLoadingNeedsRecheck(false);
      return;
    }
    setLoadingNeedsRecheck(true);
    const cutoff = new Date(Date.now() - RECHECK_CUTOFF_DAYS * 24 * 60 * 60 * 1000).toISOString();
    const { data } = await supabase
      .from("schools")
      .select("id,name,city,state,hc_first_name,hc_last_name,hc_email,hc_cell,hc_office,hc_twitter,hc_facebook,hc_instagram,needs_review,needs_review_note,needs_review_marked_at,maxpreps_url,athletics_url,website,verification_status,confidence_score,last_verified_at")
      .eq("verification_status", "verified")
      .lt("last_verified_at", cutoff)
      .order("last_verified_at", { ascending: true })
      .limit(RECHECK_LIMIT);
    setNeedsRecheck(data || []);
    setLoadingNeedsRecheck(false);
  }, [supabase, canReview]);

  useEffect(() => {
    loadNeedsRecheck();
  }, [loadNeedsRecheck]);

  // Keep Today's List honest across tab switches -- flags and re-checks
  // both load once on mount, so a school "handled" via Open Profile (it
  // opens in a NEW tab -- Quick Fix, Mark Coach Change, and Mark Verified
  // there all resolve the flag / refresh last_verified_at for real, see
  // resolveAllPendingFlags on that page) never showed up as done back
  // here: this tab's copy of flaggedQueue/needsRecheck had no way to know
  // anything changed until a manual re-scan or a full reload. Re-pulling
  // both queues whenever this tab becomes visible again -- switching back
  // from that other tab counts, same as switching back from any other
  // app -- means Today's List (and its count) reflects reality again
  // without Larry having to do anything extra. Doesn't touch scanning/
  // result (the Scan Results queue) or any other section; those aren't
  // what backs Today's List. (Browse Schools by Coverage has its own,
  // identical visibilitychange refresh further down, right after
  // loadProgress is defined -- kept separate rather than added here since
  // loadProgress isn't declared yet at this point in the component.)
  useEffect(() => {
    function onVisibilityChange() {
      if (document.visibilityState === "visible") {
        loadFlags();
        loadNeedsRecheck();
      }
    }
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, [loadFlags, loadNeedsRecheck]);

  // Freezes Today's List's current composition into todaysSnapshot -- same
  // TODAYS_LIST_FLAG_CAP/TODAYS_LIST_SIZE slice as before, just captured
  // once instead of recomputed live on every render. Each row's "done"
  // status is still worked out live (see isTodaysFlagResolved/
  // isTodaysRecheckResolved below, which just check whether the row is
  // still present in the live flaggedQueue/needsRecheck) -- only the LIST
  // ITSELF, and the order/position of rows in it, is frozen. That's what
  // stops a completed row from vanishing out from under an open Quick Fix
  // panel and everything below it jumping up to fill the gap.
  function buildTodaysSnapshot() {
    const flags = flaggedQueue.slice(0, TODAYS_LIST_FLAG_CAP);
    const recheck = needsRecheck.slice(0, Math.max(0, TODAYS_LIST_SIZE - flags.length));
    setTodaysSnapshot({ flags, recheck });
  }

  // Builds the snapshot exactly once per visit: as soon as both source
  // queues have finished their first load, but only if nothing was already
  // restored from QUICKFIX_CACHE_KEY (todaysSnapshot's lazy initializer) --
  // a same-tab remount should keep showing the same frozen list, not
  // silently swap in a fresh one. Larry can always pull a new batch on
  // purpose with the "Refresh List" button (calls buildTodaysSnapshot
  // directly), which is the only other thing that ever replaces it.
  useEffect(() => {
    if (todaysSnapshot || loadingFlags || loadingNeedsRecheck) return;
    buildTodaysSnapshot();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadingFlags, loadingNeedsRecheck]);

  // Keeps QUICKFIX_CACHE_KEY in sync with whichever editor is open (plus
  // its in-progress draft) and the current Today's List snapshot -- see
  // that constant's comment for why this exists and why editingId/
  // editValues/coachChangeFrom/todaysSnapshot are all read back via lazy
  // useState initializers rather than a restore-on-mount effect (same
  // clobber race PAGE_TAB_CACHE_KEY's comment describes). Deliberately
  // skips capturing editingId/editValues/coachChangeFrom when the open
  // editor belongs to a "Find & Edit a School" search result -- that case
  // is already owned end-to-end by FIND_SCHOOL_CACHE_KEY above (including
  // its own schoolQuery/searchResults), so caching it here too would just
  // give the same editingId two different owners.
  useEffect(() => {
    try {
      const editingASearchResult = editingId != null && searchResults.some((s) => s.id === editingId);
      sessionStorage.setItem(
        QUICKFIX_CACHE_KEY,
        JSON.stringify({
          editingId: editingASearchResult ? null : editingId,
          editValues: editingASearchResult ? null : editValues,
          coachChangeFrom: editingASearchResult ? null : coachChangeFrom,
          todaysSnapshot,
        })
      );
    } catch {
      // Storage full/unavailable -- editing/Today's List still work for
      // this tab, they just won't survive a same-tab remount. Not worth
      // surfacing an error for.
    }
  }, [editingId, editValues, coachChangeFrom, todaysSnapshot, searchResults]);

  const loadReviewMarked = useCallback(async () => {
    if (!canReview) {
      setLoadingReviewMarked(false);
      return;
    }
    setLoadingReviewMarked(true);
    const { data } = await supabase
      .from("schools")
      .select("id,name,city,state,hc_first_name,hc_last_name,hc_email,hc_cell,hc_office,hc_twitter,hc_facebook,hc_instagram,maxpreps_url,athletics_url,website,verification_status,confidence_score,needs_review_note,needs_review_marked_at")
      .eq("needs_review", true)
      .order("needs_review_marked_at", { ascending: false })
      .limit(RECHECK_LIMIT);
    setReviewMarked(data || []);
    setLoadingReviewMarked(false);
  }, [supabase, canReview]);

  useEffect(() => {
    loadReviewMarked();
  }, [loadReviewMarked]);

  const loadUpcomingQueue = useCallback(async () => {
    if (!canReview) {
      setLoadingUpcoming(false);
      return;
    }
    setLoadingUpcoming(true);
    // school_recheck_priority is the exact same view + ordering
    // app/api/cron/recheck-schools reads from -- this is tonight's batch,
    // not an approximation of it.
    const { data: priority } = await supabase
      .from("school_recheck_priority")
      .select("school_id, website, hc_first_name, hc_last_name, maxpreps_url, last_checked_at")
      .order("last_checked_at", { ascending: true, nullsFirst: true })
      .limit(RECHECK_BATCH_SIZE);

    const ids = (priority || []).map((r) => r.school_id);
    let schoolById = new Map();
    if (ids.length) {
      const { data: schoolRows } = await supabase.from("schools").select("id,name,city,state,verification_status,last_verified_at").in("id", ids);
      (schoolRows || []).forEach((s) => schoolById.set(s.id, s));
    }
    setUpcomingQueue((priority || []).map((r) => ({ ...r, school: schoolById.get(r.school_id) })));
    setLoadingUpcoming(false);
  }, [supabase, canReview]);

  useEffect(() => {
    loadUpcomingQueue();
  }, [loadUpcomingQueue]);

  const loadRecheckCoverage = useCallback(async () => {
    if (!canReview) {
      setLoadingCoverage(false);
      return;
    }
    setLoadingCoverage(true);
    const [totalRes, eligibleRes, websiteRes, maxprepsRes] = await Promise.all([
      supabase.from("schools").select("id", { count: "exact", head: true }),
      supabase.from("school_recheck_priority").select("school_id", { count: "exact", head: true }),
      supabase.from("schools").select("id", { count: "exact", head: true }).not("website", "is", null).neq("website", ""),
      supabase.from("schools").select("id", { count: "exact", head: true }).not("maxpreps_url", "is", null).neq("maxpreps_url", ""),
    ]);
    setCoverageStats({
      total: totalRes.count || 0,
      eligible: eligibleRes.count || 0,
      withWebsite: websiteRes.count || 0,
      withMaxpreps: maxprepsRes.count || 0,
    });
    setLoadingCoverage(false);
  }, [supabase, canReview]);

  useEffect(() => {
    loadRecheckCoverage();
  }, [loadRecheckCoverage]);

  // Progress tab data -- one lean query against schools for the four
  // coverage dimensions (reusing hasFullCoachRecord/isBlank so this can
  // never quietly disagree with Coach-Change Radar or the digest email
  // about what "done" means), plus school_change_log for today's activity
  // and a 7-day pace, plus the two AI batch-run tables so an in-flight
  // run shows up without leaving this page to check Supabase or Vercel.
  const DIMENSION_LABELS = {
    coach_info: "Coach Info",
    athletics_url: "Athletics URL",
    maxpreps_url: "MaxPreps URL",
    social: "Social Handle",
  };
  const fieldToDimension = (fieldName) => {
    if (fieldName === "hc_first_name" || fieldName === "hc_last_name" || fieldName === "hc_email") return "coach_info";
    if (fieldName === "athletics_url") return "athletics_url";
    if (fieldName === "maxpreps_url") return "maxpreps_url";
    if (fieldName === "hc_twitter" || fieldName === "hc_facebook") return "social";
    return null;
  };
  const normalizeSource = (source) => (source || "Unknown").startsWith("Duplicate cleanup") ? "Duplicate cleanup" : source || "Unknown";

  const loadProgress = useCallback(async () => {
    if (!canReview) {
      setLoadingProgress(false);
      return;
    }
    setLoadingProgress(true);
    setProgressError("");
    try {
      const startOfToday = new Date();
      startOfToday.setHours(0, 0, 0, 0);
      const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

      // Supabase/PostgREST caps a plain .select() at 1000 rows per request
      // (db-max-rows). With ~14,600 schools and school_change_log growing
      // by hundreds a day, every query below can blow past that silently --
      // no error, just a truncated result -- so all three read every page
      // via .range() instead of trusting a single request to return
      // everything. Ordering by id keeps each page stable across requests.
      //
      // Pages are fetched in parallel, not one at a time: the first page also
      // asks Postgres for an exact total count (count: "exact"), which tells
      // us how many more pages exist -- then all of those fire at once via
      // Promise.all instead of waiting on each other in a loop. Fetching
      // ~15 schools pages serially (the original version of this fix) took
      // ~25 seconds end-to-end even though every individual request was fast
      // and correct -- long enough that the Progress tab looked permanently
      // stuck on "Refreshing...". Fetching the same pages in parallel
      // finishes in roughly the time of the single slowest page instead of
      // the sum of all of them.
      async function fetchAllRows(queryFactory, pageSize = 1000) {
        const first = await queryFactory({ count: "exact" }).range(0, pageSize - 1);
        if (first.error) throw first.error;
        const rows = [...(first.data || [])];
        const total = first.count ?? rows.length;
        const remainingPages = Math.max(0, Math.ceil(total / pageSize) - 1);
        if (remainingPages > 0) {
          const pages = await Promise.all(
            Array.from({ length: remainingPages }, (_, i) => {
              const offset = (i + 1) * pageSize;
              return queryFactory().range(offset, offset + pageSize - 1);
            })
          );
          for (const p of pages) {
            if (p.error) throw p.error;
            rows.push(...(p.data || []));
          }
        }
        return rows;
      }

      const [rows, todayRows, weekRows, athleticsRunsRes, coachInfoRunsRes] = await Promise.all([
        fetchAllRows((opts) =>
          supabase
            .from("schools")
            .select(
              "id,name,city,state,hc_first_name,hc_last_name,hc_email,athletics_url,maxpreps_url,hc_twitter,hc_facebook,hc_instagram,social_not_available,athletics_not_available,maxpreps_not_available",
              opts
            )
            // Closed schools (program discontinued or school shut down) can
            // never become "complete" -- nobody's finding a coach or social
            // media for a program that no longer exists -- so they shouldn't
            // drag down these stats or clutter the browse table below. Same
            // exclusion Search already applies.
            .eq("is_closed", false)
            .order("id", { ascending: true })
        ),
        fetchAllRows((opts) =>
          supabase
            .from("school_change_log")
            .select("field_name, source", opts)
            .gte("changed_at", startOfToday.toISOString())
            .order("id", { ascending: true })
        ),
        fetchAllRows((opts) =>
          supabase
            .from("school_change_log")
            .select("field_name, changed_at", opts)
            .gte("changed_at", sevenDaysAgo.toISOString())
            .order("id", { ascending: true })
        ),
        supabase.from("athletics_batch_runs").select("id, status, requested_count, fetched_count, created_at").order("created_at", { ascending: false }).limit(5),
        supabase.from("coach_info_batch_runs").select("id, status, requested_count, fetched_count, created_at").order("created_at", { ascending: false }).limit(5),
      ]);

      const total = rows.length;
      let coachInfo = 0, athletics = 0, maxpreps = 0, social = 0, fullyComplete = 0;
      const schoolsCoverage = [];
      rows.forEach((s) => {
        const hasCoachInfo = !isBlank(s.hc_first_name) && !isBlank(s.hc_last_name) && !isBlank(s.hc_email);
        // hasAthletics, hasMaxpreps, and hasSocial each also count a
        // confirmed "doesn't exist" flag (set from the school profile) --
        // see hasFullCoachRecord in lib/dataQuality.js for why.
        const hasAthletics = !isBlank(s.athletics_url) || s.athletics_not_available === true;
        const hasMaxpreps = !isBlank(s.maxpreps_url) || s.maxpreps_not_available === true;
        const hasSocial = !isBlank(s.hc_twitter) || !isBlank(s.hc_facebook) || !isBlank(s.hc_instagram) || s.social_not_available === true;
        const athleticsNotAvailable = s.athletics_not_available === true;
        const maxprepsNotAvailable = s.maxpreps_not_available === true;
        const socialNotAvailable = s.social_not_available === true;
        const complete = hasFullCoachRecord(s);
        if (hasCoachInfo) coachInfo++;
        if (hasAthletics) athletics++;
        if (hasMaxpreps) maxpreps++;
        if (hasSocial) social++;
        if (complete) fullyComplete++;
        schoolsCoverage.push({
          id: s.id,
          name: s.name,
          city: s.city,
          state: s.state,
          hasCoachInfo,
          hasAthletics,
          hasMaxpreps,
          hasSocial,
          athleticsNotAvailable,
          maxprepsNotAvailable,
          socialNotAvailable,
          complete,
        });
      });
      setProgressSchools(schoolsCoverage);
      const pct = (n) => (total ? Math.round((n / total) * 1000) / 10 : 0);
      setProgressStats({
        total,
        coachInfo, coachInfoPct: pct(coachInfo), coachInfoGap: total - coachInfo,
        athletics, athleticsPct: pct(athletics), athleticsGap: total - athletics,
        maxpreps, maxprepsPct: pct(maxpreps), maxprepsGap: total - maxpreps,
        social, socialPct: pct(social), socialGap: total - social,
        fullyComplete, fullyCompletePct: pct(fullyComplete),
      });

      const byDim = {};
      const bySourceMap = new Map();
      todayRows.forEach((row) => {
        const dim = fieldToDimension(row.field_name);
        if (dim) byDim[dim] = (byDim[dim] || 0) + 1;
        const src = normalizeSource(row.source);
        bySourceMap.set(src, (bySourceMap.get(src) || 0) + 1);
      });
      setProgressToday({
        total: todayRows.length,
        byDim,
        bySource: Array.from(bySourceMap.entries()).sort((a, b) => b[1] - a[1]),
      });

      const weekByDim = {};
      weekRows.forEach((row) => {
        const dim = fieldToDimension(row.field_name);
        if (dim) weekByDim[dim] = (weekByDim[dim] || 0) + 1;
      });
      const gaps = { coach_info: total - coachInfo, athletics_url: total - athletics, maxpreps_url: total - maxpreps, social: total - social };
      const pace = Object.keys(DIMENSION_LABELS).map((key) => {
        const weekCount = weekByDim[key] || 0;
        const gap = gaps[key] || 0;
        let projection = "—";
        if (weekCount > 0) {
          const weeks = gap / weekCount;
          projection = weeks < 1 ? "< 1 week" : weeks > 104 ? "2+ years at this pace" : `~${Math.round(weeks)} wk${Math.round(weeks) === 1 ? "" : "s"}`;
        } else if (gap === 0) {
          projection = "Done";
        }
        return { key, label: DIMENSION_LABELS[key], gap, weekCount, projection };
      });
      setProgressPace(pace);

      const runs = [
        ...(athleticsRunsRes.data || []).map((r) => ({ ...r, kind: "Athletics URL (AI)" })),
        ...(coachInfoRunsRes.data || []).map((r) => ({ ...r, kind: "Coach Info (AI)" })),
      ].sort((a, b) => new Date(b.created_at) - new Date(a.created_at)).slice(0, 6);
      setProgressBatchRuns(runs);

      setProgressLoadedAt(new Date());
    } catch (err) {
      setProgressError(err.message || "Could not load progress data.");
    } finally {
      setLoadingProgress(false);
    }
  }, [supabase, canReview]);

  useEffect(() => {
    if (pageTab === "progress" && !progressStats) loadProgress();
  }, [pageTab, progressStats, loadProgress]);

  // Browse Schools by Coverage's Open link goes to the school profile in
  // THIS SAME TAB (so Larry's browser Back button is the way back, same as
  // it's always been), which rules out the visibilitychange trick used for
  // Today's List above -- that only fires on a tab switch, not a same-tab
  // Back press. Next.js's client-side router keeps this page's component
  // (and its state -- coverageFilter, coverageSearch, etc.) alive across a
  // Back navigation rather than remounting it, which is why the filter was
  // never lost, but it also means the mount effect above never reran and
  // progressSchools stayed frozen at whatever it was before he left. The
  // browser's native "popstate" event fires specifically on a Back/Forward
  // press (App Router's own navigation is built on the History API, so it
  // fires for in-app Back too, not just full page loads) -- listening for
  // it here and re-running loadProgress means the school he just fixed
  // shows its new ✓ marks the moment he lands back on this page, with the
  // filter he had picked still in place.
  useEffect(() => {
    function onPopState() {
      if (pageTab === "progress") loadProgress();
    }
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [pageTab, loadProgress]);

  const coverageStates = useMemo(() => {
    const set = new Set();
    progressSchools.forEach((s) => {
      if (s.state) set.add(s.state);
    });
    return Array.from(set).sort();
  }, [progressSchools]);

  const filteredCoverageSchools = useMemo(() => {
    const q = coverageSearch.trim().toLowerCase();
    return progressSchools.filter((s) => {
      if (coverageFilter === "complete" && !s.complete) return false;
      if (coverageFilter === "missing_coach_info" && s.hasCoachInfo) return false;
      if (coverageFilter === "missing_athletics" && s.hasAthletics) return false;
      if (coverageFilter === "missing_maxpreps" && s.hasMaxpreps) return false;
      if (coverageFilter === "missing_social" && s.hasSocial) return false;
      if (coverageStateFilter && s.state !== coverageStateFilter) return false;
      if (q && !`${s.name || ""} ${s.city || ""}`.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [progressSchools, coverageFilter, coverageStateFilter, coverageSearch]);

  // Sets the filter and jumps down to the browse table -- what a click on
  // any of the coverage stat cards above does, so "58% have an athletics
  // URL" is one click away from the actual list of who's still missing it.
  function viewCoverage(filter) {
    setCoverageFilter(filter);
    requestAnimationFrame(() => coverageBrowseRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }));
  }

  // Exports whatever the browse table below is currently filtered to
  // (all rows that match, not just the DISPLAY_CAP-limited ones on
  // screen) -- so "missing MaxPreps URL in TX" can go straight to a
  // spreadsheet without anyone re-running a database query by hand.
  function exportCoverageList() {
    setCoverageExportError("");
    setCoverageExporting(true);
    try {
      const csv = Papa.unparse({
        fields: ["Name", "City", "State", "Coach Info", "Athletics URL", "MaxPreps URL", "Social Handle", "Fully Complete"],
        data: filteredCoverageSchools.map((s) => [
          s.name || "",
          s.city || "",
          s.state || "",
          s.hasCoachInfo ? "Yes" : "No",
          s.hasAthletics ? (s.athleticsNotAvailable ? "N/A (confirmed none)" : "Yes") : "No",
          s.hasMaxpreps ? (s.maxprepsNotAvailable ? "N/A (confirmed none)" : "Yes") : "No",
          s.hasSocial ? (s.socialNotAvailable ? "N/A (confirmed none)" : "Yes") : "No",
          s.complete ? "Yes" : "No",
        ]),
      });
      downloadBlob(csv, `school_coverage_${coverageFilter}_${new Date().toISOString().slice(0, 10)}.csv`);
    } catch (err) {
      setCoverageExportError(err.message || "Could not export this list.");
    } finally {
      setCoverageExporting(false);
    }
  }

  // Fires the same batch the nightly coach-news-check cron runs (300
  // schools, oldest-checked-first), on demand -- see
  // app/api/admin/run-news-check. Safe to click repeatedly: each run only
  // ever advances against school_news_check_priority's own staleness
  // order, so back-to-back clicks pick up fresh schools each time, never
  // the same slice twice in a row.
  const runNewsCheckNow = useCallback(async () => {
    setRunningNewsCheck(true);
    setNewsCheckError("");
    setNewsCheckResult(null);
    try {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      const res = await fetch("/api/admin/run-news-check", {
        method: "POST",
        headers: { Authorization: `Bearer ${session?.access_token}` },
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json.error) throw new Error(json.error || "Could not run the news check.");
      setNewsCheckResult(json);
      loadProgress(); // today's activity / recent runs may have shifted
    } catch (err) {
      setNewsCheckError(err.message || "Could not run the news check.");
    } finally {
      setRunningNewsCheck(false);
    }
  }, [supabase, loadProgress]);

  const loadMaxprepsOpportunities = useCallback(async () => {
    if (!canReview) {
      setLoadingMaxprepsOpp(false);
      return;
    }
    setLoadingMaxprepsOpp(true);
    // No DISTINCT ON / window functions available through the client, so:
    // pull the most recent log rows overall, then keep only the first
    // (most recent) row seen per school -- that's each school's current
    // status. checked_at descending guarantees "first seen" == "latest".
    const { data: logRows } = await supabase
      .from("school_recheck_log")
      .select("school_id, result, checked_at")
      .order("checked_at", { ascending: false })
      .limit(MAXPREPS_OPP_LOG_SCAN);

    const latestBySchool = new Map();
    (logRows || []).forEach((row) => {
      if (!latestBySchool.has(row.school_id)) latestBySchool.set(row.school_id, row);
    });
    const badIds = Array.from(latestBySchool.values())
      .filter((row) => row.result === "not_found" || row.result === "fetch_error")
      .map((row) => row.school_id);

    if (!badIds.length) {
      setMaxprepsOpportunities([]);
      setLoadingMaxprepsOpp(false);
      return;
    }

    const { data: schoolRows } = await supabase
      .from("schools")
      .select("id,name,city,state,website,maxpreps_url,hc_first_name,hc_last_name")
      .in("id", badIds);

    const opportunities = (schoolRows || [])
      .filter((s) => !s.maxpreps_url || !s.maxpreps_url.trim())
      .map((s) => {
        const latest = latestBySchool.get(s.id);
        return { ...s, lastResult: latest?.result, lastCheckedAt: latest?.checked_at };
      })
      .sort((a, b) => new Date(b.lastCheckedAt) - new Date(a.lastCheckedAt));

    setMaxprepsOpportunities(opportunities);
    setLoadingMaxprepsOpp(false);
  }, [supabase, canReview]);

  useEffect(() => {
    loadMaxprepsOpportunities();
  }, [loadMaxprepsOpportunities]);

  function daysSince(dateStr) {
    return Math.floor((Date.now() - new Date(dateStr).getTime()) / (24 * 60 * 60 * 1000));
  }

  // Exports the full Needs Re-check list (not capped to what's on screen).
  function exportNeedsRecheck() {
    setRecheckExportError("");
    setRecheckExporting(true);
    try {
      const csv = Papa.unparse({
        fields: ["school_id", "school_name", "city", "state", "days_since_verified", "hc_first_name", "hc_last_name", "hc_email", "hc_cell", "hc_office", "confidence_score"],
        data: needsRecheck.map((s) => [
          s.id,
          s.name || "",
          s.city || "",
          s.state || "",
          daysSince(s.last_verified_at),
          s.hc_first_name || "",
          s.hc_last_name || "",
          s.hc_email || "",
          s.hc_cell || "",
          s.hc_office || "",
          s.confidence_score ?? 0,
        ]),
      });
      downloadBlob(csv, `needs_recheck_${new Date().toISOString().slice(0, 10)}.csv`);
    } catch (err) {
      setRecheckExportError(err.message || "Could not export this list.");
    } finally {
      setRecheckExporting(false);
    }
  }

  function exportFlaggedQueue() {
    setFlaggedExportError("");
    setFlaggedExporting(true);
    try {
      const csv = Papa.unparse({
        fields: ["school_id", "school_name", "city", "state", "flag_type", "flagged_at", "flagged_by", "reason", "hc_first_name", "hc_last_name", "hc_email", "hc_cell", "confidence_score"],
        data: flaggedQueue.map((flag) => {
          const s = flag.schools;
          return [
            flag.school_id,
            s?.name || "",
            s?.city || "",
            s?.state || "",
            isAutomatedFlag(flag.reason) ? "Automated (Coach-Change Radar)" : "Manual flag",
            flag.created_at ? new Date(flag.created_at).toISOString() : "",
            flag.colleges?.name || "HS coach account",
            flag.reason || "",
            s?.hc_first_name || "",
            s?.hc_last_name || "",
            s?.hc_email || "",
            s?.hc_cell || "",
            s?.confidence_score ?? 0,
          ];
        }),
      });
      downloadBlob(csv, `flagged_possibly_outdated_${new Date().toISOString().slice(0, 10)}.csv`);
    } catch (err) {
      setFlaggedExportError(err.message || "Could not export this list.");
    } finally {
      setFlaggedExporting(false);
    }
  }

  function exportDuplicateCells() {
    setDupeCellsExportError("");
    setDupeCellsExporting(true);
    try {
      const csv = Papa.unparse({
        fields: ["cell_number", "school_id", "school_name", "city", "state", "hc_first_name", "hc_last_name"],
        data: duplicateCells.flatMap((d) =>
          d.schools.map((s) => [
            fmtPhone(d.digits) || d.digits,
            s.id,
            s.name || "",
            s.city || "",
            s.state || "",
            s.hc_first_name || "",
            s.hc_last_name || "",
          ])
        ),
      });
      downloadBlob(csv, `duplicate_cell_numbers_${new Date().toISOString().slice(0, 10)}.csv`);
    } catch (err) {
      setDupeCellsExportError(err.message || "Could not export this list.");
    } finally {
      setDupeCellsExporting(false);
    }
  }

  function exportDuplicateSocials() {
    setDupeSocialsExportError("");
    setDupeSocialsExporting(true);
    try {
      const csv = Papa.unparse({
        fields: ["handle", "platform", "school_id", "school_name", "city", "state", "hc_first_name", "hc_last_name"],
        data: duplicateSocials.flatMap((d) =>
          d.schools.map((s) => [
            d.value,
            d.platform,
            s.id,
            s.name || "",
            s.city || "",
            s.state || "",
            s.hc_first_name || "",
            s.hc_last_name || "",
          ])
        ),
      });
      downloadBlob(csv, `duplicate_social_handles_${new Date().toISOString().slice(0, 10)}.csv`);
    } catch (err) {
      setDupeSocialsExportError(err.message || "Could not export this list.");
    } finally {
      setDupeSocialsExporting(false);
    }
  }

  function exportReviewMarked() {
    setReviewMarkedExportError("");
    setReviewMarkedExporting(true);
    try {
      const csv = Papa.unparse({
        fields: ["school_id", "school_name", "city", "state", "marked_at", "note", "hc_first_name", "hc_last_name", "hc_email", "hc_cell", "confidence_score"],
        data: reviewMarked.map((s) => [
          s.id,
          s.name || "",
          s.city || "",
          s.state || "",
          s.needs_review_marked_at ? new Date(s.needs_review_marked_at).toISOString() : "",
          s.needs_review_note || "",
          s.hc_first_name || "",
          s.hc_last_name || "",
          s.hc_email || "",
          s.hc_cell || "",
          s.confidence_score ?? 0,
        ]),
      });
      downloadBlob(csv, `marked_for_review_${new Date().toISOString().slice(0, 10)}.csv`);
    } catch (err) {
      setReviewMarkedExportError(err.message || "Could not export this list.");
    } finally {
      setReviewMarkedExporting(false);
    }
  }

  function exportMyUpdates() {
    setMyUpdatesExportError("");
    setMyUpdatesExporting(true);
    try {
      const csv = Papa.unparse({
        fields: ["school_id", "school_name", "city", "state", "field", "old_value", "new_value", "source", "changed_at"],
        data: myUpdates.flatMap((g) =>
          g.fields.map((f) => [
            g.school_id,
            g.schools?.name || "",
            g.schools?.city || "",
            g.schools?.state || "",
            COACH_CHANGE_FIELD_LABELS[f.field_name] || f.field_name,
            f.old_value || "",
            f.new_value || "",
            COACH_CHANGE_SOURCE_META[g.source]?.label || g.source || "",
            g.changed_at ? new Date(g.changed_at).toISOString() : "",
          ])
        ),
      });
      downloadBlob(csv, `my_recent_updates_${new Date().toISOString().slice(0, 10)}.csv`);
    } catch (err) {
      setMyUpdatesExportError(err.message || "Could not export this list.");
    } finally {
      setMyUpdatesExporting(false);
    }
  }

  // Exports the full upcoming-batch preview (not capped to what's on
  // screen) -- one row per school in tonight's Coach-Change Radar run.
  function exportUpcomingQueue() {
    setUpcomingExportError("");
    setUpcomingExporting(true);
    try {
      const csv = Papa.unparse({
        fields: ["school_id", "school_name", "city", "state", "website", "maxpreps_url", "hc_first_name", "hc_last_name", "last_checked_at"],
        data: upcomingQueue.map((r) => [
          r.school_id,
          r.school?.name || "",
          r.school?.city || "",
          r.school?.state || "",
          r.website || "",
          r.maxpreps_url || "",
          r.hc_first_name || "",
          r.hc_last_name || "",
          r.last_checked_at ? new Date(r.last_checked_at).toISOString() : "never checked",
        ]),
      });
      downloadBlob(csv, `upcoming_recheck_queue_${new Date().toISOString().slice(0, 10)}.csv`);
    } catch (err) {
      setUpcomingExportError(err.message || "Could not export this list.");
    } finally {
      setUpcomingExporting(false);
    }
  }

  function exportMaxprepsOpportunities() {
    setMaxprepsOppExportError("");
    setMaxprepsOppExporting(true);
    try {
      const csv = Papa.unparse({
        fields: ["school_id", "school_name", "city", "state", "website", "hc_first_name", "hc_last_name", "last_result", "last_checked_at"],
        data: maxprepsOpportunities.map((s) => [
          s.id,
          s.name || "",
          s.city || "",
          s.state || "",
          s.website || "",
          s.hc_first_name || "",
          s.hc_last_name || "",
          s.lastResult || "",
          s.lastCheckedAt ? new Date(s.lastCheckedAt).toISOString() : "",
        ]),
      });
      downloadBlob(csv, `maxpreps_opportunities_${new Date().toISOString().slice(0, 10)}.csv`);
    } catch (err) {
      setMaxprepsOppExportError(err.message || "Could not export this list.");
    } finally {
      setMaxprepsOppExporting(false);
    }
  }

  // Exports the full Coach Change History list (not capped to the ~100
  // shown on screen) -- one row per changed field, so "old value"/"new
  // value" stay in their own columns for a spreadsheet.
  function exportCoachChanges() {
    setCoachChangeExportError("");
    setCoachChangeExporting(true);
    try {
      const csv = Papa.unparse({
        fields: ["school_name", "city", "state", "field", "old_value", "new_value", "source", "changed_at"],
        data: filteredCoachChanges.flatMap((g) =>
          g.fields.map((f) => [
            g.schools?.name || "",
            g.schools?.city || "",
            g.schools?.state || "",
            COACH_CHANGE_FIELD_LABELS[f.field_name] || f.field_name,
            f.old_value || "",
            f.new_value || "",
            f.source || "",
            f.changed_at ? new Date(f.changed_at).toISOString() : "",
          ])
        ),
      });
      downloadBlob(csv, `coach_change_history_${new Date().toISOString().slice(0, 10)}.csv`);
    } catch (err) {
      setCoachChangeExportError(err.message || "Could not export this list.");
    } finally {
      setCoachChangeExporting(false);
    }
  }

  // Copies one Coach Change Outreach List cell number to the clipboard --
  // same navigator.clipboard convention used for the webhook secret on the
  // Integrations page -- and flips the button to "Copied!" for a couple
  // seconds so Larry gets feedback on which row he just grabbed before he
  // switches over to his phone's messaging app to text it.
  function copyOutreachCell(key, value) {
    if (!value) return;
    navigator.clipboard?.writeText(value);
    setOutreachCopiedKey(key);
    setTimeout(() => setOutreachCopiedKey((k) => (k === key ? "" : k)), 2000);
  }

  // Exports the full Coach Change Outreach List (not capped to what's shown
  // on screen) so Larry can work through it in a spreadsheet instead of
  // one row at a time here -- same shape as the on-screen card, plus
  // whichever "elsewhere" school(s) currently show that same cell live.
  function exportCoachOutreach() {
    setOutreachExportError("");
    setOutreachExporting(true);
    try {
      const csv = Papa.unparse({
        fields: [
          "school_name",
          "city",
          "state",
          "departed_coach",
          "departed_coach_old_cell",
          "current_coach",
          "current_coach_cell",
          "changed_at",
          "possibly_now_at",
        ],
        data: coachChangeOutreach.map((o) => [
          o.schools?.name || "",
          o.schools?.city || "",
          o.schools?.state || "",
          o.departedName || "",
          o.departedCell || "",
          o.newName || "",
          o.newCell || "",
          o.changed_at ? new Date(o.changed_at).toISOString() : "",
          o.elsewhere.map((s) => `${s.name} (${s.city}, ${s.state})`).join("; "),
        ]),
      });
      downloadBlob(csv, `coach_change_outreach_${new Date().toISOString().slice(0, 10)}.csv`);
    } catch (err) {
      setOutreachExportError(err.message || "Could not export this list.");
    } finally {
      setOutreachExporting(false);
    }
  }

  function downloadBlob(csv, filename) {
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  // Exports whatever the report table below is currently filtered to --
  // "Not Found" for a coaches-not-found report, "Could Not Load" for a
  // report of websites the sweep couldn't even fetch, or "All results" for
  // the full list of every school checked in the last run.
  function exportRadarLog() {
    setRadarExportError("");
    setRadarExporting(true);
    try {
      const rows = radarFilter === "all" ? radarRows : radarRows.filter((r) => r.result === radarFilter);
      const csv = Papa.unparse({
        fields: [
          "school_name",
          "city",
          "state",
          "result",
          "website_checked",
          "coach_name_checked",
          "detail",
          "checked_at",
          "marked_reviewed",
          "all_fields_updated",
        ],
        data: rows.map((r) => [
          r.schools?.name || "",
          r.schools?.city || "",
          r.schools?.state || "",
          RADAR_RESULT_META[r.result]?.label || r.result,
          r.website_checked || "",
          r.coach_name_checked || "",
          (r.detail || "").replace("[Automated nightly sweep] ", ""),
          r.checked_at ? new Date(r.checked_at).toISOString() : "",
          r.reviewed_at ? "yes" : "no",
          isRadarRowAutoComplete(r) ? "yes" : "no",
        ]),
      });
      const suffix = radarFilter === "all" ? "all" : radarFilter;
      downloadBlob(csv, `coach_change_radar_${suffix}_${new Date().toISOString().slice(0, 10)}.csv`);
    } catch (err) {
      setRadarExportError(err.message || "Could not export this report.");
    } finally {
      setRadarExporting(false);
    }
  }

  // Toggles the explicit "reviewed" mark on one Coach-Change Radar row.
  // Persisted on school_recheck_log itself so it's there next time this
  // page loads -- a refresh, a new tab, or coming back tomorrow -- not
  // just local state that resets the moment you navigate away.
  async function toggleRadarReviewed(row) {
    setRadarReviewingId(row.id);
    setRadarReviewErrors((prev) => ({ ...prev, [row.id]: "" }));
    const nowReviewed = !row.reviewed_at;
    const patch = nowReviewed ? { reviewed_at: new Date().toISOString(), reviewed_by: user.id } : { reviewed_at: null, reviewed_by: null };
    // .select("id") after the update is what makes a silent failure
    // detectable: a database permission rule can reject this write while
    // matching zero rows, and Postgres/PostgREST both treat "matched zero
    // rows" as success (error stays null) -- there's no error to catch.
    // Asking for the row back confirms a row was actually written; no row
    // back means nothing was saved, so that's handled as its own failure
    // case below rather than folded into the `error` branch.
    const { data, error } = await supabase.from("school_recheck_log").update(patch).eq("id", row.id).select("id");
    if (error) {
      setRadarReviewErrors((prev) => ({ ...prev, [row.id]: error.message || "Could not save -- please try again." }));
    } else if (!data || data.length === 0) {
      setRadarReviewErrors((prev) => ({
        ...prev,
        [row.id]: "This didn't save -- your account may not have permission to update this record. Nothing changed.",
      }));
    } else {
      setRadarRows((prev) => prev.map((r) => (r.id === row.id ? { ...r, ...patch } : r)));
    }
    setRadarReviewingId(null);
  }

  // Marks every still-open "Confirmed" row as reviewed in one shot. Scoped
  // deliberately to just result === "confirmed" (not the low-confidence or
  // MaxPreps variants) -- those two are still worth a human glance since
  // they're a weaker signal, but a plain Confirmed means the sweep found
  // the exact coach name on the school's own site, which is as good as a
  // manual check gets.
  async function markAllConfirmedHandled() {
    const ids = radarRows.filter((r) => r.result === "confirmed" && !isRadarRowDone(r)).map((r) => r.id);
    if (!ids.length) return;
    setRadarBulkMarking(true);
    setRadarBulkMarkError("");
    const now = new Date().toISOString();
    // Same .select("id") guard as toggleRadarReviewed: only the ids
    // Supabase actually confirms writing get applied to local state, so a
    // permission failure can't make rows look handled that were never
    // really saved.
    const { data, error } = await supabase
      .from("school_recheck_log")
      .update({ reviewed_at: now, reviewed_by: user.id })
      .in("id", ids)
      .select("id");
    if (error) {
      setRadarBulkMarkError(error.message || "Could not save -- please try again.");
    } else {
      const savedIds = new Set((data || []).map((r) => r.id));
      if (savedIds.size > 0) {
        setRadarRows((prev) => prev.map((r) => (savedIds.has(r.id) ? { ...r, reviewed_at: now, reviewed_by: user.id } : r)));
      }
      if (savedIds.size < ids.length) {
        setRadarBulkMarkError(
          savedIds.size === 0
            ? "None of these saved -- your account may not have permission to update these records. Nothing changed."
            : `Only ${savedIds.size} of ${ids.length} saved -- the rest didn't go through. Nothing else changed.`
        );
      }
    }
    setRadarBulkMarking(false);
  }

  // Saves a corrected website URL right from a "Could not load" row --
  // same write school profile's Quick Fix would make (schools.website +
  // a school_change_log entry), just without leaving this page. Doesn't
  // touch reviewed_at on its own: a fixed URL alone doesn't make
  // hasFullCoachRecord true (that also needs coach info/Athletics/MaxPreps/
  // social), so the row clears itself only once the rest catches up, or
  // stays available for an explicit Mark Reviewed if that's all this one
  // needed. Tonight's sweep is what actually re-checks the new URL.
  async function saveRadarUrlFix(row) {
    // Falls back to whatever the input is actually showing (see the
    // matching defaultValue below) if the reviewer clicks Save without
    // typing anything -- keeps this in sync with what's on screen instead
    // of silently re-saving the stale, already-failing website_checked URL.
    const newUrl = (radarUrlDrafts[row.id] ?? row.schools?.website ?? row.website_checked ?? "").trim();
    if (!newUrl) return;
    setRadarUrlSavingId(row.id);
    setRadarUrlErrors((prev) => ({ ...prev, [row.id]: "" }));
    try {
      const oldUrl = row.schools?.website || row.website_checked || null;
      const { error: updateErr } = await supabase.from("schools").update({ website: newUrl }).eq("id", row.school_id);
      if (updateErr) throw updateErr;
      const { error: logErr } = await supabase.from("school_change_log").insert({
        school_id: row.school_id,
        field_name: "website",
        old_value: oldUrl,
        new_value: newUrl,
        source: "Coach-Change Radar (inline fix)",
        changed_by: user.id,
      });
      if (logErr) throw logErr;
      setRadarRows((prev) => prev.map((r) => (r.id === row.id ? { ...r, schools: { ...r.schools, website: newUrl } } : r)));
      setRadarUrlSavedIds((prev) => new Set([...prev, row.id]));
    } catch (err) {
      setRadarUrlErrors((prev) => ({ ...prev, [row.id]: err.message || "Could not save this URL." }));
    } finally {
      setRadarUrlSavingId(null);
    }
  }

  // Exports every school currently in the review queue -- respecting the
  // active issue filter, but NOT capped to the ~200 rows shown on screen --
  // so the full problem list can be worked in a spreadsheet.
  function exportIssuesCsv() {
    if (!result) return;
    setExportIssuesError("");
    setExportingIssues(true);
    try {
      const rows = result.flagged.filter((r) => filter === "all" || r.issues.some((iss) => iss.code === filter));
      const csv = Papa.unparse({
        fields: ["school_id", "school_name", "city", "state", "issues", "hc_first_name", "hc_last_name", "hc_email", "hc_cell", "hc_office", "hc_twitter", "hc_facebook", "hc_instagram", "maxpreps_url"],
        data: rows.map((r) => [
          r.school.id,
          r.school.name || "",
          r.school.city || "",
          r.school.state || "",
          r.issues.filter((iss) => iss.actionable).map((iss) => iss.label).join("; "),
          r.school.hc_first_name || "",
          r.school.hc_last_name || "",
          r.school.hc_email || "",
          r.school.hc_cell || "",
          r.school.hc_office || "",
          r.school.hc_twitter || "",
          r.school.hc_facebook || "",
          r.school.hc_instagram || "",
          r.school.maxpreps_url || "",
        ]),
      });
      const suffix = filter === "all" ? "all" : filter;
      downloadBlob(csv, `data_quality_issues_${suffix}_${new Date().toISOString().slice(0, 10)}.csv`);
    } catch (err) {
      setExportIssuesError(err.message || "Could not export this list.");
    } finally {
      setExportingIssues(false);
    }
  }

  const fetchAllSchools = useCallback(async () => {
    const rows = [];
    let from = 0;
    for (;;) {
      const { data, error } = await supabase
        .from("schools")
        .select("id,name,city,state,hc_first_name,hc_last_name,hc_email,hc_cell,hc_office,hc_twitter,hc_facebook,hc_instagram,needs_review,needs_review_note,needs_review_marked_at,lat,lon,verification_status,maxpreps_url,athletics_url,website,confidence_score")
        .order("id", { ascending: true })
        .range(from, from + PAGE_SIZE - 1);
      if (error) throw error;
      rows.push(...(data || []));
      if (!data || data.length < PAGE_SIZE) break;
      from += PAGE_SIZE;
    }
    return rows;
  }, [supabase]);

  async function searchSchoolsByName(e) {
    e.preventDefault();
    const q = schoolQuery.trim();
    if (!q) return;
    setSearching(true);
    setSearchError("");
    setHasSearched(true);
    try {
      const { data, error } = await supabase
        .from("schools")
        .select("id,name,city,state,hc_first_name,hc_last_name,hc_email,hc_cell,hc_office,hc_twitter,hc_facebook,hc_instagram,needs_review,needs_review_note,needs_review_marked_at,maxpreps_url,athletics_url,website,verification_status,confidence_score")
        .ilike("name", `%${q}%`)
        .order("name")
        .limit(25);
      if (error) throw error;
      setSearchResults(data || []);
    } catch (err) {
      setSearchError(err.message || "Could not search schools.");
    } finally {
      setSearching(false);
    }
  }

  const runScan = useCallback(async () => {
    setScanning(true);
    setScanError("");
    try {
      const schools = await fetchAllSchools();
      setResult(classifySchools(schools));
      setScannedAt(new Date());
    } catch (err) {
      setScanError(err.message || "Could not scan the database.");
    } finally {
      setScanning(false);
    }
  }, [fetchAllSchools]);

  function resetUpload() {
    setUploadPreview([]);
    setUploadUnchanged(0);
    setUploadUnmatched([]);
    setUploadError("");
    setUploadApplyResult(null);
    setUploadApplyError("");
    setUploadFileName("");
    if (uploadInputRef.current) uploadInputRef.current.value = "";
  }

  // Reads a CSV exported from (and then edited in) this page -- or any
  // hand-built correction sheet -- and matches each row back to a school
  // by school_id (preferred) or school_name + state (+ city to break ties
  // among same-named schools), the same matching rule the Bulk Update
  // Schools tool uses so the two stay predictable together. Only the
  // Quick Fix fields (EDIT_FIELDS) are read; any other column is ignored,
  // and blank cells never overwrite existing data.
  async function handleUploadFile(e) {
    const file = e.target.files?.[0];
    if (!file) return;
    resetUpload();
    setUploadFileName(file.name);
    setUploadParsing(true);
    try {
      const text = await file.text();
      const parsed = Papa.parse(text, { header: true, skipEmptyLines: true });
      if (parsed.errors?.length) throw new Error(parsed.errors[0].message);
      const rows = (parsed.data || []).map((row) => {
        const clean = {};
        Object.keys(row).forEach((k) => {
          clean[k.trim().toLowerCase()] = row[k];
        });
        return clean;
      });
      if (!rows.length) throw new Error("The file has no data rows.");

      const schools = await fetchAllSchools();
      const byId = new Map(schools.map((s) => [String(s.id), s]));
      const byNameState = new Map();
      schools.forEach((s) => {
        const key = `${(s.name || "").trim().toLowerCase()}|${(s.state || "").trim().toUpperCase()}`;
        if (!byNameState.has(key)) byNameState.set(key, []);
        byNameState.get(key).push(s);
      });

      const preview = [];
      const unmatched = [];
      let unchangedCount = 0;

      rows.forEach((row, idx) => {
        const label = row.school_name || row.name || `Row ${idx + 2}`;
        let school = null;
        const idVal = String(row.school_id || row.id || "").trim();
        if (idVal && byId.has(idVal)) {
          school = byId.get(idVal);
        } else {
          const nameVal = (row.school_name || row.name || "").trim();
          const stateVal = (row.state || "").trim().toUpperCase();
          if (nameVal && stateVal) {
            const key = `${nameVal.toLowerCase()}|${stateVal}`;
            let candidates = byNameState.get(key) || [];
            if (candidates.length > 1 && row.city) {
              const narrowed = candidates.filter((c) => (c.city || "").trim().toLowerCase() === row.city.trim().toLowerCase());
              if (narrowed.length) candidates = narrowed;
            }
            if (candidates.length === 1) school = candidates[0];
            else if (candidates.length > 1) {
              unmatched.push({ row: label, reason: `${candidates.length} schools match "${nameVal}, ${stateVal}" — add a city or school_id column to disambiguate.` });
              return;
            }
          }
        }
        if (!school) {
          unmatched.push({ row: label, reason: idVal ? `No school found with id ${idVal}.` : "Could not match on school_id or school_name + state." });
          return;
        }

        const fields = [];
        EDIT_FIELDS.forEach(([field, fieldLabel]) => {
          if (!(field in row)) return;
          const newVal = String(row[field] ?? "").trim();
          if (newVal === "") return;
          const oldVal = (school[field] || "").toString().trim();
          if (newVal !== oldVal) fields.push({ field, label: fieldLabel, old: oldVal || "—", new: newVal });
        });
        if (fields.length) preview.push({ id: school.id, name: school.name, city: school.city, state: school.state, fields });
        else unchangedCount += 1;
      });

      setUploadPreview(preview);
      setUploadUnchanged(unchangedCount);
      setUploadUnmatched(unmatched);
    } catch (err) {
      setUploadError(err.message || "Could not read this file.");
    } finally {
      setUploadParsing(false);
    }
  }

  // Applies the previewed changes in batches, same bookkeeping as every
  // other write path on this page: mark verified, log each changed field
  // to school_change_log, clear any pending "possibly outdated" flags on
  // the schools touched, and fold the results back into the queue without
  // waiting on a full re-scan.
  async function applyUpload() {
    setUploadApplying(true);
    setUploadApplyError("");
    setUploadApplyResult(null);
    try {
      let applied = 0;
      const now = new Date().toISOString();
      const updatesById = new Map();
      for (let i = 0; i < uploadPreview.length; i += BATCH_SIZE) {
        const chunk = uploadPreview.slice(i, i + BATCH_SIZE);
        setUploadApplyStatus(`Applying ${i + 1}–${Math.min(i + BATCH_SIZE, uploadPreview.length)} of ${uploadPreview.length}…`);
        const upserts = chunk.map((row) => {
          const update = { id: row.id, verification_status: "verified", last_verified_at: now };
          row.fields.forEach((f) => {
            update[f.field] = f.new;
          });
          // confidence_score isn't set here -- the schools table recomputes
          // it itself on every write (see the trigger note in markVerified
          // below), so anything sent from the client would just be
          // overridden anyway.
          updatesById.set(row.id, update);
          return update;
        });
        const { error } = await supabase.from("schools").upsert(upserts, { onConflict: "id" });
        if (error) throw error;
        await logManualVerificationBatch(upserts.map((u) => ({ ...u, via: "bulk correction upload" })));
        markUpcomingVerified(chunk.map((row) => row.id), { verification_status: "verified", last_verified_at: now });

        const changes = [];
        chunk.forEach((row) => {
          row.fields.forEach((f) => {
            // A bulk upload that touches the coach's name is, in practice,
            // almost always recording a coach change (a season's worth of
            // hires dumped in from a spreadsheet) -- tag those two fields
            // the same way "Mark Coach Change" does, so they show up
            // correctly in Coach Change History without anyone having to
            // fix them one at a time by hand.
            const isCoachName = f.field === "hc_first_name" || f.field === "hc_last_name";
            changes.push({
              school_id: row.id,
              field_name: f.field,
              old_value: f.old === "—" ? null : f.old,
              new_value: f.new,
              source: isCoachName ? "Head coach change (manual)" : "Bulk correction upload (Data Quality)",
              changed_by: user.id,
            });
          });
        });
        if (changes.length) {
          const { error: logError } = await supabase.from("school_change_log").insert(changes);
          if (logError) throw logError;
        }
        applied += chunk.length;
      }

      const updatedIds = new Set(uploadPreview.map((row) => row.id));

      setResult((prev) => {
        if (!prev) return prev;
        const next = prev.flagged
          .map((r) => {
            if (!updatedIds.has(r.school.id)) return r;
            const merged = { ...r.school, ...updatesById.get(r.school.id) };
            const reclass = classifySchool(merged);
            return reclass.actionable ? { ...r, ...reclass, school: merged } : null;
          })
          .filter(Boolean);
        return { ...prev, flagged: next, totalFlagged: next.length };
      });
      setSearchResults((prev) => prev.map((s) => (updatedIds.has(s.id) ? { ...s, ...updatesById.get(s.id) } : s)));
      // Every row in this batch just got verification_status/last_verified_at
      // refreshed, so none of them are stale anymore.
      setNeedsRecheck((prev) => prev.filter((s) => !updatedIds.has(s.id)));

      if (updatedIds.size) {
        await supabase
          .from("school_flags")
          .update({ status: "resolved", resolved_by: user.id, resolved_at: now })
          .in("school_id", Array.from(updatedIds))
          .eq("status", "pending");
        setFlaggedQueue((prev) => prev.filter((f) => !updatedIds.has(f.school_id)));
      }

      if (uploadPreview.some((row) => row.fields.some((f) => COACH_CHANGE_TRACKED_FIELDS.includes(f.field)))) {
        loadCoachChanges();
      }
      setUploadApplyResult({
        schools: applied,
        fields: uploadPreview.reduce((sum, row) => sum + row.fields.length, 0),
      });
      setUploadPreview([]);
      setUploadUnchanged(0);
    } catch (err) {
      setUploadApplyError(err.message || "Something went wrong applying these changes.");
    } finally {
      setUploadApplying(false);
      setUploadApplyStatus("");
    }
  }

  function resetBulkVerify() {
    setBulkVerifyMatched([]);
    setBulkVerifyUnmatched([]);
    setBulkVerifyError("");
    setBulkVerifyApplyResult(null);
    setBulkVerifyApplyError("");
    setBulkVerifyFileName("");
    if (bulkVerifyInputRef.current) bulkVerifyInputRef.current.value = "";
  }

  // Reads a simple list of schools -- school_id (preferred) or
  // school_name + state (+ city to break ties) -- and matches each row
  // without touching any field. Same matching rule as the CSV upload
  // above, just without the field-by-field diff, since there's nothing to
  // diff here.
  async function handleBulkVerifyFile(e) {
    const file = e.target.files?.[0];
    if (!file) return;
    resetBulkVerify();
    setBulkVerifyFileName(file.name);
    setBulkVerifyParsing(true);
    try {
      const text = await file.text();
      const parsed = Papa.parse(text, { header: true, skipEmptyLines: true });
      if (parsed.errors?.length) throw new Error(parsed.errors[0].message);
      const rows = (parsed.data || []).map((row) => {
        const clean = {};
        Object.keys(row).forEach((k) => {
          clean[k.trim().toLowerCase()] = row[k];
        });
        return clean;
      });
      if (!rows.length) throw new Error("The file has no data rows.");

      const schools = await fetchAllSchools();
      const byId = new Map(schools.map((s) => [String(s.id), s]));
      const byNameState = new Map();
      schools.forEach((s) => {
        const key = `${(s.name || "").trim().toLowerCase()}|${(s.state || "").trim().toUpperCase()}`;
        if (!byNameState.has(key)) byNameState.set(key, []);
        byNameState.get(key).push(s);
      });

      const matched = [];
      const unmatched = [];
      const seenIds = new Set();

      rows.forEach((row, idx) => {
        const label = row.school_name || row.name || `Row ${idx + 2}`;
        let school = null;
        const idVal = String(row.school_id || row.id || "").trim();
        if (idVal && byId.has(idVal)) {
          school = byId.get(idVal);
        } else {
          const nameVal = (row.school_name || row.name || "").trim();
          const stateVal = (row.state || "").trim().toUpperCase();
          if (nameVal && stateVal) {
            const key = `${nameVal.toLowerCase()}|${stateVal}`;
            let candidates = byNameState.get(key) || [];
            if (candidates.length > 1 && row.city) {
              const narrowed = candidates.filter((c) => (c.city || "").trim().toLowerCase() === row.city.trim().toLowerCase());
              if (narrowed.length) candidates = narrowed;
            }
            if (candidates.length === 1) school = candidates[0];
            else if (candidates.length > 1) {
              unmatched.push({ row: label, reason: `${candidates.length} schools match "${nameVal}, ${stateVal}" — add a city or school_id column to disambiguate.` });
              return;
            }
          }
        }
        if (!school) {
          unmatched.push({ row: label, reason: idVal ? `No school found with id ${idVal}.` : "Could not match on school_id or school_name + state." });
          return;
        }
        if (seenIds.has(school.id)) return; // same school listed twice -- not an error, just skip the repeat
        seenIds.add(school.id);
        matched.push({ id: school.id, name: school.name, city: school.city, state: school.state });
      });

      setBulkVerifyMatched(matched);
      setBulkVerifyUnmatched(unmatched);
    } catch (err) {
      setBulkVerifyError(err.message || "Could not read this file.");
    } finally {
      setBulkVerifyParsing(false);
    }
  }

  // Applies the batch in one shot (chunked for the upsert): flips
  // verification_status/last_verified_at, resolves any pending "possibly
  // outdated" flags on the schools touched, and folds the result back
  // into every list on screen -- same bookkeeping as markVerified, just
  // for many schools at once instead of one.
  async function applyBulkVerify() {
    setBulkVerifyApplying(true);
    setBulkVerifyApplyError("");
    setBulkVerifyApplyResult(null);
    try {
      const now = new Date().toISOString();
      const ids = bulkVerifyMatched.map((s) => s.id);
      for (let i = 0; i < ids.length; i += BATCH_SIZE) {
        const chunk = ids.slice(i, i + BATCH_SIZE);
        setBulkVerifyApplyStatus(`Verifying ${i + 1}–${Math.min(i + BATCH_SIZE, ids.length)} of ${ids.length}…`);
        const upserts = chunk.map((id) => ({ id, verification_status: "verified", last_verified_at: now }));
        const { error } = await supabase.from("schools").upsert(upserts, { onConflict: "id" });
        if (error) throw error;
        await logManualVerificationBatch(chunk.map((id) => ({ id, via: "Bulk Mark Verified" })));
        markUpcomingVerified(chunk, { verification_status: "verified", last_verified_at: now });
      }

      const updatedIds = new Set(ids);
      if (updatedIds.size) {
        await supabase
          .from("school_flags")
          .update({ status: "resolved", resolved_by: user.id, resolved_at: now })
          .in("school_id", ids)
          .eq("status", "pending");
      }

      const merge = { verification_status: "verified", last_verified_at: now };
      setResult((prev) => {
        if (!prev) return prev;
        const nextFlagged = prev.flagged.map((r) => (updatedIds.has(r.school.id) ? { ...r, school: { ...r.school, ...merge } } : r));
        return { ...prev, flagged: nextFlagged };
      });
      setSearchResults((prev) => prev.map((s) => (updatedIds.has(s.id) ? { ...s, ...merge } : s)));
      setNeedsRecheck((prev) => prev.filter((s) => !updatedIds.has(s.id)));
      setFlaggedQueue((prev) => prev.filter((f) => !updatedIds.has(f.school_id)));

      setBulkVerifyApplyResult({ count: ids.length });
      setBulkVerifyMatched([]);
    } catch (err) {
      setBulkVerifyApplyError(err.message || "Something went wrong marking these schools verified.");
    } finally {
      setBulkVerifyApplying(false);
      setBulkVerifyApplyStatus("");
    }
  }

  function startEdit(school) {
    setEditingId(school.id);
    setCoachChangeFrom(null);
    setJustSavedId(null);
    setSaveError("");
    setDiscoverError("");
    setSuggestions([]);
    setDiscoverAthleticsError("");
    setAthleticsSuggestions([]);
    setDiscoverSocialError("");
    setSocialSuggestions({ twitter: [], facebook: [], instagram: [] });
    setAiSuggestError("");
    setAiSuggestInfo(null);
    setEditValues({
      hc_first_name: school.hc_first_name || "",
      hc_last_name: school.hc_last_name || "",
      hc_email: school.hc_email || "",
      hc_cell: school.hc_cell || "",
      hc_office: school.hc_office || "",
      hc_twitter: school.hc_twitter || "",
      hc_facebook: school.hc_facebook || "",
      hc_instagram: school.hc_instagram || "",
      maxpreps_url: school.maxpreps_url || "",
      athletics_url: school.athletics_url || "",
    });
  }

  // Same editor as Quick Fix, opened from a flagged row. An automated flag's
  // reason text literally ends with "Please verify and use AI Coach-Info
  // lookup..." -- so when the flag that triggered this edit was automated,
  // this fires that AI lookup immediately instead of making the reviewer
  // click "Suggest Coach Info (AI)" themselves. A coach-reported flag has no
  // such signal to chase, so it opens the plain blank-prefilled editor just
  // like Quick Fix anywhere else.
  function startEditFromFlag(school, flag) {
    startEdit(school);
    if (isAutomatedFlag(flag?.reason)) {
      suggestCoachInfo(school);
    }
  }

  // Same editor as Quick Fix, but opened specifically to record a head
  // coach change: the coach fields start blank (rather than pre-filled
  // with the outgoing coach's info) so you're not left editing stale
  // values into the new coach's record, the form shows who's leaving, and
  // the save gets tagged "Head coach change (manual)" in school_change_log
  // so it shows up clearly in Coach Change History below.
  function startCoachChange(school) {
    setEditingId(school.id);
    setCoachChangeFrom(school);
    setJustSavedId(null);
    setSaveError("");
    setDiscoverError("");
    setSuggestions([]);
    setDiscoverAthleticsError("");
    setAthleticsSuggestions([]);
    setDiscoverSocialError("");
    setSocialSuggestions({ twitter: [], facebook: [], instagram: [] });
    setAiSuggestError("");
    setAiSuggestInfo(null);
    setEditValues({
      hc_first_name: "",
      hc_last_name: "",
      hc_email: "",
      hc_cell: "",
      hc_office: "",
      hc_twitter: "",
      hc_facebook: "",
      hc_instagram: "",
      maxpreps_url: school.maxpreps_url || "",
      athletics_url: school.athletics_url || "",
    });
  }

  function cancelEdit() {
    setEditingId(null);
    setCoachChangeFrom(null);
    setJustSavedId(null);
    setSaveError("");
    setDiscoverError("");
    setSuggestions([]);
    setDiscoverAthleticsError("");
    setAthleticsSuggestions([]);
    setDiscoverSocialError("");
    setSocialSuggestions({ twitter: [], facebook: [], instagram: [] });
    setAiSuggestError("");
    setAiSuggestInfo(null);
  }

  // Asks Serper.dev's Google-search proxy (via our own API route, which
  // holds the actual key) where this school's MaxPreps page lives, rather
  // than scraping MaxPreps directly -- see app/api/schools/[id]/discover-
  // maxpreps for why. Only ever returns candidates for a human to pick
  // from; never writes maxpreps_url on its own.
  async function discoverMaxPreps(school) {
    setDiscovering(true);
    setDiscoverError("");
    setSuggestions([]);
    try {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      const res = await fetchWithTimeout(`/api/schools/${school.id}/discover-maxpreps`, {
        method: "POST",
        headers: { Authorization: `Bearer ${session?.access_token}` },
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || "Could not search for a MaxPreps page.");
      setSuggestions(json.candidates || []);
      if (!json.candidates?.length) setDiscoverError("No MaxPreps page turned up for this school. Try searching MaxPreps directly and paste the link in.");
    } catch (err) {
      setDiscoverError(err.message || "Could not search for a MaxPreps page.");
    } finally {
      setDiscovering(false);
    }
  }

  function pickSuggestion(link) {
    setEditValues((prev) => ({ ...prev, maxpreps_url: link }));
    setSuggestions([]);
  }

  // Same idea as discoverMaxPreps above, pointed at a school's own
  // athletics-department site instead of MaxPreps -- see
  // app/api/schools/[id]/discover-athletics for why that search isn't
  // restricted to one domain the way MaxPreps is (an athletics site can
  // live almost anywhere: a subdomain of the school's own site, or a
  // third-party host like rSchoolToday or SportsEngine). Same school
  // profile page already has this exact button; this brings it to the
  // Quick Fix editor here too, so Athletics URL doesn't have to be found
  // and typed in by hand. Only ever returns candidates for a human to pick
  // from; never writes athletics_url on its own.
  async function discoverAthletics(school) {
    setDiscoveringAthletics(true);
    setDiscoverAthleticsError("");
    setAthleticsSuggestions([]);
    try {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      const res = await fetchWithTimeout(`/api/schools/${school.id}/discover-athletics`, {
        method: "POST",
        headers: { Authorization: `Bearer ${session?.access_token}` },
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || "Could not search for an athletics site.");
      setAthleticsSuggestions(json.candidates || []);
      if (!json.candidates?.length) setDiscoverAthleticsError("No athletics site turned up for this school. Try searching directly and paste the link in.");
    } catch (err) {
      setDiscoverAthleticsError(err.message || "Could not search for an athletics site.");
    } finally {
      setDiscoveringAthletics(false);
    }
  }

  function pickAthleticsSuggestion(link) {
    setEditValues((prev) => ({ ...prev, athletics_url: link }));
    setAthleticsSuggestions([]);
  }

  // Reads the school's athletics site/website itself and suggests a head
  // coach name, email, and phone for the reviewer to confirm -- instead of
  // opening the site by hand to find and retype it. Never saves anything
  // on its own; it only pre-fills the Quick Fix inputs. A returned field
  // stays blank if the AI didn't find it there, so it never overwrites
  // something already typed with an empty guess.
  async function suggestCoachInfo(school) {
    setAiSuggesting(true);
    setAiSuggestError("");
    setAiSuggestInfo(null);
    try {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      const res = await fetchWithTimeout(`/api/schools/${school.id}/discover-coach-info`, {
        method: "POST",
        headers: { Authorization: `Bearer ${session?.access_token}` },
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || "Could not look up coach info.");
      setEditValues((prev) => ({
        ...prev,
        hc_first_name: json.hc_first_name || prev.hc_first_name,
        hc_last_name: json.hc_last_name || prev.hc_last_name,
        hc_email: json.hc_email || prev.hc_email,
        hc_office: json.hc_office || prev.hc_office,
        hc_cell: json.hc_cell || prev.hc_cell,
        hc_twitter: json.hc_twitter || prev.hc_twitter,
        hc_facebook: json.hc_facebook || prev.hc_facebook,
      }));
      setAiSuggestInfo({ confidence: json.confidence, source: json.source, notes: json.notes });
    } catch (err) {
      setAiSuggestError(err.message || "Could not look up coach info.");
    } finally {
      setAiSuggesting(false);
    }
  }

  // Dedicated search for the coach's Twitter/X and Facebook, instead of
  // hoping the athletics/website fetch or the general search happens to
  // surface one as visible text (see discover-coach-info's htmlToText --
  // it strips all HTML including hrefs, so an icon-only social link is
  // invisible to that passive extraction). Runs two targeted Serper
  // searches scoped to the coach's own name plus the school, one per
  // platform, and hands back candidates for a human to pick from -- same
  // non-authoritative, pick-a-link pattern as Find MaxPreps/Find
  // Athletics, not another AI call. Needs a coach name to search on, so
  // results will be empty/poor until first/last name is filled in (from
  // Suggest Coach Info, Mark Coach Change, or typed in by hand).
  async function discoverSocial(school) {
    setDiscoveringSocial(true);
    setDiscoverSocialError("");
    setSocialSuggestions({ twitter: [], facebook: [], instagram: [] });
    try {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      const res = await fetchWithTimeout(`/api/schools/${school.id}/discover-social`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${session?.access_token}` },
        body: JSON.stringify({ hc_first_name: editValues.hc_first_name, hc_last_name: editValues.hc_last_name }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || "Could not search for social media.");
      setSocialSuggestions({ twitter: json.twitter || [], facebook: json.facebook || [], instagram: json.instagram || [] });
      if (!json.twitter?.length && !json.facebook?.length) setDiscoverSocialError("Nothing turned up for either platform. Try searching directly and paste the link in.");
    } catch (err) {
      setDiscoverSocialError(err.message || "Could not search for social media.");
    } finally {
      setDiscoveringSocial(false);
    }
  }
  function pickSocialSuggestion(field, link) {
    setEditValues((prev) => ({ ...prev, [field]: link }));
    setSocialSuggestions((prev) => ({ ...prev, [field === "hc_twitter" ? "twitter" : field === "hc_instagram" ? "instagram" : "facebook"]: [] }));
  }

  async function resolvePendingFlags(schoolId) {
    await supabase
      .from("school_flags")
      .update({ status: "resolved", resolved_by: user.id, resolved_at: new Date().toISOString() })
      .eq("school_id", schoolId)
      .eq("status", "pending");
    setFlaggedQueue((prev) => prev.filter((f) => f.school_id !== schoolId));
  }

  // The nightly Coach-Change Radar sweep picks its batch from
  // school_recheck_log (see school_recheck_priority / RECHECK_BATCH_SIZE
  // above), not from verification_status/last_verified_at -- so without
  // this, a school just verified by hand here would still show up in
  // tonight's automated batch. Logging a row here moves it to the back of
  // that queue exactly like a real website check would. result is
  // constrained to the same five values the automated checks use (see
  // school_recheck_log's CHECK constraint) -- "confirmed" is the closest
  // fit; the [Manual verification] detail prefix is what actually tells
  // this apart from an automated check (and keeps it out of the "[Automated
  // nightly sweep]" Coach-Change Radar report above, which filters on that
  // exact prefix). Best-effort: this is bookkeeping for the nightly
  // schedule, not the verification itself, so a failure here shouldn't
  // block or error out the action that's actually marking the school
  // verified.
  async function logManualVerification(school) {
    try {
      await supabase.from("school_recheck_log").insert({
        school_id: school.id,
        checked_by: user.id,
        website_checked: school.website || null,
        coach_name_checked: [school.hc_first_name, school.hc_last_name].filter(Boolean).join(" ") || null,
        result: "confirmed",
        detail: "[Manual verification] Marked verified by a staff member — not an automated website check.",
      });
    } catch (err) {
      console.error("Could not log manual verification", err);
    }
  }

  // Reflects a fresh verification on any row currently shown in the
  // Upcoming Recheck Queue -- that queue is a point-in-time snapshot (see
  // loadUpcomingQueue), so without this a school you just checked would
  // keep sitting there looking untouched until the next full reload. A
  // school shows the "You verified this" badge below once its
  // last_verified_at is newer than the last_checked_at this row was
  // loaded with -- exactly what just happened here.
  function markUpcomingVerified(schoolIds, patch) {
    const idSet = schoolIds instanceof Set ? schoolIds : new Set(schoolIds);
    setUpcomingQueue((prev) => prev.map((r) => (idSet.has(r.school_id) ? { ...r, school: { ...r.school, ...patch } } : r)));
  }

  // Same as logManualVerification, batched for the CSV upload / Bulk Mark
  // Verified tools -- one insert per chunk instead of one round trip per
  // school. `rows` is whatever's on hand at the call site (may not include
  // website/coach name if this particular tool didn't fetch or touch that
  // field) -- those columns are just informational either way, so a null
  // there doesn't affect what actually matters: the row existing at all,
  // so this school drops to the back of tonight's queue.
  async function logManualVerificationBatch(rows) {
    if (!rows.length) return;
    try {
      await supabase.from("school_recheck_log").insert(
        rows.map((r) => ({
          school_id: r.id,
          checked_by: user.id,
          website_checked: r.website || null,
          coach_name_checked: [r.hc_first_name, r.hc_last_name].filter(Boolean).join(" ") || null,
          result: "confirmed",
          detail: `[Manual verification] Marked verified via ${r.via || "a bulk tool"} — not an automated website check.`,
        }))
      );
    } catch (err) {
      console.error("Could not log manual verification batch", err);
    }
  }

  // Marks a school verified with no field changes -- for a record found
  // via search or a scan that you've actually checked (in person, on the
  // phone, on the school's website) and it's already correct. Same effect
  // as "Confirm accurate" in the flagged queue below, just reachable from
  // places that don't have a flag to confirm against. Doesn't touch
  // confidence_score directly -- the database recalculates that on its own
  // the moment verification_status/last_verified_at change (see the
  // trigger note in markVerified below), so the on-screen % badge may
  // lag a beat until the next search or scan picks up the fresh value.
  async function markVerified(school) {
    setMarkingVerifiedId(school.id);
    setMarkVerifiedError("");
    try {
      const update = { verification_status: "verified", last_verified_at: new Date().toISOString() };
      const { error } = await supabase.from("schools").update(update).eq("id", school.id);
      if (error) throw error;
      const merged = { ...school, ...update };
      await logManualVerification(merged);
      await resolvePendingFlags(school.id);
      markUpcomingVerified([school.id], update);

      setResult((prev) => {
        if (!prev) return prev;
        const nextFlagged = prev.flagged.map((r) => (r.school.id === school.id ? { ...r, school: merged } : r));
        const reclass = classifySchool(merged);
        const finalFlagged = reclass.actionable
          ? nextFlagged.map((r) => (r.school.id === school.id ? { ...r, ...reclass, school: merged } : r))
          : nextFlagged.filter((r) => r.school.id !== school.id);
        return { ...prev, flagged: finalFlagged, totalFlagged: finalFlagged.length };
      });
      setSearchResults((prev) => prev.map((s) => (s.id === school.id ? { ...s, ...update } : s)));
      // Freshly verified -- no longer stale, so it drops out of the Needs
      // Re-check queue without waiting on a reload.
      setNeedsRecheck((prev) => prev.filter((s) => s.id !== school.id));
    } catch (err) {
      setMarkVerifiedError(err.message || "Could not mark this school verified.");
    } finally {
      setMarkingVerifiedId(null);
    }
  }

  // Lets a reviewer bookmark a school to come back to -- for anything
  // short of an actual data problem worth a Quick Fix right now: an AI
  // suggestion that felt uncertain, a social link that might belong to
  // the wrong person, a school worth a second pair of eyes. Distinct from
  // the automated "Flagged as Possibly Outdated" queue (Coach-Change
  // Radar / coach-submitted corrections) -- this is purely a human's own
  // "come back to this" marker, with an optional note so whoever picks it
  // up later knows what to check. Direct write to schools, same as
  // markVerified above (verifier/sysadmin have RLS write access).
  function startMarkForReview(school) {
    setReviewDraftId(school.id);
    setReviewDraftNote("");
    setMarkReviewError("");
  }
  function cancelMarkForReview() {
    setReviewDraftId(null);
    setReviewDraftNote("");
  }
  async function saveMarkForReview(school) {
    setMarkingReviewId(school.id);
    setMarkReviewError("");
    try {
      const update = {
        needs_review: true,
        needs_review_note: reviewDraftNote.trim() || null,
        needs_review_marked_at: new Date().toISOString(),
        needs_review_marked_by: user.id,
      };
      const { error } = await supabase.from("schools").update(update).eq("id", school.id);
      if (error) throw error;
      setSearchResults((prev) => prev.map((s) => (s.id === school.id ? { ...s, ...update } : s)));
      setNeedsRecheck((prev) => prev.map((s) => (s.id === school.id ? { ...s, ...update } : s)));
      setResult((prev) => {
        if (!prev) return prev;
        return { ...prev, flagged: prev.flagged.map((r) => (r.school?.id === school.id ? { ...r, school: { ...r.school, ...update } } : r)) };
      });
      setReviewDraftId(null);
      setReviewDraftNote("");
      loadReviewMarked();
    } catch (err) {
      setMarkReviewError(err.message || "Could not mark this school for review.");
    } finally {
      setMarkingReviewId(null);
    }
  }
  async function unmarkForReview(school) {
    setMarkingReviewId(school.id);
    setMarkReviewError("");
    try {
      const update = { needs_review: false, needs_review_note: null, needs_review_marked_at: null, needs_review_marked_by: null };
      const { error } = await supabase.from("schools").update(update).eq("id", school.id);
      if (error) throw error;
      setSearchResults((prev) => prev.map((s) => (s.id === school.id ? { ...s, ...update } : s)));
      setNeedsRecheck((prev) => prev.map((s) => (s.id === school.id ? { ...s, ...update } : s)));
      setResult((prev) => {
        if (!prev) return prev;
        return { ...prev, flagged: prev.flagged.map((r) => (r.school?.id === school.id ? { ...r, school: { ...r.school, ...update } } : r)) };
      });
      setReviewMarked((prev) => prev.filter((s) => s.id !== school.id));
    } catch (err) {
      setMarkReviewError(err.message || "Could not unmark this school.");
    } finally {
      setMarkingReviewId(null);
    }
  }

  // Saves the quick-fix directly to schools (verifier/sysadmin have direct
  // write access via RLS -- this doesn't go through the coach-suggestion
  // review queue, since the reviewer IS the one making the fix here) and
  // marks the record verified, same bookkeeping as the bulk-update tool:
  // a school_change_log row per changed field. Also clears any pending
  // "possibly outdated" flags on this school (school_flags, via
  // resolvePendingFlags below) AND the separate needs_review bookmark
  // (NEEDS_REVIEW_CLEAR_FIELDS, lib/needsReview.js) -- both are "a human
  // just fixed it" signals, and a reviewer saving a Quick Fix here counts
  // as exactly that for either one.
  async function saveEdit(school) {
    setSaving(school.id);
    setSaveError("");
    try {
      // Facebook and Instagram have their own boxes; a link in the wrong one is refused so it never sits in the wrong column.
      if (/instagram\.com|instagr\.am/i.test(editValues.hc_facebook || "")) throw new Error("The Facebook box has an Instagram link. Put it in the Instagram box.");
      if (/facebook\.com|fb\.com/i.test(editValues.hc_instagram || "")) throw new Error("The Instagram box has a Facebook link. Put it in the Facebook box.");
      const before = school;
      const isCoachChange = coachChangeFrom?.id === before.id;
      const changes = [];
      const update = { verification_status: "verified", last_verified_at: new Date().toISOString(), ...NEEDS_REVIEW_CLEAR_FIELDS };
      EDIT_FIELDS.forEach(([field]) => {
        // Defensive default: a browser can still be holding an older cached
        // editValues object (see the Find & Edit a School persistence
        // effect below) saved before this field existed on EDIT_FIELDS --
        // that cached object simply won't have this key, so editValues[field]
        // comes back undefined rather than "". Falling back to "" here means
        // a stale cache just treats a newly-added field as blank instead of
        // crashing the save on .trim() of undefined.
        const newVal = (editValues[field] || "").trim() || null;
        const oldVal = before[field] || null;
        if (newVal !== oldVal) {
          update[field] = newVal;
          changes.push({
            school_id: before.id,
            field_name: field,
            old_value: oldVal,
            new_value: newVal,
            source: isCoachChange ? "Head coach change (manual)" : "Data quality review (quick fix)",
            changed_by: user.id,
          });
        }
      });
      // confidence_score isn't set here -- the schools table recomputes it
      // itself on every write, from whatever the row looks like after this
      // update lands (see the trigger note in markVerified below).
      const { error: updateError } = await supabase.from("schools").update(update).eq("id", before.id);
      if (updateError) throw updateError;
      if (changes.length) {
        const { error: logError } = await supabase.from("school_change_log").insert(changes);
        if (logError) throw logError;
      }
      const merged = { ...before, ...update };
      await logManualVerification(merged);
      await resolvePendingFlags(before.id);
      markUpcomingVerified([before.id], update);

      // Reflect the fix locally without a full re-scan: drop the row from
      // the queue if it's no longer actionable, otherwise re-classify it.
      setResult((prev) => {
        if (!prev) return prev;
        const nextFlagged = prev.flagged.map((r) => (r.school.id === before.id ? { ...r, school: merged } : r));
        const reclass = classifySchool(merged);
        const finalFlagged = reclass.actionable
          ? nextFlagged.map((r) => (r.school.id === before.id ? { ...r, ...reclass, school: merged } : r))
          : nextFlagged.filter((r) => r.school.id !== before.id);
        return { ...prev, flagged: finalFlagged, totalFlagged: finalFlagged.length };
      });
      // Also reflect the fix in the "Find & Edit a School" search results,
      // if this school is showing there -- a no-op otherwise.
      setSearchResults((prev) => prev.map((s) => (s.id === before.id ? { ...s, ...update } : s)));
      // Freshly verified -- no longer stale, so it drops out of the Needs
      // Re-check queue without waiting on a reload.
      setNeedsRecheck((prev) => prev.filter((s) => s.id !== before.id));
      if (changes.some((c) => COACH_CHANGE_TRACKED_FIELDS.includes(c.field_name))) {
        loadCoachChanges();
      }
      // Used to close the editor here automatically. Larry asked for the
      // panel to stay open through a save instead of snapping shut --
      // clearing coachChangeFrom (so the "recording a new coach" notice
      // doesn't linger after the save it was for) and setting justSavedId
      // drives the "✓ Saved" banner below; editingId is left alone, so the
      // panel itself, and whichever row it's on, doesn't move or vanish.
      // The reviewer closes it explicitly (the same Cancel button, now
      // labeled "Close") whenever they're actually done with this row.
      setCoachChangeFrom(null);
      setJustSavedId(before.id);
    } catch (err) {
      setSaveError(err.message || "Could not save this fix.");
    } finally {
      setSaving(null);
    }
  }

  async function confirmAccurate(flag) {
    setFlagActionError("");
    setFlagActionId(flag.id);
    try {
      const { error } = await supabase
        .from("school_flags")
        .update({ status: "resolved", resolved_by: user.id, resolved_at: new Date().toISOString() })
        .eq("id", flag.id);
      if (error) throw error;
      const schoolUpdate = { verification_status: "verified", last_verified_at: new Date().toISOString() };
      const { error: schoolError } = await supabase.from("schools").update(schoolUpdate).eq("id", flag.school_id);
      if (schoolError) throw schoolError;
      await logManualVerification({ ...flag.schools, id: flag.school_id, ...schoolUpdate });
      markUpcomingVerified([flag.school_id], schoolUpdate);
      setFlaggedQueue((prev) => prev.filter((f) => f.id !== flag.id));
      setNeedsRecheck((prev) => prev.filter((s) => s.id !== flag.school_id));
    } catch (err) {
      setFlagActionError(err.message || "Could not dismiss this flag.");
    } finally {
      setFlagActionId(null);
    }
  }

  if (!canReview) {
    return (
      <div className="view">
        <div className="notice danger">Data quality review is limited to Verification Staff and System Admins.</div>
      </div>
    );
  }

  const filteredRows = result ? result.flagged.filter((r) => filter === "all" || r.issues.some((iss) => iss.code === filter)) : [];
  // classifySchools already sorts `filteredRows` by issue severity, then
  // name -- that's the "default" sort below. Confidence sorting is applied
  // on top, client-side, without touching that underlying order.
  const sortedRows =
    sortBy === "confidence_asc"
      ? [...filteredRows].sort((a, b) => (a.school.confidence_score ?? 0) - (b.school.confidence_score ?? 0))
      : sortBy === "confidence_desc"
      ? [...filteredRows].sort((a, b) => (b.school.confidence_score ?? 0) - (a.school.confidence_score ?? 0))
      : filteredRows;
  const visibleRows = sortedRows.slice(0, DISPLAY_CAP);
  const visibleTotal = filteredRows.length;
  const automatedPendingCount = flaggedQueue.filter((f) => isAutomatedFlag(f.reason)).length;
  const confirmedTotal =
    (radarStats?.counts.confirmed || 0) + (radarStats?.counts.confirmed_weak || 0) + (radarStats?.counts.confirmed_maxpreps || 0);
  const radarFilterBaseRows = radarFilter === "all" ? radarRows : radarRows.filter((r) => r.result === radarFilter);
  const radarFilteredRows = radarHideReviewed ? radarFilterBaseRows.filter((r) => !isRadarRowDone(r)) : radarFilterBaseRows;
  const radarReviewedCount = radarRows.filter((r) => isRadarRowDone(r)).length;
  // Remaining (not-yet-done) count per result bucket, recomputed live from
  // radarRows on every render -- this is what each filter chip shows, so
  // "Not found (173)" counts down toward zero as records get handled
  // (either Mark Reviewed or the four-field auto-complete), instead of
  // staying frozen at last night's raw total for the rest of the day.
  const radarRemainingCounts = {};
  radarRows.forEach((r) => {
    if (!isRadarRowDone(r)) radarRemainingCounts[r.result] = (radarRemainingCounts[r.result] || 0) + 1;
  });
  const radarConfirmedPendingCount = radarRemainingCounts.confirmed || 0;
  const cycleDays = coverageStats?.eligible ? Math.ceil(coverageStats.eligible / RECHECK_BATCH_SIZE) : null;

  // Today's List -- a short, finishable daily task list instead of an
  // open-ended scroll through hundreds of rows. Flags come first (someone
  // already reported or the sweep already detected a possible problem, so
  // they're the most urgent), then the oldest overdue re-checks fill any
  // remaining slots up to TODAYS_LIST_SIZE. The rows themselves come from
  // todaysSnapshot (frozen -- see buildTodaysSnapshot) rather than being
  // sliced live off flaggedQueue/needsRecheck every render; "done" status
  // per row is still worked out live, just without moving or removing the
  // row itself, so completing one doesn't jump the rest of the list.
  const todaysFlags = todaysSnapshot?.flags || [];
  const todaysRecheck = todaysSnapshot?.recheck || [];
  const todaysListTotal = todaysFlags.length + todaysRecheck.length;
  const isTodaysFlagResolved = (flag) => !flaggedQueue.some((f) => f.id === flag.id);
  const isTodaysRecheckResolved = (s) => !needsRecheck.some((r) => r.id === s.id);
  const todaysRemaining =
    todaysFlags.filter((f) => !isTodaysFlagResolved(f)).length + todaysRecheck.filter((s) => !isTodaysRecheckResolved(s)).length;

  return (
    <div className="view">
      <Link href="/admin" className="btn btn-sm" style={{ marginBottom: 12, display: "inline-flex" }}>
        ← Back to Admin
      </Link>
      <div className="view-header">
        <div>
          <h1>Data Quality Review</h1>
          <p>Scans every school for outreach-critical problems — missing contact info, malformed emails/phones, orphaned contact info with no coach name.</p>
          {scannedAt && (
            <p style={{ fontSize: 12, color: "#9aa2b1", marginTop: 2 }}>
              Last scanned {fmtRelativeTime(scannedAt)}
              {Date.now() - scannedAt.getTime() > SCAN_CACHE_STALE_MS ? " — records may have changed since; consider a re-scan." : "."}
            </p>
          )}
        </div>
        <button className="btn btn-gold" onClick={runScan} disabled={scanning}>
          {scanning ? "Scanning…" : result ? "Re-scan Database" : "Scan Database"}
        </button>
      </div>

      <div style={{ display: "flex", gap: 8, marginBottom: 16 }}>
        <button className={pageTab === "radar" ? "btn btn-gold btn-sm" : "btn btn-sm"} onClick={() => setPageTab("radar")}>
          Coach-Change Radar &amp; Tools
        </button>
        <button className={pageTab === "progress" ? "btn btn-gold btn-sm" : "btn btn-sm"} onClick={() => setPageTab("progress")}>
          Progress
        </button>
      </div>

      {pageTab === "progress" && (
        <div>
          <div className="card" style={{ marginBottom: 14, display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 10 }}>
            <div>
              <h3 style={{ marginBottom: 2 }}>Database Coverage</h3>
              <p style={{ fontSize: 12.5, color: "#697386", margin: 0 }}>
                {progressLoadedAt ? `Live as of ${fmtRelativeTime(progressLoadedAt)}` : loadingProgress ? "Loading…" : "Not loaded yet."}
              </p>
            </div>
            <button className="btn btn-sm" onClick={loadProgress} disabled={loadingProgress}>
              {loadingProgress ? "Refreshing…" : "Refresh"}
            </button>
          </div>

          {progressError && <div className="notice danger" style={{ marginBottom: 14 }}>{progressError}</div>}

          <div className="grid grid-4" style={{ marginBottom: 14 }}>
            <div className="card stat-card" style={{ cursor: "pointer" }} onClick={() => viewCoverage("all")}>
              <div className="num">{progressStats ? progressStats.total.toLocaleString() : "—"}</div>
              <div className="label">Total Schools</div>
              {progressStats && <div className="sub">View all →</div>}
            </div>
            <div className="card stat-card" style={{ cursor: "pointer" }} onClick={() => viewCoverage("missing_coach_info")}>
              <div className="num">{progressStats ? `${progressStats.coachInfoPct}%` : "—"}</div>
              <div className="label">Coach Info</div>
              {progressStats && <div className="sub">{progressStats.coachInfoGap.toLocaleString()} remaining →</div>}
            </div>
            <div className="card stat-card" style={{ cursor: "pointer" }} onClick={() => viewCoverage("missing_athletics")}>
              <div className="num">{progressStats ? `${progressStats.athleticsPct}%` : "—"}</div>
              <div className="label">Athletics URL</div>
              {progressStats && <div className="sub">{progressStats.athleticsGap.toLocaleString()} remaining →</div>}
            </div>
            <div className="card stat-card" style={{ cursor: "pointer" }} onClick={() => viewCoverage("missing_maxpreps")}>
              <div className="num">{progressStats ? `${progressStats.maxprepsPct}%` : "—"}</div>
              <div className="label">MaxPreps URL</div>
              {progressStats && <div className="sub">{progressStats.maxprepsGap.toLocaleString()} remaining →</div>}
            </div>
          </div>

          <div className="grid grid-2" style={{ marginBottom: 14 }}>
            <div className="card stat-card" style={{ cursor: "pointer" }} onClick={() => viewCoverage("missing_social")}>
              <div className="num">{progressStats ? `${progressStats.socialPct}%` : "—"}</div>
              <div className="label">Social Handle</div>
              {progressStats && <div className="sub">{progressStats.socialGap.toLocaleString()} remaining →</div>}
            </div>
            <div className="card stat-card" style={{ cursor: "pointer" }} onClick={() => viewCoverage("complete")}>
              <div className="num">{progressStats ? `${progressStats.fullyCompletePct}%` : "—"}</div>
              <div className="label">Fully Complete</div>
              {progressStats && <div className="sub">{progressStats.fullyComplete.toLocaleString()} schools →</div>}
            </div>
          </div>

          <div className="card" style={{ marginBottom: 14 }} ref={coverageBrowseRef}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 10, marginBottom: 10 }}>
              <div>
                <h3 style={{ marginBottom: 2 }}>Browse Schools by Coverage</h3>
                <p style={{ fontSize: 12.5, color: "#697386", margin: 0 }}>
                  Click a stat above, or pick a filter here, to see exactly which schools are fully complete or still missing something — and export the list.
                </p>
              </div>
              <button className="btn btn-sm" onClick={exportCoverageList} disabled={coverageExporting || filteredCoverageSchools.length === 0}>
                {coverageExporting ? "Exporting…" : `Export CSV (${filteredCoverageSchools.length.toLocaleString()})`}
              </button>
            </div>
            {coverageExportError && <div className="notice danger" style={{ marginBottom: 10 }}>{coverageExportError}</div>}
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 10 }}>
              <select value={coverageFilter} onChange={(e) => setCoverageFilter(e.target.value)}>
                <option value="all">All schools</option>
                <option value="complete">Fully complete (all 4)</option>
                <option value="missing_coach_info">Missing coach info</option>
                <option value="missing_athletics">Missing athletics URL</option>
                <option value="missing_maxpreps">Missing MaxPreps URL</option>
                <option value="missing_social">Missing social handle</option>
              </select>
              <select value={coverageStateFilter} onChange={(e) => setCoverageStateFilter(e.target.value)}>
                <option value="">All states</option>
                {coverageStates.map((st) => (
                  <option key={st} value={st}>
                    {st}
                  </option>
                ))}
              </select>
              <input
                placeholder="Search by school or city…"
                value={coverageSearch}
                onChange={(e) => setCoverageSearch(e.target.value)}
                style={{ flex: 1, minWidth: 180 }}
              />
            </div>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>School</th>
                    <th>City</th>
                    <th>State</th>
                    <th>Coach Info</th>
                    <th>Athletics</th>
                    <th>MaxPreps</th>
                    <th>Social</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {loadingProgress && progressSchools.length === 0 ? (
                    <tr>
                      <td colSpan={8} className="empty-state">
                        Loading…
                      </td>
                    </tr>
                  ) : filteredCoverageSchools.length === 0 ? (
                    <tr>
                      <td colSpan={8} className="empty-state">
                        No schools match this filter.
                      </td>
                    </tr>
                  ) : (
                    filteredCoverageSchools.slice(0, DISPLAY_CAP).map((s) => (
                      <tr key={s.id}>
                        <td>{s.name}</td>
                        <td>{s.city}</td>
                        <td>{s.state}</td>
                        <td>{s.hasCoachInfo ? "✓" : "—"}</td>
                        <td>{s.hasAthletics ? (s.athleticsNotAvailable ? "N/A" : "✓") : "—"}</td>
                        <td>{s.hasMaxpreps ? (s.maxprepsNotAvailable ? "N/A" : "✓") : "—"}</td>
                        <td>{s.hasSocial ? (s.socialNotAvailable ? "N/A" : "✓") : "—"}</td>
                        <td>
                          <Link href={`/schools/${s.id}`} className="btn btn-sm">
                            Open
                          </Link>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
            {filteredCoverageSchools.length > DISPLAY_CAP && (
              <p style={{ fontSize: 12, color: "#697386", marginTop: 8 }}>
                Showing the first {DISPLAY_CAP} of {filteredCoverageSchools.length.toLocaleString()} matching schools — narrow with search/state, or use Export CSV to get the full list.
              </p>
            )}
          </div>

          <div className="card" style={{ marginBottom: 14 }}>
            <h3>Today&apos;s Activity {progressToday ? `(${progressToday.total})` : ""}</h3>
            {loadingProgress && !progressToday ? (
              <div className="empty-state">Loading…</div>
            ) : !progressToday || progressToday.total === 0 ? (
              <div className="empty-state">No changes logged yet today.</div>
            ) : (
              <>
                <div className="grid grid-4" style={{ marginBottom: 12 }}>
                  <div className="stat-card">
                    <div className="num" style={{ fontSize: 20 }}>{progressToday.byDim.coach_info || 0}</div>
                    <div className="label">Coach Info</div>
                  </div>
                  <div className="stat-card">
                    <div className="num" style={{ fontSize: 20 }}>{progressToday.byDim.athletics_url || 0}</div>
                    <div className="label">Athletics</div>
                  </div>
                  <div className="stat-card">
                    <div className="num" style={{ fontSize: 20 }}>{progressToday.byDim.maxpreps_url || 0}</div>
                    <div className="label">MaxPreps</div>
                  </div>
                  <div className="stat-card">
                    <div className="num" style={{ fontSize: 20 }}>{progressToday.byDim.social || 0}</div>
                    <div className="label">Social</div>
                  </div>
                </div>
                {progressToday.bySource.map(([src, n]) => (
                  <div key={src} className="log-item" style={{ display: "flex", justifyContent: "space-between" }}>
                    <span>{src}</span>
                    <strong>{n}</strong>
                  </div>
                ))}
              </>
            )}
          </div>

          <div className="card" style={{ marginBottom: 14 }}>
            <h3>Pace &amp; Projected Time to Clear</h3>
            <p style={{ fontSize: 12.5, color: "#697386", marginTop: -4, marginBottom: 10 }}>
              Based on the last 7 days of applied changes across every tool.
            </p>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr><th>Dimension</th><th>Remaining</th><th>Last 7 Days</th><th>Projected</th></tr>
                </thead>
                <tbody>
                  {progressPace.length === 0 ? (
                    <tr><td colSpan={4} className="empty-state">{loadingProgress ? "Loading…" : "No data yet."}</td></tr>
                  ) : (
                    progressPace.map((row) => (
                      <tr key={row.key}>
                        <td>{row.label}</td>
                        <td>{row.gap.toLocaleString()}</td>
                        <td>{row.weekCount.toLocaleString()}</td>
                        <td>{row.projection}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>

          <div className="card" style={{ marginBottom: 14 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 10 }}>
              <div>
                <h3 style={{ marginBottom: 2 }}>Coach-Change News Check</h3>
                <p style={{ fontSize: 12.5, color: "#697386", margin: 0 }}>
                  Runs the same 300-school Google News scan the nightly sweep does, right now, instead of waiting for the 11:00 AM UTC schedule. Safe to click again right after — each run picks up the next-stalest schools, never the same ones twice in a row.
                </p>
              </div>
              <button className="btn btn-gold btn-sm" onClick={runNewsCheckNow} disabled={runningNewsCheck}>
                {runningNewsCheck ? "Running… (up to ~50 sec)" : "Run Now"}
              </button>
            </div>
            {newsCheckError && <div className="notice danger" style={{ marginTop: 10 }}>{newsCheckError}</div>}
            {newsCheckResult && !newsCheckError && (
              <div className="notice info" style={{ marginTop: 10 }}>
                {newsCheckResult.skipped
                  ? newsCheckResult.reason
                  : `Checked ${newsCheckResult.processed} schools — ${newsCheckResult.summary?.change_detected || 0} possible coaching change${(newsCheckResult.summary?.change_detected || 0) === 1 ? "" : "s"} found, ${newsCheckResult.flags_opened} flag${newsCheckResult.flags_opened === 1 ? "" : "s"} opened.`}
              </div>
            )}
          </div>

          <div className="card">
            <h3>Recent Batch Runs</h3>
            {progressBatchRuns.length === 0 ? (
              <div className="empty-state">{loadingProgress ? "Loading…" : "No AI batch runs yet."}</div>
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr><th>Tool</th><th>Status</th><th>Size</th><th>Started</th></tr>
                  </thead>
                  <tbody>
                    {progressBatchRuns.map((run) => (
                      <tr key={`${run.kind}-${run.id}`}>
                        <td>{run.kind}</td>
                        <td>
                          <span
                            className="badge"
                            style={
                              run.status === "collected"
                                ? { background: "#e6f0ea", color: "#1e7145" }
                                : { background: "#fff2df", color: "#b8860b" }
                            }
                          >
                            {run.status}
                          </span>
                        </td>
                        <td>{run.fetched_count}/{run.requested_count}</td>
                        <td>{fmtRelativeTime(new Date(run.created_at))}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {pageTab === "radar" && (
      <>
      <div className="card" style={{ marginBottom: 14 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: 8 }}>
          <h3 style={{ marginBottom: 4 }}>
            Today&apos;s List ({todaysRemaining} to go{todaysListTotal ? ` of ${todaysListTotal}` : ""})
          </h3>
          <button className="btn btn-sm" onClick={buildTodaysSnapshot} disabled={loadingFlags || loadingNeedsRecheck}>
            Refresh List
          </button>
        </div>
        <p style={{ fontSize: 12.5, color: "#697386", marginTop: -2, marginBottom: 10 }}>
          A short, finishable list instead of a long scroll — flagged/possibly-outdated schools first (up to {TODAYS_LIST_FLAG_CAP}), then whatever&apos;s most overdue for a re-check fills the rest, up to {TODAYS_LIST_SIZE} total. This list holds still while you work it — a row you fix or confirm gets a ✓ instead of disappearing out from under you. Click &quot;Refresh List&quot; whenever you want a clean batch (e.g. once everything below is done).
        </p>
        {flagActionError && <div className="notice danger" style={{ marginBottom: 10 }}>{flagActionError}</div>}
        {markVerifiedError && <div className="notice danger" style={{ marginBottom: 10 }}>{markVerifiedError}</div>}
        {!todaysSnapshot && (loadingFlags || loadingNeedsRecheck) ? (
          <div className="empty-state">Loading…</div>
        ) : todaysListTotal === 0 ? (
          <div className="empty-state">Nothing urgent right now — no flags pending, and nothing overdue for a re-check.</div>
        ) : (
          <>
            {todaysRemaining === 0 && (
              <div className="notice" style={{ marginBottom: 10, background: "#e6f4ea", color: "#1a7f37", borderColor: "#b7dfc4" }}>
                ✓ All {todaysListTotal} handled — nice work. Click &quot;Refresh List&quot; above to pull a new batch.
              </div>
            )}
            {todaysFlags.map((flag) => {
              const s = flag.schools;
              const isAutomated = isAutomatedFlag(flag.reason);
              const isEditing = editingId === s?.id;
              const isResolved = isTodaysFlagResolved(flag);
              return (
                <div className="log-item" key={`flag-${flag.id}`} style={{ paddingBottom: 10, opacity: isResolved && !isEditing ? 0.6 : 1 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: 8 }}>
                    <div>
                      <strong>{s?.name || `School #${flag.school_id}`}</strong> — {s?.city}, {s?.state}
                      <span
                        className={isAutomated ? "badge badge-unverified" : "badge"}
                        style={isAutomated ? { marginLeft: 8 } : { marginLeft: 8, background: "#e8ebf0", color: "#42506b" }}
                      >
                        {isAutomated ? "Automated flag" : "Coach-reported flag"}
                      </span>
                      {isResolved && (
                        <span className="badge" style={{ marginLeft: 8, color: "#1a7f37", background: "#e6f4ea" }}>
                          ✓ Handled
                        </span>
                      )}
                      {s?.needs_review && (
                        <span className="badge" style={{ marginLeft: 8, color: "#8a6100", background: "#fff4dc" }} title={s.needs_review_note || "Marked for review"}>
                          🔖 Marked for review
                        </span>
                      )}
                      <div style={{ fontSize: 12, color: "#697386", marginTop: 2 }}>
                        {flag.reason ? `"${flag.reason}"` : "No reason given."}
                      </div>
                      {s && (
                        <div style={{ fontSize: 12, color: "#697386", marginTop: 2 }}>
                          On file: {[s.hc_first_name, s.hc_last_name].filter(Boolean).join(" ") || "no name"}
                          {s.hc_email ? ` · ${s.hc_email}` : ""}
                          {s.hc_cell ? ` · ${fmtPhone(s.hc_cell)}` : ""}
                        </div>
                      )}
                    </div>
                    <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "flex-end", gap: 6, maxWidth: 320 }}>
                      <Link href={`/schools/${flag.school_id}`} className="btn btn-sm" target="_blank" rel="noopener noreferrer">Open Profile</Link>
                      {!isEditing && !isResolved && s && (
                        <>
                          <button className="btn btn-sm btn-primary" onClick={() => startEditFromFlag(s, flag)}>
                            {isAutomated ? "Quick Fix (AI lookup)" : "Quick Fix"}
                          </button>
                          <button className="btn btn-sm" onClick={() => startCoachChange(s)}>Mark Coach Change</button>
                          {s.needs_review ? (
                            <button className="btn btn-sm" disabled={markingReviewId === s.id} onClick={() => unmarkForReview(s)}>
                              {markingReviewId === s.id ? "Updating…" : "Unmark Review"}
                            </button>
                          ) : (
                            <button className="btn btn-sm" disabled={markingReviewId === s.id} onClick={() => startMarkForReview(s)}>
                              Mark for Review
                            </button>
                          )}
                        </>
                      )}
                      {!isResolved && (
                        <button className="btn btn-sm" disabled={flagActionId === flag.id} onClick={() => confirmAccurate(flag)}>
                          {flagActionId === flag.id ? "Saving…" : "Confirm accurate"}
                        </button>
                      )}
                    </div>
                  </div>

                  {isEditing && s && coachChangeFrom?.id === s.id && (
                    <div className="notice" style={{ marginTop: 8, fontSize: 12.5 }}>
                      Recording a new head coach at <strong>{s.name}</strong>. Outgoing: {[coachChangeFrom.hc_first_name, coachChangeFrom.hc_last_name].filter(Boolean).join(" ") || "no name on file"}
                      {coachChangeFrom.hc_email ? ` · ${coachChangeFrom.hc_email}` : ""}
                      {coachChangeFrom.hc_cell ? ` · ${fmtPhone(coachChangeFrom.hc_cell)}` : ""}. Fields left blank below will be cleared, not carried over.
                    </div>
                  )}
                  {s && reviewDraftId === s.id && (
                    <div className="notice" style={{ marginTop: 8, fontSize: 12.5 }}>
                      <div style={{ marginBottom: 6 }}>What should the next person check on <strong>{s.name}</strong>? (optional)</div>
                      <input
                        value={reviewDraftNote}
                        onChange={(e) => setReviewDraftNote(e.target.value)}
                        placeholder="e.g. double-check this Twitter handle"
                        style={{ width: "100%", marginBottom: 8 }}
                      />
                      {markReviewError && <div style={{ color: "#b3261e", marginBottom: 8 }}>{markReviewError}</div>}
                      <div style={{ display: "flex", gap: 8 }}>
                        <button className="btn btn-sm btn-gold" disabled={markingReviewId === s.id} onClick={() => saveMarkForReview(s)}>
                          {markingReviewId === s.id ? "Saving…" : "Save"}
                        </button>
                        <button type="button" className="btn btn-sm" onClick={cancelMarkForReview} disabled={markingReviewId === s.id}>
                          Cancel
                        </button>
                      </div>
                    </div>
                  )}

                  {isEditing && s && (
                    <div style={{ background: "#f7f8fa", border: "1px solid #dde1e7", borderRadius: 8, padding: 10, marginTop: 8 }}>
                      <div className="grid grid-2" style={{ marginBottom: 8 }}>
                        {EDIT_FIELDS.map(([field, label]) => (
                          <div className="form-field" key={field} style={{ marginBottom: 0 }}>
                            <label>{label}</label>
                            <input value={editValues[field] || ""} onChange={(e) => setEditValues((prev) => ({ ...prev, [field]: e.target.value }))} />
                          </div>
                        ))}
                      </div>
                      <div style={{ marginBottom: 8 }}>
                        <button type="button" className="btn btn-sm" disabled={discovering} onClick={() => discoverMaxPreps(s)}>
                          {discovering ? "Searching…" : "Find MaxPreps page"}
                        </button>
                        {discoverError && <div style={{ fontSize: 12, color: "#b3261e", marginTop: 6 }}>{discoverError}</div>}
                        {suggestions.length > 0 && (
                          <div style={{ marginTop: 6, display: "flex", flexDirection: "column", gap: 4 }}>
                            {suggestions.map((sugg) => (
                              <button
                                type="button"
                                key={sugg.link}
                                className="btn btn-sm"
                                style={{ textAlign: "left", justifyContent: "flex-start", whiteSpace: "normal" }}
                                onClick={() => pickSuggestion(sugg.link)}
                              >
                                {sugg.title} — <span style={{ color: "#697386" }}>{sugg.link}</span>
                              </button>
                            ))}
                          </div>
                        )}
                        <button type="button" className="btn btn-sm" disabled={discoveringAthletics} onClick={() => discoverAthletics(s)} style={{ marginLeft: 6 }}>
                          {discoveringAthletics ? "Searching…" : "Find Athletics page"}
                        </button>
                        {discoverAthleticsError && <div style={{ fontSize: 12, color: "#b3261e", marginTop: 6 }}>{discoverAthleticsError}</div>}
                        {athleticsSuggestions.length > 0 && (
                          <div style={{ marginTop: 6, display: "flex", flexDirection: "column", gap: 4 }}>
                            {athleticsSuggestions.map((sugg) => (
                              <button
                                type="button"
                                key={sugg.link}
                                className="btn btn-sm"
                                style={{ textAlign: "left", justifyContent: "flex-start", whiteSpace: "normal" }}
                                onClick={() => pickAthleticsSuggestion(sugg.link)}
                              >
                                {sugg.title} — <span style={{ color: "#697386" }}>{sugg.link}</span>
                              </button>
                            ))}
                          </div>
                        )}
                        <button type="button" className="btn btn-sm" disabled={aiSuggesting} onClick={() => suggestCoachInfo(s)} style={{ marginLeft: 6 }}>
                          {aiSuggesting ? "Looking…" : "Suggest Coach Info (AI)"}
                        </button>
                        {aiSuggestError && <div style={{ fontSize: 12, color: "#b3261e", marginTop: 6 }}>{aiSuggestError}</div>}
                        {aiSuggestInfo && (
                          <div style={{ fontSize: 12, color: "#697386", marginTop: 6 }}>
                            AI suggestion ({aiSuggestInfo.confidence} confidence, from the {aiSuggestInfo.source}) filled into the fields below — review before saving.
                            {aiSuggestInfo.notes ? ` ${aiSuggestInfo.notes}` : ""}
                          </div>
                        )}
                        <button type="button" className="btn btn-sm" disabled={discoveringSocial} onClick={() => discoverSocial(s)} style={{ marginLeft: 6 }}>
                          {discoveringSocial ? "Searching…" : "Find Social Media"}
                        </button>
                        {discoverSocialError && <div style={{ fontSize: 12, color: "#b3261e", marginTop: 6 }}>{discoverSocialError}</div>}
                        {(socialSuggestions.twitter.length > 0 || socialSuggestions.facebook.length > 0 || socialSuggestions.instagram.length > 0) && (
                          <div style={{ marginTop: 6, display: "flex", flexDirection: "column", gap: 10 }}>
                            {socialSuggestions.twitter.length > 0 && (
                              <div>
                                <div style={{ fontSize: 11, fontWeight: 600, color: "#697386", marginBottom: 4 }}>TWITTER / X RESULTS</div>
                                <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                                  {socialSuggestions.twitter.map((sugg) => (
                                    <button type="button" key={sugg.link} className="btn btn-sm" style={{ textAlign: "left", justifyContent: "flex-start", whiteSpace: "normal" }} onClick={() => pickSocialSuggestion("hc_twitter", sugg.link)}>
                                      {sugg.title} — <span style={{ color: "#697386" }}>{sugg.link}</span>
                                    </button>
                                  ))}
                                </div>
                              </div>
                            )}
                            {socialSuggestions.facebook.length > 0 && (
                              <div>
                                <div style={{ fontSize: 11, fontWeight: 600, color: "#697386", marginBottom: 4 }}>FACEBOOK RESULTS</div>
                                <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                                  {socialSuggestions.facebook.map((sugg) => (
                                    <button type="button" key={sugg.link} className="btn btn-sm" style={{ textAlign: "left", justifyContent: "flex-start", whiteSpace: "normal" }} onClick={() => pickSocialSuggestion("hc_facebook", sugg.link)}>
                                      {sugg.title} — <span style={{ color: "#697386" }}>{sugg.link}</span>
                                    </button>
                                  ))}
                                </div>
                              </div>
                            )}
                            {socialSuggestions.instagram.length > 0 && (
                              <div>
                                <div style={{ fontSize: 11, fontWeight: 600, color: "#697386", marginBottom: 4 }}>INSTAGRAM RESULTS</div>
                                <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                                  {socialSuggestions.instagram.map((sugg) => (
                                    <button type="button" key={sugg.link} className="btn btn-sm" style={{ textAlign: "left", justifyContent: "flex-start", whiteSpace: "normal" }} onClick={() => pickSocialSuggestion("hc_instagram", sugg.link)}>
                                      {sugg.title} — <span style={{ color: "#697386" }}>{sugg.link}</span>
                                    </button>
                                  ))}
                                </div>
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                      {justSavedId === s.id && (
                        <div className="notice" style={{ marginBottom: 8, background: "#e6f4ea", color: "#1a7f37", borderColor: "#b7dfc4" }}>
                          ✓ Saved and marked verified. Make another change above, or Close when you&apos;re done.
                        </div>
                      )}
                      {saveError && <div className="notice danger" style={{ marginBottom: 8 }}>{saveError}</div>}
                      <div style={{ display: "flex", gap: 8 }}>
                        <button className="btn btn-sm btn-gold" disabled={saving === s.id} onClick={() => saveEdit(s)}>
                          {saving === s.id ? "Saving…" : coachChangeFrom?.id === s.id ? "Save Coach Change" : justSavedId === s.id ? "Save Again" : "Save & Mark Verified"}
                        </button>
                        <button type="button" className="btn btn-sm" onClick={cancelEdit} disabled={saving === s.id}>
                          {justSavedId === s.id ? "Close" : "Cancel"}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
            {todaysRecheck.map((s) => {
              const days = daysSince(s.last_verified_at);
              const isEditing = editingId === s.id;
              const isResolved = isTodaysRecheckResolved(s);
              return (
                <div className="log-item" key={`recheck-${s.id}`} style={{ paddingBottom: 10, opacity: isResolved && !isEditing ? 0.6 : 1 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: 8 }}>
                    <div>
                      <strong>{s.name}</strong> — {s.city}, {s.state}
                      <span className="badge badge-unverified" style={{ marginLeft: 8 }}>{days}d since verified</span>
                      {isResolved && (
                        <span className="badge" style={{ marginLeft: 8, color: "#1a7f37", background: "#e6f4ea" }}>
                          ✓ Handled
                        </span>
                      )}
                      {s.needs_review && (
                        <span className="badge" style={{ marginLeft: 8, color: "#8a6100", background: "#fff4dc" }} title={s.needs_review_note || "Marked for review"}>
                          🔖 Marked for review
                        </span>
                      )}
                      <div style={{ fontSize: 12, color: "#697386", marginTop: 2 }}>
                        {[s.hc_first_name, s.hc_last_name].filter(Boolean).join(" ") || "no coach name"}
                        {s.hc_email ? ` · ${s.hc_email}` : ""}
                        {s.hc_cell ? ` · ${fmtPhone(s.hc_cell)}` : ""}
                      </div>
                    </div>
                    <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "flex-end", gap: 6, maxWidth: 320 }}>
                      <Link href={`/schools/${s.id}`} className="btn btn-sm" target="_blank" rel="noopener noreferrer">Open Profile</Link>
                      {!isEditing && !isResolved && (
                        <>
                          <button className="btn btn-sm btn-primary" onClick={() => startEdit(s)}>Quick Fix</button>
                          <button className="btn btn-sm" onClick={() => startCoachChange(s)}>Mark Coach Change</button>
                          {s.needs_review ? (
                            <button className="btn btn-sm" disabled={markingReviewId === s.id} onClick={() => unmarkForReview(s)}>
                              {markingReviewId === s.id ? "Updating…" : "Unmark Review"}
                            </button>
                          ) : (
                            <button className="btn btn-sm" disabled={markingReviewId === s.id} onClick={() => startMarkForReview(s)}>
                              Mark for Review
                            </button>
                          )}
                          <button className="btn btn-sm" disabled={markingVerifiedId === s.id} onClick={() => markVerified(s)}>
                            {markingVerifiedId === s.id ? "Marking…" : "Mark Verified"}
                          </button>
                        </>
                      )}
                    </div>
                  </div>

                  {isEditing && coachChangeFrom?.id === s.id && (
                    <div className="notice" style={{ marginTop: 8, fontSize: 12.5 }}>
                      Recording a new head coach at <strong>{s.name}</strong>. Outgoing: {[coachChangeFrom.hc_first_name, coachChangeFrom.hc_last_name].filter(Boolean).join(" ") || "no name on file"}
                      {coachChangeFrom.hc_email ? ` · ${coachChangeFrom.hc_email}` : ""}
                      {coachChangeFrom.hc_cell ? ` · ${fmtPhone(coachChangeFrom.hc_cell)}` : ""}. Fields left blank below will be cleared, not carried over.
                    </div>
                  )}
                  {reviewDraftId === s.id && (
                    <div className="notice" style={{ marginTop: 8, fontSize: 12.5 }}>
                      <div style={{ marginBottom: 6 }}>What should the next person check on <strong>{s.name}</strong>? (optional)</div>
                      <input
                        value={reviewDraftNote}
                        onChange={(e) => setReviewDraftNote(e.target.value)}
                        placeholder="e.g. double-check this Twitter handle"
                        style={{ width: "100%", marginBottom: 8 }}
                      />
                      {markReviewError && <div style={{ color: "#b3261e", marginBottom: 8 }}>{markReviewError}</div>}
                      <div style={{ display: "flex", gap: 8 }}>
                        <button className="btn btn-sm btn-gold" disabled={markingReviewId === s.id} onClick={() => saveMarkForReview(s)}>
                          {markingReviewId === s.id ? "Saving…" : "Save"}
                        </button>
                        <button type="button" className="btn btn-sm" onClick={cancelMarkForReview} disabled={markingReviewId === s.id}>
                          Cancel
                        </button>
                      </div>
                    </div>
                  )}

                  {isEditing && (
                    <div style={{ background: "#f7f8fa", border: "1px solid #dde1e7", borderRadius: 8, padding: 10, marginTop: 8 }}>
                      <div className="grid grid-2" style={{ marginBottom: 8 }}>
                        {EDIT_FIELDS.map(([field, label]) => (
                          <div className="form-field" key={field} style={{ marginBottom: 0 }}>
                            <label>{label}</label>
                            <input value={editValues[field] || ""} onChange={(e) => setEditValues((prev) => ({ ...prev, [field]: e.target.value }))} />
                          </div>
                        ))}
                      </div>
                      <div style={{ marginBottom: 8 }}>
                        <button type="button" className="btn btn-sm" disabled={discovering} onClick={() => discoverMaxPreps(s)}>
                          {discovering ? "Searching…" : "Find MaxPreps page"}
                        </button>
                        {discoverError && <div style={{ fontSize: 12, color: "#b3261e", marginTop: 6 }}>{discoverError}</div>}
                        {suggestions.length > 0 && (
                          <div style={{ marginTop: 6, display: "flex", flexDirection: "column", gap: 4 }}>
                            {suggestions.map((sugg) => (
                              <button
                                type="button"
                                key={sugg.link}
                                className="btn btn-sm"
                                style={{ textAlign: "left", justifyContent: "flex-start", whiteSpace: "normal" }}
                                onClick={() => pickSuggestion(sugg.link)}
                              >
                                {sugg.title} — <span style={{ color: "#697386" }}>{sugg.link}</span>
                              </button>
                            ))}
                          </div>
                        )}
                        <button type="button" className="btn btn-sm" disabled={discoveringAthletics} onClick={() => discoverAthletics(s)} style={{ marginLeft: 6 }}>
                          {discoveringAthletics ? "Searching…" : "Find Athletics page"}
                        </button>
                        {discoverAthleticsError && <div style={{ fontSize: 12, color: "#b3261e", marginTop: 6 }}>{discoverAthleticsError}</div>}
                        {athleticsSuggestions.length > 0 && (
                          <div style={{ marginTop: 6, display: "flex", flexDirection: "column", gap: 4 }}>
                            {athleticsSuggestions.map((sugg) => (
                              <button
                                type="button"
                                key={sugg.link}
                                className="btn btn-sm"
                                style={{ textAlign: "left", justifyContent: "flex-start", whiteSpace: "normal" }}
                                onClick={() => pickAthleticsSuggestion(sugg.link)}
                              >
                                {sugg.title} — <span style={{ color: "#697386" }}>{sugg.link}</span>
                              </button>
                            ))}
                          </div>
                        )}
                        <button type="button" className="btn btn-sm" disabled={aiSuggesting} onClick={() => suggestCoachInfo(s)} style={{ marginLeft: 6 }}>
                          {aiSuggesting ? "Looking…" : "Suggest Coach Info (AI)"}
                        </button>
                        {aiSuggestError && <div style={{ fontSize: 12, color: "#b3261e", marginTop: 6 }}>{aiSuggestError}</div>}
                        {aiSuggestInfo && (
                          <div style={{ fontSize: 12, color: "#697386", marginTop: 6 }}>
                            AI suggestion ({aiSuggestInfo.confidence} confidence, from the {aiSuggestInfo.source}) filled into the fields below — review before saving.
                            {aiSuggestInfo.notes ? ` ${aiSuggestInfo.notes}` : ""}
                          </div>
                        )}
                        <button type="button" className="btn btn-sm" disabled={discoveringSocial} onClick={() => discoverSocial(s)} style={{ marginLeft: 6 }}>
                          {discoveringSocial ? "Searching…" : "Find Social Media"}
                        </button>
                        {discoverSocialError && <div style={{ fontSize: 12, color: "#b3261e", marginTop: 6 }}>{discoverSocialError}</div>}
                        {(socialSuggestions.twitter.length > 0 || socialSuggestions.facebook.length > 0 || socialSuggestions.instagram.length > 0) && (
                          <div style={{ marginTop: 6, display: "flex", flexDirection: "column", gap: 10 }}>
                            {socialSuggestions.twitter.length > 0 && (
                              <div>
                                <div style={{ fontSize: 11, fontWeight: 600, color: "#697386", marginBottom: 4 }}>TWITTER / X RESULTS</div>
                                <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                                  {socialSuggestions.twitter.map((sugg) => (
                                    <button type="button" key={sugg.link} className="btn btn-sm" style={{ textAlign: "left", justifyContent: "flex-start", whiteSpace: "normal" }} onClick={() => pickSocialSuggestion("hc_twitter", sugg.link)}>
                                      {sugg.title} — <span style={{ color: "#697386" }}>{sugg.link}</span>
                                    </button>
                                  ))}
                                </div>
                              </div>
                            )}
                            {socialSuggestions.facebook.length > 0 && (
                              <div>
                                <div style={{ fontSize: 11, fontWeight: 600, color: "#697386", marginBottom: 4 }}>FACEBOOK RESULTS</div>
                                <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                                  {socialSuggestions.facebook.map((sugg) => (
                                    <button type="button" key={sugg.link} className="btn btn-sm" style={{ textAlign: "left", justifyContent: "flex-start", whiteSpace: "normal" }} onClick={() => pickSocialSuggestion("hc_facebook", sugg.link)}>
                                      {sugg.title} — <span style={{ color: "#697386" }}>{sugg.link}</span>
                                    </button>
                                  ))}
                                </div>
                              </div>
                            )}
                            {socialSuggestions.instagram.length > 0 && (
                              <div>
                                <div style={{ fontSize: 11, fontWeight: 600, color: "#697386", marginBottom: 4 }}>INSTAGRAM RESULTS</div>
                                <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                                  {socialSuggestions.instagram.map((sugg) => (
                                    <button type="button" key={sugg.link} className="btn btn-sm" style={{ textAlign: "left", justifyContent: "flex-start", whiteSpace: "normal" }} onClick={() => pickSocialSuggestion("hc_instagram", sugg.link)}>
                                      {sugg.title} — <span style={{ color: "#697386" }}>{sugg.link}</span>
                                    </button>
                                  ))}
                                </div>
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                      {justSavedId === s.id && (
                        <div className="notice" style={{ marginBottom: 8, background: "#e6f4ea", color: "#1a7f37", borderColor: "#b7dfc4" }}>
                          ✓ Saved and marked verified. Make another change above, or Close when you&apos;re done.
                        </div>
                      )}
                      {saveError && <div className="notice danger" style={{ marginBottom: 8 }}>{saveError}</div>}
                      <div style={{ display: "flex", gap: 8 }}>
                        <button className="btn btn-sm btn-gold" disabled={saving === s.id} onClick={() => saveEdit(s)}>
                          {saving === s.id ? "Saving…" : coachChangeFrom?.id === s.id ? "Save Coach Change" : justSavedId === s.id ? "Save Again" : "Save & Mark Verified"}
                        </button>
                        <button type="button" className="btn btn-sm" onClick={cancelEdit} disabled={saving === s.id}>
                          {justSavedId === s.id ? "Close" : "Cancel"}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </>
        )}
      </div>

      <div className="card" style={{ marginBottom: 14 }}>
        <h3 style={{ marginBottom: 4 }}>Find &amp; Edit a School</h3>
        <p style={{ fontSize: 12.5, color: "#697386", marginTop: -2, marginBottom: 10 }}>
          Look up any school by name to open its Quick Fix editor — not just ones currently flagged or turned up by a scan. Use this to get back to a school you already fixed, or to add something (like a MaxPreps URL) you didn't have on hand the first time.
        </p>
        <form onSubmit={searchSchoolsByName} style={{ display: "flex", gap: 8, marginBottom: 10 }}>
          <input
            value={schoolQuery}
            onChange={(e) => setSchoolQuery(e.target.value)}
            placeholder="School name…"
            style={{ flex: 1 }}
          />
          <button className="btn btn-sm btn-gold" type="submit" disabled={searching || !schoolQuery.trim()}>
            {searching ? "Searching…" : "Search"}
          </button>
        </form>
        {searchError && <div className="notice danger" style={{ marginBottom: 10 }}>{searchError}</div>}
        {markVerifiedError && <div className="notice danger" style={{ marginBottom: 10 }}>{markVerifiedError}</div>}
        {hasSearched && !searching && !searchError && searchResults.length === 0 && (
          <div className="empty-state">No schools matched &quot;{schoolQuery}&quot;.</div>
        )}
        {searchResults.map((s) => {
          const isEditing = editingId === s.id;
          return (
            <div className="log-item" key={s.id} style={{ paddingBottom: 12 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: 8 }}>
                <div>
                  <strong>{s.name}</strong> — {s.city}, {s.state}
                  <span style={{ fontSize: 11, fontWeight: 600, color: confidenceColor(s.confidence_score ?? 0), marginLeft: 8 }}>
                    {s.confidence_score ?? 0}% confidence
                  </span>
                  {recentCoachChangeBySchool.has(s.id) && (
                    <span className="badge" style={{ marginLeft: 8, color: "#1a7f37", background: "#e6f4ea" }}>
                      ✓ Coach changed {fmtRelativeTime(new Date(recentCoachChangeBySchool.get(s.id).changed_at))}
                    </span>
                  )}
                  {s.needs_review && (
                    <span className="badge" style={{ marginLeft: 8, color: "#8a6100", background: "#fff4dc" }} title={s.needs_review_note || "Marked for review"}>
                      🔖 Marked for review
                    </span>
                  )}
                  <div style={{ fontSize: 12, color: "#697386", marginTop: 2 }}>
                    {[s.hc_first_name, s.hc_last_name].filter(Boolean).join(" ") || "no coach name"}
                    {s.hc_email ? ` · ${s.hc_email}` : ""}
                    {s.hc_cell ? ` · ${fmtPhone(s.hc_cell)}` : ""}
                  </div>
                </div>
                <div style={{ display: "flex", gap: 6 }}>
                  <Link href={`/schools/${s.id}`} className="btn btn-sm" target="_blank" rel="noopener noreferrer">Open Profile</Link>
                  {!isEditing && (
                    <>
                      <button className="btn btn-sm btn-primary" onClick={() => startEdit(s)}>Quick Fix</button>
                      <button className="btn btn-sm" onClick={() => startCoachChange(s)}>Mark Coach Change</button>
                      {s.needs_review ? (
                        <button className="btn btn-sm" disabled={markingReviewId === s.id} onClick={() => unmarkForReview(s)}>
                          {markingReviewId === s.id ? "Updating…" : "Unmark Review"}
                        </button>
                      ) : (
                        <button className="btn btn-sm" disabled={markingReviewId === s.id} onClick={() => startMarkForReview(s)}>
                          Mark for Review
                        </button>
                      )}
                      <button className="btn btn-sm" disabled={markingVerifiedId === s.id} onClick={() => markVerified(s)}>
                        {markingVerifiedId === s.id ? "Marking…" : "Mark Verified"}
                      </button>
                    </>
                  )}
                </div>
              </div>

              {isEditing && coachChangeFrom?.id === s.id && (
                <div className="notice" style={{ marginTop: 8, fontSize: 12.5 }}>
                  Recording a new head coach at <strong>{s.name}</strong>. Outgoing: {[coachChangeFrom.hc_first_name, coachChangeFrom.hc_last_name].filter(Boolean).join(" ") || "no name on file"}
                  {coachChangeFrom.hc_email ? ` · ${coachChangeFrom.hc_email}` : ""}
                  {coachChangeFrom.hc_cell ? ` · ${fmtPhone(coachChangeFrom.hc_cell)}` : ""}. Fields left blank below will be cleared, not carried over.
                </div>
              )}
              {reviewDraftId === s.id && (
                <div className="notice" style={{ marginTop: 8, fontSize: 12.5 }}>
                  <div style={{ marginBottom: 6 }}>What should the next person check on <strong>{s.name}</strong>? (optional)</div>
                  <input
                    value={reviewDraftNote}
                    onChange={(e) => setReviewDraftNote(e.target.value)}
                    placeholder="e.g. double-check this Twitter handle"
                    style={{ width: "100%", marginBottom: 8 }}
                  />
                  {markReviewError && <div style={{ color: "#b3261e", marginBottom: 8 }}>{markReviewError}</div>}
                  <div style={{ display: "flex", gap: 8 }}>
                    <button className="btn btn-sm btn-gold" disabled={markingReviewId === s.id} onClick={() => saveMarkForReview(s)}>
                      {markingReviewId === s.id ? "Saving…" : "Save"}
                    </button>
                    <button type="button" className="btn btn-sm" onClick={cancelMarkForReview} disabled={markingReviewId === s.id}>
                      Cancel
                    </button>
                  </div>
                </div>
              )}

              {isEditing && (
                <div style={{ background: "#f7f8fa", border: "1px solid #dde1e7", borderRadius: 8, padding: 10, marginTop: 8 }}>
                  <div className="grid grid-2" style={{ marginBottom: 8 }}>
                    {EDIT_FIELDS.map(([field, label]) => (
                      <div className="form-field" key={field} style={{ marginBottom: 0 }}>
                        <label>{label}</label>
                        <input value={editValues[field] || ""} onChange={(e) => setEditValues((prev) => ({ ...prev, [field]: e.target.value }))} />
                      </div>
                    ))}
                  </div>
                  <div style={{ marginBottom: 8 }}>
                    <button type="button" className="btn btn-sm" disabled={discovering} onClick={() => discoverMaxPreps(s)}>
                      {discovering ? "Searching…" : "Find MaxPreps page"}
                    </button>
                    {discoverError && <div style={{ fontSize: 12, color: "#b3261e", marginTop: 6 }}>{discoverError}</div>}
                    {suggestions.length > 0 && (
                      <div style={{ marginTop: 6, display: "flex", flexDirection: "column", gap: 4 }}>
                        {suggestions.map((sugg) => (
                          <button
                            type="button"
                            key={sugg.link}
                            className="btn btn-sm"
                            style={{ textAlign: "left", justifyContent: "flex-start", whiteSpace: "normal" }}
                            onClick={() => pickSuggestion(sugg.link)}
                          >
                            {sugg.title} — <span style={{ color: "#697386" }}>{sugg.link}</span>
                          </button>
                        ))}
                      </div>
                    )}
                    <button type="button" className="btn btn-sm" disabled={discoveringAthletics} onClick={() => discoverAthletics(s)} style={{ marginLeft: 6 }}>
                      {discoveringAthletics ? "Searching…" : "Find Athletics page"}
                    </button>
                    {discoverAthleticsError && <div style={{ fontSize: 12, color: "#b3261e", marginTop: 6 }}>{discoverAthleticsError}</div>}
                    {athleticsSuggestions.length > 0 && (
                      <div style={{ marginTop: 6, display: "flex", flexDirection: "column", gap: 4 }}>
                        {athleticsSuggestions.map((sugg) => (
                          <button
                            type="button"
                            key={sugg.link}
                            className="btn btn-sm"
                            style={{ textAlign: "left", justifyContent: "flex-start", whiteSpace: "normal" }}
                            onClick={() => pickAthleticsSuggestion(sugg.link)}
                          >
                            {sugg.title} — <span style={{ color: "#697386" }}>{sugg.link}</span>
                          </button>
                        ))}
                      </div>
                    )}
                    <button type="button" className="btn btn-sm" disabled={aiSuggesting} onClick={() => suggestCoachInfo(s)} style={{ marginLeft: 6 }}>
                      {aiSuggesting ? "Looking…" : "Suggest Coach Info (AI)"}
                    </button>
                    {aiSuggestError && <div style={{ fontSize: 12, color: "#b3261e", marginTop: 6 }}>{aiSuggestError}</div>}
                    {aiSuggestInfo && (
                      <div style={{ fontSize: 12, color: "#697386", marginTop: 6 }}>
                        AI suggestion ({aiSuggestInfo.confidence} confidence, from the {aiSuggestInfo.source}) filled into the fields below — review before saving.
                        {aiSuggestInfo.notes ? ` ${aiSuggestInfo.notes}` : ""}
                      </div>
                    )}
                    <button type="button" className="btn btn-sm" disabled={discoveringSocial} onClick={() => discoverSocial(s)} style={{ marginLeft: 6 }}>
                      {discoveringSocial ? "Searching…" : "Find Social Media"}
                    </button>
                    {discoverSocialError && <div style={{ fontSize: 12, color: "#b3261e", marginTop: 6 }}>{discoverSocialError}</div>}
                    {(socialSuggestions.twitter.length > 0 || socialSuggestions.facebook.length > 0 || socialSuggestions.instagram.length > 0) && (
                      <div style={{ marginTop: 6, display: "flex", flexDirection: "column", gap: 10 }}>
                        {socialSuggestions.twitter.length > 0 && (
                          <div>
                            <div style={{ fontSize: 11, fontWeight: 600, color: "#697386", marginBottom: 4 }}>TWITTER / X RESULTS</div>
                            <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                              {socialSuggestions.twitter.map((sugg) => (
                                <button type="button" key={sugg.link} className="btn btn-sm" style={{ textAlign: "left", justifyContent: "flex-start", whiteSpace: "normal" }} onClick={() => pickSocialSuggestion("hc_twitter", sugg.link)}>
                                  {sugg.title} — <span style={{ color: "#697386" }}>{sugg.link}</span>
                                </button>
                              ))}
                            </div>
                          </div>
                        )}
                        {socialSuggestions.facebook.length > 0 && (
                          <div>
                            <div style={{ fontSize: 11, fontWeight: 600, color: "#697386", marginBottom: 4 }}>FACEBOOK RESULTS</div>
                            <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                              {socialSuggestions.facebook.map((sugg) => (
                                <button type="button" key={sugg.link} className="btn btn-sm" style={{ textAlign: "left", justifyContent: "flex-start", whiteSpace: "normal" }} onClick={() => pickSocialSuggestion("hc_facebook", sugg.link)}>
                                  {sugg.title} — <span style={{ color: "#697386" }}>{sugg.link}</span>
                                </button>
                              ))}
                            </div>
                          </div>
                        )}
                        {socialSuggestions.instagram.length > 0 && (
                          <div>
                            <div style={{ fontSize: 11, fontWeight: 600, color: "#697386", marginBottom: 4 }}>INSTAGRAM RESULTS</div>
                            <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                              {socialSuggestions.instagram.map((sugg) => (
                                <button type="button" key={sugg.link} className="btn btn-sm" style={{ textAlign: "left", justifyContent: "flex-start", whiteSpace: "normal" }} onClick={() => pickSocialSuggestion("hc_instagram", sugg.link)}>
                                  {sugg.title} — <span style={{ color: "#697386" }}>{sugg.link}</span>
                                </button>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                  {justSavedId === s.id && (
                    <div className="notice" style={{ marginBottom: 8, background: "#e6f4ea", color: "#1a7f37", borderColor: "#b7dfc4" }}>
                      ✓ Saved and marked verified. Make another change above, or Close when you&apos;re done.
                    </div>
                  )}
                  {saveError && <div className="notice danger" style={{ marginBottom: 8 }}>{saveError}</div>}
                  <div style={{ display: "flex", gap: 8 }}>
                    <button className="btn btn-sm btn-gold" disabled={saving === s.id} onClick={() => saveEdit(s)}>
                      {saving === s.id ? "Saving…" : coachChangeFrom?.id === s.id ? "Save Coach Change" : justSavedId === s.id ? "Save Again" : "Save & Mark Verified"}
                    </button>
                    <button type="button" className="btn btn-sm" onClick={cancelEdit} disabled={saving === s.id}>
                      {justSavedId === s.id ? "Close" : "Cancel"}
                    </button>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>

      <div className="card" style={{ marginBottom: 14 }}>
        <h3 style={{ marginBottom: 4 }}>Coach-Change Radar</h3>
        <p style={{ fontSize: 12.5, color: "#697386", marginTop: -2, marginBottom: 10 }}>
          Every school with a website or MaxPreps URL on file gets an automated recheck on a nightly rolling schedule — a coach change surfaces here on its own, without anyone having to notice and flag it by hand.
        </p>
        {loadingRadar ? (
          <div className="empty-state">Loading…</div>
        ) : !radarStats || radarStats.checked === 0 ? (
          <div className="empty-state">No automated sweep activity in the last day. The nightly job runs once a day — check back after it&apos;s had a chance to run.</div>
        ) : (
          <div className="grid grid-4">
            <div className="card stat-card">
              <div className="label">Checked, Last Run</div>
              <div className="num">{radarStats.checked.toLocaleString()}</div>
              <div className="sub">{radarStats.lastRunAt ? new Date(radarStats.lastRunAt).toLocaleString() : ""}</div>
            </div>
            <div className="card stat-card">
              <div className="label">Confirmed</div>
              <div className="num">{confirmedTotal.toLocaleString()}</div>
              <div className="sub">
                {[
                  radarStats.counts.confirmed_weak ? `${radarStats.counts.confirmed_weak} low-confidence` : null,
                  radarStats.counts.confirmed_maxpreps ? `${radarStats.counts.confirmed_maxpreps} via MaxPreps fallback` : null,
                ]
                  .filter(Boolean)
                  .join(", ") || "coach name matched on file"}
              </div>
            </div>
            <div className="card stat-card">
              <div className="label">Not Found</div>
              <div className="num">{(radarStats.counts.not_found || 0).toLocaleString()}</div>
              <div className="sub">needs 2 misses in a row to flag</div>
            </div>
            <div className="card stat-card">
              <div className="label">Automated Flags Pending</div>
              <div className="num">{automatedPendingCount.toLocaleString()}</div>
              <div className="sub">in the queue below</div>
            </div>
          </div>
        )}

        {radarStats && radarStats.checked > 0 && (
          <>
            <div className="filters" style={{ marginTop: 12 }}>
              {RADAR_FILTERS.map((f) => (
                <button
                  key={f.key}
                  className="btn btn-sm"
                  style={radarFilter === f.key ? { background: "#0b1f3a", color: "#fff", borderColor: "#0b1f3a" } : undefined}
                  onClick={() => setRadarFilter(f.key)}
                >
                  {f.label}
                  {f.key !== "all" && radarStats.counts[f.key] ? ` (${radarRemainingCounts[f.key] || 0} of ${radarStats.counts[f.key]})` : ""}
                </button>
              ))}
              <button
                type="button"
                className="btn btn-sm"
                style={{ marginLeft: "auto" }}
                disabled={radarExporting || radarFilteredRows.length === 0}
                onClick={exportRadarLog}
              >
                {radarExporting ? "Exporting…" : "Download CSV"}
              </button>
            </div>
            {radarExportError && <div className="notice danger" style={{ marginTop: 8 }}>{radarExportError}</div>}

            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8, marginTop: 10 }}>
              <span style={{ fontSize: 12.5, color: "#697386" }}>
                {radarReviewedCount} of {radarRows.length} handled ({radarRows.length - radarReviewedCount} left) — includes both Mark Reviewed and schools where every field is now filled in on its own
              </span>
              <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
                {radarConfirmedPendingCount > 0 && (
                  <button type="button" className="btn btn-sm" disabled={radarBulkMarking} onClick={markAllConfirmedHandled}>
                    {radarBulkMarking ? "Marking…" : `Mark all Confirmed handled (${radarConfirmedPendingCount})`}
                  </button>
                )}
                <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12.5, color: "#42506b", cursor: "pointer" }}>
                  <input type="checkbox" checked={radarHideReviewed} onChange={(e) => setRadarHideReviewed(e.target.checked)} />
                  Hide handled
                </label>
              </div>
            </div>
            {radarBulkMarkError && <div className="notice danger" style={{ marginTop: 8 }}>{radarBulkMarkError}</div>}

            <div style={{ marginTop: 10 }}>
              {radarFilteredRows.length === 0 ? (
                <div className="empty-state">
                  {radarHideReviewed && radarFilterBaseRows.length > 0
                    ? "Everything in this filter has been handled."
                    : "Nothing matches this filter in last night's run."}
                </div>
              ) : (
                <>
                  {radarFilteredRows.slice(0, DISPLAY_CAP).map((row) => {
                    const meta = RADAR_RESULT_META[row.result] || { label: row.result, color: "#42506b", bg: "#e8ebf0" };
                    const isReviewed = !!row.reviewed_at;
                    const isAutoComplete = !isReviewed && isRadarRowAutoComplete(row);
                    const isDone = isReviewed || isAutoComplete;
                    return (
                      <div className="log-item" key={row.id} style={{ paddingBottom: 10, opacity: isDone ? 0.6 : 1 }}>
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: 8 }}>
                          <div>
                            <strong>{row.schools?.name || `School #${row.school_id}`}</strong> — {row.schools?.city}, {row.schools?.state}
                            <span
                              style={{
                                marginLeft: 8,
                                fontSize: 11,
                                fontWeight: 600,
                                padding: "2px 8px",
                                borderRadius: 999,
                                color: meta.color,
                                background: meta.bg,
                              }}
                            >
                              {meta.label}
                            </span>
                            {recentCoachChangeBySchool.has(row.school_id) && (
                              <span style={{ marginLeft: 6, fontSize: 11, color: "#1a7f37" }}>
                                ✓ Coach changed {fmtRelativeTime(new Date(recentCoachChangeBySchool.get(row.school_id).changed_at))}
                              </span>
                            )}
                            {isReviewed && (
                              <span style={{ marginLeft: 6, fontSize: 11, color: "#42506b" }}>
                                ✓ Reviewed {fmtRelativeTime(new Date(row.reviewed_at))}
                              </span>
                            )}
                            {isAutoComplete && (
                              <span style={{ marginLeft: 6, fontSize: 11, color: "#1a7f37" }} title="Coach name/email, Athletics URL, MaxPreps URL, and a social handle are all on file for this school now.">
                                ✓ All fields updated
                              </span>
                            )}
                            <div style={{ fontSize: 12, color: "#697386", marginTop: 2 }}>
                              {(row.detail || "").replace("[Automated nightly sweep] ", "")}
                            </div>
                            {row.result === "fetch_error" && (
                              <div style={{ marginTop: 6, display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                                <input
                                  type="text"
                                  placeholder="Corrected website URL"
                                  // schools.website is the live value -- once a fix has been saved
                                  // here, that's what should show, not the stale URL from last
                                  // night's failed check. Only fall back to website_checked (what
                                  // the sweep actually tried) when nothing's been saved yet, so
                                  // there's still something to edit from.
                                  defaultValue={row.schools?.website || row.website_checked || ""}
                                  onChange={(e) => setRadarUrlDrafts((prev) => ({ ...prev, [row.id]: e.target.value }))}
                                  style={{ flex: "1 1 260px", minWidth: 200, padding: "6px 8px", fontSize: 12.5, border: "1px solid #d9dce3", borderRadius: 6 }}
                                />
                                <button
                                  type="button"
                                  className="btn btn-sm"
                                  disabled={radarUrlSavingId === row.id}
                                  onClick={() => saveRadarUrlFix(row)}
                                >
                                  {radarUrlSavingId === row.id ? "Saving…" : "Save URL"}
                                </button>
                                {radarUrlSavedIds.has(row.id) && (
                                  <span style={{ fontSize: 11, color: "#1a7f37" }}>✓ Website updated — rechecked in tonight's sweep</span>
                                )}
                              </div>
                            )}
                            {radarUrlErrors[row.id] && (
                              <div style={{ fontSize: 11.5, color: "#b3261e", marginTop: 4 }}>{radarUrlErrors[row.id]}</div>
                            )}
                          </div>
                          <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 4 }}>
                            <div style={{ display: "flex", gap: 6 }}>
                              <Link href={`/schools/${row.school_id}`} className="btn btn-sm" target="_blank" rel="noopener noreferrer">Open Profile</Link>
                              <button
                                type="button"
                                className="btn btn-sm"
                                disabled={radarReviewingId === row.id}
                                onClick={() => toggleRadarReviewed(row)}
                                style={isReviewed ? { background: "#0b1f3a", color: "#fff", borderColor: "#0b1f3a" } : undefined}
                              >
                                {radarReviewingId === row.id ? "…" : isReviewed ? "✓ Reviewed" : isAutoComplete ? "Mark Reviewed too" : "Mark Reviewed"}
                              </button>
                            </div>
                            {radarReviewErrors[row.id] && (
                              <div style={{ fontSize: 11.5, color: "#b3261e", maxWidth: 220, textAlign: "right" }}>{radarReviewErrors[row.id]}</div>
                            )}
                            <span style={{ fontSize: 11, color: "#9aa2b1", whiteSpace: "nowrap" }}>
                              {row.checked_at ? new Date(row.checked_at).toLocaleString() : ""}
                            </span>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                  {radarFilteredRows.length > DISPLAY_CAP && (
                    <div style={{ fontSize: 12, color: "#697386", marginTop: 6 }}>
                      Showing the first {DISPLAY_CAP} of {radarFilteredRows.length.toLocaleString()} — download the CSV for the full list.
                    </div>
                  )}
                </>
              )}
            </div>
          </>
        )}
      </div>

      <div className="card" style={{ marginBottom: 14 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: 8 }}>
          <div>
            <h3 style={{ marginBottom: 4 }}>Upcoming Recheck Queue</h3>
            <p style={{ fontSize: 12.5, color: "#697386", marginTop: -2, marginBottom: 0 }}>
              Coach-Change Radar runs automatically {RECHECK_SCHEDULE_LABEL}, checking up to {RECHECK_BATCH_SIZE.toLocaleString()} schools per run — whichever have gone longest without a check. This is that exact batch, in that exact order, so you can review or fix a website below before the sweep gets to it tonight.
            </p>
          </div>
          <button className="btn btn-sm" onClick={exportUpcomingQueue} disabled={upcomingExporting || upcomingQueue.length === 0}>
            {upcomingExporting ? "Exporting…" : "Download CSV"}
          </button>
        </div>
        {upcomingExportError && <div className="notice danger" style={{ marginTop: 10 }}>{upcomingExportError}</div>}

        {loadingCoverage ? (
          <div className="empty-state" style={{ marginTop: 10 }}>Loading…</div>
        ) : coverageStats ? (
          <div className="grid grid-4" style={{ marginTop: 10, marginBottom: 12 }}>
            <div className="card stat-card">
              <div className="label">Total Schools</div>
              <div className="num">{coverageStats.total.toLocaleString()}</div>
            </div>
            <div className="card stat-card">
              <div className="label">Eligible For Nightly Check</div>
              <div className="num">{coverageStats.eligible.toLocaleString()}</div>
              <div className="sub">has a coach name + a website or MaxPreps URL</div>
            </div>
            <div className="card stat-card">
              <div className="label">Website On File</div>
              <div className="num">{coverageStats.withWebsite.toLocaleString()}</div>
              <div className="sub">{coverageStats.total ? `${Math.round((coverageStats.withWebsite / coverageStats.total) * 100)}% of all schools` : ""}</div>
            </div>
            <div className="card stat-card">
              <div className="label">MaxPreps URL On File</div>
              <div className="num">{coverageStats.withMaxpreps.toLocaleString()}</div>
              <div className="sub">
                {coverageStats.total
                  ? coverageStats.withMaxpreps === 0
                    ? "none yet — the MaxPreps fallback check never fires"
                    : `${Math.round((coverageStats.withMaxpreps / coverageStats.total) * 100)}% of all schools`
                  : ""}
              </div>
            </div>
          </div>
        ) : null}

        {cycleDays && (
          <p style={{ fontSize: 12.5, color: "#697386", marginTop: -4, marginBottom: 10 }}>
            At {RECHECK_BATCH_SIZE.toLocaleString()} schools a night, a full pass through all {coverageStats.eligible.toLocaleString()} eligible schools takes about {cycleDays} night{cycleDays === 1 ? "" : "s"}.
          </p>
        )}

        {loadingUpcoming ? (
          <div className="empty-state">Loading…</div>
        ) : upcomingQueue.length === 0 ? (
          <div className="empty-state">No schools are currently eligible for the nightly sweep — see the coverage numbers above.</div>
        ) : (
          <>
            {upcomingQueue.slice(0, DISPLAY_CAP).map((r) => {
              // "Already handled" means a human verification is on record
              // more recently than this row's last_checked_at snapshot --
              // covers both a check made just now (see markUpcomingVerified)
              // and one already on file from before this list loaded.
              const alreadyChecked =
                r.school?.last_verified_at && (!r.last_checked_at || new Date(r.school.last_verified_at) > new Date(r.last_checked_at));
              return (
              <div className="log-item" key={r.school_id} style={{ paddingBottom: 10, opacity: alreadyChecked ? 0.7 : 1 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: 8 }}>
                  <div>
                    <strong>{r.school?.name || `School #${r.school_id}`}</strong> — {r.school?.city}, {r.school?.state}
                    {alreadyChecked && (
                      <span className="badge" style={{ marginLeft: 8, color: "#1a7f37", background: "#e6f4ea" }}>
                        ✓ You checked this{r.school.last_verified_at ? ` — ${new Date(r.school.last_verified_at).toLocaleDateString()}` : ""}
                      </span>
                    )}
                    <div style={{ fontSize: 12, color: "#697386", marginTop: 2 }}>
                      {[r.hc_first_name, r.hc_last_name].filter(Boolean).join(" ") || "no coach on file"}
                      {r.website ? (
                        <>
                          {" · "}
                          <a href={withProtocol(r.website)} target="_blank" rel="noreferrer">{r.website}</a>
                        </>
                      ) : (
                        " · no website on file"
                      )}
                    </div>
                  </div>
                  <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 4 }}>
                    <Link href={`/schools/${r.school_id}`} className="btn btn-sm" target="_blank" rel="noopener noreferrer">Open Profile</Link>
                    <span style={{ fontSize: 11, color: "#9aa2b1", whiteSpace: "nowrap" }}>
                      {r.last_checked_at ? `Last checked ${new Date(r.last_checked_at).toLocaleDateString()}` : "Never checked"}
                    </span>
                  </div>
                </div>
              </div>
              );
            })}
            {upcomingQueue.length > DISPLAY_CAP && (
              <div style={{ fontSize: 12, color: "#697386", marginTop: 6 }}>
                Showing the first {DISPLAY_CAP} of {upcomingQueue.length.toLocaleString()} — download the CSV for the full batch.
              </div>
            )}
          </>
        )}
      </div>

      <div className="card" style={{ marginBottom: 14 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: 8 }}>
          <div>
            <h3 style={{ marginBottom: 4 }}>MaxPreps Opportunities ({maxprepsOpportunities.length})</h3>
            <p style={{ fontSize: 12.5, color: "#697386", marginTop: -2, marginBottom: 0 }}>
              Schools whose most recent automated check came back &quot;Not found&quot; or &quot;Could not load&quot; on their own website, and don&apos;t have a MaxPreps URL on file to fall back to. Add one here and the nightly sweep gets a real second chance to confirm the coach for these.
            </p>
          </div>
          <button className="btn btn-sm" onClick={exportMaxprepsOpportunities} disabled={maxprepsOppExporting || maxprepsOpportunities.length === 0}>
            {maxprepsOppExporting ? "Exporting…" : "Download CSV"}
          </button>
        </div>
        {maxprepsOppExportError && <div className="notice danger" style={{ marginTop: 10 }}>{maxprepsOppExportError}</div>}
        {loadingMaxprepsOpp ? (
          <div className="empty-state" style={{ marginTop: 10 }}>Loading…</div>
        ) : maxprepsOpportunities.length === 0 ? (
          <div className="empty-state" style={{ marginTop: 10 }}>Nothing here right now — either recent checks are all coming back confirmed, or the affected schools already have a MaxPreps URL on file.</div>
        ) : (
          <div style={{ marginTop: 10 }}>
            {maxprepsOpportunities.slice(0, DISPLAY_CAP).map((s) => {
              const meta = RADAR_RESULT_META[s.lastResult] || { label: s.lastResult, color: "#42506b", bg: "#e8ebf0" };
              return (
                <div className="log-item" key={s.id} style={{ paddingBottom: 10 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: 8 }}>
                    <div>
                      <strong>{s.name}</strong> — {s.city}, {s.state}
                      <span style={{ marginLeft: 8, fontSize: 11, fontWeight: 600, padding: "2px 8px", borderRadius: 999, color: meta.color, background: meta.bg }}>
                        {meta.label}
                      </span>
                      <div style={{ fontSize: 12, color: "#697386", marginTop: 2 }}>
                        {[s.hc_first_name, s.hc_last_name].filter(Boolean).join(" ") || "no coach on file"}
                        {s.website ? ` · ${s.website}` : " · no website on file"}
                      </div>
                    </div>
                    <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 4 }}>
                      <Link href={`/schools/${s.id}`} className="btn btn-sm" target="_blank" rel="noopener noreferrer">Add MaxPreps URL</Link>
                      <span style={{ fontSize: 11, color: "#9aa2b1", whiteSpace: "nowrap" }}>
                        {s.lastCheckedAt ? `Checked ${new Date(s.lastCheckedAt).toLocaleDateString()}` : ""}
                      </span>
                    </div>
                  </div>
                </div>
              );
            })}
            {maxprepsOpportunities.length > DISPLAY_CAP && (
              <div style={{ fontSize: 12, color: "#697386", marginTop: 6 }}>
                Showing the first {DISPLAY_CAP} of {maxprepsOpportunities.length.toLocaleString()} — download the CSV for the full list.
              </div>
            )}
          </div>
        )}
      </div>

      <div className="card" style={{ marginBottom: 14 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: 8 }}>
          <div>
            <h3 style={{ marginBottom: 4 }}>My Recent Updates ({myUpdates.length})</h3>
            <p style={{ fontSize: 12.5, color: "#697386", marginTop: -2, marginBottom: 0 }}>
              Every field you&apos;ve personally changed on a school, dated, from anywhere in the app — Quick Fix, Mark Coach Change, a batch-review Apply, a bulk upload, or editing a profile directly. Click &quot;Mark done&quot; once you&apos;re satisfied with an update to clear it from this list — the record and its history stay exactly as they are.
            </p>
          </div>
          <button className="btn btn-sm" onClick={exportMyUpdates} disabled={myUpdatesExporting || myUpdates.length === 0}>
            {myUpdatesExporting ? "Exporting…" : "Download CSV"}
          </button>
        </div>
        {myUpdatesExportError && <div className="notice danger" style={{ marginTop: 10 }}>{myUpdatesExportError}</div>}
        {dismissUpdateError && <div className="notice danger" style={{ marginTop: 10 }}>{dismissUpdateError}</div>}
        {loadingMyUpdates ? (
          <div className="empty-state" style={{ marginTop: 10 }}>Loading…</div>
        ) : myUpdates.length === 0 ? (
          <div className="empty-state" style={{ marginTop: 10 }}>Nothing here — updates you make anywhere in the app will show up dated, so you can clear them once you&apos;re done with them.</div>
        ) : (
          <div style={{ maxHeight: 360, overflow: "auto", marginTop: 10 }}>
            {myUpdates.slice(0, 100).map((g) => {
              const meta = COACH_CHANGE_SOURCE_META[g.source] || { label: g.source || "Unknown source", color: "#697386", bg: "#f0f1f4" };
              const key = `${g.school_id}|${g.changed_at}`;
              return (
                <div className="log-item" key={key} style={{ paddingBottom: 10 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: 8 }}>
                    <div>
                      <strong>{g.schools?.name}</strong> — {g.schools?.city}, {g.schools?.state}
                      <span className="badge" style={{ marginLeft: 8, color: meta.color, background: meta.bg }}>{meta.label}</span>
                      <div style={{ marginTop: 4, fontSize: 12.5 }}>
                        {g.fields.map((f) => (
                          <div key={f.id}>
                            {COACH_CHANGE_FIELD_LABELS[f.field_name] || f.field_name}: <span style={{ color: "#697386" }}>{f.old_value || "—"}</span> → <strong>{f.new_value || "—"}</strong>
                          </div>
                        ))}
                      </div>
                    </div>
                    <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 4 }}>
                      <div style={{ display: "flex", gap: 6 }}>
                        <Link href={`/schools/${g.school_id}`} className="btn btn-sm" target="_blank" rel="noopener noreferrer">Open Profile</Link>
                        <button className="btn btn-sm btn-gold" disabled={dismissingUpdateKey === key} onClick={() => dismissUpdate(g)}>
                          {dismissingUpdateKey === key ? "Clearing…" : "Mark done"}
                        </button>
                      </div>
                      <span style={{ fontSize: 11, color: "#9aa2b1", whiteSpace: "nowrap" }}>
                        {g.changed_at ? new Date(g.changed_at).toLocaleString() : ""}
                      </span>
                    </div>
                  </div>
                </div>
              );
            })}
            {myUpdates.length > 100 && (
              <div style={{ fontSize: 12, color: "#697386", marginTop: 6 }}>
                Showing the first 100 of {myUpdates.length.toLocaleString()} — mark some done to see the rest.
              </div>
            )}
          </div>
        )}
      </div>

      <div className="card" style={{ marginBottom: 14 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: 8 }}>
          <div>
            <h3 style={{ marginBottom: 4 }}>Coach Change History</h3>
            <p style={{ fontSize: 12.5, color: "#697386", marginTop: -2, marginBottom: 0 }}>
              Every recorded head coach update — name, email, cell, or office phone — dated and tagged with how it was made: &quot;Mark Coach Change,&quot; a Quick Fix, a bulk upload, or an approved coach-submitted correction.
            </p>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <label style={{ fontSize: 12.5, color: "#697386" }}>
              Sort:{" "}
              <select
                value={coachChangeSort}
                onChange={(e) => setCoachChangeSort(e.target.value)}
                style={{ fontSize: 12.5, padding: "3px 6px" }}
              >
                <option value="newest">Newest first</option>
                <option value="oldest">Oldest first</option>
              </select>
            </label>
            <button className="btn btn-sm" onClick={exportCoachChanges} disabled={coachChangeExporting || filteredCoachChanges.length === 0}>
              {coachChangeExporting ? "Exporting…" : "Download CSV"}
            </button>
          </div>
        </div>
        {coachChangeExportError && <div className="notice danger" style={{ marginTop: 10 }}>{coachChangeExportError}</div>}
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 10 }}>
          {COACH_CHANGE_QUICK_FILTERS.map((f) => (
            <button
              key={f.key}
              className={coachChangeFieldFilter === f.key ? "btn btn-sm btn-gold" : "btn btn-sm"}
              onClick={() => setCoachChangeFieldFilter(f.key)}
              style={{ fontSize: 11.5, padding: "3px 10px" }}
            >
              {f.label}
            </button>
          ))}
        </div>
        {loadingCoachChanges ? (
          <div className="empty-state" style={{ marginTop: 10 }}>Loading…</div>
        ) : filteredCoachChanges.length === 0 ? (
          <div className="empty-state" style={{ marginTop: 10 }}>
            {coachChangeFieldFilter === "all" ? "No coach changes recorded yet." : `No "${activeCoachChangeFilter.label}" changes recorded yet.`}
          </div>
        ) : (
          <div ref={coachHistoryScrollRef} style={{ maxHeight: 360, overflow: "auto", marginTop: 10 }}>
            {filteredCoachChanges.slice(0, 100).map((g) => {
              const meta = COACH_CHANGE_SOURCE_META[g.source] || { label: g.source || "Unknown source", color: "#697386", bg: "#f0f1f4" };
              return (
                <div className="log-item" key={`${g.school_id}|${g.changed_at}`} style={{ paddingBottom: 10 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: 8 }}>
                    <div>
                      <strong>{g.schools?.name}</strong> — {g.schools?.city}, {g.schools?.state}
                      <span className="badge" style={{ marginLeft: 8, color: meta.color, background: meta.bg }}>{meta.label}</span>
                      <div style={{ marginTop: 4, fontSize: 12.5 }}>
                        {g.fields.map((f) => {
                          // "Coach at the time" hint -- only for cell, since
                          // that's specifically what Larry asked for ("what
                          // coach that cell belonged to"). Reconstructed
                          // from this school's own name-change history via
                          // resolveCoachNameAt (lib/coachHistory.js) rather
                          // than a stored snapshot -- see that file's
                          // comment for why.
                          const coachAtTime = f.field_name === "hc_cell" ? resolveCoachNameAt(coachChangeRawBySchool.get(g.school_id) || [], f.changed_at, g.schools) : null;
                          return (
                            <div key={f.id}>
                              {COACH_CHANGE_FIELD_LABELS[f.field_name] || f.field_name}: <span style={{ color: "#697386" }}>{fmtPhone(f.old_value) || "—"}</span> →{" "}
                              <strong>{fmtPhone(f.new_value) || "—"}</strong>
                              {coachAtTime && <span style={{ color: "#9aa2b1" }}> — coach at the time: {coachAtTime}</span>}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                    <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 4 }}>
                      <Link href={`/schools/${g.school_id}`} className="btn btn-sm" target="_blank" rel="noopener noreferrer">Open Profile</Link>
                      <span style={{ fontSize: 11, color: "#9aa2b1", whiteSpace: "nowrap" }}>
                        {g.changed_at ? new Date(g.changed_at).toLocaleString() : ""}
                      </span>
                    </div>
                  </div>
                </div>
              );
            })}
            {filteredCoachChanges.length > 100 && (
              <div style={{ fontSize: 12, color: "#697386", marginTop: 6 }}>
                Showing the first 100 of {filteredCoachChanges.length.toLocaleString()} — download the CSV for the full list.
              </div>
            )}
          </div>
        )}
      </div>

      <div className="card" style={{ marginBottom: 14 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: 8 }}>
          <div>
            <h3 style={{ marginBottom: 4 }}>Coach Change Outreach List ({coachChangeOutreach.length})</h3>
            <p style={{ fontSize: 12.5, color: "#697386", marginTop: -2, marginBottom: 10, maxWidth: 640 }}>
              Every school's most recent head coach turnover, with the departed coach's old cell number retained so you can copy it and text them directly. When that same number is
              currently live at another school, it's flagged below — a strong sign that's where they landed as head coach.
            </p>
          </div>
          <button className="btn btn-sm" onClick={exportCoachOutreach} disabled={outreachExporting || coachChangeOutreach.length === 0}>
            {outreachExporting ? "Exporting…" : "Download CSV"}
          </button>
        </div>
        {outreachExportError && <div className="notice danger" style={{ marginTop: 10 }}>{outreachExportError}</div>}
        {loadingCoachChanges || loadingDuplicateCells ? (
          <div className="empty-state" style={{ marginTop: 10 }}>Loading…</div>
        ) : coachChangeOutreach.length === 0 ? (
          <div className="empty-state" style={{ marginTop: 10 }}>No coach turnovers with a retained cell number yet.</div>
        ) : (
          <div style={{ maxHeight: 360, overflow: "auto", marginTop: 10 }}>
            {coachChangeOutreach.map((o) => (
              <div className="log-item" key={o.key} style={{ paddingBottom: 10 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: 8 }}>
                  <div style={{ fontSize: 12.5 }}>
                    <strong>{o.schools?.name}</strong> — {o.schools?.city}, {o.schools?.state}
                    <div style={{ marginTop: 4 }}>
                      Departed: <strong>{o.departedName || "Unknown"}</strong>{" "}
                      <span style={{ color: "#697386" }}>{fmtPhone(o.departedCell)}</span>{" "}
                      <button
                        className="btn btn-sm"
                        style={{ fontSize: 11, padding: "2px 8px" }}
                        onClick={() => copyOutreachCell(o.key, o.departedCell)}
                      >
                        {outreachCopiedKey === o.key ? "Copied!" : "Copy"}
                      </button>
                    </div>
                    <div style={{ marginTop: 2, color: "#697386" }}>
                      Now: {o.newName || "—"} {o.newCell ? fmtPhone(o.newCell) : "(no cell on file)"}
                    </div>
                    {o.elsewhere.length > 0 && (
                      <div style={{ marginTop: 4, color: "#1e7145" }}>
                        May now be coaching at:{" "}
                        {o.elsewhere.map((s, i) => (
                          <span key={s.id}>
                            {i > 0 && "; "}
                            <strong>{s.name}</strong> ({s.city}, {s.state})
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                  <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 4 }}>
                    <Link href={`/schools/${o.school_id}`} className="btn btn-sm" target="_blank" rel="noopener noreferrer">Open Profile</Link>
                    <span style={{ fontSize: 11, color: "#9aa2b1", whiteSpace: "nowrap" }}>
                      {o.changed_at ? new Date(o.changed_at).toLocaleDateString() : ""}
                    </span>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="card" style={{ marginBottom: 14 }}>
        <h3 style={{ marginBottom: 4 }}>Cell Number Lookup</h3>
        <p style={{ fontSize: 12.5, color: "#697386", marginTop: -2, marginBottom: 10 }}>
          Type in a phone number to see every school it's ever been recorded as the head coach's cell for — current or past — and who that coach was at the time. A number showing up at
          two schools years apart usually means a coach moved and the old record was never updated.
        </p>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <input
            value={cellLookupQuery}
            onChange={(e) => setCellLookupQuery(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && runCellLookup()}
            placeholder="e.g. (615) 555-1234"
            style={{ maxWidth: 240 }}
          />
          <button className="btn btn-sm btn-gold" onClick={runCellLookup} disabled={cellLookupLoading}>
            {cellLookupLoading ? "Searching…" : "Search"}
          </button>
        </div>
        {cellLookupError && <div className="notice danger" style={{ marginTop: 10 }}>{cellLookupError}</div>}
        {cellLookupResults && (
          <div style={{ marginTop: 10 }}>
            {cellLookupResults.length === 0 ? (
              <div className="empty-state">No school has ever had that number on file, current or past.</div>
            ) : (
              cellLookupResults.map((r) => (
                <div className="log-item" key={r.key} style={{ paddingBottom: 8 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: 8 }}>
                    <div style={{ fontSize: 12.5 }}>
                      <strong>{r.schoolName}</strong> — {r.city}, {r.state}
                      {r.current ? (
                        <span className="badge" style={{ marginLeft: 8, color: "#1e7145", background: "#e6f4ea" }}>Current cell</span>
                      ) : (
                        <span className="badge" style={{ marginLeft: 8, color: "#697386", background: "#f0f1f4" }}>Past cell</span>
                      )}
                      <div style={{ color: "#697386", marginTop: 2 }}>
                        {fmtPhone(r.value)}
                        {r.coachName ? ` — ${r.coachName}` : ""}
                      </div>
                    </div>
                    <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 4 }}>
                      <Link href={`/schools/${r.school_id}`} className="btn btn-sm" target="_blank" rel="noopener noreferrer">Open Profile</Link>
                      {r.changed_at && <span style={{ fontSize: 11, color: "#9aa2b1", whiteSpace: "nowrap" }}>{new Date(r.changed_at).toLocaleDateString()}</span>}
                    </div>
                  </div>
                </div>
              ))
            )}
          </div>
        )}
      </div>

      <div className="card" style={{ marginBottom: 14 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: 8 }}>
          <div>
            <h3 style={{ marginBottom: 4 }}>Duplicate Cell Numbers ({duplicateCells.length})</h3>
            <p style={{ fontSize: 12.5, color: "#697386", marginTop: -2, marginBottom: 10 }}>
              The same number currently listed as the live cell at two or more schools right now — usually a coach who moved and the old school's record was never updated, occasionally a
              shared department line saved into the cell field by mistake.
            </p>
          </div>
          <button className="btn btn-sm" onClick={exportDuplicateCells} disabled={dupeCellsExporting || duplicateCells.length === 0}>
            {dupeCellsExporting ? "Exporting…" : "Download CSV"}
          </button>
        </div>
        {dupeCellsExportError && <div className="notice danger" style={{ marginBottom: 10 }}>{dupeCellsExportError}</div>}
        {loadingDuplicateCells ? (
          <div className="empty-state">Loading…</div>
        ) : duplicateCells.length === 0 ? (
          <div className="empty-state">No live cell number is currently shared by more than one school.</div>
        ) : (
          duplicateCells.map((d) => (
            <div className="log-item" key={d.digits} style={{ paddingBottom: 8 }}>
              <div style={{ fontSize: 12.5, fontWeight: 700, marginBottom: 4 }}>{fmtPhone(d.schools[0].hc_cell)}</div>
              {d.schools.map((s) => (
                <div key={s.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 12.5, padding: "2px 0" }}>
                  <span>
                    <strong>{s.name}</strong> — {s.city}, {s.state}
                    {(s.hc_first_name || s.hc_last_name) && <span style={{ color: "#697386" }}> · {[s.hc_first_name, s.hc_last_name].filter(Boolean).join(" ")}</span>}
                  </span>
                  <Link href={`/schools/${s.id}`} className="btn btn-sm" target="_blank" rel="noopener noreferrer">Open Profile</Link>
                </div>
              ))}
            </div>
          ))
        )}
      </div>

      <div className="card" style={{ marginBottom: 14 }}>
        <h3 style={{ marginBottom: 4 }}>Social Handle Lookup</h3>
        <p style={{ fontSize: 12.5, color: "#697386", marginTop: -2, marginBottom: 10 }}>
          Type in a Twitter/X or Facebook handle or URL to see every school it's ever been recorded as the head coach's for — current or past — and who that coach was at the time. Works
          the same as Cell Number Lookup above, just for social handles.
        </p>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <input
            value={socialLookupQuery}
            onChange={(e) => setSocialLookupQuery(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && runSocialLookup()}
            placeholder="e.g. @CoachSmith or facebook.com/CoachSmith"
            style={{ maxWidth: 280 }}
          />
          <button className="btn btn-sm btn-gold" onClick={runSocialLookup} disabled={socialLookupLoading}>
            {socialLookupLoading ? "Searching…" : "Search"}
          </button>
        </div>
        {socialLookupError && <div className="notice danger" style={{ marginTop: 10 }}>{socialLookupError}</div>}
        {socialLookupResults && (
          <div style={{ marginTop: 10 }}>
            {socialLookupResults.length === 0 ? (
              <div className="empty-state">No school has ever had that handle on file, current or past.</div>
            ) : (
              socialLookupResults.map((r) => (
                <div className="log-item" key={r.key} style={{ paddingBottom: 8 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: 8 }}>
                    <div style={{ fontSize: 12.5 }}>
                      <strong>{r.schoolName}</strong> — {r.city}, {r.state}
                      <span className="badge" style={{ marginLeft: 8, color: "#3b5bdb", background: "#edf0ff" }}>{r.platform}</span>
                      {r.current ? (
                        <span className="badge" style={{ marginLeft: 4, color: "#1e7145", background: "#e6f4ea" }}>Current</span>
                      ) : (
                        <span className="badge" style={{ marginLeft: 4, color: "#697386", background: "#f0f1f4" }}>Past</span>
                      )}
                      <div style={{ color: "#697386", marginTop: 2 }}>
                        {r.value}
                        {r.coachName ? ` — ${r.coachName}` : ""}
                      </div>
                    </div>
                    <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 4 }}>
                      <Link href={`/schools/${r.school_id}`} className="btn btn-sm" target="_blank" rel="noopener noreferrer">Open Profile</Link>
                      {r.changed_at && <span style={{ fontSize: 11, color: "#9aa2b1", whiteSpace: "nowrap" }}>{new Date(r.changed_at).toLocaleDateString()}</span>}
                    </div>
                  </div>
                </div>
              ))
            )}
          </div>
        )}
      </div>

      <div className="card" style={{ marginBottom: 14 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: 8 }}>
          <div>
            <h3 style={{ marginBottom: 4 }}>Duplicate Social Handles ({duplicateSocials.length})</h3>
            <p style={{ fontSize: 12.5, color: "#697386", marginTop: -2, marginBottom: 10 }}>
              The same Twitter/X or Facebook handle currently listed as live at two or more schools right now — usually a coach who moved and the old school's record was never updated.
            </p>
          </div>
          <button className="btn btn-sm" onClick={exportDuplicateSocials} disabled={dupeSocialsExporting || duplicateSocials.length === 0}>
            {dupeSocialsExporting ? "Exporting…" : "Download CSV"}
          </button>
        </div>
        {dupeSocialsExportError && <div className="notice danger" style={{ marginBottom: 10 }}>{dupeSocialsExportError}</div>}
        {loadingDuplicateSocials ? (
          <div className="empty-state">Loading…</div>
        ) : duplicateSocials.length === 0 ? (
          <div className="empty-state">No live social handle is currently shared by more than one school.</div>
        ) : (
          duplicateSocials.map((d) => (
            <div className="log-item" key={d.key} style={{ paddingBottom: 8 }}>
              <div style={{ fontSize: 12.5, fontWeight: 700, marginBottom: 4 }}>
                {d.value} <span className="badge" style={{ marginLeft: 6, color: "#3b5bdb", background: "#edf0ff", fontWeight: 400 }}>{d.platform}</span>
              </div>
              {d.schools.map((s) => (
                <div key={s.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 12.5, padding: "2px 0" }}>
                  <span>
                    <strong>{s.name}</strong> — {s.city}, {s.state}
                    {(s.hc_first_name || s.hc_last_name) && <span style={{ color: "#697386" }}> · {[s.hc_first_name, s.hc_last_name].filter(Boolean).join(" ")}</span>}
                  </span>
                  <Link href={`/schools/${s.id}`} className="btn btn-sm" target="_blank" rel="noopener noreferrer">Open Profile</Link>
                </div>
              ))}
            </div>
          ))
        )}
      </div>

      <div className="card" style={{ marginBottom: 14 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: 8 }}>
          <div>
            <h3 style={{ marginBottom: 4 }}>Needs Re-check ({needsRecheck.length})</h3>
            <p style={{ fontSize: 12.5, color: "#697386", marginTop: -2, marginBottom: 10 }}>
              Verified schools whose last check has aged past {RECHECK_CUTOFF_DAYS} days — that&apos;s exactly where the confidence score&apos;s recency bonus starts fading, and by {RECHECK_STALE_DAYS} days it&apos;s gone entirely. Oldest first.
            </p>
          </div>
          <button className="btn btn-sm" onClick={exportNeedsRecheck} disabled={recheckExporting || needsRecheck.length === 0}>
            {recheckExporting ? "Exporting…" : "Download CSV"}
          </button>
        </div>
        {recheckExportError && <div className="notice danger" style={{ marginBottom: 10 }}>{recheckExportError}</div>}
        {markVerifiedError && <div className="notice danger" style={{ marginBottom: 10 }}>{markVerifiedError}</div>}
        {loadingNeedsRecheck ? (
          <div className="empty-state">Loading…</div>
        ) : needsRecheck.length === 0 ? (
          <div className="empty-state">Nothing overdue — every verified school has been checked within the last {RECHECK_CUTOFF_DAYS} days.</div>
        ) : (
          <>
            {needsRecheck.slice(0, DISPLAY_CAP).map((s) => {
              const isEditing = editingId === s.id;
              const days = daysSince(s.last_verified_at);
              const stale = days >= RECHECK_STALE_DAYS;
              return (
                <div className="log-item" key={s.id} style={{ paddingBottom: 12 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: 8 }}>
                    <div>
                      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                        <strong>{s.name}</strong> — {s.city}, {s.state}
                        <span className={stale ? "badge badge-private" : "badge badge-unverified"}>
                          {stale ? `${days}d — score fully decayed` : `${days}d since verified`}
                        </span>
                        <span style={{ fontSize: 11, fontWeight: 600, color: confidenceColor(s.confidence_score ?? 0) }}>
                          {s.confidence_score ?? 0}% confidence
                        </span>
                        {recentCoachChangeBySchool.has(s.id) && (
                          <span className="badge" style={{ marginLeft: 8, color: "#1a7f37", background: "#e6f4ea" }}>
                            ✓ Coach changed {fmtRelativeTime(new Date(recentCoachChangeBySchool.get(s.id).changed_at))}
                          </span>
                        )}
                        {s.needs_review && (
                          <span className="badge" style={{ marginLeft: 8, color: "#8a6100", background: "#fff4dc" }} title={s.needs_review_note || "Marked for review"}>
                            🔖 Marked for review
                          </span>
                        )}
                      </div>
                      <div style={{ fontSize: 12, color: "#697386", marginTop: 2 }}>
                        {[s.hc_first_name, s.hc_last_name].filter(Boolean).join(" ") || "no name"}
                        {s.hc_email ? ` · ${s.hc_email}` : ""}
                        {s.hc_cell ? ` · ${fmtPhone(s.hc_cell)}` : ""}
                      </div>
                    </div>
                    <div style={{ display: "flex", gap: 6 }}>
                      <Link href={`/schools/${s.id}`} className="btn btn-sm" target="_blank" rel="noopener noreferrer">Open Profile</Link>
                      {!isEditing && (
                        <>
                          <button className="btn btn-sm btn-primary" onClick={() => startEdit(s)}>Quick Fix</button>
                          <button className="btn btn-sm" onClick={() => startCoachChange(s)}>Mark Coach Change</button>
                          {s.needs_review ? (
                            <button className="btn btn-sm" disabled={markingReviewId === s.id} onClick={() => unmarkForReview(s)}>
                              {markingReviewId === s.id ? "Updating…" : "Unmark Review"}
                            </button>
                          ) : (
                            <button className="btn btn-sm" disabled={markingReviewId === s.id} onClick={() => startMarkForReview(s)}>
                              Mark for Review
                            </button>
                          )}
                          <button className="btn btn-sm" disabled={markingVerifiedId === s.id} onClick={() => markVerified(s)}>
                            {markingVerifiedId === s.id ? "Marking…" : "Mark Verified"}
                          </button>
                        </>
                      )}
                    </div>
                  </div>

                  {isEditing && coachChangeFrom?.id === s.id && (
                    <div className="notice" style={{ marginTop: 8, fontSize: 12.5 }}>
                      Recording a new head coach at <strong>{s.name}</strong>. Outgoing: {[coachChangeFrom.hc_first_name, coachChangeFrom.hc_last_name].filter(Boolean).join(" ") || "no name on file"}
                      {coachChangeFrom.hc_email ? ` · ${coachChangeFrom.hc_email}` : ""}
                      {coachChangeFrom.hc_cell ? ` · ${fmtPhone(coachChangeFrom.hc_cell)}` : ""}. Fields left blank below will be cleared, not carried over.
                    </div>
                  )}
                  {reviewDraftId === s.id && (
                    <div className="notice" style={{ marginTop: 8, fontSize: 12.5 }}>
                      <div style={{ marginBottom: 6 }}>What should the next person check on <strong>{s.name}</strong>? (optional)</div>
                      <input
                        value={reviewDraftNote}
                        onChange={(e) => setReviewDraftNote(e.target.value)}
                        placeholder="e.g. double-check this Twitter handle"
                        style={{ width: "100%", marginBottom: 8 }}
                      />
                      {markReviewError && <div style={{ color: "#b3261e", marginBottom: 8 }}>{markReviewError}</div>}
                      <div style={{ display: "flex", gap: 8 }}>
                        <button className="btn btn-sm btn-gold" disabled={markingReviewId === s.id} onClick={() => saveMarkForReview(s)}>
                          {markingReviewId === s.id ? "Saving…" : "Save"}
                        </button>
                        <button type="button" className="btn btn-sm" onClick={cancelMarkForReview} disabled={markingReviewId === s.id}>
                          Cancel
                        </button>
                      </div>
                    </div>
                  )}

                  {isEditing && (
                    <div style={{ background: "#f7f8fa", border: "1px solid #dde1e7", borderRadius: 8, padding: 10, marginTop: 8 }}>
                      <div className="grid grid-2" style={{ marginBottom: 8 }}>
                        {EDIT_FIELDS.map(([field, label]) => (
                          <div className="form-field" key={field} style={{ marginBottom: 0 }}>
                            <label>{label}</label>
                            <input value={editValues[field] || ""} onChange={(e) => setEditValues((prev) => ({ ...prev, [field]: e.target.value }))} />
                          </div>
                        ))}
                      </div>
                      <div style={{ marginBottom: 8 }}>
                        <button type="button" className="btn btn-sm" disabled={discovering} onClick={() => discoverMaxPreps(s)}>
                          {discovering ? "Searching…" : "Find MaxPreps page"}
                        </button>
                        {discoverError && <div style={{ fontSize: 12, color: "#b3261e", marginTop: 6 }}>{discoverError}</div>}
                        {suggestions.length > 0 && (
                          <div style={{ marginTop: 6, display: "flex", flexDirection: "column", gap: 4 }}>
                            {suggestions.map((sugg) => (
                              <button
                                type="button"
                                key={sugg.link}
                                className="btn btn-sm"
                                style={{ textAlign: "left", justifyContent: "flex-start", whiteSpace: "normal" }}
                                onClick={() => pickSuggestion(sugg.link)}
                              >
                                {sugg.title} — <span style={{ color: "#697386" }}>{sugg.link}</span>
                              </button>
                            ))}
                          </div>
                        )}
                        <button type="button" className="btn btn-sm" disabled={discoveringAthletics} onClick={() => discoverAthletics(s)} style={{ marginLeft: 6 }}>
                          {discoveringAthletics ? "Searching…" : "Find Athletics page"}
                        </button>
                        {discoverAthleticsError && <div style={{ fontSize: 12, color: "#b3261e", marginTop: 6 }}>{discoverAthleticsError}</div>}
                        {athleticsSuggestions.length > 0 && (
                          <div style={{ marginTop: 6, display: "flex", flexDirection: "column", gap: 4 }}>
                            {athleticsSuggestions.map((sugg) => (
                              <button
                                type="button"
                                key={sugg.link}
                                className="btn btn-sm"
                                style={{ textAlign: "left", justifyContent: "flex-start", whiteSpace: "normal" }}
                                onClick={() => pickAthleticsSuggestion(sugg.link)}
                              >
                                {sugg.title} — <span style={{ color: "#697386" }}>{sugg.link}</span>
                              </button>
                            ))}
                          </div>
                        )}
                        <button type="button" className="btn btn-sm" disabled={aiSuggesting} onClick={() => suggestCoachInfo(s)} style={{ marginLeft: 6 }}>
                          {aiSuggesting ? "Looking…" : "Suggest Coach Info (AI)"}
                        </button>
                        {aiSuggestError && <div style={{ fontSize: 12, color: "#b3261e", marginTop: 6 }}>{aiSuggestError}</div>}
                        {aiSuggestInfo && (
                          <div style={{ fontSize: 12, color: "#697386", marginTop: 6 }}>
                            AI suggestion ({aiSuggestInfo.confidence} confidence, from the {aiSuggestInfo.source}) filled into the fields below — review before saving.
                            {aiSuggestInfo.notes ? ` ${aiSuggestInfo.notes}` : ""}
                          </div>
                        )}
                        <button type="button" className="btn btn-sm" disabled={discoveringSocial} onClick={() => discoverSocial(s)} style={{ marginLeft: 6 }}>
                          {discoveringSocial ? "Searching…" : "Find Social Media"}
                        </button>
                        {discoverSocialError && <div style={{ fontSize: 12, color: "#b3261e", marginTop: 6 }}>{discoverSocialError}</div>}
                        {(socialSuggestions.twitter.length > 0 || socialSuggestions.facebook.length > 0 || socialSuggestions.instagram.length > 0) && (
                          <div style={{ marginTop: 6, display: "flex", flexDirection: "column", gap: 10 }}>
                            {socialSuggestions.twitter.length > 0 && (
                              <div>
                                <div style={{ fontSize: 11, fontWeight: 600, color: "#697386", marginBottom: 4 }}>TWITTER / X RESULTS</div>
                                <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                                  {socialSuggestions.twitter.map((sugg) => (
                                    <button type="button" key={sugg.link} className="btn btn-sm" style={{ textAlign: "left", justifyContent: "flex-start", whiteSpace: "normal" }} onClick={() => pickSocialSuggestion("hc_twitter", sugg.link)}>
                                      {sugg.title} — <span style={{ color: "#697386" }}>{sugg.link}</span>
                                    </button>
                                  ))}
                                </div>
                              </div>
                            )}
                            {socialSuggestions.facebook.length > 0 && (
                              <div>
                                <div style={{ fontSize: 11, fontWeight: 600, color: "#697386", marginBottom: 4 }}>FACEBOOK RESULTS</div>
                                <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                                  {socialSuggestions.facebook.map((sugg) => (
                                    <button type="button" key={sugg.link} className="btn btn-sm" style={{ textAlign: "left", justifyContent: "flex-start", whiteSpace: "normal" }} onClick={() => pickSocialSuggestion("hc_facebook", sugg.link)}>
                                      {sugg.title} — <span style={{ color: "#697386" }}>{sugg.link}</span>
                                    </button>
                                  ))}
                                </div>
                              </div>
                            )}
                            {socialSuggestions.instagram.length > 0 && (
                              <div>
                                <div style={{ fontSize: 11, fontWeight: 600, color: "#697386", marginBottom: 4 }}>INSTAGRAM RESULTS</div>
                                <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                                  {socialSuggestions.instagram.map((sugg) => (
                                    <button type="button" key={sugg.link} className="btn btn-sm" style={{ textAlign: "left", justifyContent: "flex-start", whiteSpace: "normal" }} onClick={() => pickSocialSuggestion("hc_instagram", sugg.link)}>
                                      {sugg.title} — <span style={{ color: "#697386" }}>{sugg.link}</span>
                                    </button>
                                  ))}
                                </div>
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                      {justSavedId === s.id && (
                        <div className="notice" style={{ marginBottom: 8, background: "#e6f4ea", color: "#1a7f37", borderColor: "#b7dfc4" }}>
                          ✓ Saved and marked verified. Make another change above, or Close when you&apos;re done.
                        </div>
                      )}
                      {saveError && <div className="notice danger" style={{ marginBottom: 8 }}>{saveError}</div>}
                      <div style={{ display: "flex", gap: 8 }}>
                        <button className="btn btn-sm btn-gold" disabled={saving === s.id} onClick={() => saveEdit(s)}>
                          {saving === s.id ? "Saving…" : coachChangeFrom?.id === s.id ? "Save Coach Change" : justSavedId === s.id ? "Save Again" : "Save & Mark Verified"}
                        </button>
                        <button type="button" className="btn btn-sm" onClick={cancelEdit} disabled={saving === s.id}>
                          {justSavedId === s.id ? "Close" : "Cancel"}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
            {needsRecheck.length > DISPLAY_CAP && (
              <div style={{ fontSize: 12, color: "#697386", marginTop: 6 }}>
                Showing the oldest {DISPLAY_CAP} of {needsRecheck.length.toLocaleString()} — download the CSV for the full list.
              </div>
            )}
          </>
        )}
      </div>
      <div className="card" style={{ marginBottom: 14 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: 8 }}>
          <div>
            <h3 style={{ marginBottom: 4 }}>Marked for Review ({reviewMarked.length})</h3>
            <p style={{ fontSize: 12.5, color: "#697386", marginTop: -2, marginBottom: 10 }}>
              Schools a reviewer bookmarked to come back to — an uncertain AI suggestion, a link that might belong to the wrong person, anything worth a second look. Not automated; these only show up here because someone clicked "Mark for Review." Most recently marked first.
            </p>
          </div>
          <button className="btn btn-sm" onClick={exportReviewMarked} disabled={reviewMarkedExporting || reviewMarked.length === 0}>
            {reviewMarkedExporting ? "Exporting…" : "Download CSV"}
          </button>
        </div>
        {reviewMarkedExportError && <div className="notice danger" style={{ marginBottom: 10 }}>{reviewMarkedExportError}</div>}
        {markReviewError && <div className="notice danger" style={{ marginBottom: 10 }}>{markReviewError}</div>}
        {loadingReviewMarked ? (
          <div className="empty-state">Loading…</div>
        ) : reviewMarked.length === 0 ? (
          <div className="empty-state">Nothing marked right now — click "Mark for Review" on any school to bookmark it here.</div>
        ) : (
          <>
            {reviewMarked.slice(0, DISPLAY_CAP).map((s) => {
              const isEditing = editingId === s.id;
              return (
                <div className="log-item" key={s.id} style={{ paddingBottom: 12 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: 8 }}>
                    <div>
                      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                        <strong>{s.name}</strong> — {s.city}, {s.state}
                        <span style={{ fontSize: 11, fontWeight: 600, color: confidenceColor(s.confidence_score ?? 0) }}>
                          {s.confidence_score ?? 0}% confidence
                        </span>
                        {recentCoachChangeBySchool.has(s.id) && (
                          <span className="badge" style={{ marginLeft: 8, color: "#1a7f37", background: "#e6f4ea" }}>
                            ✓ Coach changed {fmtRelativeTime(new Date(recentCoachChangeBySchool.get(s.id).changed_at))}
                          </span>
                        )}
                        {s.needs_review_marked_at && (
                          <span className="badge" style={{ marginLeft: 8, color: "#8a6100", background: "#fff4dc" }}>
                            🔖 Marked {fmtRelativeTime(new Date(s.needs_review_marked_at))}
                          </span>
                        )}
                      </div>
                      <div style={{ fontSize: 12, color: "#697386", marginTop: 2 }}>
                        {[s.hc_first_name, s.hc_last_name].filter(Boolean).join(" ") || "no coach name"}
                        {s.hc_email ? ` · ${s.hc_email}` : ""}
                        {s.hc_cell ? ` · ${fmtPhone(s.hc_cell)}` : ""}
                      </div>
                      {s.needs_review_note && (
                        <div style={{ fontSize: 12.5, color: "#8a6100", marginTop: 4, fontStyle: "italic" }}>
                          “{s.needs_review_note}”
                        </div>
                      )}
                    </div>
                    <div style={{ display: "flex", gap: 6 }}>
                      <Link href={`/schools/${s.id}`} className="btn btn-sm" target="_blank" rel="noopener noreferrer">Open Profile</Link>
                      {!isEditing && (
                        <>
                          <button className="btn btn-sm btn-primary" onClick={() => startEdit(s)}>Quick Fix</button>
                          <button className="btn btn-sm" onClick={() => startCoachChange(s)}>Mark Coach Change</button>
                          <button className="btn btn-sm" disabled={markingReviewId === s.id} onClick={() => unmarkForReview(s)}>
                            {markingReviewId === s.id ? "Updating…" : "Unmark Review"}
                          </button>
                        </>
                      )}
                    </div>
                  </div>

                  {isEditing && coachChangeFrom?.id === s.id && (
                    <div className="notice" style={{ marginTop: 8, fontSize: 12.5 }}>
                      Recording a new head coach at <strong>{s.name}</strong>. Outgoing: {[coachChangeFrom.hc_first_name, coachChangeFrom.hc_last_name].filter(Boolean).join(" ") || "no name on file"}
                      {coachChangeFrom.hc_email ? ` · ${coachChangeFrom.hc_email}` : ""}
                      {coachChangeFrom.hc_cell ? ` · ${fmtPhone(coachChangeFrom.hc_cell)}` : ""}. Fields left blank below will be cleared, not carried over.
                    </div>
                  )}

                  {isEditing && (
                    <div style={{ background: "#f7f8fa", border: "1px solid #dde1e7", borderRadius: 8, padding: 10, marginTop: 8 }}>
                      <div className="grid grid-2" style={{ marginBottom: 8 }}>
                        {EDIT_FIELDS.map(([field, label]) => (
                          <div className="form-field" key={field} style={{ marginBottom: 0 }}>
                            <label>{label}</label>
                            <input value={editValues[field] || ""} onChange={(e) => setEditValues((prev) => ({ ...prev, [field]: e.target.value }))} />
                          </div>
                        ))}
                      </div>
                      <div style={{ marginBottom: 8 }}>
                        <button type="button" className="btn btn-sm" disabled={discovering} onClick={() => discoverMaxPreps(s)}>
                          {discovering ? "Searching…" : "Find MaxPreps page"}
                        </button>
                        {discoverError && <div style={{ fontSize: 12, color: "#b3261e", marginTop: 6 }}>{discoverError}</div>}
                        {suggestions.length > 0 && (
                          <div style={{ marginTop: 6, display: "flex", flexDirection: "column", gap: 4 }}>
                            {suggestions.map((sugg) => (
                              <button type="button" key={sugg.link} className="btn btn-sm" style={{ textAlign: "left", justifyContent: "flex-start", whiteSpace: "normal" }} onClick={() => pickSuggestion(sugg.link)}>
                                {sugg.title} — <span style={{ color: "#697386" }}>{sugg.link}</span>
                              </button>
                            ))}
                          </div>
                        )}
                        <button type="button" className="btn btn-sm" disabled={discoveringAthletics} onClick={() => discoverAthletics(s)} style={{ marginLeft: 6 }}>
                          {discoveringAthletics ? "Searching…" : "Find Athletics page"}
                        </button>
                        {discoverAthleticsError && <div style={{ fontSize: 12, color: "#b3261e", marginTop: 6 }}>{discoverAthleticsError}</div>}
                        {athleticsSuggestions.length > 0 && (
                          <div style={{ marginTop: 6, display: "flex", flexDirection: "column", gap: 4 }}>
                            {athleticsSuggestions.map((sugg) => (
                              <button type="button" key={sugg.link} className="btn btn-sm" style={{ textAlign: "left", justifyContent: "flex-start", whiteSpace: "normal" }} onClick={() => pickAthleticsSuggestion(sugg.link)}>
                                {sugg.title} — <span style={{ color: "#697386" }}>{sugg.link}</span>
                              </button>
                            ))}
                          </div>
                        )}
                        <button type="button" className="btn btn-sm" disabled={aiSuggesting} onClick={() => suggestCoachInfo(s)} style={{ marginLeft: 6 }}>
                          {aiSuggesting ? "Looking…" : "Suggest Coach Info (AI)"}
                        </button>
                        {aiSuggestError && <div style={{ fontSize: 12, color: "#b3261e", marginTop: 6 }}>{aiSuggestError}</div>}
                        {aiSuggestInfo && (
                          <div style={{ fontSize: 12, color: "#697386", marginTop: 6 }}>
                            AI suggestion ({aiSuggestInfo.confidence} confidence, from the {aiSuggestInfo.source}) filled into the fields below — review before saving.
                            {aiSuggestInfo.notes ? ` ${aiSuggestInfo.notes}` : ""}
                          </div>
                        )}
                        <button type="button" className="btn btn-sm" disabled={discoveringSocial} onClick={() => discoverSocial(s)} style={{ marginLeft: 6 }}>
                          {discoveringSocial ? "Searching…" : "Find Social Media"}
                        </button>
                        {discoverSocialError && <div style={{ fontSize: 12, color: "#b3261e", marginTop: 6 }}>{discoverSocialError}</div>}
                        {(socialSuggestions.twitter.length > 0 || socialSuggestions.facebook.length > 0 || socialSuggestions.instagram.length > 0) && (
                          <div style={{ marginTop: 6, display: "flex", flexDirection: "column", gap: 10 }}>
                            {socialSuggestions.twitter.length > 0 && (
                              <div>
                                <div style={{ fontSize: 11, fontWeight: 600, color: "#697386", marginBottom: 4 }}>TWITTER / X RESULTS</div>
                                <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                                  {socialSuggestions.twitter.map((sugg) => (
                                    <button type="button" key={sugg.link} className="btn btn-sm" style={{ textAlign: "left", justifyContent: "flex-start", whiteSpace: "normal" }} onClick={() => pickSocialSuggestion("hc_twitter", sugg.link)}>
                                      {sugg.title} — <span style={{ color: "#697386" }}>{sugg.link}</span>
                                    </button>
                                  ))}
                                </div>
                              </div>
                            )}
                            {socialSuggestions.facebook.length > 0 && (
                              <div>
                                <div style={{ fontSize: 11, fontWeight: 600, color: "#697386", marginBottom: 4 }}>FACEBOOK RESULTS</div>
                                <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                                  {socialSuggestions.facebook.map((sugg) => (
                                    <button type="button" key={sugg.link} className="btn btn-sm" style={{ textAlign: "left", justifyContent: "flex-start", whiteSpace: "normal" }} onClick={() => pickSocialSuggestion("hc_facebook", sugg.link)}>
                                      {sugg.title} — <span style={{ color: "#697386" }}>{sugg.link}</span>
                                    </button>
                                  ))}
                                </div>
                              </div>
                            )}
                            {socialSuggestions.instagram.length > 0 && (
                              <div>
                                <div style={{ fontSize: 11, fontWeight: 600, color: "#697386", marginBottom: 4 }}>INSTAGRAM RESULTS</div>
                                <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                                  {socialSuggestions.instagram.map((sugg) => (
                                    <button type="button" key={sugg.link} className="btn btn-sm" style={{ textAlign: "left", justifyContent: "flex-start", whiteSpace: "normal" }} onClick={() => pickSocialSuggestion("hc_instagram", sugg.link)}>
                                      {sugg.title} — <span style={{ color: "#697386" }}>{sugg.link}</span>
                                    </button>
                                  ))}
                                </div>
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                      {justSavedId === s.id && (
                        <div className="notice" style={{ marginBottom: 8, background: "#e6f4ea", color: "#1a7f37", borderColor: "#b7dfc4" }}>
                          ✓ Saved and marked verified. Make another change above, or Close when you&apos;re done.
                        </div>
                      )}
                      {saveError && <div className="notice danger" style={{ marginBottom: 8 }}>{saveError}</div>}
                      <div style={{ display: "flex", gap: 8 }}>
                        <button className="btn btn-sm btn-gold" disabled={saving === s.id} onClick={() => saveEdit(s)}>
                          {saving === s.id ? "Saving…" : coachChangeFrom?.id === s.id ? "Save Coach Change" : justSavedId === s.id ? "Save Again" : "Save & Mark Verified"}
                        </button>
                        <button type="button" className="btn btn-sm" onClick={cancelEdit} disabled={saving === s.id}>
                          {justSavedId === s.id ? "Close" : "Cancel"}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
            {reviewMarked.length > DISPLAY_CAP && (
              <div style={{ fontSize: 12, color: "#697386", marginTop: 6 }}>
                Showing the most recently marked {DISPLAY_CAP} of {reviewMarked.length.toLocaleString()}.
              </div>
            )}
          </>
        )}
      </div>

      <div className="card" style={{ marginBottom: 14 }}>
        <h3 style={{ marginBottom: 4 }}>Bulk Mark Verified</h3>
        <p style={{ fontSize: 12.5, color: "#697386", marginTop: -2, marginBottom: 10 }}>
          Already confirmed a batch of schools some other way — a trusted external roster, a phone-verified list? Upload a simple list (one school per row: <code>school_id</code> preferred, or{" "}
          <code>school_name</code> + <code>state</code>) and mark them all verified at once. No field changes, no editing — just a confirmation.
        </p>
        {bulkVerifyError && <div className="notice danger" style={{ marginBottom: 10 }}>{bulkVerifyError}</div>}
        <input ref={bulkVerifyInputRef} type="file" accept=".csv" onChange={handleBulkVerifyFile} disabled={bulkVerifyParsing || bulkVerifyApplying} />
        {bulkVerifyParsing && <div className="empty-state" style={{ marginTop: 8 }}>Reading {bulkVerifyFileName}…</div>}

        {bulkVerifyApplyResult && (
          <div className="notice" style={{ marginTop: 10 }}>
            Marked {bulkVerifyApplyResult.count} school{bulkVerifyApplyResult.count === 1 ? "" : "s"} verified.
          </div>
        )}

        {(bulkVerifyMatched.length > 0 || bulkVerifyUnmatched.length > 0) && !bulkVerifyApplyResult && (
          <div style={{ marginTop: 10 }}>
            <div className="grid grid-2" style={{ marginBottom: 10 }}>
              <div className="stat-card">
                <div className="label">Matched</div>
                <div className="num">{bulkVerifyMatched.length}</div>
                <div className="sub">will be marked verified</div>
              </div>
              <div className="stat-card">
                <div className="label">Unmatched rows</div>
                <div className="num">{bulkVerifyUnmatched.length}</div>
                <div className="sub">need school_id or name+state</div>
              </div>
            </div>

            {bulkVerifyApplyError && <div className="notice danger" style={{ marginBottom: 10 }}>{bulkVerifyApplyError}</div>}

            {bulkVerifyUnmatched.length > 0 && (
              <div className="notice danger" style={{ marginBottom: 10 }}>
                <strong>{bulkVerifyUnmatched.length} row(s) could not be matched:</strong>
                <div style={{ maxHeight: 140, overflow: "auto", marginTop: 6 }}>
                  {bulkVerifyUnmatched.slice(0, 50).map((u, i) => (
                    <div key={i} style={{ fontSize: 12, padding: "3px 0" }}>{u.row}: {u.reason}</div>
                  ))}
                  {bulkVerifyUnmatched.length > 50 && <div style={{ fontSize: 12 }}>…and {bulkVerifyUnmatched.length - 50} more.</div>}
                </div>
              </div>
            )}

            {bulkVerifyMatched.length > 0 && (
              <>
                <div style={{ maxHeight: 220, overflow: "auto", marginBottom: 10 }}>
                  {bulkVerifyMatched.slice(0, 100).map((s) => (
                    <div key={s.id} style={{ fontSize: 12.5, padding: "4px 0", borderBottom: "1px solid #eee" }}>
                      <strong>{s.name}</strong> — {s.city}, {s.state}
                    </div>
                  ))}
                  {bulkVerifyMatched.length > 100 && <div style={{ fontSize: 12, color: "#697386", marginTop: 6 }}>…and {bulkVerifyMatched.length - 100} more.</div>}
                </div>
                <button className="btn btn-sm btn-gold" onClick={applyBulkVerify} disabled={bulkVerifyApplying}>
                  {bulkVerifyApplying ? bulkVerifyApplyStatus || "Verifying…" : `Mark ${bulkVerifyMatched.length} School${bulkVerifyMatched.length === 1 ? "" : "s"} Verified`}
                </button>
              </>
            )}
          </div>
        )}
      </div>

      <div className="card" style={{ marginBottom: 14 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: 8 }}>
          <div>
            <h3 style={{ marginBottom: 4 }}>Flagged as Possibly Outdated ({flaggedQueue.length})</h3>
            <p style={{ fontSize: 12.5, color: "#697386", marginTop: -2, marginBottom: 10 }}>
              Reported by coaches browsing the database, or raised automatically by Coach-Change Radar — surfaces here immediately, no scan needed.
            </p>
          </div>
          <button className="btn btn-sm" onClick={exportFlaggedQueue} disabled={flaggedExporting || flaggedQueue.length === 0}>
            {flaggedExporting ? "Exporting…" : "Download CSV"}
          </button>
        </div>
        {flaggedExportError && <div className="notice danger" style={{ marginBottom: 10 }}>{flaggedExportError}</div>}
        {flagActionError && <div className="notice danger" style={{ marginBottom: 10 }}>{flagActionError}</div>}
        {loadingFlags ? (
          <div className="empty-state">Loading…</div>
        ) : flaggedQueue.length === 0 ? (
          <div className="empty-state">Nothing flagged right now. Coaches can flag a listing from any school profile page.</div>
        ) : (
          flaggedQueue.map((flag) => {
            const s = flag.schools;
            const isEditing = editingId === s?.id;
            const isAutomated = isAutomatedFlag(flag.reason);
            return (
              <div className="log-item" key={flag.id} style={{ paddingBottom: 12 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: 8 }}>
                  <div>
                    <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                      <strong>{s?.name}</strong> — {s?.city}, {s?.state}
                      <span
                        className={isAutomated ? "badge badge-unverified" : "badge"}
                        style={isAutomated ? undefined : { background: "#e8ebf0", color: "#42506b" }}
                      >
                        {isAutomated ? "Automated · Coach-Change Radar" : "Manual flag"}
                      </span>
                      {s && (
                        <>
                          <span style={{ fontSize: 11, fontWeight: 600, color: confidenceColor(s.confidence_score ?? 0) }}>
                            {s.confidence_score ?? 0}% confidence
                          </span>
                          {recentCoachChangeBySchool.has(s.id) && (
                            <span className="badge" style={{ marginLeft: 8, color: "#1a7f37", background: "#e6f4ea" }}>
                              ✓ Coach changed {fmtRelativeTime(new Date(recentCoachChangeBySchool.get(s.id).changed_at))}
                            </span>
                          )}
                          {s.needs_review && (
                            <span className="badge" style={{ marginLeft: 8, color: "#8a6100", background: "#fff4dc" }} title={s.needs_review_note || "Marked for review"}>
                              🔖 Marked for review
                            </span>
                          )}
                        </>
                      )}
                    </div>
                    <div style={{ fontSize: 12, color: "#697386", marginTop: 2 }}>
                      Flagged {new Date(flag.created_at).toLocaleDateString()} by {flag.colleges?.name || "an HS coach account"}
                      {flag.reason ? ` — "${flag.reason}"` : ""}
                    </div>
                    <div style={{ fontSize: 12, color: "#697386", marginTop: 2 }}>
                      Currently: {[s?.hc_first_name, s?.hc_last_name].filter(Boolean).join(" ") || "no name"}
                      {s?.hc_email ? ` · ${s.hc_email}` : ""}
                      {s?.hc_cell ? ` · ${fmtPhone(s.hc_cell)}` : ""}
                    </div>
                  </div>
                  <div style={{ display: "flex", gap: 6 }}>
                    <Link href={`/schools/${flag.school_id}`} className="btn btn-sm" target="_blank" rel="noopener noreferrer">Open Profile</Link>
                    {!isEditing && s && (
                      <>
                        <button className="btn btn-sm btn-primary" onClick={() => startEdit(s)}>Quick Fix</button>
                        <button className="btn btn-sm" onClick={() => startCoachChange(s)}>Mark Coach Change</button>
                        {s.needs_review ? (
                          <button className="btn btn-sm" disabled={markingReviewId === s.id} onClick={() => unmarkForReview(s)}>
                            {markingReviewId === s.id ? "Updating…" : "Unmark Review"}
                          </button>
                        ) : (
                          <button className="btn btn-sm" disabled={markingReviewId === s.id} onClick={() => startMarkForReview(s)}>
                            Mark for Review
                          </button>
                        )}
                      </>
                    )}
                    <button className="btn btn-sm" disabled={flagActionId === flag.id} onClick={() => confirmAccurate(flag)}>
                      {flagActionId === flag.id ? "Saving…" : "Confirm accurate"}
                    </button>
                  </div>
                </div>

                {isEditing && s && coachChangeFrom?.id === s.id && (
                  <div className="notice" style={{ marginTop: 8, fontSize: 12.5 }}>
                    Recording a new head coach at <strong>{s.name}</strong>. Outgoing: {[coachChangeFrom.hc_first_name, coachChangeFrom.hc_last_name].filter(Boolean).join(" ") || "no name on file"}
                    {coachChangeFrom.hc_email ? ` · ${coachChangeFrom.hc_email}` : ""}
                    {coachChangeFrom.hc_cell ? ` · ${fmtPhone(coachChangeFrom.hc_cell)}` : ""}. Fields left blank below will be cleared, not carried over.
                  </div>
                )}
                {s && reviewDraftId === s.id && (
                  <div className="notice" style={{ marginTop: 8, fontSize: 12.5 }}>
                    <div style={{ marginBottom: 6 }}>What should the next person check on <strong>{s.name}</strong>? (optional)</div>
                    <input
                      value={reviewDraftNote}
                      onChange={(e) => setReviewDraftNote(e.target.value)}
                      placeholder="e.g. double-check this Twitter handle"
                      style={{ width: "100%", marginBottom: 8 }}
                    />
                    {markReviewError && <div style={{ color: "#b3261e", marginBottom: 8 }}>{markReviewError}</div>}
                    <div style={{ display: "flex", gap: 8 }}>
                      <button className="btn btn-sm btn-gold" disabled={markingReviewId === s.id} onClick={() => saveMarkForReview(s)}>
                        {markingReviewId === s.id ? "Saving…" : "Save"}
                      </button>
                      <button type="button" className="btn btn-sm" onClick={cancelMarkForReview} disabled={markingReviewId === s.id}>
                        Cancel
                      </button>
                    </div>
                  </div>
                )}

                {isEditing && s && (
                  <div style={{ background: "#f7f8fa", border: "1px solid #dde1e7", borderRadius: 8, padding: 10, marginTop: 8 }}>
                    <div className="grid grid-2" style={{ marginBottom: 8 }}>
                      {EDIT_FIELDS.map(([field, label]) => (
                        <div className="form-field" key={field} style={{ marginBottom: 0 }}>
                          <label>{label}</label>
                          <input value={editValues[field] || ""} onChange={(e) => setEditValues((prev) => ({ ...prev, [field]: e.target.value }))} />
                        </div>
                      ))}
                    </div>
                    <div style={{ marginBottom: 8 }}>
                      <button type="button" className="btn btn-sm" disabled={discovering} onClick={() => discoverMaxPreps(s)}>
                        {discovering ? "Searching…" : "Find MaxPreps page"}
                      </button>
                      {discoverError && <div style={{ fontSize: 12, color: "#b3261e", marginTop: 6 }}>{discoverError}</div>}
                      {suggestions.length > 0 && (
                        <div style={{ marginTop: 6, display: "flex", flexDirection: "column", gap: 4 }}>
                          {suggestions.map((sugg) => (
                            <button
                              type="button"
                              key={sugg.link}
                              className="btn btn-sm"
                              style={{ textAlign: "left", justifyContent: "flex-start", whiteSpace: "normal" }}
                              onClick={() => pickSuggestion(sugg.link)}
                            >
                              {sugg.title} — <span style={{ color: "#697386" }}>{sugg.link}</span>
                            </button>
                          ))}
                        </div>
                      )}
                      <button type="button" className="btn btn-sm" disabled={discoveringAthletics} onClick={() => discoverAthletics(s)} style={{ marginLeft: 6 }}>
                        {discoveringAthletics ? "Searching…" : "Find Athletics page"}
                      </button>
                      {discoverAthleticsError && <div style={{ fontSize: 12, color: "#b3261e", marginTop: 6 }}>{discoverAthleticsError}</div>}
                      {athleticsSuggestions.length > 0 && (
                        <div style={{ marginTop: 6, display: "flex", flexDirection: "column", gap: 4 }}>
                          {athleticsSuggestions.map((sugg) => (
                            <button
                              type="button"
                              key={sugg.link}
                              className="btn btn-sm"
                              style={{ textAlign: "left", justifyContent: "flex-start", whiteSpace: "normal" }}
                              onClick={() => pickAthleticsSuggestion(sugg.link)}
                            >
                              {sugg.title} — <span style={{ color: "#697386" }}>{sugg.link}</span>
                            </button>
                          ))}
                        </div>
                      )}
                      <button type="button" className="btn btn-sm" disabled={aiSuggesting} onClick={() => suggestCoachInfo(s)} style={{ marginLeft: 6 }}>
                        {aiSuggesting ? "Looking…" : "Suggest Coach Info (AI)"}
                      </button>
                      {aiSuggestError && <div style={{ fontSize: 12, color: "#b3261e", marginTop: 6 }}>{aiSuggestError}</div>}
                      {aiSuggestInfo && (
                        <div style={{ fontSize: 12, color: "#697386", marginTop: 6 }}>
                          AI suggestion ({aiSuggestInfo.confidence} confidence, from the {aiSuggestInfo.source}) filled into the fields below — review before saving.
                          {aiSuggestInfo.notes ? ` ${aiSuggestInfo.notes}` : ""}
                        </div>
                      )}
                      <button type="button" className="btn btn-sm" disabled={discoveringSocial} onClick={() => discoverSocial(s)} style={{ marginLeft: 6 }}>
                        {discoveringSocial ? "Searching…" : "Find Social Media"}
                      </button>
                      {discoverSocialError && <div style={{ fontSize: 12, color: "#b3261e", marginTop: 6 }}>{discoverSocialError}</div>}
                      {(socialSuggestions.twitter.length > 0 || socialSuggestions.facebook.length > 0 || socialSuggestions.instagram.length > 0) && (
                        <div style={{ marginTop: 6, display: "flex", flexDirection: "column", gap: 10 }}>
                          {socialSuggestions.twitter.length > 0 && (
                            <div>
                              <div style={{ fontSize: 11, fontWeight: 600, color: "#697386", marginBottom: 4 }}>TWITTER / X RESULTS</div>
                              <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                                {socialSuggestions.twitter.map((sugg) => (
                                  <button type="button" key={sugg.link} className="btn btn-sm" style={{ textAlign: "left", justifyContent: "flex-start", whiteSpace: "normal" }} onClick={() => pickSocialSuggestion("hc_twitter", sugg.link)}>
                                    {sugg.title} — <span style={{ color: "#697386" }}>{sugg.link}</span>
                                  </button>
                                ))}
                              </div>
                            </div>
                          )}
                          {socialSuggestions.facebook.length > 0 && (
                            <div>
                              <div style={{ fontSize: 11, fontWeight: 600, color: "#697386", marginBottom: 4 }}>FACEBOOK RESULTS</div>
                              <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                                {socialSuggestions.facebook.map((sugg) => (
                                  <button type="button" key={sugg.link} className="btn btn-sm" style={{ textAlign: "left", justifyContent: "flex-start", whiteSpace: "normal" }} onClick={() => pickSocialSuggestion("hc_facebook", sugg.link)}>
                                    {sugg.title} — <span style={{ color: "#697386" }}>{sugg.link}</span>
                                  </button>
                                ))}
                              </div>
                            </div>
                          )}
                          {socialSuggestions.instagram.length > 0 && (
                            <div>
                              <div style={{ fontSize: 11, fontWeight: 600, color: "#697386", marginBottom: 4 }}>INSTAGRAM RESULTS</div>
                              <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                                {socialSuggestions.instagram.map((sugg) => (
                                  <button type="button" key={sugg.link} className="btn btn-sm" style={{ textAlign: "left", justifyContent: "flex-start", whiteSpace: "normal" }} onClick={() => pickSocialSuggestion("hc_instagram", sugg.link)}>
                                    {sugg.title} — <span style={{ color: "#697386" }}>{sugg.link}</span>
                                  </button>
                                ))}
                              </div>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                    {justSavedId === s.id && (
                      <div className="notice" style={{ marginBottom: 8, background: "#e6f4ea", color: "#1a7f37", borderColor: "#b7dfc4" }}>
                        ✓ Saved and marked verified. Make another change above, or Close when you&apos;re done.
                      </div>
                    )}
                    {saveError && <div className="notice danger" style={{ marginBottom: 8 }}>{saveError}</div>}
                    <div style={{ display: "flex", gap: 8 }}>
                      <button className="btn btn-sm btn-gold" disabled={saving === s.id} onClick={() => saveEdit(s)}>
                        {saving === s.id ? "Saving…" : coachChangeFrom?.id === s.id ? "Save Coach Change" : justSavedId === s.id ? "Save Again" : "Save & Mark Verified"}
                      </button>
                      <button type="button" className="btn btn-sm" onClick={cancelEdit} disabled={saving === s.id}>
                        {justSavedId === s.id ? "Close" : "Cancel"}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      {scanError && <div className="notice danger" style={{ marginBottom: 14 }}>{scanError}</div>}

      {!result && !scanning && (
        <div className="card">
          <div className="empty-state">Click &quot;Scan Database&quot; to build the review queue. This checks all ~14,600 schools client-side and doesn&apos;t change anything until you fix a record.</div>
        </div>
      )}

      {result && (
        <>
          <div className="grid grid-4" style={{ marginBottom: 14 }}>
            <div className="card stat-card">
              <div className="label">Actionable Issues</div>
              <div className="num">{result.totalFlagged.toLocaleString()}</div>
              <div className="sub">of {result.totalScanned.toLocaleString()} schools scanned</div>
            </div>
            <div className="card stat-card">
              <div className="label">No Contact Info</div>
              <div className="num">{(result.counts.no_contact || 0).toLocaleString()}</div>
              <div className="sub">completely unreachable</div>
            </div>
            <div className="card stat-card">
              <div className="label">Malformed Email/Phone</div>
              <div className="num">{((result.counts.bad_email || 0) + (result.counts.bad_cell || 0) + (result.counts.bad_office || 0)).toLocaleString()}</div>
              <div className="sub">likely to bounce or misdial</div>
            </div>
            <div className="card stat-card">
              <div className="label">Never Verified</div>
              <div className="num">{(result.counts.never_verified || 0).toLocaleString()}</div>
              <div className="sub">background count, not in the queue below</div>
            </div>
          </div>

          <div className="filters" style={{ alignItems: "center" }}>
            {FILTERS.map((f) => (
              <button
                key={f.key}
                className="btn btn-sm"
                style={filter === f.key ? { background: "#0b1f3a", color: "#fff", borderColor: "#0b1f3a" } : undefined}
                onClick={() => setFilter(f.key)}
              >
                {f.label}
                {f.key !== "all" && result.counts[f.key] ? ` (${result.counts[f.key]})` : ""}
              </button>
            ))}
            <select value={sortBy} onChange={(e) => setSortBy(e.target.value)} style={{ marginLeft: "auto" }}>
              {SORTS.map((s) => (
                <option key={s.key} value={s.key}>
                  {s.label}
                </option>
              ))}
            </select>
          </div>

          <div className="card">
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: 8, marginBottom: 4 }}>
              <h3 style={{ marginBottom: 4 }}>
                Review Queue {visibleTotal > DISPLAY_CAP ? `— showing top ${DISPLAY_CAP} of ${visibleTotal}` : `(${visibleTotal})`}
              </h3>
              <button className="btn btn-sm" onClick={exportIssuesCsv} disabled={exportingIssues || result.flagged.length === 0}>
                {exportingIssues ? "Exporting…" : "Download CSV"}
              </button>
            </div>
            {exportIssuesError && <div className="notice danger" style={{ marginBottom: 10 }}>{exportIssuesError}</div>}

            <div style={{ background: "#f7f8fa", border: "1px solid #dde1e7", borderRadius: 8, padding: 10, marginBottom: 14 }}>
              <div style={{ fontWeight: 600, marginBottom: 4 }}>Upload corrected CSV</div>
              <p style={{ fontSize: 12.5, color: "#697386", marginTop: 0, marginBottom: 8 }}>
                Edit the downloaded file in Excel or Sheets, then re-upload it here to apply corrections in bulk. Matches rows on <code>school_id</code> (preferred) or <code>school_name</code> + <code>state</code> (+ <code>city</code> to break ties). Reads <code>hc_first_name, hc_last_name, hc_email, hc_cell, hc_office, hc_twitter, hc_facebook, maxpreps_url</code> — blank cells are left unchanged, and any other column is ignored.
              </p>
              <input ref={uploadInputRef} type="file" accept=".csv" onChange={handleUploadFile} disabled={uploadParsing || uploadApplying} />
              {uploadParsing && <div className="empty-state" style={{ marginTop: 8 }}>Reading {uploadFileName}…</div>}
              {uploadError && <div className="notice danger" style={{ marginTop: 8 }}>{uploadError}</div>}

              {uploadApplyResult && (
                <div className="notice" style={{ marginTop: 8 }}>
                  Applied {uploadApplyResult.fields} field{uploadApplyResult.fields === 1 ? "" : "s"} across {uploadApplyResult.schools} school{uploadApplyResult.schools === 1 ? "" : "s"}.
                </div>
              )}

              {(uploadPreview.length > 0 || uploadUnmatched.length > 0 || uploadUnchanged > 0) && (
                <div style={{ marginTop: 10 }}>
                  <div className="grid grid-3" style={{ marginBottom: 10 }}>
                    <div className="stat-card">
                      <div className="label">Schools to update</div>
                      <div className="num">{uploadPreview.length}</div>
                      <div className="sub">{uploadPreview.reduce((sum, r) => sum + r.fields.length, 0)} field(s) changing</div>
                    </div>
                    <div className="stat-card">
                      <div className="label">Already up to date</div>
                      <div className="num">{uploadUnchanged}</div>
                      <div className="sub">no differences found</div>
                    </div>
                    <div className="stat-card">
                      <div className="label">Unmatched rows</div>
                      <div className="num">{uploadUnmatched.length}</div>
                      <div className="sub">need school_id or name+state</div>
                    </div>
                  </div>

                  {uploadApplyError && <div className="notice danger" style={{ marginBottom: 10 }}>{uploadApplyError}</div>}

                  {uploadUnmatched.length > 0 && (
                    <div className="notice danger" style={{ marginBottom: 10 }}>
                      <strong>{uploadUnmatched.length} row(s) could not be matched:</strong>
                      <div style={{ maxHeight: 140, overflow: "auto", marginTop: 6 }}>
                        {uploadUnmatched.slice(0, 50).map((u, i) => (
                          <div key={i} style={{ fontSize: 12, padding: "3px 0" }}>{u.row}: {u.reason}</div>
                        ))}
                        {uploadUnmatched.length > 50 && <div style={{ fontSize: 12 }}>…and {uploadUnmatched.length - 50} more.</div>}
                      </div>
                    </div>
                  )}

                  {uploadPreview.length > 0 && (
                    <>
                      <div style={{ maxHeight: 260, overflow: "auto", marginBottom: 10 }}>
                        {uploadPreview.slice(0, 100).map((row) => (
                          <div key={row.id} style={{ fontSize: 12.5, padding: "6px 0", borderBottom: "1px solid #eee" }}>
                            <strong>{row.name}</strong> — {row.city}, {row.state}
                            <div style={{ color: "#697386", marginTop: 2 }}>
                              {row.fields.map((f) => `${f.label}: "${f.old}" → "${f.new}"`).join("  ·  ")}
                            </div>
                          </div>
                        ))}
                        {uploadPreview.length > 100 && <div style={{ fontSize: 12, color: "#697386", marginTop: 6 }}>…and {uploadPreview.length - 100} more.</div>}
                      </div>
                      <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                        <button className="btn btn-sm btn-gold" onClick={applyUpload} disabled={uploadApplying}>
                          {uploadApplying ? "Applying…" : `Apply ${uploadPreview.length} Change${uploadPreview.length === 1 ? "" : "s"}`}
                        </button>
                        <button type="button" className="btn btn-sm" onClick={resetUpload} disabled={uploadApplying}>
                          Cancel
                        </button>
                        {uploadApplyStatus && <span style={{ fontSize: 12, color: "#697386" }}>{uploadApplyStatus}</span>}
                      </div>
                    </>
                  )}
                </div>
              )}
            </div>

            {saveError && <div className="notice danger" style={{ margin: "8px 0" }}>{saveError}</div>}
            {markVerifiedError && <div className="notice danger" style={{ margin: "8px 0" }}>{markVerifiedError}</div>}
            {visibleRows.length === 0 ? (
              <div className="empty-state">Nothing in this filter — nice work.</div>
            ) : (
              visibleRows.map((row) => {
                const s = row.school;
                const isEditing = editingId === s.id;
                return (
                  <div className="log-item" key={s.id} style={{ paddingBottom: 12 }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: 8 }}>
                      <div>
                        <strong>{s.name}</strong> — {s.city}, {s.state}
                        <span style={{ fontSize: 11, fontWeight: 600, color: confidenceColor(s.confidence_score ?? 0), marginLeft: 8 }}>
                          {s.confidence_score ?? 0}% confidence
                        </span>
                        {recentCoachChangeBySchool.has(s.id) && (
                          <span className="badge" style={{ marginLeft: 8, color: "#1a7f37", background: "#e6f4ea" }}>
                            ✓ Coach changed {fmtRelativeTime(new Date(recentCoachChangeBySchool.get(s.id).changed_at))}
                          </span>
                        )}
                        {s.needs_review && (
                          <span className="badge" style={{ marginLeft: 8, color: "#8a6100", background: "#fff4dc" }} title={s.needs_review_note || "Marked for review"}>
                            🔖 Marked for review
                          </span>
                        )}
                        <div style={{ marginTop: 4, display: "flex", flexWrap: "wrap", gap: 6 }}>
                          {row.issues
                            .filter((iss) => iss.actionable)
                            .map((iss) => (
                              <span key={iss.code} className={iss.severity === "critical" ? "badge badge-private" : "badge badge-unverified"}>
                                {iss.label}
                              </span>
                            ))}
                        </div>
                      </div>
                      <div style={{ display: "flex", gap: 6 }}>
                        <Link href={`/schools/${s.id}`} className="btn btn-sm" target="_blank" rel="noopener noreferrer">Open Profile</Link>
                        {!isEditing && (
                          <>
                            <button className="btn btn-sm btn-primary" onClick={() => startEdit(s)}>Quick Fix</button>
                            <button className="btn btn-sm" onClick={() => startCoachChange(s)}>Mark Coach Change</button>
                            {s.needs_review ? (
                              <button className="btn btn-sm" disabled={markingReviewId === s.id} onClick={() => unmarkForReview(s)}>
                                {markingReviewId === s.id ? "Updating…" : "Unmark Review"}
                              </button>
                            ) : (
                              <button className="btn btn-sm" disabled={markingReviewId === s.id} onClick={() => startMarkForReview(s)}>
                                Mark for Review
                              </button>
                            )}
                            <button className="btn btn-sm" disabled={markingVerifiedId === s.id} onClick={() => markVerified(s)}>
                              {markingVerifiedId === s.id ? "Marking…" : "Mark Verified"}
                            </button>
                          </>
                        )}
                      </div>
                    </div>

                    {isEditing && coachChangeFrom?.id === s.id && (
                      <div className="notice" style={{ marginTop: 8, fontSize: 12.5 }}>
                        Recording a new head coach at <strong>{s.name}</strong>. Outgoing: {[coachChangeFrom.hc_first_name, coachChangeFrom.hc_last_name].filter(Boolean).join(" ") || "no name on file"}
                        {coachChangeFrom.hc_email ? ` · ${coachChangeFrom.hc_email}` : ""}
                        {coachChangeFrom.hc_cell ? ` · ${fmtPhone(coachChangeFrom.hc_cell)}` : ""}. Fields left blank below will be cleared, not carried over.
                      </div>
                    )}
                    {reviewDraftId === s.id && (
                      <div className="notice" style={{ marginTop: 8, fontSize: 12.5 }}>
                        <div style={{ marginBottom: 6 }}>What should the next person check on <strong>{s.name}</strong>? (optional)</div>
                        <input
                          value={reviewDraftNote}
                          onChange={(e) => setReviewDraftNote(e.target.value)}
                          placeholder="e.g. double-check this Twitter handle"
                          style={{ width: "100%", marginBottom: 8 }}
                        />
                        {markReviewError && <div style={{ color: "#b3261e", marginBottom: 8 }}>{markReviewError}</div>}
                        <div style={{ display: "flex", gap: 8 }}>
                          <button className="btn btn-sm btn-gold" disabled={markingReviewId === s.id} onClick={() => saveMarkForReview(s)}>
                            {markingReviewId === s.id ? "Saving…" : "Save"}
                          </button>
                          <button type="button" className="btn btn-sm" onClick={cancelMarkForReview} disabled={markingReviewId === s.id}>
                            Cancel
                          </button>
                        </div>
                      </div>
                    )}

                    {isEditing && (
                      <div style={{ background: "#f7f8fa", border: "1px solid #dde1e7", borderRadius: 8, padding: 10, marginTop: 8 }}>
                        <div className="grid grid-2" style={{ marginBottom: 8 }}>
                          {EDIT_FIELDS.map(([field, label]) => (
                            <div className="form-field" key={field} style={{ marginBottom: 0 }}>
                              <label>{label}</label>
                              <input
                                value={editValues[field] || ""}
                                onChange={(e) => setEditValues((prev) => ({ ...prev, [field]: e.target.value }))}
                              />
                            </div>
                          ))}
                        </div>
                        <div style={{ marginBottom: 8 }}>
                          <button type="button" className="btn btn-sm" disabled={discovering} onClick={() => discoverMaxPreps(s)}>
                            {discovering ? "Searching…" : "Find MaxPreps page"}
                          </button>
                          {discoverError && <div style={{ fontSize: 12, color: "#b3261e", marginTop: 6 }}>{discoverError}</div>}
                          {suggestions.length > 0 && (
                            <div style={{ marginTop: 6, display: "flex", flexDirection: "column", gap: 4 }}>
                              {suggestions.map((sugg) => (
                                <button
                                  type="button"
                                  key={sugg.link}
                                  className="btn btn-sm"
                                  style={{ textAlign: "left", justifyContent: "flex-start", whiteSpace: "normal" }}
                                  onClick={() => pickSuggestion(sugg.link)}
                                >
                                  {sugg.title} — <span style={{ color: "#697386" }}>{sugg.link}</span>
                                </button>
                              ))}
                            </div>
                          )}
                          <button type="button" className="btn btn-sm" disabled={discoveringAthletics} onClick={() => discoverAthletics(s)} style={{ marginLeft: 6 }}>
                            {discoveringAthletics ? "Searching…" : "Find Athletics page"}
                          </button>
                          {discoverAthleticsError && <div style={{ fontSize: 12, color: "#b3261e", marginTop: 6 }}>{discoverAthleticsError}</div>}
                          {athleticsSuggestions.length > 0 && (
                            <div style={{ marginTop: 6, display: "flex", flexDirection: "column", gap: 4 }}>
                              {athleticsSuggestions.map((sugg) => (
                                <button
                                  type="button"
                                  key={sugg.link}
                                  className="btn btn-sm"
                                  style={{ textAlign: "left", justifyContent: "flex-start", whiteSpace: "normal" }}
                                  onClick={() => pickAthleticsSuggestion(sugg.link)}
                                >
                                  {sugg.title} — <span style={{ color: "#697386" }}>{sugg.link}</span>
                                </button>
                              ))}
                            </div>
                          )}
                          <button type="button" className="btn btn-sm" disabled={aiSuggesting} onClick={() => suggestCoachInfo(s)} style={{ marginLeft: 6 }}>
                            {aiSuggesting ? "Looking…" : "Suggest Coach Info (AI)"}
                          </button>
                          {aiSuggestError && <div style={{ fontSize: 12, color: "#b3261e", marginTop: 6 }}>{aiSuggestError}</div>}
                          {aiSuggestInfo && (
                            <div style={{ fontSize: 12, color: "#697386", marginTop: 6 }}>
                              AI suggestion ({aiSuggestInfo.confidence} confidence, from the {aiSuggestInfo.source}) filled into the fields below — review before saving.
                              {aiSuggestInfo.notes ? ` ${aiSuggestInfo.notes}` : ""}
                            </div>
                          )}
                          <button type="button" className="btn btn-sm" disabled={discoveringSocial} onClick={() => discoverSocial(s)} style={{ marginLeft: 6 }}>
                            {discoveringSocial ? "Searching…" : "Find Social Media"}
                          </button>
                          {discoverSocialError && <div style={{ fontSize: 12, color: "#b3261e", marginTop: 6 }}>{discoverSocialError}</div>}
                          {(socialSuggestions.twitter.length > 0 || socialSuggestions.facebook.length > 0 || socialSuggestions.instagram.length > 0) && (
                            <div style={{ marginTop: 6, display: "flex", flexDirection: "column", gap: 10 }}>
                              {socialSuggestions.twitter.length > 0 && (
                                <div>
                                  <div style={{ fontSize: 11, fontWeight: 600, color: "#697386", marginBottom: 4 }}>TWITTER / X RESULTS</div>
                                  <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                                    {socialSuggestions.twitter.map((sugg) => (
                                      <button type="button" key={sugg.link} className="btn btn-sm" style={{ textAlign: "left", justifyContent: "flex-start", whiteSpace: "normal" }} onClick={() => pickSocialSuggestion("hc_twitter", sugg.link)}>
                                        {sugg.title} — <span style={{ color: "#697386" }}>{sugg.link}</span>
                                      </button>
                                    ))}
                                  </div>
                                </div>
                              )}
                              {socialSuggestions.facebook.length > 0 && (
                                <div>
                                  <div style={{ fontSize: 11, fontWeight: 600, color: "#697386", marginBottom: 4 }}>FACEBOOK RESULTS</div>
                                  <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                                    {socialSuggestions.facebook.map((sugg) => (
                                      <button type="button" key={sugg.link} className="btn btn-sm" style={{ textAlign: "left", justifyContent: "flex-start", whiteSpace: "normal" }} onClick={() => pickSocialSuggestion("hc_facebook", sugg.link)}>
                                        {sugg.title} — <span style={{ color: "#697386" }}>{sugg.link}</span>
                                      </button>
                                    ))}
                                  </div>
                                </div>
                              )}
                              {socialSuggestions.instagram.length > 0 && (
                                <div>
                                  <div style={{ fontSize: 11, fontWeight: 600, color: "#697386", marginBottom: 4 }}>INSTAGRAM RESULTS</div>
                                  <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                                    {socialSuggestions.instagram.map((sugg) => (
                                      <button type="button" key={sugg.link} className="btn btn-sm" style={{ textAlign: "left", justifyContent: "flex-start", whiteSpace: "normal" }} onClick={() => pickSocialSuggestion("hc_instagram", sugg.link)}>
                                        {sugg.title} — <span style={{ color: "#697386" }}>{sugg.link}</span>
                                      </button>
                                    ))}
                                  </div>
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                        {justSavedId === s.id && (
                          <div className="notice" style={{ marginBottom: 8, background: "#e6f4ea", color: "#1a7f37", borderColor: "#b7dfc4" }}>
                            ✓ Saved and marked verified. Make another change above, or Close when you&apos;re done.
                          </div>
                        )}
                        {saveError && <div className="notice danger" style={{ marginBottom: 8 }}>{saveError}</div>}
                        <div style={{ display: "flex", gap: 8 }}>
                          <button className="btn btn-sm btn-gold" disabled={saving === s.id} onClick={() => saveEdit(s)}>
                            {saving === s.id ? "Saving…" : coachChangeFrom?.id === s.id ? "Save Coach Change" : justSavedId === s.id ? "Save Again" : "Save & Mark Verified"}
                          </button>
                          <button type="button" className="btn btn-sm" onClick={cancelEdit} disabled={saving === s.id}>
                            {justSavedId === s.id ? "Close" : "Cancel"}
                          </button>
                        </div>
                      </div>
                    )}

                    {!isEditing && (
                      <div style={{ fontSize: 12, color: "#697386", marginTop: 4 }}>
                        {[s.hc_first_name, s.hc_last_name].filter(Boolean).join(" ") || "no name"}
                        {s.hc_email ? ` · ${s.hc_email}` : ""}
                        {s.hc_cell ? ` · ${fmtPhone(s.hc_cell)}` : ""}
                        {s.hc_office ? ` · office ${fmtPhone(s.hc_office)}` : ""}
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </>
      )}
      </>
      )}
    </div>
  );
}
