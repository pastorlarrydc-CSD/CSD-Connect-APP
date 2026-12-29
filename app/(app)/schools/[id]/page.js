"use client";
import { useEffect, useState, useCallback } from "react";
import Link from "next/link";
import PastePlayersBox from "@/components/PastePlayersBox";
import { useParams, useRouter } from "next/navigation";
import { getSupabaseBrowserClient } from "@/lib/supabase/client";
import { useAuth } from "@/lib/auth-context";
import { resolveCoachNameAt } from "@/lib/coachHistory";
import { NEEDS_REVIEW_CLEAR_FIELDS } from "@/lib/needsReview";
import { normalizeHudlUrl, hudlLinkProblem } from "@/lib/needsReviewEdit";
import { assessEmailOwnership, carryOverFromHistory } from "@/lib/emailOwnership";

function fmtPhone(v) {
  if (!v) return "";
  const digits = v.replace(/\D/g, "");
  return digits.length === 10 ? `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}` : v;
}

function withProtocol(v) {
  if (!v) return null;
  const trimmed = v.trim();
  if (!trimmed) return null;
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

// Case-insensitive/trimmed match -- same normalization the dead_email_schools
// view uses (lower(trim(...))) to decide whether a school's current hc_email
// still equals its latest hard-bounce address.
function normEmail(v) {
  return (v || "").trim().toLowerCase();
}

// Find MaxPreps page / Find athletics page / Suggest Coach Info (AI) / Find
// Social Media all hit routes that make their own live web search and/or AI
// call -- a plain fetch() here has no timeout of its own, so if the backend
// ever stalls (a dropped connection, an upstream API hanging) the button
// would sit on "Searching…"/"Looking…" forever with no error, since nothing
// tells the browser to stop waiting. This aborts and surfaces a normal,
// recoverable error instead, past a generous ceiling well above how long
// any of these normally take. Set higher than the matching server-side
// timeout (see discover-coach-info's AI_TIMEOUT_MS) so the backend's own
// error message wins the race when it's the one that timed out.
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

const SUGGESTION_STATUS_LABEL = { pending: "Pending review", approved: "Approved — now live", rejected: "Not approved" };
const CLAIM_STATUS_LABEL = { pending: "Pending review", approved: "Approved", rejected: "Not approved" };
const EMPTY_COACH_FORM = { hc_first_name: "", hc_last_name: "", hc_email: "", hc_cell: "", hc_office: "", note: "" };
const EMPTY_OWNER_FORM = { hc_first_name: "", hc_last_name: "", hc_email: "", hc_cell: "", hc_office: "", website: "", note: "" };
const EMPTY_STAFF_FORM = { hc_first_name: "", hc_last_name: "", hc_email: "", hc_cell: "", hc_office: "", hc_twitter: "", hc_facebook: "", hc_instagram: "", hudl_team_url: "", ad_name: "", ad_email: "" };

// Same 50-state list app/(app)/schools/new/page.js uses for its own State
// dropdown -- duplicated here rather than imported since it's plain inline
// data, not shared-lib code anywhere yet.
const STATES = ["AL","AK","AS","AZ","AR","CA","CO","CT","DE","DC","FL","GA","HI","ID","IL","IN","IA","KS","KY","LA","ME","MD","MA","MI","MN","MS","MO","MT","NE","NV","NH","NJ","NM","NY","NC","ND","OH","OK","OR","PA","RI","SC","SD","TN","TX","UT","VT","VA","WA","WV","WI","WY"];

// The "School Info" card's core fields -- name, type, address, county,
// state, zip, classification, main phone -- were display-only until now.
// Website/MaxPreps URL/Athletics URL already had their own inline-edit
// forms right below this same card; these are the fields that were
// missing one, which is what Larry asked for when he said he wants to
// "update high school information that already exists."
const SCHOOL_INFO_FIELDS = ["name", "school_type", "addr1", "addr2", "city", "county", "state", "zip", "classification", "phone"];
const SCHOOL_INFO_FIELD_LABELS = {
  name: "School name",
  school_type: "Type",
  addr1: "Address line 1",
  addr2: "Address line 2",
  city: "City",
  county: "County",
  state: "State",
  zip: "Zip",
  classification: "Classification",
  phone: "Main phone",
};

// Contact History -- every recorded change to this ONE school's head-coach
// contact fields, oldest write paths included (Quick Fix, Mark Coach
// Change, bulk upload/update, an approved coach-submitted correction).
// Same field set and labels as Coach Change History on the Data Quality
// page (app/(app)/admin/data-quality/page.js), just scoped to a single
// school and loaded on demand (see showContactHistory below) instead of
// database-wide. Answers Larry's "what coach did this cell belong to"
// right where you're already looking at the number, via
// resolveCoachNameAt (lib/coachHistory.js) -- reconstructed from this same
// history, not a separate stored snapshot.
const CONTACT_HISTORY_FIELDS = ["hc_first_name", "hc_last_name", "hc_email", "hc_cell", "hc_office", "hc_twitter", "hc_facebook", "hc_instagram"];
const CONTACT_HISTORY_LABELS = {
  hc_first_name: "First name",
  hc_last_name: "Last name",
  hc_email: "Email",
  hc_cell: "Cell",
  hc_office: "Office",
  hc_twitter: "Twitter / X",
  hc_facebook: "Facebook",
  hc_instagram: "Instagram",
};

// Verification staff/sysadmin write directly to schools (schools_write RLS
// policy), so unlike "Suggest a correction" below, this never goes through
// a review queue -- the person editing here IS the reviewer.
const STAFF_EDIT_FIELDS = [
  ["hc_first_name", "First name"],
  ["hc_last_name", "Last name"],
  ["hc_email", "Email"],
  ["hc_cell", "Cell"],
  ["hc_office", "Office"],
  ["hc_twitter", "Twitter / X"],
  ["hc_facebook", "Facebook"],
  ["hc_instagram", "Instagram"],
  ["hudl_team_url", "Hudl team page"],
  // Athletic Director -- a separate fallback contact from the head coach
  // above, captured by the same "Suggest Coach Info (AI)" lookup (see
  // lib/coachInfoLookup.js's SYSTEM_PROMPT) whenever an AD is identified,
  // whether or not a football head coach was also found. Kept in this same
  // Quick Fix form rather than a separate one so it saves/logs through the
  // exact same reviewed-by-a-human path as every other field here.
  ["ad_name", "Athletic Director"],
  ["ad_email", "AD email"],
];

function confidenceColor(score) {
  if (score >= 70) return "#1d7a4c";
  if (score >= 40) return "#a17a00";
  return "#b3312c";
}

// Reframes the verification badge from a binary "click me to make this
// trustworthy" into a tier driven by the confidence score that's already
// computed automatically (schools.confidence_score, via the
// compute_school_confidence_score DB trigger). "Verified by Staff" still
// means a human personally confirmed it -- that's the top tier and still
// requires Mark Verified. But a school that's never been clicked can
// still read as High Confidence if the data itself checks out, so staff
// attention is only pulled toward the ones that actually need it.
function verificationTierLabel(school) {
  const score = school.confidence_score ?? 0;
  if (school.verification_status === "verified") {
    return { text: "✓ Verified by Staff", bg: "#e6f4ea", fg: "#1a7f37" };
  }
  if (score >= 70) return { text: "High Confidence", bg: "#e6f4ea", fg: "#1a7f37" };
  if (score >= 40) return { text: "Needs Review", bg: "#fff4dc", fg: "#8a6100" };
  return { text: "Needs Attention", bg: "#fbe9e7", fg: "#b3312c" };
}

const RECHECK_RESULT_LABEL = {
  confirmed: "Head coach confirmed on the school's website.",
  confirmed_weak: "Last name found on the school's website, but the first name wasn't found nearby — lower confidence, worth a quick glance.",
  confirmed_maxpreps: "Head coach confirmed on MaxPreps (no website or athletics site to check directly).",
  not_found: "Head coach was NOT found on the school's website — flagged for a verifier.",
  no_website: "No website on file for this school, so nothing to check.",
  no_coach_on_file: "No head coach on file to check against the website.",
  fetch_error: "Couldn't reach the school's website.",
};

const RECHECK_RESULT_CLASS = {
  confirmed: "notice",
  confirmed_weak: "notice",
  confirmed_maxpreps: "notice",
  not_found: "notice danger",
  no_website: "notice",
  no_coach_on_file: "notice",
  fetch_error: "notice danger",
};

// "Mark Reviewed" -- lets staff tell Coach-Change Radar's nightly sweep
// (api/cron/recheck-schools, via the school_recheck_priority view) to skip
// this school for a while after a human has personally confirmed the coach
// info is current. Must match the interval in that view's SQL exactly, or
// the button's "excluded until <date>" text will drift from what the
// database actually does. Not permanent -- see the
// add_coach_radar_reviewed_at_to_schools migration for why it auto-expires
// instead of excluding a school forever.
const COACH_RADAR_REVIEW_EXCLUSION_MONTHS = 6;

function reviewExcludedUntil(reviewedAtIso) {
  const d = new Date(reviewedAtIso);
  d.setMonth(d.getMonth() + COACH_RADAR_REVIEW_EXCLUSION_MONTHS);
  return d;
}

export default function SchoolProfilePage() {
  const { id } = useParams();
  const router = useRouter();
  const supabase = getSupabaseBrowserClient();
  const { college, user, profile } = useAuth();

  const [school, setSchool] = useState(null);
  const [contactLogs, setContactLogs] = useState([]);
  const [assignment, setAssignment] = useState(null);
  const [watchlisted, setWatchlisted] = useState(false);
  const [notes, setNotes] = useState([]);
  const [contactForm, setContactForm] = useState({ contact_type: "Call", note: "", contact_date: new Date().toISOString().slice(0, 10) });
  const [noteText, setNoteText] = useState("");
  const [loading, setLoading] = useState(true);

  // Prospects linked to this school (shown in the "Prospects at this school" card)
  const [schoolProspects, setSchoolProspects] = useState([]);
  const [prospectsTick, setProspectsTick] = useState(0);
  useEffect(() => {
    if (!id) return undefined;
    let alive = true;
    supabase
      .from("prospects")
      .select("id,athlete_name,grad_year,position,height,weight,gpa,status,updated_at,athlete_email,athlete_cell,x_profile,x_url,hudl_url,forty_yard_dash,vertical_jump,broad_jump,bench_press_reps,shuttle_time,squat_max,bench_max,clean_max,test_score,highlight_url,jersey_number")
      .eq("school_id", id)
      .order("grad_year", { ascending: true })
      .order("athlete_name", { ascending: true })
      .then(({ data }) => {
        if (alive) setSchoolProspects(data || []);
      });
    return () => {
      alive = false;
    };
  }, [id, supabase, prospectsTick]);

  // Suggest-a-correction (existing flow, for anyone who isn't the verified owner)
  const [showCorrectionForm, setShowCorrectionForm] = useState(false);
  const [correctionForm, setCorrectionForm] = useState(EMPTY_COACH_FORM);
  const [mySuggestion, setMySuggestion] = useState(null);
  const [submittingCorrection, setSubmittingCorrection] = useState(false);
  const [correctionError, setCorrectionError] = useState("");

  // Claim this school (HS coach self-service)
  const [showClaimForm, setShowClaimForm] = useState(false);
  const [claimNote, setClaimNote] = useState("");
  const [myClaim, setMyClaim] = useState(null);
  const [submittingClaim, setSubmittingClaim] = useState(false);
  const [claimError, setClaimError] = useState("");

  // Direct self-update, once a claim is approved and this is "your" school
  const [ownerForm, setOwnerForm] = useState(EMPTY_OWNER_FORM);
  const [savingOwnerForm, setSavingOwnerForm] = useState(false);
  const [ownerFormError, setOwnerFormError] = useState("");
  const [ownerFormSaved, setOwnerFormSaved] = useState(false);

  // Flag as possibly outdated (anyone)
  const [showFlagForm, setShowFlagForm] = useState(false);
  const [flagReason, setFlagReason] = useState("");
  const [myFlag, setMyFlag] = useState(null);
  const [submittingFlag, setSubmittingFlag] = useState(false);
  const [flagError, setFlagError] = useState("");

  // Automated "check for updates" -- pings the school's own website looking
  // for the on-file head coach's name (see /api/schools/[id]/recheck).
  const [lastRecheck, setLastRecheck] = useState(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [recheckResult, setRecheckResult] = useState(null);
  const [recheckError, setRecheckError] = useState("");

  // Mark School Closed / Football Program Discontinued -- both a soft-close
  // (see the add_school_closed_status migration), not a delete: closed
  // schools stay in the database with all their history intact, but drop
  // out of Search/Map/the public prospect-submission form. Fully reversible
  // via Reopen School. closeCategory distinguishes the two ("school_closed"
  // vs "football_discontinued" -- see the add_school_closed_category
  // migration) so a school that's still open but cut football can be
  // tracked and reported on separately from one that closed outright, even
  // though both hide the same way today.
  const [showCloseForm, setShowCloseForm] = useState(false);
  const [closeCategory, setCloseCategory] = useState("school_closed");
  const [closeReason, setCloseReason] = useState("");
  const [markingClosed, setMarkingClosed] = useState(false);
  const [markClosedError, setMarkClosedError] = useState("");
  const [reopening, setReopening] = useState(false);
  const [reopenError, setReopenError] = useState("");

  const CLOSE_CATEGORY_LABEL = { school_closed: "Marked closed", football_discontinued: "Football program discontinued" };

  const isOwner = !!(profile?.school_id && school?.id && Number(profile.school_id) === Number(school.id));
  const canClaim = profile?.role === "hs_coach" && !profile?.school_id;
  // Verification staff/sysadmin can write to schools directly per RLS
  // (schools_write policy) -- used below for a quick inline website fix,
  // since a stale/broken URL here is exactly what breaks the automated
  // coach-change recheck.
  const isStaff = profile?.role === "verifier" || profile?.role === "sysadmin";
  const [editingSchoolInfo, setEditingSchoolInfo] = useState(false);
  const [schoolInfoDraft, setSchoolInfoDraft] = useState({});

  // Contact History -- collapsed by default (this is an audit trail, not
  // something every visit needs), loaded once on first expand rather than
  // alongside the main school fetch above, so viewing a school's profile
  // never pays for a query nobody asked to see.
  const [showContactHistory, setShowContactHistory] = useState(false);
  const [contactHistory, setContactHistory] = useState([]);
  const [contactHistoryLoaded, setContactHistoryLoaded] = useState(false);
  const [loadingContactHistory, setLoadingContactHistory] = useState(false);
  const [schoolInfoSaving, setSchoolInfoSaving] = useState(false);
  const [schoolInfoError, setSchoolInfoError] = useState("");
  const [editingWebsite, setEditingWebsite] = useState(false);
  const [websiteDraft, setWebsiteDraft] = useState("");
  const [websiteSaving, setWebsiteSaving] = useState(false);
  const [websiteError, setWebsiteError] = useState("");

  // Same standalone inline-edit pattern as the website field above --
  // MaxPreps URL isn't tied to the coach's identity, so it doesn't belong
  // in the "Mark Coach Change" flow below; this is the one place in the
  // app a MaxPreps URL can actually be added or fixed on a school record.
  const [editingMaxpreps, setEditingMaxpreps] = useState(false);
  const [maxprepsDraft, setMaxprepsDraft] = useState("");
  const [maxprepsSaving, setMaxprepsSaving] = useState(false);
  const [maxprepsError, setMaxprepsError] = useState("");
  // Lets a human confirm "this program has no MaxPreps page" as distinct
  // from "nobody's checked" -- see lib/dataQuality.js's hasFullCoachRecord.
  const [maxprepsNotAvailable, setMaxprepsNotAvailable] = useState(false);
  // "Find MaxPreps page" -- same Google-search-backed lookup the Data
  // Quality Quick Fix panel offers (see app/api/schools/[id]/discover-
  // maxpreps), just reachable from the school's own profile so a MaxPreps
  // URL can be found and saved without leaving this page.
  const [discovering, setDiscovering] = useState(false);
  const [discoverError, setDiscoverError] = useState("");
  const [suggestions, setSuggestions] = useState([]);

  // Same standalone inline-edit pattern again -- Athletics URL is a
  // dedicated athletics-department site (its own domain/subdomain, e.g. a
  // rSchoolToday or SportsEngine site), separate from the school's general
  // website. Coach-Change Radar checks this FIRST when it's on file (see
  // lib/schoolRecheck.js) since an athletics site is far more likely to
  // actually list the head football coach than a school's homepage is.
  const [editingAthletics, setEditingAthletics] = useState(false);
  const [athleticsDraft, setAthleticsDraft] = useState("");
  const [athleticsSaving, setAthleticsSaving] = useState(false);
  const [athleticsError, setAthleticsError] = useState("");
  // Lets a human confirm "this program has no separate athletics website"
  // as distinct from "nobody's checked" -- see lib/dataQuality.js's
  // hasFullCoachRecord.
  const [athleticsNotAvailable, setAthleticsNotAvailable] = useState(false);
  // "Find athletics page" -- same Serper-backed lookup as "Find MaxPreps
  // page" above, just not restricted to a single domain (see
  // app/api/schools/[id]/discover-athletics). Separate state from the
  // MaxPreps discovery above so the two "Find..." buttons don't clobber
  // each other's results if both sections happen to be open.
  const [discoveringAthletics, setDiscoveringAthletics] = useState(false);
  const [discoverAthleticsError, setDiscoverAthleticsError] = useState("");
  const [athleticsSuggestions, setAthleticsSuggestions] = useState([]);

  // Staff-only direct edit of the head coach fields -- a lighter, on-page
  // version of the Quick Fix / Mark Coach Change tools on the Data Quality
  // Review page (app/(app)/admin/data-quality/page.js), for when staff are
  // already looking at a profile and don't want to leave it. Shares the
  // same save/coach-change split: staffCoachChangeFrom holds the outgoing
  // coach's snapshot when this was opened via "Mark Coach Change" (fields
  // start blank), and is null for a plain "Quick Fix" (fields start
  // pre-filled).
  const [staffEditing, setStaffEditing] = useState(false);
  const [staffCoachChangeFrom, setStaffCoachChangeFrom] = useState(null);
  const [staffEditValues, setStaffEditValues] = useState(EMPTY_STAFF_FORM);

  // Shared-email warnings (staff only). sharedWith = other schools that already
  // use this school's SAVED head-coach email (banner in the coach card);
  // editEmailShared = other schools that already use the email being TYPED in
  // Quick Fix, checked as you type. Both come from
  // /api/admin/shared-email/check and stay empty when the email was already
  // marked "both correct" on the Shared Email page.
  const [sharedWith, setSharedWith] = useState([]);
  const [editEmailShared, setEditEmailShared] = useState([]);
  useEffect(() => {
    let cancelled = false;
    setSharedWith([]);
    if (!isStaff || !school?.id || !school?.hc_email) return undefined;
    (async () => {
      try {
        const {
          data: { session },
        } = await supabase.auth.getSession();
        const res = await fetch(`/api/admin/shared-email/check?school_id=${encodeURIComponent(school.id)}`, {
          headers: { Authorization: `Bearer ${session?.access_token}` },
        });
        if (!res.ok) return;
        const json = await res.json().catch(() => ({}));
        if (!cancelled) setSharedWith(Array.isArray(json.shared) ? json.shared : []);
      } catch (_) {
        /* a warning is a nicety -- never block the page on it */
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isStaff, school?.id, school?.hc_email]);
  const typedEmail = (staffEditValues.hc_email || "").trim();
  useEffect(() => {
    let cancelled = false;
    setEditEmailShared([]);
    if (!isStaff || !staffEditing || !school?.id || !typedEmail || typedEmail.toLowerCase() === (school.hc_email || "").trim().toLowerCase()) return undefined;
    const timer = setTimeout(async () => {
      try {
        const {
          data: { session },
        } = await supabase.auth.getSession();
        const res = await fetch(`/api/admin/shared-email/check?school_id=${encodeURIComponent(school.id)}&email=${encodeURIComponent(typedEmail)}`, {
          headers: { Authorization: `Bearer ${session?.access_token}` },
        });
        if (!res.ok) return;
        const json = await res.json().catch(() => ({}));
        if (!cancelled) setEditEmailShared(Array.isArray(json.shared) ? json.shared : []);
      } catch (_) {
        /* ignore */
      }
    }, 500);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isStaff, staffEditing, typedEmail, school?.id, school?.hc_email]);
  // Lets a human confirm "no social media exists for this program" as
  // distinct from "nobody's checked" -- see lib/dataQuality.js's
  // hasFullCoachRecord for why that distinction matters. Not part of
  // STAFF_EDIT_FIELDS/staffEditValues since it's a checkbox, not a text
  // field, and the save loop below trims every STAFF_EDIT_FIELDS value.
  const [staffSocialNotAvailable, setStaffSocialNotAvailable] = useState(false);
  const [staffSaving, setStaffSaving] = useState(false);
  const [staffSaveError, setStaffSaveError] = useState("");
  // "Suggest Coach Info (AI)" and "Find Social Media" -- same two
  // AI/search-backed lookups the Data Quality Quick Fix panel offers (see
  // app/api/schools/[id]/discover-coach-info and discover-social), reachable
  // from the school's own profile so staff don't have to leave this page to
  // go find them. Only ever fill the Quick Fix fields below for review --
  // neither route writes to schools on its own.
  const [aiSuggesting, setAiSuggesting] = useState(false);
  const [aiSuggestError, setAiSuggestError] = useState("");
  const [aiSuggestInfo, setAiSuggestInfo] = useState(null);
  const [discoveringSocial, setDiscoveringSocial] = useState(false);
  const [discoverSocialError, setDiscoverSocialError] = useState("");
  const [socialSuggestions, setSocialSuggestions] = useState({ twitter: [], facebook: [], instagram: [] });

  // "Mark Verified" -- confirm-with-no-changes, same as its counterpart on
  // the Data Quality Review page. Doesn't touch confidence_score directly;
  // the schools table recomputes that itself on every write (see
  // trg_set_school_confidence_score), so the % badge above updates on its
  // own once `load()` re-reads the row.
  const [markingVerified, setMarkingVerified] = useState(false);
  const [markVerifiedError, setMarkVerifiedError] = useState("");

  // "Mark Reviewed" / undo -- separate loading/error state per action, same
  // pattern as markingClosed/reopening below for is_closed.
  const [markingReviewed, setMarkingReviewed] = useState(false);
  const [markReviewedError, setMarkReviewedError] = useState("");
  const [undoingReviewed, setUndoingReviewed] = useState(false);
  const [undoReviewedError, setUndoReviewedError] = useState("");

  const load = useCallback(
    async function loadSchool(attempt = 0) {
      // Route params can be momentarily unresolved right after a
      // back/forward navigation (this component gets reused across two
      // different school ids without unmounting) -- querying with an
      // empty id would come back with no row and flash "School not
      // found." Just wait for the next render with a real id instead.
      if (!id) return;
      if (attempt === 0) setLoading(true);

      const { data: schoolData, error: schoolError } = await supabase.from("schools").select("*").eq("id", id).maybeSingle();
      // A failed/interrupted request -- common right after using the
      // browser's back button, or a background token refresh landing
      // mid-flight -- comes back with `error` set and `schoolData` null.
      // That used to look identical to "this school genuinely doesn't
      // exist" and would show "School not found." for a school that's
      // very much still there. Retry a couple of times (with backoff)
      // before accepting the fetch actually came back empty.
      if (schoolError && attempt < 2) {
        await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
        return loadSchool(attempt + 1);
      }
      if (!schoolError) setSchool(schoolData);
      if (schoolData) {
        setCorrectionForm({
          hc_first_name: schoolData.hc_first_name || "",
          hc_last_name: schoolData.hc_last_name || "",
          hc_email: schoolData.hc_email || "",
          hc_cell: schoolData.hc_cell || "",
          hc_office: schoolData.hc_office || "",
          note: "",
        });
        setOwnerForm({
          hc_first_name: schoolData.hc_first_name || "",
          hc_last_name: schoolData.hc_last_name || "",
          hc_email: schoolData.hc_email || "",
          hc_cell: schoolData.hc_cell || "",
          hc_office: schoolData.hc_office || "",
          website: schoolData.website || "",
          note: "",
        });
        setWebsiteDraft(schoolData.website || "");
      }

      if (user?.id) {
        const [{ data: suggestion }, { data: claim }, { data: flag }] = await Promise.all([
          supabase
            .from("school_edit_suggestions")
            .select("*")
            .eq("school_id", id)
            .eq("suggested_by", user.id)
            .order("created_at", { ascending: false })
            .limit(1)
            .maybeSingle(),
          supabase
            .from("school_claims")
            .select("*")
            .eq("school_id", id)
            .eq("user_id", user.id)
            .order("created_at", { ascending: false })
            .limit(1)
            .maybeSingle(),
          supabase
            .from("school_flags")
            .select("*")
            .eq("school_id", id)
            .eq("flagged_by", user.id)
            .order("created_at", { ascending: false })
            .limit(1)
            .maybeSingle(),
        ]);
        setMySuggestion(suggestion || null);
        setMyClaim(claim || null);
        setMyFlag(flag || null);
      }

      const { data: recheckRows } = await supabase
        .from("school_recheck_log")
        .select("*")
        .eq("school_id", id)
        .order("checked_at", { ascending: false })
        .limit(1);
      setLastRecheck((recheckRows && recheckRows[0]) || null);

      if (college?.id) {
        const [{ data: logs }, { data: assign }, { data: watch }, { data: noteRows }] = await Promise.all([
          supabase.from("contact_logs").select("*").eq("college_id", college.id).eq("school_id", id).order("created_at", { ascending: false }),
          supabase.from("coach_assignments").select("*").eq("college_id", college.id).eq("school_id", id).maybeSingle(),
          supabase.from("watchlist_items").select("*").eq("college_id", college.id).eq("school_id", id).maybeSingle(),
          supabase.from("school_notes").select("*").eq("college_id", college.id).eq("school_id", id).order("created_at", { ascending: false }),
        ]);
        setContactLogs(logs || []);
        setAssignment(assign || null);
        setWatchlisted(!!watch);
        setNotes(noteRows || []);
      }
      setLoading(false);
    },
    [supabase, id, college, user]
  );

  useEffect(() => {
    load();
  }, [load]);

  // Loads on first expand of the Contact History panel (see
  // showContactHistory above) -- grouped into one entry per save exactly
  // like Coach Change History on Data Quality does, since a single save
  // can touch several fields (name + cell together) sharing one
  // changed_at.
  const loadContactHistory = useCallback(async () => {
    if (!school?.id) return;
    setLoadingContactHistory(true);
    const { data } = await supabase
      .from("school_change_log")
      .select("id, field_name, old_value, new_value, source, changed_at")
      .eq("school_id", school.id)
      .in("field_name", CONTACT_HISTORY_FIELDS)
      .order("changed_at", { ascending: false })
      .limit(200);
    const groups = new Map();
    (data || []).forEach((row) => {
      if (!groups.has(row.changed_at)) groups.set(row.changed_at, { changed_at: row.changed_at, source: row.source, fields: [] });
      groups.get(row.changed_at).fields.push(row);
    });
    setContactHistory(Array.from(groups.values()).sort((a, b) => new Date(b.changed_at) - new Date(a.changed_at)));
    setContactHistoryLoaded(true);
    setLoadingContactHistory(false);
  }, [supabase, school?.id]);

  function toggleContactHistory() {
    const next = !showContactHistory;
    setShowContactHistory(next);
    if (next && !contactHistoryLoaded) loadContactHistory();
  }

  async function toggleWatchlist() {
    if (!college?.id) return;
    if (watchlisted) {
      await supabase.from("watchlist_items").delete().eq("college_id", college.id).eq("school_id", id);
    } else {
      await supabase.from("watchlist_items").insert({ college_id: college.id, school_id: id, added_by: user.id });
    }
    load();
  }

  async function assignToMe() {
    if (!college?.id) return;
    await supabase
      .from("coach_assignments")
      .upsert({ college_id: college.id, school_id: id, assigned_to: user.id, assigned_by: user.id }, { onConflict: "college_id,school_id" });
    load();
  }

  async function logContact(e) {
    e.preventDefault();
    if (!college?.id) return;
    await supabase.from("contact_logs").insert({
      college_id: college.id,
      school_id: id,
      logged_by: user.id,
      contact_type: contactForm.contact_type,
      note: contactForm.note,
      contact_date: contactForm.contact_date,
    });
    setContactForm({ contact_type: "Call", note: "", contact_date: new Date().toISOString().slice(0, 10) });
    load();
  }

  async function addNote(e) {
    e.preventDefault();
    if (!college?.id || !noteText.trim()) return;
    await supabase.from("school_notes").insert({ college_id: college.id, school_id: id, written_by: user.id, note: noteText.trim() });
    setNoteText("");
    load();
  }

  async function submitCorrection(e) {
    e.preventDefault();
    setCorrectionError("");
    setSubmittingCorrection(true);
    try {
      const { error } = await supabase.from("school_edit_suggestions").insert({
        school_id: id,
        suggested_by: user.id,
        suggested_by_college_id: college?.id || null,
        hc_first_name: correctionForm.hc_first_name.trim() || null,
        hc_last_name: correctionForm.hc_last_name.trim() || null,
        hc_email: correctionForm.hc_email.trim() || null,
        hc_cell: correctionForm.hc_cell.trim() || null,
        hc_office: correctionForm.hc_office.trim() || null,
        note: correctionForm.note.trim() || null,
      });
      if (error) throw error;
      setShowCorrectionForm(false);
      load();
    } catch (err) {
      setCorrectionError(err.message || "Could not submit correction.");
    } finally {
      setSubmittingCorrection(false);
    }
  }

  async function submitClaim(e) {
    e.preventDefault();
    setClaimError("");
    setSubmittingClaim(true);
    try {
      const { error } = await supabase.from("school_claims").insert({
        school_id: id,
        user_id: user.id,
        note: claimNote.trim() || null,
      });
      if (error) throw error;
      setShowClaimForm(false);
      setClaimNote("");
      load();
    } catch (err) {
      setClaimError(err.message || "Could not submit your claim.");
    } finally {
      setSubmittingClaim(false);
    }
  }

  async function saveOwnerForm(e) {
    e.preventDefault();
    setOwnerFormError("");
    setOwnerFormSaved(false);
    setSavingOwnerForm(true);
    try {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      const res = await fetch(`/api/schools/${id}/self-update`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${session?.access_token}` },
        body: JSON.stringify({
          hc_first_name: ownerForm.hc_first_name,
          hc_last_name: ownerForm.hc_last_name,
          hc_email: ownerForm.hc_email,
          hc_cell: ownerForm.hc_cell,
          hc_office: ownerForm.hc_office,
          website: ownerForm.website,
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || "Could not save your listing.");
      setOwnerFormSaved(true);
      load();
    } catch (err) {
      setOwnerFormError(err.message || "Could not save your listing.");
    } finally {
      setSavingOwnerForm(false);
    }
  }

  async function submitFlag(e) {
    e.preventDefault();
    setFlagError("");
    setSubmittingFlag(true);
    try {
      const { error } = await supabase.from("school_flags").insert({
        school_id: id,
        flagged_by: user.id,
        flagged_by_college_id: college?.id || null,
        reason: flagReason.trim() || null,
      });
      if (error) throw error;
      setShowFlagForm(false);
      setFlagReason("");
      load();
    } catch (err) {
      setFlagError(err.message || "Could not submit this flag.");
    } finally {
      setSubmittingFlag(false);
    }
  }

  async function checkForUpdates() {
    setRecheckError("");
    setRecheckResult(null);
    setCheckingUpdate(true);
    try {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      const res = await fetch(`/api/schools/${id}/recheck`, {
        method: "POST",
        headers: { Authorization: `Bearer ${session?.access_token}` },
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || "Could not run this check.");
      setRecheckResult(body);
      load();
    } catch (err) {
      setRecheckError(err.message || "Could not run this check.");
    } finally {
      setCheckingUpdate(false);
    }
  }

  function startEditSchoolInfo() {
    const draft = {};
    SCHOOL_INFO_FIELDS.forEach((f) => {
      draft[f] = school[f] || "";
    });
    setSchoolInfoDraft(draft);
    setSchoolInfoError("");
    setEditingSchoolInfo(true);
  }

  // Same write shape as saveWebsiteDirect right below -- schools update +
  // one school_change_log row per field that actually changed -- just
  // looping SCHOOL_INFO_FIELDS instead of a single column, and validating
  // name/state stay non-blank the same way the Add-a-School form does
  // (both are NOT NULL-equivalent in practice: a school with no name or no
  // state breaks search, exports, and every state-scoped batch tool).
  async function saveSchoolInfoDirect(e) {
    e.preventDefault();
    setSchoolInfoError("");

    const name = (schoolInfoDraft.name || "").trim();
    const state = (schoolInfoDraft.state || "").trim().toUpperCase();
    if (!name) {
      setSchoolInfoError("School name is required.");
      return;
    }
    if (!state) {
      setSchoolInfoError("State is required.");
      return;
    }

    setSchoolInfoSaving(true);
    try {
      const update = {};
      const changes = [];
      SCHOOL_INFO_FIELDS.forEach((f) => {
        const newVal = f === "name" ? name : f === "state" ? state : (schoolInfoDraft[f] || "").trim() || null;
        const oldVal = school[f] || null;
        if (newVal !== oldVal) {
          update[f] = newVal;
          changes.push({ school_id: id, field_name: f, old_value: oldVal, new_value: newVal, source: "Edited directly by verification staff", changed_by: user.id });
        }
      });

      if (Object.keys(update).length > 0) {
        update.updated_at = new Date().toISOString();
        const { error } = await supabase.from("schools").update(update).eq("id", id);
        if (error) throw error;
        if (changes.length > 0 && user?.id) {
          const { error: logErr } = await supabase.from("school_change_log").insert(changes);
          if (logErr) throw logErr;
        }
      }

      setEditingSchoolInfo(false);
      load();
    } catch (err) {
      setSchoolInfoError(err.message || "Could not save these changes.");
    } finally {
      setSchoolInfoSaving(false);
    }
  }

  function startEditWebsite() {
    setWebsiteDraft(school.website || "");
    setWebsiteError("");
    setEditingWebsite(true);
  }

  async function saveWebsiteDirect(e) {
    e.preventDefault();
    setWebsiteError("");
    setWebsiteSaving(true);
    try {
      const newVal = websiteDraft.trim() || null;
      const oldVal = school.website || null;
      const { error } = await supabase
        .from("schools")
        .update({ website: newVal, updated_at: new Date().toISOString() })
        .eq("id", id);
      if (error) throw error;
      if (newVal !== oldVal && user?.id) {
        await supabase.from("school_change_log").insert({
          school_id: id,
          field_name: "website",
          old_value: oldVal,
          new_value: newVal,
          source: "Edited directly by verification staff",
          changed_by: user.id,
        });
      }
      setEditingWebsite(false);
      load();
    } catch (err) {
      setWebsiteError(err.message || "Could not save this website.");
    } finally {
      setWebsiteSaving(false);
    }
  }

  function startEditMaxpreps() {
    setMaxprepsDraft(school.maxpreps_url || "");
    setMaxprepsError("");
    setMaxprepsNotAvailable(!!school.maxpreps_not_available);
    setDiscoverError("");
    setSuggestions([]);
    setEditingMaxpreps(true);
  }

  // Only ever returns candidate links for a human to review and pick from
  // -- never writes maxpreps_url on its own (see the API route's own
  // comment for why).
  async function discoverMaxPreps() {
    setDiscovering(true);
    setDiscoverError("");
    setSuggestions([]);
    try {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      const res = await fetchWithTimeout(`/api/schools/${id}/discover-maxpreps`, {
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
    setMaxprepsDraft(link);
    setSuggestions([]);
  }

  async function saveMaxprepsDirect(e) {
    e.preventDefault();
    setMaxprepsError("");
    setMaxprepsSaving(true);
    try {
      const newVal = maxprepsDraft.trim() || null;
      const oldVal = school.maxpreps_url || null;
      const newNotAvailable = !!maxprepsNotAvailable;
      const oldNotAvailable = !!school.maxpreps_not_available;
      const { error } = await supabase
        .from("schools")
        .update({ maxpreps_url: newVal, maxpreps_not_available: newNotAvailable, updated_at: new Date().toISOString() })
        .eq("id", id);
      if (error) throw error;
      if (newVal !== oldVal && user?.id) {
        await supabase.from("school_change_log").insert({
          school_id: id,
          field_name: "maxpreps_url",
          old_value: oldVal,
          new_value: newVal,
          source: "Edited directly by verification staff",
          changed_by: user.id,
        });
      }
      if (newNotAvailable !== oldNotAvailable && user?.id) {
        await supabase.from("school_change_log").insert({
          school_id: id,
          field_name: "maxpreps_not_available",
          old_value: String(oldNotAvailable),
          new_value: String(newNotAvailable),
          source: "Edited directly by verification staff",
          changed_by: user.id,
        });
      }
      setEditingMaxpreps(false);
      load();
    } catch (err) {
      setMaxprepsError(err.message || "Could not save this MaxPreps URL.");
    } finally {
      setMaxprepsSaving(false);
    }
  }

  function startEditAthletics() {
    setAthleticsDraft(school.athletics_url || "");
    setAthleticsError("");
    setAthleticsNotAvailable(!!school.athletics_not_available);
    setDiscoverAthleticsError("");
    setAthleticsSuggestions([]);
    setEditingAthletics(true);
  }

  // Only ever returns candidate links for a human to review and pick from
  // -- never writes athletics_url on its own (see the API route's own
  // comment for why).
  async function discoverAthletics() {
    setDiscoveringAthletics(true);
    setDiscoverAthleticsError("");
    setAthleticsSuggestions([]);
    try {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      const res = await fetchWithTimeout(`/api/schools/${id}/discover-athletics`, {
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
    setAthleticsDraft(link);
    setAthleticsSuggestions([]);
  }

  async function saveAthleticsDirect(e) {
    e.preventDefault();
    setAthleticsError("");
    setAthleticsSaving(true);
    try {
      const newVal = athleticsDraft.trim() || null;
      const oldVal = school.athletics_url || null;
      const newNotAvailable = !!athleticsNotAvailable;
      const oldNotAvailable = !!school.athletics_not_available;
      const { error } = await supabase
        .from("schools")
        .update({ athletics_url: newVal, athletics_not_available: newNotAvailable, updated_at: new Date().toISOString() })
        .eq("id", id);
      if (error) throw error;
      if (newVal !== oldVal && user?.id) {
        await supabase.from("school_change_log").insert({
          school_id: id,
          field_name: "athletics_url",
          old_value: oldVal,
          new_value: newVal,
          source: "Edited directly by verification staff",
          changed_by: user.id,
        });
      }
      if (newNotAvailable !== oldNotAvailable && user?.id) {
        await supabase.from("school_change_log").insert({
          school_id: id,
          field_name: "athletics_not_available",
          old_value: String(oldNotAvailable),
          new_value: String(newNotAvailable),
          source: "Edited directly by verification staff",
          changed_by: user.id,
        });
      }
      setEditingAthletics(false);
      load();
    } catch (err) {
      setAthleticsError(err.message || "Could not save this athletics site URL.");
    } finally {
      setAthleticsSaving(false);
    }
  }

  // Resolves every pending "possibly outdated" flag on this school, not
  // just the current viewer's own -- same behavior as resolvePendingFlags
  // on the Data Quality Review page. Called any time staff mark this
  // record verified, whether via Quick Fix, Mark Coach Change, or plain
  // Mark Verified, since all three are a human confirming the record.
  // The nightly Coach-Change Radar sweep (app/api/cron/recheck-schools)
  // picks its batch from school_recheck_log, not from
  // verification_status/last_verified_at -- so without this, a school just
  // verified by hand here would still show up in tonight's automated
  // batch. Logging a row here moves it to the back of that queue exactly
  // like a real website check would. result is constrained to the same
  // five values the automated checks use (see school_recheck_log's CHECK
  // constraint) -- "confirmed" is the closest fit; the [Manual
  // verification] detail prefix is what tells this apart from an
  // automated check. Best-effort: this is scheduling bookkeeping, not the
  // verification itself, so a failure here shouldn't block the action
  // that's actually marking the school verified.
  async function logManualVerification(merged) {
    try {
      await supabase.from("school_recheck_log").insert({
        school_id: id,
        checked_by: user.id,
        website_checked: merged.website || null,
        coach_name_checked: [merged.hc_first_name, merged.hc_last_name].filter(Boolean).join(" ") || null,
        result: "confirmed",
        detail: "[Manual verification] Marked verified by a staff member — not an automated website check.",
      });
    } catch (err) {
      console.error("Could not log manual verification", err);
    }
  }

  async function resolveAllPendingFlags() {
    await supabase
      .from("school_flags")
      .update({ status: "resolved", resolved_by: user.id, resolved_at: new Date().toISOString() })
      .eq("school_id", id)
      .eq("status", "pending");
  }

  function startStaffEdit() {
    setStaffCoachChangeFrom(null);
    setStaffSaveError("");
    setStaffEditValues({
      hc_first_name: school.hc_first_name || "",
      hc_last_name: school.hc_last_name || "",
      hc_email: school.hc_email || "",
      hc_cell: school.hc_cell || "",
      hc_office: school.hc_office || "",
      hc_twitter: school.hc_twitter || "",
      hc_facebook: school.hc_facebook || "",
      hc_instagram: school.hc_instagram || "",
      hudl_team_url: school.hudl_team_url || "",
      ad_name: school.ad_name || "",
      ad_email: school.ad_email || "",
    });
    setStaffSocialNotAvailable(!!school.social_not_available);
    setAiSuggestError("");
    setAiSuggestInfo(null);
    setDiscoverSocialError("");
    setSocialSuggestions({ twitter: [], facebook: [], instagram: [] });
    setStaffEditing(true);
  }

  // Same editor, opened to record a head coach change specifically: fields
  // start blank instead of pre-filled, and the save gets tagged "Head
  // coach change (manual)" in school_change_log so it shows up correctly
  // in the Coach Change History report. The "no social available" flag is
  // about the outgoing coach, so it resets too -- the new coach's social
  // presence hasn't been checked yet.
  function startStaffCoachChange() {
    setStaffCoachChangeFrom(school);
    setStaffSaveError("");
    setStaffEditValues(EMPTY_STAFF_FORM);
    setStaffSocialNotAvailable(false);
    setStaffEditing(true);
  }

  function cancelStaffEdit() {
    setStaffEditing(false);
    setStaffCoachChangeFrom(null);
    setStaffSaveError("");
  }

  // AI-assisted lookup of the head coach's name/email/cell/office from the
  // school's website -- same route the Data Quality Quick Fix panel uses
  // (see app/api/schools/[id]/discover-coach-info). Only ever fills the
  // Quick Fix fields below for a human to review before Save; never writes
  // to schools on its own.
  async function suggestCoachInfo() {
    setAiSuggesting(true);
    setAiSuggestError("");
    setAiSuggestInfo(null);
    try {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      const res = await fetchWithTimeout(`/api/schools/${id}/discover-coach-info`, {
        method: "POST",
        headers: { Authorization: `Bearer ${session?.access_token}` },
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || "Could not look up coach info.");
      setStaffEditValues((prev) => ({
        ...prev,
        hc_first_name: json.hc_first_name || prev.hc_first_name,
        hc_last_name: json.hc_last_name || prev.hc_last_name,
        hc_email: json.hc_email || prev.hc_email,
        hc_office: json.hc_office || prev.hc_office,
        hc_cell: json.hc_cell || prev.hc_cell,
        hc_twitter: json.hc_twitter || prev.hc_twitter,
        hc_facebook: json.hc_facebook || prev.hc_facebook,
        ad_name: json.ad_name || prev.ad_name,
        ad_email: json.ad_email || prev.ad_email,
      }));
      setAiSuggestInfo({ confidence: json.confidence, source: json.source, notes: json.notes, hc_email_estimated: json.hc_email_estimated });
    } catch (err) {
      setAiSuggestError(err.message || "Could not look up coach info.");
    } finally {
      setAiSuggesting(false);
    }
  }

  // Searches Twitter/X and Facebook for the coach name currently sitting in
  // the Quick Fix form (not necessarily saved yet) -- same route as the Data
  // Quality Quick Fix panel (see app/api/schools/[id]/discover-social), so
  // this can run right after Suggest Coach Info or Mark Coach Change fills
  // in a new name, before that's been saved.
  async function discoverSocial() {
    setDiscoveringSocial(true);
    setDiscoverSocialError("");
    setSocialSuggestions({ twitter: [], facebook: [], instagram: [] });
    try {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      const res = await fetchWithTimeout(`/api/schools/${id}/discover-social`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${session?.access_token}` },
        body: JSON.stringify({ hc_first_name: staffEditValues.hc_first_name, hc_last_name: staffEditValues.hc_last_name }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || "Could not search for social media.");
      setSocialSuggestions({ twitter: json.twitter || [], facebook: json.facebook || [], instagram: json.instagram || [] });
      if (!json.twitter?.length && !json.facebook?.length && !json.instagram?.length) setDiscoverSocialError("Nothing turned up on X, Facebook or Instagram. Try searching directly and paste the link in.");
    } catch (err) {
      setDiscoverSocialError(err.message || "Could not search for social media.");
    } finally {
      setDiscoveringSocial(false);
    }
  }

  function pickSocialSuggestion(field, link) {
    setStaffEditValues((prev) => ({ ...prev, [field]: link }));
    setSocialSuggestions((prev) => ({ ...prev, [field === "hc_twitter" ? "twitter" : field === "hc_instagram" ? "instagram" : "facebook"]: [] }));
  }

  // Shared by saveStaffEdit AND markVerified below -- the Dead Email
  // Recovery tie-in. Larry's own framing was "when I look at the record and
  // save/verify," which covers both of this page's confirm actions, not
  // just the Quick Fix Save button -- a first pass only wired this into
  // saveStaffEdit and missed Mark Verified, which is the button he actually
  // used testing it live (confirmed via school_recheck_log/school_change_log
  // timestamps on Albany HS, CA: logManualVerification ran but no
  // school_change_log entry landed, meaning the save path never touched it).
  // Checks whether this school currently has an open hard-bounce on
  // hc_email (i.e. it's sitting in the dead_email_schools view right now)
  // and whether the email being saved/verified is still that exact bounced
  // address -- the "I looked and it's still the right address" case, not a
  // real fix. Returns the matching email_bounce_events row so the caller
  // can stamp it, or null. A save that actually changes hc_email to
  // something new needs none of this -- the dead_email_schools view already
  // drops a school the moment its current hc_email no longer matches the
  // bounced one.
  async function findConfirmableBounce(oldHcEmail, newHcEmail) {
    try {
      const { data: latestBounce } = await supabase
        .from("email_bounce_events")
        .select("id, bounced_email")
        .eq("school_id", id)
        .eq("email_field", "hc_email")
        .order("detected_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (latestBounce && normEmail(latestBounce.bounced_email) === normEmail(oldHcEmail) && normEmail(newHcEmail) === normEmail(latestBounce.bounced_email)) {
        return latestBounce;
      }
      return null;
    } catch (err) {
      console.error("Could not check email_bounce_events for Dead Email Recovery tie-in", err);
      return null;
    }
  }

  // Stamps manually_confirmed_at/by on the bounce row findConfirmableBounce
  // matched, after the schools write that confirmed it has landed.
  async function stampBounceConfirmed(bounceRow, nowIso) {
    if (!bounceRow) return;
    const { error } = await supabase
      .from("email_bounce_events")
      .update({ manually_confirmed_at: nowIso, manually_confirmed_by: user.id })
      .eq("id", bounceRow.id);
    if (error) console.error("Could not stamp manually_confirmed_at/by on the bounce event", error);
  }

  // "Does the email on this record belong to the coach on it?" -- asked just
  // before a record is stamped Verified, because Verified is read as "this
  // contact info is right". Nov 2026: five schools were verified with the
  // new coach's name and the departed coach's email still on them. Uses the
  // school's change history to find the previous coach and whether the email
  // was touched since (lib/emailOwnership.js). Never blocks -- it asks, and
  // the reviewer can go ahead. Returns true to continue, false to stop.
  //   proposed: { first, last, email } as it WILL be after this action.
  async function confirmEmailOwnership(proposed) {
    try {
      const email = (proposed.email || "").trim();
      if (!email) return true;
      const curFirst = (school.hc_first_name || "").trim();
      const curLast = (school.hc_last_name || "").trim();
      const nameChanging = Boolean((curFirst || curLast) && ((proposed.first || "").trim() !== curFirst || (proposed.last || "").trim() !== curLast));
      let priorCoach;
      let carriedOver;
      if (nameChanging) {
        // This very save changes the coach: the coach on file now is the
        // previous one, and the email is carried over if it isn't being edited.
        priorCoach = { first: curFirst, last: curLast };
        carriedOver = email === (school.hc_email || "").trim();
      } else {
        const { data: hist, error: histErr } = await supabase
          .from("school_change_log")
          .select("field_name, old_value, new_value, changed_at")
          .eq("school_id", id)
          .in("field_name", ["hc_first_name", "hc_last_name", "hc_email"])
          .order("changed_at", { ascending: false })
          .limit(60);
        if (histErr) return true; // can't check -- don't get in the way
        const carry = carryOverFromHistory(hist || []);
        priorCoach = carry.priorCoach;
        carriedOver = carry.carriedOver === true && email === (school.hc_email || "").trim();
      }
      const verdict = assessEmailOwnership({
        email,
        coach: { first: (proposed.first || "").trim(), last: (proposed.last || "").trim() },
        priorCoach,
        carriedOver,
      });
      if (verdict.level === "ok") return true;
      return window.confirm(`${verdict.message}\n\nMarking this record Verified says the email is right. Continue anyway?`);
    } catch (err) {
      console.error("Email ownership check failed -- continuing without it", err);
      return true;
    }
  }

  async function saveStaffEdit(e) {
    e.preventDefault();
    setStaffSaveError("");
    setStaffSaving(true);
    try {
      const okToSave = await confirmEmailOwnership({
        first: staffEditValues.hc_first_name || "",
        last: staffEditValues.hc_last_name || "",
        email: staffEditValues.hc_email || "",
      });
      if (!okToSave) return;
      // Facebook and Instagram have their own boxes; a link in the wrong one is
      // refused here so it never sits in the wrong column.
      if (/instagram\.com|instagr\.am/i.test(staffEditValues.hc_facebook || "")) throw new Error("That Facebook box has an Instagram link. Put it in the Instagram box.");
      if (/facebook\.com|fb\.com/i.test(staffEditValues.hc_instagram || "")) throw new Error("That Instagram box has a Facebook link. Put it in the Facebook box.");
      // The Hudl box takes only a Hudl link; it is saved clean (no tracking part).
      const hudlTyped = (staffEditValues.hudl_team_url || "").trim();
      let hudlFinal = "";
      if (hudlTyped) {
        hudlFinal = normalizeHudlUrl(hudlTyped);
        if (!hudlFinal) throw new Error(hudlLinkProblem(hudlTyped));
      }
      const finalValues = { ...staffEditValues, hudl_team_url: hudlFinal };
      const isCoachChange = !!staffCoachChangeFrom;
      const changes = [];
      const nowIso = new Date().toISOString();
      const update = { verification_status: "verified", last_verified_at: nowIso, coach_radar_reviewed_at: nowIso };
      STAFF_EDIT_FIELDS.forEach(([field]) => {
        const newVal = (finalValues[field] || "").trim() || null;
        const oldVal = school[field] || null;
        if (newVal !== oldVal) {
          update[field] = newVal;
          changes.push({
            school_id: id,
            field_name: field,
            old_value: oldVal,
            new_value: newVal,
            source: isCoachChange ? "Head coach change (manual)" : "School profile (quick fix)",
            changed_by: user.id,
          });
        }
      });
      const newSocialNotAvailable = !!staffSocialNotAvailable;
      const oldSocialNotAvailable = !!school.social_not_available;
      if (newSocialNotAvailable !== oldSocialNotAvailable) {
        update.social_not_available = newSocialNotAvailable;
        changes.push({
          school_id: id,
          field_name: "social_not_available",
          old_value: String(oldSocialNotAvailable),
          new_value: String(newSocialNotAvailable),
          source: isCoachChange ? "Head coach change (manual)" : "School profile (quick fix)",
          changed_by: user.id,
        });
      }
      // A Hudl link is a bonus, never a verification. If the Hudl link is the only thing that changed, save just the link and
      // leave the verified status, the review flags and the bounce checks exactly as they were.
      const hudlOnly = changes.length > 0 && changes.every((c) => c.field_name === "hudl_team_url");
      if (hudlOnly) {
        const { error: hudlErr } = await supabase.from("schools").update({ hudl_team_url: update.hudl_team_url }).eq("id", id);
        if (hudlErr) throw hudlErr;
        const { error: hudlLogErr } = await supabase
          .from("school_change_log")
          .insert(changes.map((c) => ({ ...c, source: "School profile (Hudl link only, not a verification)" })));
        if (hudlLogErr) throw hudlLogErr;
        setStaffEditing(false);
        setStaffCoachChangeFrom(null);
        load();
        return;
      }
      // Dead Email Recovery tie-in -- see findConfirmableBounce above.
      const oldHcEmail = school.hc_email || null;
      const effectiveNewHcEmail = Object.prototype.hasOwnProperty.call(update, "hc_email") ? update.hc_email : oldHcEmail;
      const bounceConfirm = await findConfirmableBounce(oldHcEmail, effectiveNewHcEmail);
      if (bounceConfirm) {
        Object.assign(update, NEEDS_REVIEW_CLEAR_FIELDS);
        if (!Object.prototype.hasOwnProperty.call(update, "hc_email")) {
          // No plain field-diff entry will be written for hc_email since it
          // didn't change -- add the same no-op confirmation log entry
          // Dead Email Recovery's own Confirm button writes, so this still
          // leaves a durable record that a human re-checked it here.
          changes.push({
            school_id: id,
            field_name: "hc_email",
            old_value: oldHcEmail,
            new_value: oldHcEmail,
            source: `School profile (quick fix) -- confirmed same address, no better option found (Claude, ${nowIso.slice(0, 10)})`,
            changed_by: user.id,
          });
        }
      }

      // confidence_score isn't set here -- the schools table recomputes it
      // itself on every write via trg_set_school_confidence_score.
      const { error } = await supabase.from("schools").update(update).eq("id", id);
      if (error) throw error;
      if (changes.length) {
        const { error: logError } = await supabase.from("school_change_log").insert(changes);
        if (logError) throw logError;
      }
      await stampBounceConfirmed(bounceConfirm, nowIso);
      await logManualVerification({ ...school, ...update });
      await resolveAllPendingFlags();
      setStaffEditing(false);
      setStaffCoachChangeFrom(null);
      load();
    } catch (err) {
      setStaffSaveError(err.message || "Could not save this fix.");
    } finally {
      setStaffSaving(false);
    }
  }

  async function markVerified() {
    setMarkingVerified(true);
    setMarkVerifiedError("");
    try {
      const okToVerify = await confirmEmailOwnership({
        first: school.hc_first_name || "",
        last: school.hc_last_name || "",
        email: school.hc_email || "",
      });
      if (!okToVerify) return;
      const nowIso = new Date().toISOString();
      const update = { verification_status: "verified", last_verified_at: nowIso, coach_radar_reviewed_at: nowIso };
      // Dead Email Recovery tie-in -- see findConfirmableBounce above. Mark
      // Verified never changes hc_email itself (unlike Quick Fix Save), so a
      // school with an open bounce still present here is always the "same
      // address, no better option found" case: Larry opened the stuck
      // record, looked, and this is him saying it's still right.
      const oldHcEmail = school.hc_email || null;
      const bounceConfirm = await findConfirmableBounce(oldHcEmail, oldHcEmail);
      if (bounceConfirm) Object.assign(update, NEEDS_REVIEW_CLEAR_FIELDS);
      const { error } = await supabase.from("schools").update(update).eq("id", id);
      if (error) throw error;
      if (bounceConfirm) {
        const { error: logError } = await supabase.from("school_change_log").insert({
          school_id: id,
          field_name: "hc_email",
          old_value: oldHcEmail,
          new_value: oldHcEmail,
          source: `School profile (Mark Verified) -- confirmed same address, no better option found (Claude, ${nowIso.slice(0, 10)})`,
          changed_by: user.id,
        });
        if (logError) console.error("Could not log the Dead Email Recovery confirmation", logError);
      }
      await stampBounceConfirmed(bounceConfirm, nowIso);
      await logManualVerification({ ...school, ...update });
      await resolveAllPendingFlags();
      load();
    } catch (err) {
      setMarkVerifiedError(err.message || "Could not mark this school verified.");
    } finally {
      setMarkingVerified(false);
    }
  }

  // Tells Coach-Change Radar's nightly sweep to leave this school alone for
  // the next COACH_RADAR_REVIEW_EXCLUSION_MONTHS (school_recheck_priority
  // excludes it while coach_radar_reviewed_at is set and recent) -- for
  // when a human has personally confirmed the coach info is current and
  // there's no point spending a nightly check-run reconfirming it.
  // Separate from Mark Verified above: this doesn't touch
  // verification_status at all, it only affects whether the nightly sweep
  // touches this record.
  async function markReviewed() {
    setMarkingReviewed(true);
    setMarkReviewedError("");
    try {
      const now = new Date().toISOString();
      const { error } = await supabase.from("schools").update({ coach_radar_reviewed_at: now }).eq("id", id);
      if (error) throw error;
      await supabase.from("school_change_log").insert({
        school_id: id,
        field_name: "coach_radar_reviewed_at",
        old_value: school.coach_radar_reviewed_at || "null",
        new_value: now,
        source: `Marked reviewed -- excluded from nightly Coach-Change Radar recheck for ${COACH_RADAR_REVIEW_EXCLUSION_MONTHS} months (manual)`,
        changed_by: user.id,
      });
      load();
    } catch (err) {
      setMarkReviewedError(err.message || "Could not mark this school reviewed.");
    } finally {
      setMarkingReviewed(false);
    }
  }

  // Reverses markReviewed() -- puts the school back in tonight's nightly
  // sweep instead of waiting out the rest of the exclusion window.
  async function undoMarkReviewed() {
    setUndoingReviewed(true);
    setUndoReviewedError("");
    try {
      const { error } = await supabase.from("schools").update({ coach_radar_reviewed_at: null }).eq("id", id);
      if (error) throw error;
      await supabase.from("school_change_log").insert({
        school_id: id,
        field_name: "coach_radar_reviewed_at",
        old_value: school.coach_radar_reviewed_at || "null",
        new_value: "null",
        source: "Un-marked reviewed -- resumed nightly Coach-Change Radar eligibility (manual)",
        changed_by: user.id,
      });
      load();
    } catch (err) {
      setUndoReviewedError(err.message || "Could not undo this.");
    } finally {
      setUndoingReviewed(false);
    }
  }

  // Soft-close instead of deleting the row -- see the add_school_closed_status
  // migration for why. Requires a reason (optional, but kept on file for
  // context if the closure is ever questioned or reopened). Same
  // school_change_log bookkeeping as every other staff write on this page.
  async function closeSchool(e) {
    e.preventDefault();
    setMarkingClosed(true);
    setMarkClosedError("");
    try {
      const now = new Date().toISOString();
      const reason = closeReason.trim();
      const isFootballOnly = closeCategory === "football_discontinued";
      const update = { is_closed: true, closed_at: now, closed_by: user.id, closed_reason: reason || null, closed_category: closeCategory };
      const { error } = await supabase.from("schools").update(update).eq("id", id);
      if (error) throw error;
      const label = isFootballOnly ? "Football program discontinued (manual)" : "Marked closed (manual)";
      await supabase.from("school_change_log").insert({
        school_id: id,
        field_name: "is_closed",
        old_value: "false",
        new_value: "true",
        source: reason ? `${label}: ${reason}` : label,
        changed_by: user.id,
      });
      // Closing a school stops it from being picked up by FUTURE batch runs
      // (every batch tool's candidate query already filters is_closed=false),
      // but says nothing about rows that already exist from runs created
      // before today -- without this, a school closed today still shows up
      // as "pending" in every older run it was ever swept into, forever,
      // and a reviewer has to notice and skip it by hand in each one. Clear
      // every still-pending row for this school across all four batch
      // tools' item tables in one shot instead, same as an ordinary Skip
      // (review_status stays within the tools' existing "skipped" badge/CSV
      // handling -- no new status value needed).
      await Promise.all(
        ["coach_info_batch_items", "social_batch_items", "athletics_batch_items", "maxpreps_batch_items"].map((table) =>
          supabase
            .from(table)
            .update({ review_status: "skipped", reviewed_at: now, reviewed_by: user.id })
            .eq("school_id", id)
            .eq("review_status", "pending")
        )
      );
      setShowCloseForm(false);
      setCloseReason("");
      setCloseCategory("school_closed");
      load();
    } catch (err) {
      setMarkClosedError(err.message || "Could not mark this school closed.");
    } finally {
      setMarkingClosed(false);
    }
  }

  // Reverses closeSchool() -- for a school marked closed in error, or one
  // that reopens. The school shows up in Search/Map/public search again
  // immediately once this saves.
  async function reopenSchool() {
    setReopening(true);
    setReopenError("");
    try {
      const update = { is_closed: false, closed_at: null, closed_by: null, closed_reason: null, closed_category: null };
      const { error } = await supabase.from("schools").update(update).eq("id", id);
      if (error) throw error;
      await supabase.from("school_change_log").insert({
        school_id: id,
        field_name: "is_closed",
        old_value: "true",
        new_value: "false",
        source: "Reopened (manual)",
        changed_by: user.id,
      });
      load();
    } catch (err) {
      setReopenError(err.message || "Could not reopen this school.");
    } finally {
      setReopening(false);
    }
  }

  if (loading) return <div className="view"><div className="empty-state">Loading school profile…</div></div>;
  if (!school) return <div className="view"><div className="notice danger">School not found.</div></div>;

  const collegeName = college?.name || "your college";

  return (
    <div className="view">
      <button className="btn btn-sm" style={{ marginBottom: 12 }} onClick={() => router.back()}>
        ← Back
      </button>
      <div className="view-header">
        <div>
          <h1>
            {school.name}
            {school.is_co_op === "Yes" && (
              <span className="badge" style={{ marginLeft: 10, verticalAlign: "middle", color: "#5b3fa6", background: "#efe9fb", fontWeight: 700 }} title="This school plays in a co-op / combined football program">
                Co-op
              </span>
            )}
            {school.is_closed && (
              <span className="badge badge-private" style={{ marginLeft: 10, verticalAlign: "middle" }}>
                {school.closed_category === "football_discontinued" ? "Football program discontinued" : "Closed"}
                {school.closed_at ? ` ${new Date(school.closed_at).toLocaleDateString()}` : ""}
              </span>
            )}
          </h1>
          <p>
            {school.city}, {school.state} {school.zip} · {school.school_type} {school.classification ? `· ${school.classification}` : ""}
          </p>
          {school.is_closed && school.closed_reason && (
            <p style={{ fontSize: 12.5, color: "#697386", marginTop: 2 }}>
              {school.closed_category === "football_discontinued" ? "Football program discontinued" : "Closed"}: {school.closed_reason}
            </p>
          )}
        </div>
      </div>

      <div className="grid grid-2">
        <div>
          <div className="card" style={{ marginBottom: 14 }}>
            <h3>Verification</h3>
            <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 6, flexWrap: "wrap" }}>
              <span className="badge" style={{ background: verificationTierLabel(school).bg, color: verificationTierLabel(school).fg }}>
                {verificationTierLabel(school).text}
              </span>
              <span style={{ fontSize: 12, fontWeight: 600, color: confidenceColor(school.confidence_score ?? 0) }}>
                Confidence score: {school.confidence_score ?? 0}%
              </span>
              {school.claimed_by && <span className="badge badge-contacted">Coach-verified listing</span>}
              {school.record_updated && (
                <span className="badge badge-not-contacted" title={school.record_last_updated_at ? `Last changed ${new Date(school.record_last_updated_at).toLocaleDateString()}` : "This record has been changed since it was imported."}>
                  Updated{school.record_last_updated_at ? ` ${new Date(school.record_last_updated_at).toLocaleDateString()}` : ""}
                </span>
              )}
            </div>
            <div className="notice">Source: {school.source || "CSD Master Coaches Database"}.</div>

            <div style={{ marginTop: 10, borderTop: "1px solid #eef0f3", paddingTop: 10 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                <button className="btn btn-sm" onClick={checkForUpdates} disabled={checkingUpdate}>
                  {checkingUpdate ? "Checking website…" : "Check for updates"}
                </button>
                {isStaff && (
                  <button className="btn btn-sm" disabled={markingVerified} onClick={markVerified}>
                    {markingVerified ? "Marking…" : "Mark Verified"}
                  </button>
                )}
                {lastRecheck && (
                  <span style={{ fontSize: 11.5, color: "#697386" }}>
                    Last checked {new Date(lastRecheck.checked_at).toLocaleDateString()} — {RECHECK_RESULT_LABEL[lastRecheck.result] || lastRecheck.result}
                  </span>
                )}
              </div>
              <p style={{ fontSize: 11.5, color: "#9aa5b1", marginTop: 6 }}>
                Checks this school&apos;s own website for the on-file head coach&apos;s name — an automated first pass, not a replacement for verifier review.
              </p>
              {recheckError && <div className="notice danger" style={{ marginTop: 8 }}>{recheckError}</div>}
              {markVerifiedError && <div className="notice danger" style={{ marginTop: 8 }}>{markVerifiedError}</div>}
              {recheckResult && (
                <div className={RECHECK_RESULT_CLASS[recheckResult.result] || "notice"} style={{ marginTop: 8 }}>
                  {RECHECK_RESULT_LABEL[recheckResult.result] || recheckResult.result}
                  {recheckResult.detail ? ` ${recheckResult.detail}` : ""}
                </div>
              )}
            </div>

            {isStaff && (
              <div style={{ marginTop: 10, borderTop: "1px solid #eef0f3", paddingTop: 10 }}>
                {school.coach_radar_reviewed_at && reviewExcludedUntil(school.coach_radar_reviewed_at) > new Date() ? (
                  <>
                    <div className="notice" style={{ marginBottom: 8 }}>
                      ✓ Marked reviewed on {new Date(school.coach_radar_reviewed_at).toLocaleDateString()} — the nightly Coach-Change Radar sweep will skip this school until{" "}
                      {reviewExcludedUntil(school.coach_radar_reviewed_at).toLocaleDateString()}, when it automatically resumes.
                    </div>
                    {undoReviewedError && <div className="notice danger" style={{ marginBottom: 8 }}>{undoReviewedError}</div>}
                    <button className="btn btn-sm" disabled={undoingReviewed} onClick={undoMarkReviewed}>
                      {undoingReviewed ? "Undoing…" : "Undo — resume nightly recheck now"}
                    </button>
                  </>
                ) : (
                  <>
                    <button className="btn btn-sm" disabled={markingReviewed} onClick={markReviewed}>
                      {markingReviewed ? "Marking…" : "Mark Reviewed"}
                    </button>
                    <p style={{ fontSize: 11.5, color: "#9aa5b1", marginTop: 6 }}>
                      I personally checked this school&apos;s coach info — skip it in the nightly Coach-Change Radar sweep for the next {COACH_RADAR_REVIEW_EXCLUSION_MONTHS} months (it automatically resumes after that, in case the coach changes later).
                    </p>
                    {markReviewedError && <div className="notice danger" style={{ marginTop: 8 }}>{markReviewedError}</div>}
                  </>
                )}
              </div>
            )}

            {!showFlagForm && !(myFlag && myFlag.status === "pending") && (
              <button className="btn btn-sm" style={{ marginTop: 10 }} onClick={() => setShowFlagForm(true)}>
                Flag as possibly outdated
              </button>
            )}
            {myFlag && myFlag.status === "pending" && !showFlagForm && (
              <div className="notice" style={{ marginTop: 10 }}>
                You flagged this listing on {new Date(myFlag.created_at).toLocaleDateString()} — a verifier will take a look.
              </div>
            )}
            {showFlagForm && (
              <form onSubmit={submitFlag} style={{ marginTop: 10, borderTop: "1px solid #eef0f3", paddingTop: 10 }}>
                {flagError && <div className="notice danger" style={{ marginBottom: 8 }}>{flagError}</div>}
                <div className="form-field">
                  <label>Why does this look outdated? (optional)</label>
                  <input value={flagReason} onChange={(e) => setFlagReason(e.target.value)} placeholder="Called the office, they said this coach left…" />
                </div>
                <div style={{ display: "flex", gap: 8 }}>
                  <button className="btn btn-sm btn-primary" disabled={submittingFlag}>
                    {submittingFlag ? "Submitting…" : "Submit flag"}
                  </button>
                  <button type="button" className="btn btn-sm" onClick={() => setShowFlagForm(false)} disabled={submittingFlag}>
                    Cancel
                  </button>
                </div>
              </form>
            )}

            {isStaff && (
              <div style={{ marginTop: 10, borderTop: "1px solid #eef0f3", paddingTop: 10 }}>
                {school.is_closed ? (
                  <>
                    <div className="notice danger" style={{ marginBottom: 8 }}>
                      {CLOSE_CATEGORY_LABEL[school.closed_category] || CLOSE_CATEGORY_LABEL.school_closed}
                      {school.closed_at ? ` on ${new Date(school.closed_at).toLocaleDateString()}` : ""}
                      {school.closed_reason ? ` — ${school.closed_reason}` : ""}. Hidden from Search, the Map, and the public prospect-submission form.
                    </div>
                    {reopenError && <div className="notice danger" style={{ marginBottom: 8 }}>{reopenError}</div>}
                    <button className="btn btn-sm" disabled={reopening} onClick={reopenSchool}>
                      {reopening ? "Reopening…" : "Reopen School"}
                    </button>
                  </>
                ) : !showCloseForm ? (
                  <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                    <button className="btn btn-sm" onClick={() => { setCloseCategory("school_closed"); setShowCloseForm(true); }}>
                      Mark School Closed
                    </button>
                    <button className="btn btn-sm" onClick={() => { setCloseCategory("football_discontinued"); setShowCloseForm(true); }}>
                      Football Program Discontinued
                    </button>
                  </div>
                ) : (
                  <form onSubmit={closeSchool}>
                    {markClosedError && <div className="notice danger" style={{ marginBottom: 8 }}>{markClosedError}</div>}
                    <div className="form-field">
                      <label>Reason (optional)</label>
                      <input
                        value={closeReason}
                        onChange={(e) => setCloseReason(e.target.value)}
                        placeholder={
                          closeCategory === "football_discontinued"
                            ? "Dropped football after 2025 season, low roster numbers, etc."
                            : "Consolidated with Example High School, closed permanently, etc."
                        }
                      />
                    </div>
                    <p style={{ fontSize: 11.5, color: "#9aa5b1", marginTop: -4, marginBottom: 8 }}>
                      {closeCategory === "football_discontinued"
                        ? "For a school that's still open but has cut its football program. "
                        : ""}
                      This hides the school from Search, the Map, and the public prospect-submission form — it stays visible anywhere it&apos;s already linked (a college&apos;s board/watchlist, a prospect&apos;s record), and can be reversed anytime with &quot;Reopen School.&quot;
                    </p>
                    <div style={{ display: "flex", gap: 8 }}>
                      <button className="btn btn-sm btn-gold" disabled={markingClosed}>
                        {markingClosed
                          ? "Saving…"
                          : closeCategory === "football_discontinued"
                          ? "Confirm: Football Program Discontinued"
                          : "Confirm: Mark Closed"}
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => {
                          setShowCloseForm(false);
                          setCloseReason("");
                          setCloseCategory("school_closed");
                          setMarkClosedError("");
                        }}
                        disabled={markingClosed}
                      >
                        Cancel
                      </button>
                    </div>
                  </form>
                )}
              </div>
            )}
          </div>

          <div className="card" style={{ marginBottom: 14 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4, flexWrap: "wrap", gap: 8 }}>
              <h3 style={{ margin: 0 }}>School Info</h3>
              {isStaff && (
                <div style={{ display: "flex", gap: 6 }}>
                  {!editingSchoolInfo && (
                    <button className="btn btn-sm btn-primary" onClick={startEditSchoolInfo}>
                      Edit School Info
                    </button>
                  )}
                  {!editingWebsite && (
                    <button className="btn btn-sm" onClick={startEditWebsite}>
                      Edit website
                    </button>
                  )}
                  {!editingMaxpreps && (
                    <button className="btn btn-sm" onClick={startEditMaxpreps}>
                      {school.maxpreps_url ? "Edit MaxPreps URL" : "Add MaxPreps URL"}
                    </button>
                  )}
                  {!editingAthletics && (
                    <button className="btn btn-sm" onClick={startEditAthletics}>
                      {school.athletics_url ? "Edit Athletics URL" : "Add Athletics URL"}
                    </button>
                  )}
                </div>
              )}
            </div>
            <div className="kv" style={{ marginTop: 10 }}>
              <div className="k">Address</div>
              <div className="v">
                {school.addr1}
                {school.addr2 ? `, ${school.addr2}` : ""}
              </div>
              <div className="k">County</div>
              <div className="v">{school.county}</div>
              <div className="k">Main phone</div>
              <div className="v">{fmtPhone(school.phone) || "—"}</div>
              <div className="k">Website</div>
              <div className="v">
                {!editingWebsite &&
                  (school.website ? (
                    <a href={withProtocol(school.website)} target="_blank" rel="noopener noreferrer">
                      {school.website}
                    </a>
                  ) : (
                    "—"
                  ))}
              </div>
              <div className="k">Classification</div>
              <div className="v">{school.classification || "—"}</div>
              <div className="k">MaxPreps URL</div>
              <div className="v">
                {!editingMaxpreps &&
                  (school.maxpreps_url ? (
                    <a href={withProtocol(school.maxpreps_url)} target="_blank" rel="noopener noreferrer">
                      {school.maxpreps_url}
                    </a>
                  ) : school.maxpreps_not_available ? (
                    <span style={{ color: "#1d7a4c" }}>✓ Confirmed — no MaxPreps page</span>
                  ) : (
                    "—"
                  ))}
              </div>
              <div className="k">Athletics URL</div>
              <div className="v">
                {!editingAthletics &&
                  (school.athletics_url ? (
                    <a href={withProtocol(school.athletics_url)} target="_blank" rel="noopener noreferrer">
                      {school.athletics_url}
                    </a>
                  ) : school.athletics_not_available ? (
                    <span style={{ color: "#1d7a4c" }}>✓ Confirmed — no athletics website</span>
                  ) : (
                    "—"
                  ))}
              </div>
            </div>

            {editingSchoolInfo && (
              <form onSubmit={saveSchoolInfoDirect} style={{ marginTop: 10, borderTop: "1px solid #eef0f3", paddingTop: 10 }}>
                {schoolInfoError && <div className="notice danger" style={{ marginBottom: 10 }}>{schoolInfoError}</div>}
                <div className="grid grid-2" style={{ gap: 10, marginBottom: 4 }}>
                  <div className="form-field">
                    <label>{SCHOOL_INFO_FIELD_LABELS.name} *</label>
                    <input value={schoolInfoDraft.name || ""} onChange={(e) => setSchoolInfoDraft((v) => ({ ...v, name: e.target.value }))} required />
                  </div>
                  <div className="form-field">
                    <label>{SCHOOL_INFO_FIELD_LABELS.school_type}</label>
                    <select value={schoolInfoDraft.school_type || ""} onChange={(e) => setSchoolInfoDraft((v) => ({ ...v, school_type: e.target.value }))}>
                      <option value="">—</option>
                      <option value="Public">Public</option>
                      <option value="Private">Private</option>
                    </select>
                  </div>
                </div>
                <div className="grid grid-2" style={{ gap: 10, marginBottom: 4 }}>
                  <div className="form-field">
                    <label>{SCHOOL_INFO_FIELD_LABELS.addr1}</label>
                    <input value={schoolInfoDraft.addr1 || ""} onChange={(e) => setSchoolInfoDraft((v) => ({ ...v, addr1: e.target.value }))} />
                  </div>
                  <div className="form-field">
                    <label>{SCHOOL_INFO_FIELD_LABELS.addr2}</label>
                    <input value={schoolInfoDraft.addr2 || ""} onChange={(e) => setSchoolInfoDraft((v) => ({ ...v, addr2: e.target.value }))} />
                  </div>
                </div>
                <div className="grid grid-2" style={{ gap: 10, marginBottom: 4 }}>
                  <div className="form-field">
                    <label>{SCHOOL_INFO_FIELD_LABELS.city}</label>
                    <input value={schoolInfoDraft.city || ""} onChange={(e) => setSchoolInfoDraft((v) => ({ ...v, city: e.target.value }))} />
                  </div>
                  <div className="form-field">
                    <label>{SCHOOL_INFO_FIELD_LABELS.county}</label>
                    <input value={schoolInfoDraft.county || ""} onChange={(e) => setSchoolInfoDraft((v) => ({ ...v, county: e.target.value }))} />
                  </div>
                </div>
                <div className="grid grid-2" style={{ gap: 10, marginBottom: 4 }}>
                  <div className="form-field">
                    <label>{SCHOOL_INFO_FIELD_LABELS.state} *</label>
                    <select value={schoolInfoDraft.state || ""} onChange={(e) => setSchoolInfoDraft((v) => ({ ...v, state: e.target.value }))} required>
                      <option value="">—</option>
                      {STATES.map((s) => (
                        <option key={s} value={s}>
                          {s}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="form-field">
                    <label>{SCHOOL_INFO_FIELD_LABELS.zip}</label>
                    <input value={schoolInfoDraft.zip || ""} onChange={(e) => setSchoolInfoDraft((v) => ({ ...v, zip: e.target.value }))} />
                  </div>
                </div>
                <div className="grid grid-2" style={{ gap: 10, marginBottom: 8 }}>
                  <div className="form-field">
                    <label>{SCHOOL_INFO_FIELD_LABELS.classification}</label>
                    <input
                      placeholder="e.g. 4A, D2, GRP 1"
                      value={schoolInfoDraft.classification || ""}
                      onChange={(e) => setSchoolInfoDraft((v) => ({ ...v, classification: e.target.value }))}
                    />
                  </div>
                  <div className="form-field">
                    <label>{SCHOOL_INFO_FIELD_LABELS.phone}</label>
                    <input value={schoolInfoDraft.phone || ""} onChange={(e) => setSchoolInfoDraft((v) => ({ ...v, phone: e.target.value }))} />
                  </div>
                </div>
                <div style={{ display: "flex", gap: 8 }}>
                  <button className="btn btn-sm btn-primary" disabled={schoolInfoSaving}>
                    {schoolInfoSaving ? "Saving…" : "Save"}
                  </button>
                  <button type="button" className="btn btn-sm" onClick={() => setEditingSchoolInfo(false)} disabled={schoolInfoSaving}>
                    Cancel
                  </button>
                </div>
              </form>
            )}

            {editingWebsite && (
              <form onSubmit={saveWebsiteDirect} style={{ marginTop: 10, borderTop: "1px solid #eef0f3", paddingTop: 10 }}>
                {websiteError && <div className="notice danger" style={{ marginBottom: 10 }}>{websiteError}</div>}
                <div className="form-field">
                  <label>Website</label>
                  <input value={websiteDraft} onChange={(e) => setWebsiteDraft(e.target.value)} placeholder="www.school.edu/athletics" />
                </div>
                <div style={{ display: "flex", gap: 8 }}>
                  <button className="btn btn-sm btn-primary" disabled={websiteSaving}>
                    {websiteSaving ? "Saving…" : "Save"}
                  </button>
                  <button type="button" className="btn btn-sm" onClick={() => setEditingWebsite(false)} disabled={websiteSaving}>
                    Cancel
                  </button>
                </div>
              </form>
            )}

            {editingMaxpreps && (
              <form onSubmit={saveMaxprepsDirect} style={{ marginTop: 10, borderTop: "1px solid #eef0f3", paddingTop: 10 }}>
                {maxprepsError && <div className="notice danger" style={{ marginBottom: 10 }}>{maxprepsError}</div>}
                <div className="form-field">
                  <label>MaxPreps URL</label>
                  <input value={maxprepsDraft} onChange={(e) => setMaxprepsDraft(e.target.value)} placeholder="www.maxpreps.com/school/team/football/roster" />
                </div>
                <p style={{ fontSize: 11.5, color: "#9aa5b1", marginTop: -4, marginBottom: 8 }}>
                  Used as a fallback by Coach-Change Radar when the school&apos;s own website doesn&apos;t confirm the head coach&apos;s name.
                </p>
                <div className="form-field" style={{ marginBottom: 8 }}>
                  <label style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 400 }}>
                    <input
                      type="checkbox"
                      checked={maxprepsNotAvailable}
                      onChange={(e) => setMaxprepsNotAvailable(e.target.checked)}
                    />
                    No MaxPreps page for this program (confirmed, not just unchecked)
                  </label>
                </div>
                <div style={{ marginBottom: 8 }}>
                  <button type="button" className="btn btn-sm" disabled={discovering} onClick={discoverMaxPreps}>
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
                </div>
                <div style={{ display: "flex", gap: 8 }}>
                  <button className="btn btn-sm btn-primary" disabled={maxprepsSaving}>
                    {maxprepsSaving ? "Saving…" : "Save"}
                  </button>
                  <button type="button" className="btn btn-sm" onClick={() => setEditingMaxpreps(false)} disabled={maxprepsSaving}>
                    Cancel
                  </button>
                </div>
              </form>
            )}

            {editingAthletics && (
              <form onSubmit={saveAthleticsDirect} style={{ marginTop: 10, borderTop: "1px solid #eef0f3", paddingTop: 10 }}>
                {athleticsError && <div className="notice danger" style={{ marginBottom: 10 }}>{athleticsError}</div>}
                <div className="form-field">
                  <label>Athletics URL</label>
                  <input value={athleticsDraft} onChange={(e) => setAthleticsDraft(e.target.value)} placeholder="www.school.edu/athletics or a separate rSchoolToday/SportsEngine site" />
                </div>
                <p style={{ fontSize: 11.5, color: "#9aa5b1", marginTop: -4, marginBottom: 8 }}>
                  Checked FIRST by Coach-Change Radar, ahead of the school website below -- athletics sites are much more likely to actually list the head coach by name.
                </p>
                <div className="form-field" style={{ marginBottom: 8 }}>
                  <label style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 400 }}>
                    <input
                      type="checkbox"
                      checked={athleticsNotAvailable}
                      onChange={(e) => setAthleticsNotAvailable(e.target.checked)}
                    />
                    No separate athletics website for this program (confirmed, not just unchecked)
                  </label>
                </div>
                <div style={{ marginBottom: 8 }}>
                  <button type="button" className="btn btn-sm" disabled={discoveringAthletics} onClick={discoverAthletics}>
                    {discoveringAthletics ? "Searching…" : "Find athletics page"}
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
                </div>
                <div style={{ display: "flex", gap: 8 }}>
                  <button className="btn btn-sm btn-primary" disabled={athleticsSaving}>
                    {athleticsSaving ? "Saving…" : "Save"}
                  </button>
                  <button type="button" className="btn btn-sm" onClick={() => setEditingAthletics(false)} disabled={athleticsSaving}>
                    Cancel
                  </button>
                </div>
              </form>
            )}
          </div>

          <div className="card">
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4, flexWrap: "wrap", gap: 8 }}>
              <h3 style={{ margin: 0 }}>Head Football Coach</h3>
              {isStaff && !staffEditing && (
                <div style={{ display: "flex", gap: 6 }}>
                  <button className="btn btn-sm btn-primary" onClick={startStaffEdit}>Quick Fix</button>
                  <button className="btn btn-sm" onClick={startStaffCoachChange}>Mark Coach Change</button>
                </div>
              )}
              {!isOwner && !isStaff && (
                <button className="btn btn-sm" onClick={() => setShowCorrectionForm((v) => !v)}>
                  {showCorrectionForm ? "Cancel" : "Suggest a correction"}
                </button>
              )}
            </div>
            {isStaff && sharedWith.length > 0 && (
              <div className="notice" style={{ marginTop: 10, background: "#fff1de", color: "#8a4b00", fontSize: 13 }}>
                <strong>Shared email:</strong> {school.hc_email} is also on{" "}
                {sharedWith.map((o, i) => (
                  <span key={o.id}>
                    {i > 0 ? ", " : ""}
                    <a href={`/schools/${o.id}`} target="_blank" rel="noopener noreferrer">{o.name} ({o.city}, {o.state})</a>
                  </span>
                ))}
                . One of them is usually wrong. <a href="/admin/shared-email">Open Shared Email</a> to decide, or mark both correct there if this is a co-op or one coach really covers both.
              </div>
            )}
            <div className="kv" style={{ marginTop: 10 }}>
              <div className="k">Name</div>
              <div className="v">
                {school.hc_first_name || school.hc_last_name ? `${school.hc_first_name} ${school.hc_last_name}` : <span className="empty-state">Head Coach Unassigned</span>}
              </div>
              <div className="k">Email</div>
              <div className="v">{school.hc_email || <span className="empty-state">not on file</span>}</div>
              <div className="k">Cell</div>
              <div className="v">{fmtPhone(school.hc_cell) || <span className="empty-state">not on file</span>}</div>
              <div className="k">Office</div>
              <div className="v">{fmtPhone(school.hc_office) || <span className="empty-state">not on file</span>}</div>
              <div className="k">Twitter / X</div>
              <div className="v">{school.hc_twitter || <span className="empty-state">not on file</span>}</div>
              <div className="k">Facebook</div>
              <div className="v">{school.hc_facebook || <span className="empty-state">not on file</span>}</div>
              <div className="k">Instagram</div>
              <div className="v">{school.hc_instagram || <span className="empty-state">not on file</span>}</div>
              {/* Shown only when a link is saved, so a school without one never looks like it is missing data. */}
              {school.hudl_team_url && (
                <>
                  <div className="k">Hudl team page</div>
                  <div className="v">
                    <a href={school.hudl_team_url} target="_blank" rel="noopener noreferrer">{school.hudl_team_url}</a>
                  </div>
                </>
              )}
              {school.social_not_available && (
                <>
                  <div className="k">Social Media</div>
                  <div className="v" style={{ color: "#1d7a4c" }}>✓ Confirmed — no social media for this program</div>
                </>
              )}
              <div className="k">Athletic Director</div>
              <div className="v">{school.ad_name || <span className="empty-state">not on file</span>}</div>
              <div className="k">AD email</div>
              <div className="v">{school.ad_email || <span className="empty-state">not on file</span>}</div>
            </div>

            {isStaff && (
              <div style={{ marginTop: 10, borderTop: "1px solid #eef0f3", paddingTop: 8 }}>
                <button type="button" className="btn btn-sm" onClick={toggleContactHistory}>
                  {showContactHistory ? "Hide Contact History" : "Contact History"}
                </button>
                {showContactHistory && (
                  <div style={{ marginTop: 8 }}>
                    {loadingContactHistory ? (
                      <div className="empty-state" style={{ fontSize: 12.5 }}>Loading…</div>
                    ) : contactHistory.length === 0 ? (
                      <div className="empty-state" style={{ fontSize: 12.5 }}>No recorded changes to name, email, cell, office, or social yet.</div>
                    ) : (
                      <div style={{ maxHeight: 260, overflow: "auto" }}>
                        {(() => {
                          // Every raw row across every save, flattened once
                          // -- resolveCoachNameAt needs this school's full
                          // name-change history, not just one save's rows.
                          const allRows = contactHistory.flatMap((gg) => gg.fields);
                          return contactHistory.map((g) => (
                            <div className="log-item" key={g.changed_at} style={{ paddingBottom: 8, fontSize: 12.5 }}>
                              <div style={{ color: "#9aa2b1", fontSize: 11 }}>
                                {new Date(g.changed_at).toLocaleString()} — {g.source || "Unknown source"}
                              </div>
                              {g.fields.map((f) => {
                                const coachAtTime = f.field_name === "hc_cell" ? resolveCoachNameAt(allRows, f.changed_at, school) : null;
                                return (
                                  <div key={f.id}>
                                    {CONTACT_HISTORY_LABELS[f.field_name] || f.field_name}:{" "}
                                    <span style={{ color: "#697386" }}>{(f.field_name === "hc_cell" ? fmtPhone(f.old_value) : f.old_value) || "—"}</span> →{" "}
                                    <strong>{(f.field_name === "hc_cell" ? fmtPhone(f.new_value) : f.new_value) || "—"}</strong>
                                    {coachAtTime && <span style={{ color: "#9aa2b1" }}> — coach at the time: {coachAtTime}</span>}
                                  </div>
                                );
                              })}
                            </div>
                          ));
                        })()}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            {isStaff && staffEditing && staffCoachChangeFrom && (
              <div className="notice" style={{ marginTop: 10, fontSize: 12.5 }}>
                Recording a new head coach at <strong>{school.name}</strong>. Outgoing: {[staffCoachChangeFrom.hc_first_name, staffCoachChangeFrom.hc_last_name].filter(Boolean).join(" ") || "no name on file"}
                {staffCoachChangeFrom.hc_email ? ` · ${staffCoachChangeFrom.hc_email}` : ""}
                {staffCoachChangeFrom.hc_cell ? ` · ${fmtPhone(staffCoachChangeFrom.hc_cell)}` : ""}. Fields left blank below will be cleared, not carried over.
              </div>
            )}

            {isStaff && staffEditing && (
              <form onSubmit={saveStaffEdit} style={{ marginTop: 10, borderTop: "1px solid #eef0f3", paddingTop: 10 }}>
                {staffSaveError && <div className="notice danger" style={{ marginBottom: 10 }}>{staffSaveError}</div>}
                <div className="grid grid-2" style={{ marginBottom: 8 }}>
                  {STAFF_EDIT_FIELDS.map(([field, label]) => (
                    <div className="form-field" key={field} style={{ marginBottom: 0 }}>
                      <label>{label}</label>
                      <input value={staffEditValues[field]} onChange={(e) => setStaffEditValues((v) => ({ ...v, [field]: e.target.value }))} />
                    </div>
                  ))}
                </div>
                {editEmailShared.length > 0 && (
                  <div className="notice" style={{ marginBottom: 8, background: "#fff1de", color: "#8a4b00", fontSize: 13 }}>
                    <strong>Heads up:</strong> {typedEmail} is already on{" "}
                    {editEmailShared.map((o, i) => (
                      <span key={o.id}>
                        {i > 0 ? ", " : ""}
                        <a href={`/schools/${o.id}`} target="_blank" rel="noopener noreferrer">{o.name} ({o.city}, {o.state})</a>
                      </span>
                    ))}
                    . Fine for a co-op or one coach covering both schools; otherwise this is probably the wrong school&apos;s email.
                  </div>
                )}
                <div className="form-field" style={{ marginBottom: 8 }}>
                  <label style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 400 }}>
                    <input
                      type="checkbox"
                      checked={staffSocialNotAvailable}
                      onChange={(e) => setStaffSocialNotAvailable(e.target.checked)}
                    />
                    No social media available for this program (confirmed, not just unchecked)
                  </label>
                </div>
                <div style={{ marginBottom: 8 }}>
                  <button type="button" className="btn btn-sm" disabled={aiSuggesting} onClick={suggestCoachInfo}>
                    {aiSuggesting ? "Looking…" : "Suggest Coach Info (AI)"}
                  </button>
                  {aiSuggestError && <div style={{ fontSize: 12, color: "#b3261e", marginTop: 6 }}>{aiSuggestError}</div>}
                  {aiSuggestInfo && (
                    <div style={{ fontSize: 12, color: "#697386", marginTop: 6 }}>
                      AI suggestion ({aiSuggestInfo.confidence} confidence, from the {aiSuggestInfo.source}) filled into the fields above — review before saving.
                      {aiSuggestInfo.notes ? ` ${aiSuggestInfo.notes}` : ""}
                      {aiSuggestInfo.hc_email_estimated && (
                        <div style={{ color: "#8a6100", fontWeight: 600, marginTop: 4 }}>
                          The email above was estimated from the district's email naming pattern, not confirmed directly — double-check before saving.
                        </div>
                      )}
                    </div>
                  )}
                  <button type="button" className="btn btn-sm" disabled={discoveringSocial} onClick={discoverSocial} style={{ marginLeft: 6 }}>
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
                              <button
                                type="button"
                                key={sugg.link}
                                className="btn btn-sm"
                                style={{ textAlign: "left", justifyContent: "flex-start", whiteSpace: "normal" }}
                                onClick={() => pickSocialSuggestion("hc_twitter", sugg.link)}
                              >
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
                              <button
                                type="button"
                                key={sugg.link}
                                className="btn btn-sm"
                                style={{ textAlign: "left", justifyContent: "flex-start", whiteSpace: "normal" }}
                                onClick={() => pickSocialSuggestion("hc_facebook", sugg.link)}
                              >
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
                              <button
                                type="button"
                                key={sugg.link}
                                className="btn btn-sm"
                                style={{ textAlign: "left", justifyContent: "flex-start", whiteSpace: "normal" }}
                                onClick={() => pickSocialSuggestion("hc_instagram", sugg.link)}
                              >
                                {sugg.title} — <span style={{ color: "#697386" }}>{sugg.link}</span>
                              </button>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>
                <div style={{ display: "flex", gap: 8 }}>
                  <button className="btn btn-sm btn-gold" disabled={staffSaving}>
                    {staffSaving ? "Saving…" : staffCoachChangeFrom ? "Save Coach Change" : "Save & Mark Verified"}
                  </button>
                  <button type="button" className="btn btn-sm" onClick={cancelStaffEdit} disabled={staffSaving}>
                    Cancel
                  </button>
                </div>
              </form>
            )}

            {isOwner && (
              <form onSubmit={saveOwnerForm} style={{ marginTop: 14, borderTop: "1px solid #eef0f3", paddingTop: 12 }}>
                <div className="notice info" style={{ marginBottom: 10 }}>
                  This is your claimed listing — changes save immediately, no review needed.
                </div>
                {ownerFormError && <div className="notice danger" style={{ marginBottom: 10 }}>{ownerFormError}</div>}
                {ownerFormSaved && <div className="notice info" style={{ marginBottom: 10 }}>Saved.</div>}
                <div className="grid grid-2" style={{ marginBottom: 8 }}>
                  <div className="form-field">
                    <label>First name</label>
                    <input value={ownerForm.hc_first_name} onChange={(e) => setOwnerForm((v) => ({ ...v, hc_first_name: e.target.value }))} />
                  </div>
                  <div className="form-field">
                    <label>Last name</label>
                    <input value={ownerForm.hc_last_name} onChange={(e) => setOwnerForm((v) => ({ ...v, hc_last_name: e.target.value }))} />
                  </div>
                  <div className="form-field">
                    <label>Email</label>
                    <input type="email" value={ownerForm.hc_email} onChange={(e) => setOwnerForm((v) => ({ ...v, hc_email: e.target.value }))} />
                  </div>
                  <div className="form-field">
                    <label>Cell</label>
                    <input value={ownerForm.hc_cell} onChange={(e) => setOwnerForm((v) => ({ ...v, hc_cell: e.target.value }))} />
                  </div>
                  <div className="form-field">
                    <label>Office</label>
                    <input value={ownerForm.hc_office} onChange={(e) => setOwnerForm((v) => ({ ...v, hc_office: e.target.value }))} />
                  </div>
                  <div className="form-field">
                    <label>Website</label>
                    <input value={ownerForm.website} onChange={(e) => setOwnerForm((v) => ({ ...v, website: e.target.value }))} placeholder="www.school.edu/athletics" />
                  </div>
                </div>
                <button className="btn btn-gold btn-sm" disabled={savingOwnerForm}>
                  {savingOwnerForm ? "Saving…" : "Save my listing"}
                </button>
              </form>
            )}

            {!isOwner && canClaim && !showClaimForm && !(myClaim && myClaim.status === "pending") && (
              <div style={{ marginTop: 14, borderTop: "1px solid #eef0f3", paddingTop: 12 }}>
                <button className="btn btn-sm btn-primary" onClick={() => setShowClaimForm(true)}>
                  This is my school
                </button>
              </div>
            )}
            {!isOwner && myClaim && !showClaimForm && (
              <div className={`notice ${myClaim.status === "rejected" ? "danger" : "info"}`} style={{ marginTop: 14 }}>
                Your claim on this listing ({new Date(myClaim.created_at).toLocaleDateString()}): {CLAIM_STATUS_LABEL[myClaim.status]}
                {myClaim.review_note ? ` — "${myClaim.review_note}"` : ""}
              </div>
            )}
            {showClaimForm && (
              <form onSubmit={submitClaim} style={{ marginTop: 14, borderTop: "1px solid #eef0f3", paddingTop: 12 }}>
                <div className="notice" style={{ marginBottom: 10 }}>
                  Claims are reviewed by our verification staff. Once approved, you can update this listing directly, any time.
                </div>
                {claimError && <div className="notice danger" style={{ marginBottom: 10 }}>{claimError}</div>}
                <div className="form-field">
                  <label>Anything that helps us verify it's you? (optional)</label>
                  <input value={claimNote} onChange={(e) => setClaimNote(e.target.value)} placeholder="I'm the head coach here, started 2024…" />
                </div>
                <div style={{ display: "flex", gap: 8 }}>
                  <button className="btn btn-gold btn-sm" disabled={submittingClaim}>
                    {submittingClaim ? "Submitting…" : "Submit claim"}
                  </button>
                  <button type="button" className="btn btn-sm" onClick={() => setShowClaimForm(false)} disabled={submittingClaim}>
                    Cancel
                  </button>
                </div>
              </form>
            )}

            {mySuggestion && !showCorrectionForm && !isOwner && (
              <div className={`notice ${mySuggestion.status === "rejected" ? "danger" : "info"}`} style={{ marginTop: 12 }}>
                Your last suggested correction ({new Date(mySuggestion.created_at).toLocaleDateString()}): {SUGGESTION_STATUS_LABEL[mySuggestion.status]}
                {mySuggestion.review_note ? ` — "${mySuggestion.review_note}"` : ""}
              </div>
            )}

            {showCorrectionForm && !isOwner && (
              <form onSubmit={submitCorrection} style={{ marginTop: 14, borderTop: "1px solid #eef0f3", paddingTop: 12 }}>
                <div className="notice" style={{ marginBottom: 10 }}>
                  Corrections are reviewed by our verification staff before they go live, so the whole database stays accurate.
                </div>
                {correctionError && <div className="notice danger" style={{ marginBottom: 10 }}>{correctionError}</div>}
                <div className="grid grid-2" style={{ marginBottom: 8 }}>
                  <div className="form-field">
                    <label>First name</label>
                    <input value={correctionForm.hc_first_name} onChange={(e) => setCorrectionForm((v) => ({ ...v, hc_first_name: e.target.value }))} />
                  </div>
                  <div className="form-field">
                    <label>Last name</label>
                    <input value={correctionForm.hc_last_name} onChange={(e) => setCorrectionForm((v) => ({ ...v, hc_last_name: e.target.value }))} />
                  </div>
                  <div className="form-field">
                    <label>Email</label>
                    <input type="email" value={correctionForm.hc_email} onChange={(e) => setCorrectionForm((v) => ({ ...v, hc_email: e.target.value }))} />
                  </div>
                  <div className="form-field">
                    <label>Cell</label>
                    <input value={correctionForm.hc_cell} onChange={(e) => setCorrectionForm((v) => ({ ...v, hc_cell: e.target.value }))} />
                  </div>
                  <div className="form-field">
                    <label>Office</label>
                    <input value={correctionForm.hc_office} onChange={(e) => setCorrectionForm((v) => ({ ...v, hc_office: e.target.value }))} />
                  </div>
                </div>
                <div className="form-field">
                  <label>Why the change? (optional)</label>
                  <input value={correctionForm.note} onChange={(e) => setCorrectionForm((v) => ({ ...v, note: e.target.value }))} placeholder="New head coach hired May 2026…" />
                </div>
                <button className="btn btn-gold btn-sm" disabled={submittingCorrection}>
                  {submittingCorrection ? "Submitting…" : "Submit correction"}
                </button>
              </form>
            )}
          </div>
        </div>

        <div>
          <div className="card" style={{ marginBottom: 14 }}>
            <h3>
              Territory &amp; Outreach ({collegeName})
            </h3>
            <div style={{ display: "flex", gap: 8, marginBottom: 10, flexWrap: "wrap" }}>
              <button className="btn btn-sm btn-primary" onClick={assignToMe}>
                {assignment ? "Reassign to me" : "Assign to me"}
              </button>
              <button className={`btn btn-sm ${watchlisted ? "btn-danger" : ""}`} onClick={toggleWatchlist}>
                {watchlisted ? "Remove from watchlist" : "Add to watchlist"}
              </button>
            </div>
            {contactLogs[0] && (
              <div className="notice info" style={{ marginBottom: 8 }}>
                Last contact logged by a staff member on {contactLogs[0].contact_date} — visible to your whole college to prevent duplicate outreach.
              </div>
            )}
            <form onSubmit={logContact} style={{ marginBottom: 10 }}>
              <div className="grid grid-2" style={{ marginBottom: 8 }}>
                <div className="form-field">
                  <label>Type</label>
                  <select value={contactForm.contact_type} onChange={(e) => setContactForm((v) => ({ ...v, contact_type: e.target.value }))}>
                    <option>Call</option>
                    <option>Email</option>
                    <option>Text</option>
                    <option>Visit</option>
                    <option>Evaluation</option>
                  </select>
                </div>
                <div className="form-field">
                  <label>Date</label>
                  <input type="date" value={contactForm.contact_date} onChange={(e) => setContactForm((v) => ({ ...v, contact_date: e.target.value }))} />
                </div>
              </div>
              <div className="form-field">
                <label>Note</label>
                <input value={contactForm.note} onChange={(e) => setContactForm((v) => ({ ...v, note: e.target.value }))} placeholder="Spoke with coach about prospects…" />
              </div>
              <button className="btn btn-gold btn-sm">Log Contact</button>
            </form>
            {contactLogs.length ? (
              contactLogs.map((log) => (
                <div className="log-item" key={log.id}>
                  <span className="when">{log.contact_date}</span>
                  <strong>{log.contact_type}</strong>
                  {log.note ? `: ${log.note}` : ""}
                </div>
              ))
            ) : (
              <div className="empty-state">No contact logged yet.</div>
            )}
          </div>

          <div className="card" style={{ marginBottom: 14 }}>
            <h3>
              Prospects at this school ({schoolProspects.length})
              <Link href={`/prospects/all?school=${school.id}`} style={{ float: "right", fontSize: 12.5, fontWeight: 600 }}>
                Filter, sort and download →
              </Link>
            </h3>
            {isStaff && (
              <div style={{ display: "flex", gap: 8, marginBottom: 10, flexWrap: "wrap" }}>
                <Link className="btn btn-sm" href={`/prospects/paste-bio?school=${school.id}`}>
                  Add from X Bio
                </Link>
                <Link className="btn btn-sm" href={`/prospects/bulk-add?school=${school.id}`}>
                  Upload prospect sheet (CSV)
                </Link>
                <Link className="btn btn-sm" href={`/prospects/paste-bio?school=${school.id}&manual=1`}>
                  Add one player
                </Link>
              </div>
            )}
            {isStaff && <PastePlayersBox school={school} existing={schoolProspects} userId={user?.id} onSaved={() => setProspectsTick((t) => t + 1)} />}
            {schoolProspects.length ? (
              schoolProspects.map((p) => {
                const have = [p.athlete_email && "email", p.athlete_cell && "cell", (p.x_url || p.x_profile) && "X", p.hudl_url && "Hudl"].filter(Boolean);
                return (
                  <div className="log-item" key={p.id}>
                    <Link href={`/prospects/${p.id}`} style={{ textDecoration: "none", color: "inherit", display: "block" }}>
                      <span className="when" style={p.status === "reviewed" || p.status === "contacted" ? { color: "#1e7a3d", fontWeight: 700 } : undefined}>
                        {p.status === "reviewed" ? "✓ Reviewed" : p.status === "contacted" ? "Contacted" : "Submitted"}
                      </span>
                      <strong>{p.athlete_name}</strong> {p.grad_year ? `· Class of ${p.grad_year}` : ""} {p.position ? `· ${p.position}` : ""}
                      <div style={{ fontSize: 11.5, color: "#697386", marginTop: 2 }}>
                        {have.length ? `Has: ${have.join(", ")}` : "No contact info or links yet"}
                        {p.updated_at ? (
                          <span style={{ color: "#1e7a3d", fontWeight: 600 }}>
                            {" "}
                            · Updated {new Date(p.updated_at).toLocaleDateString("en-US", { month: "short", day: "numeric" })}
                          </span>
                        ) : null}
                      </div>
                    </Link>
                  </div>
                );
              })
            ) : (
              <div className="empty-state">No prospects linked to this school yet.</div>
            )}
          </div>

          <div className="card">
            <h3>Private Notes (visible to your college only)</h3>
            <form onSubmit={addNote} style={{ marginBottom: 10, display: "flex", gap: 8 }}>
              <input
                style={{ flex: 1, border: "1px solid #dde1e7", borderRadius: 7, padding: "7px 9px" }}
                value={noteText}
                onChange={(e) => setNoteText(e.target.value)}
                placeholder="Add a note…"
              />
              <button className="btn btn-sm btn-primary">Add</button>
            </form>
            {notes.length ? (
              notes.map((n) => (
                <div className="log-item" key={n.id}>
                  <span className="when">{new Date(n.created_at).toLocaleDateString()}</span>
                  {n.note}
                </div>
              ))
            ) : (
              <div className="empty-state">No notes yet.</div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
