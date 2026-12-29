"use client";
import { useState, useCallback, useRef, useEffect } from "react";
import Link from "next/link";
import Papa from "papaparse";
import { getSupabaseBrowserClient } from "@/lib/supabase/client";
import { useAuth } from "@/lib/auth-context";

const ALLOWED_FIELDS = [
  "athlete_name",
  "grad_year",
  "position",
  "jersey_number",
  "height",
  "weight",
  "gpa",
  "athlete_email",
  "athlete_cell",
  "city",
  "state",
  "school_id",
  "school_name",
  "level_of_play",
  "hudl_url",
  "x_url",
  "coach_evaluation",
  "guardian_authorized",
  "guardian_first_name",
  "guardian_last_name",
  "guardian_email",
  "guardian_cell",
  "offers_received",
  "committed_to",
  "forty_yard_dash",
  "vertical_jump",
  "broad_jump",
  "bench_press_reps",
  "shuttle_time",
  "x_profile",
  "hc_rating",
  "scout_rating",
  "best_rating",
  "strengths",
  "weaknesses",
  "scout_comments",
  "home_address",
  "x_views",
  "x_following",
  "x_followers",
  "combine_stats",
  "hudl_team_url",
  "sheet_source",
];

const IMPORT_BATCH_SIZE = 300;

const HEADER_ALIASES = {
  athlete_name: ["athlete name", "athlete", "name", "player name", "prospect name"],
  school_id: ["school id"],
  school_name: ["school", "school name", "high school", "hs", "hs name"],
  level_of_play: ["level of play", "level", "division", "lop"],
  position: ["position", "position s", "positions", "pos"],
  jersey_number: ["jersey", "jersey number", "jersey no", "number", "no", "jersey #"],
  height: ["height", "ht"],
  weight: ["weight", "wt"],
  gpa: ["gpa"],
  hudl_url: ["hudl url", "hudl profile url", "hudl profile", "hudl", "hudl link", "film", "film link", "hudl profile link", "hudl page", "hudl profile page", "hudl video", "hudl video url", "hudl video link", "highlight", "highlights", "highlight link", "highlight url", "film url"],
  x_url: ["x url", "x", "twitter", "twitter url", "twitter link", "x link", "x (twitter) url", "x profile", "x profile url", "x profile link", "twitter profile", "twitter profile url", "x account", "x twitter", "twitter x", "x twitter url", "x twitter link", "social", "social media"],
  athlete_email: ["athlete email", "email", "email address"],
  athlete_cell: ["athlete cell", "cell", "phone", "mobile", "cell phone", "phone number"],
  city: ["city"],
  state: ["state", "st"],
  coach_evaluation: ["coach evaluation", "evaluation", "notes", "comments", "coach notes"],
  guardian_authorized: ["guardian authorized", "guardian_authorized", "parent authorized", "guardian auth", "authorized"],
  guardian_first_name: ["guardian first name", "parent first name", "guardian_first_name"],
  guardian_last_name: ["guardian last name", "parent last name", "guardian_last_name"],
  guardian_email: ["guardian email", "parent email", "guardian_email"],
  guardian_cell: ["guardian cell", "guardian phone", "parent cell", "parent phone", "guardian_cell"],
  offers_received: ["offers received", "offers", "offer list"],
  committed_to: ["committed to", "commitment", "committed", "commit"],
  grad_year: ["graduation year", "grad year", "class of", "class", "grad"],
  forty_yard_dash: ["40 yard dash", "40 time", "forty", "forty yard dash", "40yd", "40yd dash", "40"],
  vertical_jump: ["vertical jump", "vertical", "vert"],
  broad_jump: ["broad jump", "standing broad jump", "broad"],
  bench_press_reps: ["bench press reps", "bench reps", "bench", "bench press"],
  school_zip: ["zip", "zip code", "postal code"],
  ets_number: ["ets number", "ets", "ets no", "ets #"],
  x_profile: ["x handle", "twitter handle", "handle", "x username", "twitter username", "username"],
  hc_rating: ["hc rating", "head coach rating", "coach rating"],
  scout_rating: ["scout rating"],
  best_rating: ["best rating"],
  strengths: ["strengths", "strength"],
  weaknesses: ["weaknesses", "weakness"],
  scout_comments: ["scout comments", "scout comment", "scouting comments"],
  home_address: ["home address", "player address", "athlete address"],
  x_views: ["views", "x views"],
  x_following: ["following", "x following"],
  x_followers: ["followers", "x followers"],
  combine_stats: ["combine stats", "combine", "combine results"],
  hudl_team_url: ["hudl team url", "hudl team", "team hudl"],
  sheet_source: ["source"],
  shuttle_time: ["shuttle time", "shuttle", "pro agility", "pro agility shuttle", "5-10-5", "5 10 5"],
};

function normalizeHeaderText(v) {
  return String(v || "").trim().toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

const ALIAS_LOOKUP = (() => {
  const map = {};
  Object.entries(HEADER_ALIASES).forEach(([field, aliases]) => {
    map[normalizeHeaderText(field)] = field;
    aliases.forEach((alias) => {
      map[normalizeHeaderText(alias)] = field;
    });
  });
  return map;
})();

function resolveHeader(raw) {
  const normalized = normalizeHeaderText(raw);
  return ALIAS_LOOKUP[normalized] || normalized.replace(/\s+/g, "_");
}

// Column names the importer understands. Any other column in a file is ignored, and the preview says so.
const RECOGNIZED_COLUMNS = new Set([...Object.keys(HEADER_ALIASES), ...ALLOWED_FIELDS, "school_2", "state_2"]);

const X_HANDLE_OK = (s) => /^[A-Za-z0-9_]{1,15}$/.test(s);
function xHandleFromLink(s) {
  const m = String(s || "").match(/(?:x|twitter)\.com\/@?([A-Za-z0-9_]{1,15})(?![A-Za-z0-9_])/i);
  return m && !/^(i|home|intent|search|share|hashtag)$/i.test(m[1]) ? m[1] : "";
}
// The X column may hold a link (https://x.com/name), an @handle, or a bare handle: work out the handle and the link from whichever it is.
function readXColumns(handleCell, linkCell) {
  const rawLink = String(linkCell || "").trim();
  const rawHandle = String(handleCell || "").trim().replace(/^@/, "");
  const bareLink = rawLink.replace(/^@/, "");
  const handle =
    (X_HANDLE_OK(rawHandle) ? rawHandle : "") || xHandleFromLink(rawHandle) || xHandleFromLink(rawLink) || (X_HANDLE_OK(bareLink) ? bareLink : "");
  let url = /^https?:\/\//i.test(rawLink) ? rawLink : null;
  if (!url && handle) url = `https://x.com/${handle}`;
  return { handle, url };
}
function cleanHudl(v) {
  const t = String(v || "").trim();
  if (!t) return null;
  if (/^https?:\/\//i.test(t)) return t;
  return /hudl\.com/i.test(t) ? `https://${t.replace(/^\/+/, "")}` : t;
}

function trimStr(v) {
  return v == null ? "" : String(v).trim();
}

function parseNum(v) {
  const s = trimStr(v);
  if (!s) return null;
  const n = parseFloat(s);
  return Number.isFinite(n) ? n : null;
}

function parseIntOrNull(v) {
  const s = trimStr(v);
  if (!s) return null;
  const n = parseInt(s, 10);
  return Number.isFinite(n) ? n : null;
}

const HIGH_SCHOOL_SUFFIXES = [
  "junior senior high school",
  "jr sr high school",
  "senior high school",
  "junior high school",
  "middle high school",
  "high school",
  "senior high",
  "junior high",
  "high",
  "hs",
];

function normalizeSchoolName(v) {
  let s = String(v || "").toLowerCase().replace(/['’.]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
  for (const suffix of HIGH_SCHOOL_SUFFIXES) {
    if (s === suffix) {
      s = "";
      break;
    }
    if (s.endsWith(" " + suffix)) {
      s = s.slice(0, s.length - suffix.length - 1).trim();
      break;
    }
  }
  return s.replace(/\s+/g, " ").trim();
}

// The standard prospect-sheet format. One list drives both the export and the template so they always match.
// get(r) reads one row from the prospects query (r.schools = the linked school, r.prospect_private = home address).
const SHEET_COLUMNS = [
  { h: "School", get: (r) => r.schools?.name || "", ex: "Austin High School" },
  { h: "City", get: (r) => r.schools?.city || r.city || "", ex: "Austin" },
  { h: "State", get: (r) => r.schools?.state || r.state || "", ex: "TX" },
  { h: "Zip", get: (r) => r.schools?.zip || "", ex: "78701" },
  { h: "Athlete", get: (r) => r.athlete_name || "", ex: "Jordan Smith" },
  { h: "Position(s)", get: (r) => r.position || "", ex: "WR" },
  { h: "Jersey", get: (r) => r.jersey_number || "", ex: "8" },
  { h: "Height", get: (r) => r.height || "", ex: `6'1"` },
  { h: "Weight", get: (r) => r.weight || "", ex: "185" },
  { h: "Class", get: (r) => r.grad_year || "", ex: "2027" },
  { h: "40 Time", get: (r) => r.forty_yard_dash ?? "", ex: "4.53" },
  { h: "GPA", get: (r) => r.gpa ?? "", ex: "3.4" },
  { h: "HC Rating", get: (r) => r.hc_rating || "", ex: "" },
  { h: "Scout Rating", get: (r) => r.scout_rating || "", ex: "" },
  { h: "Best Rating", get: (r) => r.best_rating || "", ex: "" },
  { h: "Strengths", get: (r) => r.strengths || "", ex: "Great hands" },
  { h: "Weaknesses", get: (r) => r.weaknesses || "", ex: "" },
  { h: "Scout Comments", get: (r) => r.scout_comments || "", ex: "" },
  { h: "Home Address", get: (r) => (Array.isArray(r.prospect_private) ? r.prospect_private[0]?.home_address : r.prospect_private?.home_address) || "", ex: "" },
  { h: "Mobile", get: (r) => r.athlete_cell || "", ex: "5555551234" },
  { h: "Email", get: (r) => r.athlete_email || "", ex: "jordan@email.com" },
  { h: "X Handle", get: (r) => r.x_profile || "", ex: "@jordansmith8" },
  { h: "Views", get: (r) => r.x_views || "", ex: "" },
  { h: "Following", get: (r) => r.x_following || "", ex: "" },
  { h: "Followers", get: (r) => r.x_followers || "", ex: "" },
  { h: "Combine Stats", get: (r) => r.combine_stats || "", ex: "" },
  { h: "X URL", get: (r) => r.x_url || "", ex: "https://x.com/jordansmith8" },
  { h: "Hudl Profile URL", get: (r) => r.hudl_url || "", ex: "https://www.hudl.com/profile/…" },
  { h: "Hudl Team URL", get: (r) => r.hudl_team_url || "", ex: "" },
  { h: "School (2)", get: (r) => r.schools?.name || "", ex: "" },
  { h: "School Type", get: (r) => r.schools?.school_type || "", ex: "" },
  { h: "IsCoOp", get: (r) => r.schools?.is_co_op || "", ex: "" },
  { h: "Main Phone", get: (r) => r.schools?.phone || "", ex: "" },
  { h: "Address 1", get: (r) => r.schools?.addr1 || "", ex: "" },
  { h: "Address 2", get: (r) => r.schools?.addr2 || "", ex: "" },
  { h: "City (2)", get: (r) => r.schools?.city || "", ex: "" },
  { h: "County", get: (r) => r.schools?.county || "", ex: "" },
  { h: "State (2)", get: (r) => r.schools?.state || "", ex: "" },
  { h: "Zip (2)", get: (r) => r.schools?.zip || "", ex: "" },
  { h: "Classification", get: (r) => r.schools?.classification || "", ex: "" },
  { h: "ETS Number", get: (r) => r.schools?.ets_number || "", ex: "" },
  { h: "Website", get: (r) => r.schools?.website || "", ex: "" },
  { h: "HC First Name", get: (r) => r.schools?.hc_first_name || "", ex: "" },
  { h: "HC Last Name", get: (r) => r.schools?.hc_last_name || "", ex: "" },
  { h: "HC Cell", get: (r) => r.schools?.hc_cell || "", ex: "" },
  { h: "HC Office", get: (r) => r.schools?.hc_office || "", ex: "" },
  { h: "HC Email", get: (r) => r.schools?.hc_email || "", ex: "" },
  { h: "Source", get: (r) => r.sheet_source || "", ex: "Coach sheet" },
  // CSD extras after the standard columns. The importer reads these too, so an export can be re-imported.
  { h: "Level of Play", get: (r) => r.level_of_play || "", ex: "" },
  { h: "Vertical", get: (r) => r.vertical_jump ?? "", ex: "" },
  { h: "Broad Jump", get: (r) => r.broad_jump ?? "", ex: "" },
  { h: "Bench Reps", get: (r) => r.bench_press_reps ?? "", ex: "" },
  { h: "Shuttle", get: (r) => r.shuttle_time ?? "", ex: "" },
  { h: "Guardian First Name", get: (r) => r.guardian_first_name || "", ex: "" },
  { h: "Guardian Last Name", get: (r) => r.guardian_last_name || "", ex: "" },
  { h: "Guardian Email", get: (r) => r.guardian_email || "", ex: "" },
  { h: "Guardian Cell", get: (r) => r.guardian_cell || "", ex: "" },
  { h: "Offers Received", get: (r) => r.offers_received || "", ex: "" },
  { h: "Committed To", get: (r) => r.committed_to || "", ex: "" },
  { h: "Underexposed", get: (r) => (r.is_underexposed ? "Yes" : "No"), ex: "" },
  { h: "Status", get: (r) => r.status || "", ex: "" },
  { h: "Submitted", get: (r) => (r.created_at ? new Date(r.created_at).toISOString().slice(0, 10) : ""), ex: "" },
];

export default function BulkAddProspectsPage() {
  const supabase = getSupabaseBrowserClient();
  const { user, profile } = useAuth();
  const fileInputRef = useRef(null);

  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState("");
  const [fileName, setFileName] = useState("");

  const [readyRows, setReadyRows] = useState([]);
  const [skippedRows, setSkippedRows] = useState([]);
  const [warnings, setWarnings] = useState([]);
  const [checkingDuplicates, setCheckingDuplicates] = useState(false);
  const [confirmDuplicates, setConfirmDuplicates] = useState(false);

  const [importing, setImporting] = useState(false);
  const [importProgress, setImportProgress] = useState("");
  const [importError, setImportError] = useState("");
  const [importResult, setImportResult] = useState(null);

  const [exportingCurrent, setExportingCurrent] = useState(false);
  const [exportError, setExportError] = useState("");

  const canBulkAdd = profile?.role === "verifier" || profile?.role === "sysadmin";

  // Opened from a school's page (?school=ID): every row in the file is attached to that school.
  const [forcedSchool, setForcedSchool] = useState(null);
  useEffect(() => {
    const sid = parseInt(new URLSearchParams(window.location.search).get("school") || "", 10);
    if (!sid) return undefined;
    let alive = true;
    supabase
      .from("schools")
      .select("id,name,city,state")
      .eq("id", sid)
      .maybeSingle()
      .then(({ data }) => {
        if (alive && data) setForcedSchool(data);
      });
    return () => {
      alive = false;
    };
  }, [supabase]);

  const fetchAllProspects = useCallback(async () => {
    const rows = [];
    let offset = 0;
    for (;;) {
      const { data, error } = await supabase
        .from("prospects")
        .select(
          "athlete_name,grad_year,position,jersey_number,height,weight,gpa,athlete_email,athlete_cell,city,state,level_of_play,hudl_url,x_url,x_profile,coach_evaluation,guardian_authorized,guardian_first_name,guardian_last_name,guardian_email,guardian_cell,offers_received,committed_to,forty_yard_dash,vertical_jump,broad_jump,bench_press_reps,shuttle_time,is_underexposed,status,created_at,hc_rating,scout_rating,best_rating,strengths,weaknesses,scout_comments,x_views,x_following,x_followers,combine_stats,hudl_team_url,sheet_source,schools(name,school_type,is_co_op,phone,addr1,addr2,city,county,state,zip,classification,ets_number,website,hc_first_name,hc_last_name,hc_cell,hc_office,hc_email),prospect_private(home_address)"
        )
        .order("created_at", { ascending: false })
        .range(offset, offset + 999);
      if (error) throw error;
      rows.push(...(data || []));
      if (!data || data.length < 1000) break;
      offset += 1000;
    }
    return rows;
  }, [supabase]);

  async function exportCurrentProspects() {
    setExportError("");
    setExportingCurrent(true);
    try {
      const rows = await fetchAllProspects();
      const csv = Papa.unparse({
        fields: SHEET_COLUMNS.map((c) => c.h),
        data: rows.map((r) => SHEET_COLUMNS.map((c) => c.get(r))),
      });
      downloadBlob(csv, `csd_prospects_export_${new Date().toISOString().slice(0, 10)}.csv`);
    } catch (err) {
      setExportError(err.message || "Could not export prospects.");
    } finally {
      setExportingCurrent(false);
    }
  }

  function downloadTemplate() {
    const csv = Papa.unparse({
      fields: SHEET_COLUMNS.map((c) => c.h),
      data: [SHEET_COLUMNS.map((c) => c.ex)],
    });
    downloadBlob(csv, "csd_prospect_template.csv");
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

  function resetPreview() {
    setReadyRows([]);
    setSkippedRows([]);
    setWarnings([]);
    setUploadError("");
    setImportResult(null);
    setImportError("");
    setFileName("");
    setConfirmDuplicates(false);
    if (fileInputRef.current) fileInputRef.current.value = "";
  }

  // Duplicate-athlete check -- for every row that resolved to a real school,
  // fuzzy-match it against prospects already on file there (see
  // find_similar_prospects in Supabase). Run with a small concurrency cap so
  // a few hundred rows don't fire a few hundred requests all at once.
  async function annotateDuplicates(rows) {
    const CONCURRENCY = 6;
    const matches = new Array(rows.length).fill(null);
    let next = 0;
    async function worker() {
      while (next < rows.length) {
        const i = next++;
        const row = rows[i];
        if (!row.school_id) continue;
        try {
          const { data } = await supabase.rpc("find_similar_prospects", {
            p_school_id: row.school_id,
            p_athlete_name: row.athlete_name,
            p_grad_year: row.grad_year || null,
          });
          if (data && data.length) matches[i] = data[0];
        } catch (_) {
          // best-effort -- a failed check shouldn't block the import preview
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, rows.length) }, worker));
    return rows.map((row, i) => ({ ...row, possibleDuplicate: matches[i] }));
  }

  const fetchAllSchools = useCallback(async () => {
    const rows = [];
    let offset = 0;
    for (;;) {
      const { data, error } = await supabase.from("schools").select("id,name,city,state,zip,ets_number").order("id", { ascending: true }).range(offset, offset + 999);
      if (error) throw error;
      rows.push(...(data || []));
      if (!data || data.length < 1000) break;
      offset += 1000;
    }
    return rows;
  }, [supabase]);

  async function handleFileChange(e) {
    const file = e.target.files?.[0];
    if (!file) return;
    resetPreview();
    setFileName(file.name);
    setUploading(true);
    setUploadError("");
    try {
      const text = await file.text();
      const parsed = Papa.parse(text, { header: true, skipEmptyLines: true });
      if (parsed.errors?.length) throw new Error(parsed.errors[0].message);

      const mappedRows = (parsed.data || []).map((row) => {
        const mapped = {};
        Object.keys(row).forEach((header) => {
          mapped[resolveHeader(header)] = row[header];
        });
        return mapped;
      });
      if (!mappedRows.length) throw new Error("The file has no data rows.");
      const unknownColumns = (parsed.meta?.fields || []).filter((h) => trimStr(h) && !RECOGNIZED_COLUMNS.has(resolveHeader(h)));

      const schools = await fetchAllSchools();
      const byId = new Map(schools.map((s) => [String(s.id), s]));
      // ETS number -> school, kept only when exactly one school carries that number.
      const etsCount = new Map();
      schools.forEach((s) => {
        const k = trimStr(s.ets_number);
        if (k) etsCount.set(k, (etsCount.get(k) || 0) + 1);
      });
      const byEts = new Map(schools.filter((s) => trimStr(s.ets_number) && etsCount.get(trimStr(s.ets_number)) === 1).map((s) => [trimStr(s.ets_number), s]));
      const byExactNameState = new Map();
      const byExactName = new Map();
      const byNormalizedNameState = new Map();
      const byNormalizedName = new Map();
      schools.forEach((s) => {
        const name = trimStr(s.name).toLowerCase();
        const state = trimStr(s.state).toUpperCase();
        const key = `${name}|${state}`;
        (byExactNameState.get(key) || byExactNameState.set(key, []).get(key)).push(s);
        (byExactName.get(name) || byExactName.set(name, []).get(name)).push(s);
        const normalized = normalizeSchoolName(s.name);
        const normKey = `${normalized}|${state}`;
        (byNormalizedNameState.get(normKey) || byNormalizedNameState.set(normKey, []).get(normKey)).push(s);
        (byNormalizedName.get(normalized) || byNormalizedName.set(normalized, []).get(normalized)).push(s);
      });

      const ready = [];
      const skipped = [];
      const rowWarnings = [];
      if (unknownColumns.length) {
        rowWarnings.push(`These columns in the file were not recognized and will NOT be imported: ${unknownColumns.map((c) => `"${c}"`).join(", ")}. Rename them to match the template (for example "X URL" and "Hudl Profile URL") if they should be.`);
      }

      mappedRows.forEach((row, i) => {
        const label = row.athlete_name || `Row ${i + 2}`;
        const athleteName = trimStr(row.athlete_name);
        if (!athleteName) {
          skipped.push({ row: label, reason: "Missing athlete_name." });
          return;
        }

        let schoolId = null;
        const rowSchoolId = trimStr(row.school_id);
        // The school-side block of the sheet ("School (2)", "State (2)") is only a fallback when the first block is blank.
        const rowSchoolName = trimStr(row.school_name) || trimStr(row.school_2);
        const rowState = (trimStr(row.state) || trimStr(row.state_2)).toUpperCase();
        const rowEts = trimStr(row.ets_number);

        if (forcedSchool) {
          // Chosen from the school's page: this school for every row, with a warning when a row names a different one.
          schoolId = forcedSchool.id;
          const said = rowSchoolName;
          if ((said && normalizeSchoolName(said) !== normalizeSchoolName(forcedSchool.name)) || (rowState && rowState !== String(forcedSchool.state || "").toUpperCase())) {
            rowWarnings.push(`${label}: the file says "${said || "(no school)"}${rowState ? `, ${rowState}` : ""}" but this row will be added to ${forcedSchool.name}, ${forcedSchool.state}.`);
          }
        } else if (rowSchoolId && byId.has(rowSchoolId)) {
          schoolId = byId.get(rowSchoolId).id;
        } else if (rowEts && byEts.has(rowEts)) {
          schoolId = byEts.get(rowEts).id;
        } else if (rowSchoolName) {
          const normalized = normalizeSchoolName(rowSchoolName);
          let matches = [];
          if (rowState) {
            matches = byExactNameState.get(`${rowSchoolName.toLowerCase()}|${rowState}`) || [];
            if (!matches.length) matches = byNormalizedNameState.get(`${normalized}|${rowState}`) || [];
          } else {
            matches = byExactName.get(rowSchoolName.toLowerCase()) || [];
            if (!matches.length) matches = byNormalizedName.get(normalized) || [];
          }
          const displayName = rowState ? `${rowSchoolName}, ${rowState}` : rowSchoolName;
          if (matches.length === 1) {
            schoolId = matches[0].id;
          } else if (matches.length === 0) {
            rowWarnings.push(`${label}: no school matched "${displayName}" — prospect will import without a linked school.`);
          } else {
            const zip5 = trimStr(row.school_zip).slice(0, 5);
            const byZip = zip5 ? matches.filter((m) => trimStr(m.zip).slice(0, 5) === zip5) : [];
            if (byZip.length === 1) {
              schoolId = byZip[0].id;
            } else {
              rowWarnings.push(`${label}: multiple schools matched "${displayName}" — prospect will import without a linked school.`);
            }
          }
        }

        // Prospect sheets come from HS coaches, who have the parent authorization already, so contact info is always kept.
        const guardianAuthorized = true;
        const athleteEmail = trimStr(row.athlete_email) || null;
        const athleteCell = trimStr(row.athlete_cell) || null;
        const guardianEmail = trimStr(row.guardian_email) || null;
        const guardianCell = trimStr(row.guardian_cell) || null;
        const { handle: xHandle, url: xUrl } = readXColumns(row.x_profile, row.x_url);

        ready.push({
          submitted_by: user.id,
          athlete_name: athleteName,
          grad_year: (row.grad_year && parseInt(trimStr(row.grad_year), 10)) || null,
          position: trimStr(row.position) || null,
          jersey_number: trimStr(row.jersey_number) || null,
          height: trimStr(row.height) || null,
          weight: trimStr(row.weight) || null,
          gpa: (row.gpa && parseFloat(trimStr(row.gpa))) || null,
          athlete_email: athleteEmail,
          athlete_cell: athleteCell,
          city: trimStr(row.city) || null,
          state: rowState || null,
          school_id: schoolId,
          level_of_play: trimStr(row.level_of_play) || null,
          hudl_url: cleanHudl(row.hudl_url),
          x_url: xUrl,
          x_profile: xHandle ? `@${xHandle}` : null,
          hc_rating: trimStr(row.hc_rating) || null,
          scout_rating: trimStr(row.scout_rating) || null,
          best_rating: trimStr(row.best_rating) || null,
          strengths: trimStr(row.strengths) || null,
          weaknesses: trimStr(row.weaknesses) || null,
          scout_comments: trimStr(row.scout_comments) || null,
          x_views: trimStr(row.x_views) || null,
          x_following: trimStr(row.x_following) || null,
          x_followers: trimStr(row.x_followers) || null,
          combine_stats: trimStr(row.combine_stats) || null,
          hudl_team_url: trimStr(row.hudl_team_url) || null,
          sheet_source: trimStr(row.sheet_source) || null,
          _home_address: trimStr(row.home_address) || null,
          coach_evaluation: trimStr(row.coach_evaluation) || null,
          guardian_authorized: guardianAuthorized,
          guardian_first_name: trimStr(row.guardian_first_name) || null,
          guardian_last_name: trimStr(row.guardian_last_name) || null,
          guardian_email: guardianEmail,
          guardian_cell: guardianCell,
          offers_received: trimStr(row.offers_received) || null,
          committed_to: trimStr(row.committed_to) || null,
          forty_yard_dash: parseNum(row.forty_yard_dash),
          vertical_jump: parseNum(row.vertical_jump),
          broad_jump: parseNum(row.broad_jump),
          bench_press_reps: parseIntOrNull(row.bench_press_reps),
          shuttle_time: parseNum(row.shuttle_time),
          _label: label,
        });
      });

      setSkippedRows(skipped);
      setWarnings(rowWarnings);

      setCheckingDuplicates(true);
      const readyWithDuplicates = await annotateDuplicates(ready);
      setCheckingDuplicates(false);
      setReadyRows(readyWithDuplicates);
    } catch (err) {
      setUploadError(err.message || "Could not read this file.");
    } finally {
      setUploading(false);
    }
  }

  async function runImport() {
    setImporting(true);
    setImportError("");
    setImportResult(null);
    try {
      let count = 0;
      for (let i = 0; i < readyRows.length; i += IMPORT_BATCH_SIZE) {
        const slice = readyRows.slice(i, i + IMPORT_BATCH_SIZE);
        const batch = slice.map(({ _label, possibleDuplicate, _home_address, ...rest }) => rest);
        setImportProgress(`Importing ${i + 1}–${Math.min(i + IMPORT_BATCH_SIZE, readyRows.length)} of ${readyRows.length}…`);
        const { data: inserted, error } = await supabase.from("prospects").insert(batch).select("id");
        if (error) throw error;
        // Home addresses go in their own admin-only table. Inserted rows come back in the order they were sent.
        const addresses = [];
        slice.forEach((row, idx) => {
          if (row._home_address && inserted?.[idx]?.id) addresses.push({ prospect_id: inserted[idx].id, home_address: row._home_address });
        });
        if (addresses.length) {
          const { error: addrErr } = await supabase.from("prospect_private").insert(addresses);
          if (addrErr) throw new Error(`Prospects were added, but home addresses could not be saved: ${addrErr.message}`);
        }
        count += batch.length;
      }
      setImportResult({ count });
      setReadyRows([]);
    } catch (err) {
      setImportError(err.message || "Something went wrong importing these prospects.");
    } finally {
      setImporting(false);
      setImportProgress("");
    }
  }

  if (!canBulkAdd) {
    return (
      <div className="view">
        <div className="notice danger">Bulk prospect import is limited to Verification Staff and System Admins.</div>
      </div>
    );
  }

  const duplicateCount = readyRows.filter((r) => r.possibleDuplicate).length;

  return (
    <div className="view">
      <Link href="/prospects" className="btn btn-sm" style={{ marginBottom: 12, display: "inline-flex" }}>
        ← Back to Prospects
      </Link>
      <div className="view-header">
        <div>
          <h1>Bulk Add Prospects</h1>
          <p>Upload a CSV of prospect sheets from HS coaches to add many athletes at once.</p>
        </div>
      </div>

      {forcedSchool && (
        <div className="notice" style={{ marginBottom: 14 }}>
          Adding to <strong>{forcedSchool.name}</strong> ({forcedSchool.city}, {forcedSchool.state}). Every row in the file will be attached to this school; any row that names a different school is flagged in the preview.{" "}
          <Link href={`/schools/${forcedSchool.id}`}>Back to the school</Link>
          {" · "}
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => {
              setForcedSchool(null);
              resetPreview();
            }}
          >
            Use the school names in the file instead
          </button>
        </div>
      )}

      <div className="card" style={{ marginBottom: 14 }}>
        <h3>Export Current Prospects</h3>
        <p style={{ fontSize: 12.5, color: "#697386", marginTop: -4 }}>
          Download every prospect currently in the database as a CSV in the standard prospect-sheet format (School, City, State, Zip, Athlete, Position(s) … through HC Email and Source), with
          the extra CSD columns — level of play, guardian contact, offers/commitment, status — added at the end. Home address is included here because this page is limited to staff.
        </p>
        {exportError && <div className="notice danger" style={{ marginBottom: 10 }}>{exportError}</div>}
        <button className="btn btn-primary btn-sm" onClick={exportCurrentProspects} disabled={exportingCurrent}>
          {exportingCurrent ? "Exporting…" : "Download Prospects CSV"}
        </button>
      </div>

      <div className="grid grid-2" style={{ marginBottom: 14 }}>
        <div className="card">
          <h3>Step 1 — Download the template</h3>
          <p style={{ fontSize: 12.5, color: "#697386", marginTop: -4 }}>
            The template uses the standard prospect-sheet headings. <code>Athlete</code> is required. Schools are matched by <code>School</code> + <code>State</code> (ETS Number and Zip
            help when names are alike). Mobile, email and guardian contact are always kept, because sheets from HS coaches already carry the parent authorization. Column headers are flexible —
            sheets can come in as-is, and columns we don&apos;t use (the school-side block, &quot;Unnamed&quot; spacers) are ignored.
          </p>
          <button className="btn btn-primary btn-sm" onClick={downloadTemplate}>
            Download CSV Template
          </button>
        </div>
        <div className="card">
          <h3>Step 2 — Upload your prospect list</h3>
          <p style={{ fontSize: 12.5, color: "#697386", marginTop: -4 }}>
            Any extra columns are ignored. You can re-upload as many times as you like — nothing is saved until you click Import.
          </p>
          {uploadError && <div className="notice danger" style={{ marginBottom: 10 }}>{uploadError}</div>}
          <input ref={fileInputRef} type="file" accept=".csv" onChange={handleFileChange} disabled={uploading} />
          {uploading && <div className="empty-state" style={{ marginTop: 8 }}>Reading {fileName}…</div>}
        </div>
      </div>

      {checkingDuplicates && (
        <div className="card" style={{ marginBottom: 14 }}>
          <div className="empty-state">Checking for possible duplicate athletes already on file…</div>
        </div>
      )}

      {(readyRows.length > 0 || skippedRows.length > 0) && !importResult && !checkingDuplicates && (
        <div className="card" style={{ marginBottom: 14 }}>
          <h3>Preview — {fileName}</h3>
          <div className="grid grid-4" style={{ marginBottom: 12 }}>
            <div className="stat-card">
              <div className="label">Ready to import</div>
              <div className="num">{readyRows.length}</div>
            </div>
            <div className="stat-card">
              <div className="label">Skipped (errors)</div>
              <div className="num">{skippedRows.length}</div>
              <div className="sub">missing athlete_name</div>
            </div>
            <div className="stat-card">
              <div className="label">Warnings</div>
              <div className="num">{warnings.length}</div>
              <div className="sub">school/contact info notes</div>
            </div>
            <div className="stat-card">
              <div className="label">Possible duplicates</div>
              <div className="num">{duplicateCount}</div>
              <div className="sub">already on file at that school</div>
            </div>
          </div>

          {importError && <div className="notice danger" style={{ marginBottom: 10 }}>{importError}</div>}

          {skippedRows.length > 0 && (
            <div className="notice danger" style={{ marginBottom: 12 }}>
              <strong>{skippedRows.length} row(s) skipped:</strong>
              <div style={{ maxHeight: 120, overflow: "auto", marginTop: 6 }}>
                {skippedRows.slice(0, 50).map((s, i) => (
                  <div key={i} style={{ fontSize: 12, padding: "3px 0" }}>{s.row}: {s.reason}</div>
                ))}
              </div>
            </div>
          )}

          {warnings.length > 0 && (
            <div className="notice" style={{ marginBottom: 12 }}>
              <strong>{warnings.length} note(s):</strong>
              <div style={{ maxHeight: 120, overflow: "auto", marginTop: 6 }}>
                {warnings.slice(0, 50).map((w, i) => (
                  <div key={i} style={{ fontSize: 12, padding: "3px 0" }}>{w}</div>
                ))}
              </div>
            </div>
          )}

          {readyRows.length > 0 && (
            <>
              <div className="table-wrap" style={{ marginBottom: 12, maxHeight: 360, overflow: "auto" }}>
                <table>
                  <thead>
                    <tr>
                      <th>Athlete</th>
                      <th>Grad Yr</th>
                      <th>Level</th>
                      <th>Position</th>
                      <th>City/State</th>
                      <th>Email</th>
                      <th>Cell</th>
                      <th>X</th>
                      <th>Hudl</th>
                      <th>Guardian Auth.</th>
                      <th>Duplicate?</th>
                    </tr>
                  </thead>
                  <tbody>
                    {readyRows.slice(0, 500).map((r, i) => (
                      <tr key={i}>
                        <td><strong>{r.athlete_name}</strong></td>
                        <td>{r.grad_year || "—"}</td>
                        <td>{r.level_of_play || "—"}</td>
                        <td>{r.position || "—"}</td>
                        <td>{r.city || "—"}{r.state ? `, ${r.state}` : ""}</td>
                        <td>{r.athlete_email || "—"}</td>
                        <td>{r.athlete_cell || "—"}</td>
                        <td>{r.x_url ? <a href={r.x_url} target="_blank" rel="noreferrer">{r.x_profile || "link"}</a> : "—"}</td>
                        <td>{r.hudl_url ? <a href={r.hudl_url} target="_blank" rel="noreferrer">link</a> : "—"}</td>
                        <td>{r.guardian_authorized ? "Yes" : "No"}</td>
                        <td>
                          {r.possibleDuplicate ? (
                            <span className="badge badge-not-contacted" title={`Similar to prospect #${r.possibleDuplicate.id}, submitted ${new Date(r.possibleDuplicate.created_at).toLocaleDateString()}`}>
                              Possible dup — {r.possibleDuplicate.athlete_name}
                              {r.possibleDuplicate.grad_year ? ` (${r.possibleDuplicate.grad_year})` : ""}
                            </span>
                          ) : (
                            "—"
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {readyRows.length > 500 && <div className="notice" style={{ marginBottom: 12 }}>Showing the first 500 of {readyRows.length}. All {readyRows.length} will be imported.</div>}

              {duplicateCount > 0 && (
                <div className="notice" style={{ marginBottom: 12 }}>
                  <strong>{duplicateCount} row{duplicateCount === 1 ? "" : "s"}</strong> look like they might already be on file — flagged &quot;Duplicate?&quot; above. Nothing is
                  blocked automatically; review them, then confirm below to import everything anyway.
                  <label style={{ display: "flex", gap: 6, alignItems: "center", fontSize: 12.5, marginTop: 8 }}>
                    <input type="checkbox" checked={confirmDuplicates} onChange={(e) => setConfirmDuplicates(e.target.checked)} />
                    I&apos;ve reviewed the flagged possible duplicates and want to import all {readyRows.length} rows anyway.
                  </label>
                </div>
              )}

              <button className="btn btn-gold" onClick={runImport} disabled={importing || (duplicateCount > 0 && !confirmDuplicates)}>
                {importing ? importProgress || "Importing…" : `Import ${readyRows.length} prospect${readyRows.length === 1 ? "" : "s"}`}
              </button>
            </>
          )}
        </div>
      )}

      {importResult && (
        <div className="notice info" style={{ marginBottom: 14 }}>
          Imported {importResult.count} prospect{importResult.count === 1 ? "" : "s"}. <Link href="/prospects">View the Prospects list</Link>.
        </div>
      )}
    </div>
  );
}
