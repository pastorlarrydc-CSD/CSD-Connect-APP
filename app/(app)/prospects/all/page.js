"use client";
import { Fragment, useEffect, useMemo, useState, useCallback, useRef } from "react";
import Link from "next/link";
import Papa from "papaparse";
import { getSupabaseBrowserClient } from "@/lib/supabase/client";
import { useAuth } from "@/lib/auth-context";
import { LEVEL_OPTIONS, hasLevel } from "@/lib/levelOfPlay";

const STATUS_LABEL = { submitted: "Submitted", reviewed: "Reviewed", contacted: "Contacted" };
const PAGE = 200;
const MAX_RUN = 150; // most players one AI scouting run will do
const RUN_BATCH = 5; // players sent to the server at a time
const EST_COST = 0.002; // rough dollars per player with the default small model
const VIEW_KEY = "csd.allProspects.view.v1"; // the filters, sort and list length, remembered on this computer
const SCROLL_KEY = "csd.allProspects.scroll.v1"; // where you were in the list, remembered for this browser tab

// Position groups: a player listed "WR/DB" shows up under both WR and DB.
const GROUPS = {
  QB: ["QB"],
  RB: ["RB", "HB", "FB", "TB"],
  WR: ["WR", "SB", "FL"],
  TE: ["TE"],
  OL: ["OL", "OT", "OG", "C", "G", "T", "IOL"],
  DL: ["DL", "DE", "DT", "NT", "EDGE", "DT/DE"],
  LB: ["LB", "ILB", "OLB", "MLB", "SAM", "WILL", "MIKE"],
  DB: ["DB", "CB", "S", "FS", "SS", "SAF", "SAFETY", "CORNER", "NB"],
  ATH: ["ATH", "ATHLETE"],
  "K/P": ["K", "P", "PK", "LS", "KP"],
};

function positionGroups(pos) {
  const tokens = String(pos || "")
    .toUpperCase()
    .split(/[^A-Z]+/)
    .filter(Boolean);
  const out = new Set();
  for (const [g, list] of Object.entries(GROUPS)) {
    if (tokens.some((t) => list.includes(t))) out.add(g);
  }
  return out;
}

// "6'1\"", "6-1", "6' 1" -> inches (73). Returns null when it can't be read.
function heightInches(h) {
  const bare = String(h || "").match(/^\s*(\d)\s*$/);
  if (bare) return parseInt(bare[1], 10) * 12;
  const m = String(h || "").match(/(\d)\s*['\u2019\-]\s*(\d{1,2})?/);
  if (!m) return null;
  return parseInt(m[1], 10) * 12 + (m[2] ? parseInt(m[2], 10) : 0);
}

function num(v) {
  const n = parseFloat(String(v ?? "").replace(/[^\d.]/g, ""));
  return Number.isFinite(n) ? n : null;
}

const hasX = (p) => Boolean((p.x_url || p.x_profile || "").trim());
const hasHudl = (p) => Boolean((p.hudl_url || "").trim());
const hasPhone = (p) => Boolean((p.athlete_cell || "").trim());
const hasEmail = (p) => Boolean((p.athlete_email || "").trim());
const hasHighlight = (p) => Boolean((p.highlight_url || "").trim());
const hasForty = (p) => num(p.forty_yard_dash) !== null;

const EMPTY_FILTERS = {
  name: "",
  school: "",
  year: "",
  group: "",
  level: "",
  state: "",
  status: "",
  hudl: "",
  x: "",
  phone: "",
  email: "",
  highlight: "",
  ai: "",
  forty: "",
  fortyMax: "",
  gpaMin: "",
  htMin: "",
  htMax: "",
  wtMin: "",
  wtMax: "",
};

// "any" / "has" / "missing" selector used for the link and contact filters
function Presence({ label, value, onChange }) {
  return (
    <div className="field">
      <label>{label}</label>
      <select value={value} onChange={(e) => onChange(e.target.value)} style={{ minWidth: 100 }}>
        <option value="">Any</option>
        <option value="has">Has it</option>
        <option value="missing">Missing</option>
      </select>
    </div>
  );
}

export default function AllProspectsPage() {
  const supabase = getSupabaseBrowserClient();
  const { user, profile } = useAuth();
  const canBulkAdd = profile?.role === "verifier" || profile?.role === "sysadmin";

  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [f, setF] = useState(EMPTY_FILTERS);
  const [schoolId, setSchoolId] = useState("");
  const [sort, setSort] = useState("name");
  const [shown, setShown] = useState(PAGE);
  const [viewReady, setViewReady] = useState(false); // true once the saved filters have been put back
  const scrollDone = useRef(false);

  // Bulk AI scouting
  const [selected, setSelected] = useState(() => new Set());
  const [expanded, setExpanded] = useState(null);
  const [redo, setRedo] = useState(false);
  const [plan, setPlan] = useState(null); // preview result: { eligible, thin, already, missing, chosen }
  const [aiBusy, setAiBusy] = useState(false); // preview or run in progress
  const [aiRun, setAiRun] = useState(null); // { total, done, skipped, failed, finished, stopped, errors }
  const stopRef = useRef(false);

  const forgetScroll = () => {
    try {
      window.sessionStorage.removeItem(SCROLL_KEY);
    } catch (_) {}
  };

  const set = (k, v) => {
    setF((cur) => ({ ...cur, [k]: v }));
    setShown(PAGE);
    forgetScroll();
  };

  // On the way in: a link from a school record (?school=123) or a class (?year=2028) starts a fresh, filtered list.
  // Otherwise the filters, sort and list length you last used are put back exactly as you left them.
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    if (q.get("school") || q.get("year")) {
      if (q.get("school")) setSchoolId(q.get("school"));
      if (q.get("year")) setF((cur) => ({ ...cur, year: q.get("year") }));
      forgetScroll();
    } else {
      try {
        const saved = JSON.parse(window.localStorage.getItem(VIEW_KEY) || "null");
        if (saved && typeof saved === "object") {
          if (saved.f && typeof saved.f === "object") {
            const keep = {};
            Object.keys(EMPTY_FILTERS).forEach((k) => {
              if (typeof saved.f[k] === "string") keep[k] = saved.f[k];
            });
            setF({ ...EMPTY_FILTERS, ...keep });
          }
          if (typeof saved.sort === "string" && saved.sort) setSort(saved.sort);
          if (saved.schoolId) setSchoolId(String(saved.schoolId));
          if (Number(saved.shown) > PAGE) setShown(Math.min(Number(saved.shown), 20000));
        }
      } catch (_) {
        // a bad or blocked saved copy just means the page starts with no filters
      }
    }
    setViewReady(true);
  }, []);

  // Save the view every time it changes.
  useEffect(() => {
    if (!viewReady) return;
    try {
      window.localStorage.setItem(VIEW_KEY, JSON.stringify({ f, sort, schoolId, shown }));
    } catch (_) {}
  }, [viewReady, f, sort, schoolId, shown]);

  // Remember how far down the list you were, so coming back from a player's page lands you in the same place.
  useEffect(() => {
    let timer = null;
    const save = () => {
      try {
        window.sessionStorage.setItem(SCROLL_KEY, String(Math.round(window.scrollY)));
      } catch (_) {}
    };
    const onScroll = () => {
      clearTimeout(timer);
      timer = setTimeout(save, 150);
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("pagehide", save);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("pagehide", save);
    };
  }, []);

  useEffect(() => {
    if (loading || !viewReady || scrollDone.current) return;
    scrollDone.current = true;
    try {
      const y = Number(window.sessionStorage.getItem(SCROLL_KEY) || 0);
      if (y > 0) setTimeout(() => window.scrollTo(0, y), 60);
    } catch (_) {}
  }, [loading, viewReady, rows]);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const all = [];
      let offset = 0;
      for (;;) {
        const { data, error: err } = await supabase
          .from("prospects")
          .select(
            "id,athlete_name,grad_year,position,height,weight,gpa,forty_yard_dash,athlete_email,athlete_cell,x_url,x_profile,hudl_url,highlight_url,city,state,status,created_at,updated_at,level_of_play,submitted_by,school_id,ai_summary,ai_sleeper_flag,ai_sleeper_reason,ai_evaluated_at,schools(id,name,city,state)"
          )
          .order("id", { ascending: true })
          .range(offset, offset + 999);
        if (err) throw err;
        all.push(...(data || []));
        if (!data || data.length < 1000) break;
        offset += 1000;
      }
      setRows(all);
    } catch (e) {
      setError(`Could not load the prospects: ${e.message || e}`);
    }
    setLoading(false);
  }, [supabase]);

  useEffect(() => {
    load();
  }, [load]);

  const years = useMemo(() => [...new Set(rows.map((p) => p.grad_year).filter(Boolean))].sort((a, b) => a - b), [rows]);
  const states = useMemo(() => [...new Set(rows.map((p) => p.state || p.schools?.state).filter(Boolean))].sort(), [rows]);
  const schoolName = useMemo(() => {
    if (!schoolId) return "";
    const hit = rows.find((p) => String(p.school_id) === String(schoolId));
    return hit?.schools?.name || "";
  }, [rows, schoolId]);

  const filtered = useMemo(() => {
    const name = f.name.trim().toLowerCase();
    const school = f.school.trim().toLowerCase();
    const gpaMin = num(f.gpaMin);
    const fortyMax = num(f.fortyMax);
    const htMin = heightInches(`${f.htMin}`.replace(/\s/g, "")) ?? null;
    const htMax = heightInches(`${f.htMax}`.replace(/\s/g, "")) ?? null;
    const wtMin = num(f.wtMin);
    const wtMax = num(f.wtMax);
    const pres = (val, fn, p) => (val === "has" ? fn(p) : val === "missing" ? !fn(p) : true);

    let out = rows.filter((p) => {
      if (schoolId && String(p.school_id) !== String(schoolId)) return false;
      if (name && !String(p.athlete_name || "").toLowerCase().includes(name)) return false;
      if (school && !String(p.schools?.name || "").toLowerCase().includes(school)) return false;
      if (f.year && String(p.grad_year) !== String(f.year)) return false;
      if (f.group && !positionGroups(p.position).has(f.group)) return false;
      if (f.level && !hasLevel(p.level_of_play, f.level)) return false;
      if (f.state && (p.state || p.schools?.state) !== f.state) return false;
      if (f.status && p.status !== f.status) return false;
      if (!pres(f.forty, hasForty, p)) return false;
      if (fortyMax !== null) {
        const t = num(p.forty_yard_dash);
        if (t === null || t > fortyMax) return false;
      }
      if (f.ai === "has" && !p.ai_summary) return false;
      if (f.ai === "none" && p.ai_summary) return false;
      if (f.ai === "sleeper" && !p.ai_sleeper_flag) return false;
      if (!pres(f.hudl, hasHudl, p) || !pres(f.x, hasX, p) || !pres(f.phone, hasPhone, p)) return false;
      if (!pres(f.email, hasEmail, p) || !pres(f.highlight, hasHighlight, p)) return false;
      if (gpaMin !== null) {
        const g = num(p.gpa);
        if (g === null || g < gpaMin) return false;
      }
      if (htMin !== null || htMax !== null) {
        const h = heightInches(p.height);
        if (h === null) return false;
        if (htMin !== null && h < htMin) return false;
        if (htMax !== null && h > htMax) return false;
      }
      if (wtMin !== null || wtMax !== null) {
        const w = num(p.weight);
        if (w === null) return false;
        if (wtMin !== null && w < wtMin) return false;
        if (wtMax !== null && w > wtMax) return false;
      }
      return true;
    });

    const byName = (a, b) => String(a.athlete_name || "").localeCompare(String(b.athlete_name || ""));
    const cmp = {
      name: byName,
      year: (a, b) => (a.grad_year || 9999) - (b.grad_year || 9999) || byName(a, b),
      school: (a, b) => String(a.schools?.name || "").localeCompare(String(b.schools?.name || "")) || byName(a, b),
      updated: (a, b) => String(b.updated_at || b.created_at || "").localeCompare(String(a.updated_at || a.created_at || "")),
      newest: (a, b) => String(b.created_at || "").localeCompare(String(a.created_at || "")),
      gpa: (a, b) => (num(b.gpa) ?? -1) - (num(a.gpa) ?? -1),
      weight: (a, b) => (num(b.weight) ?? -1) - (num(a.weight) ?? -1),
      forty: (a, b) => (num(a.forty_yard_dash) ?? 99) - (num(b.forty_yard_dash) ?? 99) || byName(a, b),
    }[sort];
    out = [...out].sort(cmp || byName);
    return out;
  }, [rows, f, schoolId, sort]);

  const anyFilter = schoolId || Object.values(f).some((v) => v !== "");

  function clearAll() {
    setF(EMPTY_FILTERS);
    setSchoolId("");
    setShown(PAGE);
    forgetScroll();
    window.history.replaceState(null, "", "/prospects/all");
  }

  async function toggleReviewed(p) {
    if (p.status === "contacted") return;
    const next = p.status === "reviewed" ? "submitted" : "reviewed";
    setRows((cur) => cur.map((r) => (r.id === p.id ? { ...r, status: next } : r)));
    const { error: err } = await supabase.from("prospects").update({ status: next }).eq("id", p.id);
    if (err) {
      setRows((cur) => cur.map((r) => (r.id === p.id ? { ...r, status: p.status } : r)));
      setError(`Could not change the status: ${err.message}`);
    }
  }

  function toggleSel(id) {
    setSelected((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
    setPlan(null);
  }

  function selectAllFiltered() {
    setSelected(new Set(filtered.map((p) => p.id)));
    setPlan(null);
  }

  function clearSel() {
    setSelected(new Set());
    setPlan(null);
    setAiRun(null);
  }

  async function authHeader() {
    const {
      data: { session },
    } = await supabase.auth.getSession();
    return { "content-type": "application/json", Authorization: `Bearer ${session?.access_token}` };
  }

  // Step 1: free check of what a run would do. Nothing is sent to the AI and nothing is saved.
  async function previewAi() {
    setError("");
    setAiRun(null);
    setAiBusy(true);
    try {
      const ids = [...selected];
      const res = await fetch("/api/prospects/ai-evaluate-bulk", {
        method: "POST",
        headers: await authHeader(),
        body: JSON.stringify({ mode: "preview", ids, redo }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Could not check the selected players.");
      setPlan({ ...json, chosen: ids.length });
    } catch (e) {
      setError(e.message || "Could not check the selected players.");
    }
    setAiBusy(false);
  }

  // Step 2: scout the eligible players a few at a time so progress shows and Stop works.
  async function runAi() {
    if (!plan) return;
    const todo = plan.eligible.slice(0, MAX_RUN);
    stopRef.current = false;
    setAiBusy(true);
    setError("");
    const state = { total: todo.length, done: 0, skipped: 0, failed: 0, finished: false, stopped: false, errors: [] };
    setAiRun({ ...state });
    try {
      for (let i = 0; i < todo.length; i += RUN_BATCH) {
        if (stopRef.current) {
          state.stopped = true;
          break;
        }
        const batch = todo.slice(i, i + RUN_BATCH);
        const res = await fetch("/api/prospects/ai-evaluate-bulk", {
          method: "POST",
          headers: await authHeader(),
          body: JSON.stringify({ mode: "run", ids: batch, redo }),
        });
        const json = await res.json();
        if (!res.ok) throw new Error(json.error || "The run stopped because of an error.");
        const byId = new Map();
        for (const r of json.results || []) {
          if (r.status === "done") {
            state.done += 1;
            byId.set(r.id, r);
          } else if (r.status === "error") {
            state.failed += 1;
            state.errors.push(`#${r.id}: ${r.error}`);
          } else state.skipped += 1;
        }
        if (byId.size) {
          setRows((cur) =>
            cur.map((row) => {
              const r = byId.get(row.id);
              return r
                ? { ...row, ai_summary: r.summary, ai_sleeper_flag: r.sleeper, ai_sleeper_reason: r.sleeper_reason, ai_evaluated_at: r.evaluated_at }
                : row;
            })
          );
        }
        setAiRun({ ...state });
      }
    } catch (e) {
      state.errors.push(e.message || "The run stopped because of an error.");
      state.stopped = true;
    }
    state.finished = true;
    setAiRun({ ...state });
    setPlan(null);
    setAiBusy(false);
  }

  function downloadCsv() {
    const data = filtered.map((p) => ({
      Name: p.athlete_name || "",
      Class: p.grad_year || "",
      Position: p.position || "",
      Height: p.height || "",
      Weight: p.weight || "",
      GPA: p.gpa || "",
      "40 Time": p.forty_yard_dash ?? "",
      School: p.schools?.name || "",
      City: p.city || p.schools?.city || "",
      State: p.state || p.schools?.state || "",
      Cell: p.athlete_cell || "",
      Email: p.athlete_email || "",
      X: p.x_url || p.x_profile || "",
      Hudl: p.hudl_url || "",
      Highlights: p.highlight_url || "",
      Level: p.level_of_play || "",
      Status: STATUS_LABEL[p.status] || p.status || "",
      "AI Scouting (not verified)": p.ai_summary || "",
      "AI Sleeper": p.ai_summary ? (p.ai_sleeper_flag ? "Yes" : "No") : "",
      "AI Sleeper Reason": p.ai_sleeper_reason || "",
      "AI Date": p.ai_evaluated_at ? p.ai_evaluated_at.slice(0, 10) : "",
    }));
    const csv = Papa.unparse(data);
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `prospects-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  const visible = filtered.slice(0, shown);
  const link = (url, text) =>
    url ? (
      <a href={url.startsWith("http") ? url : `https://x.com/${String(url).replace(/^@/, "")}`} target="_blank" rel="noopener noreferrer">
        {text}
      </a>
    ) : (
      <span style={{ color: "#b3bac6" }}>—</span>
    );

  return (
    <div className="view">
      <div className="view-header">
        <div>
          <h1>All Prospects</h1>
          <p>
            Every prospect in the database. Filter, sort, and download the filtered list.{" "}
            <Link href="/prospects">Back to Prospect Management</Link>
          </p>
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          {canBulkAdd && (
            <Link href="/prospects/refresh" className="btn btn-sm">
              Refresh from spreadsheet
            </Link>
          )}
          <button className="btn btn-sm" onClick={downloadCsv} disabled={!filtered.length}>
            Download these {filtered.length} as CSV
          </button>
        </div>
      </div>

      {schoolId && (
        <div className="notice info" style={{ marginBottom: 12 }}>
          Showing only {schoolName || "one school"}.{" "}
          <Link href={`/schools/${schoolId}`}>Open the school record</Link> ·{" "}
          <a
            href="/prospects/all"
            onClick={(e) => {
              e.preventDefault();
              setSchoolId("");
              window.history.replaceState(null, "", "/prospects/all");
            }}
          >
            Show all schools
          </a>
        </div>
      )}
      {error && <div className="notice danger" style={{ marginBottom: 12 }}>{error}</div>}

      <div className="filters">
        <div className="field">
          <label>Name</label>
          <input value={f.name} onChange={(e) => set("name", e.target.value)} placeholder="Search a name" />
        </div>
        <div className="field">
          <label>School</label>
          <input value={f.school} onChange={(e) => set("school", e.target.value)} placeholder="Search a school" />
        </div>
        <div className="field">
          <label>Class</label>
          <select value={f.year} onChange={(e) => set("year", e.target.value)} style={{ minWidth: 90 }}>
            <option value="">All</option>
            {years.map((y) => (
              <option key={y} value={y}>{y}</option>
            ))}
          </select>
        </div>
        <div className="field">
          <label>Position</label>
          <select value={f.group} onChange={(e) => set("group", e.target.value)} style={{ minWidth: 90 }}>
            <option value="">All</option>
            {Object.keys(GROUPS).map((g) => (
              <option key={g} value={g}>{g}</option>
            ))}
          </select>
        </div>
        <div className="field">
          <label>Level of play</label>
          <select value={f.level} onChange={(e) => set("level", e.target.value)} style={{ minWidth: 110 }}>
            <option value="">All</option>
            {LEVEL_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.value === "FBS" ? "FBS (all, including P4 and G5)" : o.value === "D1" ? "D1 (not specified)" : o.label}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label>State</label>
          <select value={f.state} onChange={(e) => set("state", e.target.value)} style={{ minWidth: 80 }}>
            <option value="">All</option>
            {states.map((s) => (
              <option key={s} value={s}>{s}</option>
            ))}
          </select>
        </div>
        <div className="field">
          <label>Status</label>
          <select value={f.status} onChange={(e) => set("status", e.target.value)} style={{ minWidth: 100 }}>
            <option value="">All</option>
            <option value="submitted">Not reviewed yet</option>
            <option value="reviewed">Reviewed</option>
            <option value="contacted">Contacted</option>
          </select>
        </div>
        <Presence label="Hudl" value={f.hudl} onChange={(v) => set("hudl", v)} />
        <Presence label="X" value={f.x} onChange={(v) => set("x", v)} />
        <Presence label="Cell" value={f.phone} onChange={(v) => set("phone", v)} />
        <Presence label="Email" value={f.email} onChange={(v) => set("email", v)} />
        <Presence label="Highlights" value={f.highlight} onChange={(v) => set("highlight", v)} />
        <Presence label="40 time" value={f.forty} onChange={(v) => set("forty", v)} />
        <div className="field">
          <label>40 time, at or under</label>
          <input type="number" step="0.01" min="3" max="9" value={f.fortyMax} onChange={(e) => set("fortyMax", e.target.value)} style={{ minWidth: 70, width: 80 }} placeholder="4.70" />
        </div>
        <div className="field">
          <label>AI scouting</label>
          <select value={f.ai} onChange={(e) => set("ai", e.target.value)} style={{ minWidth: 110 }}>
            <option value="">Any</option>
            <option value="sleeper">Sleepers only</option>
            <option value="has">Has AI scouting</option>
            <option value="none">No AI scouting yet</option>
          </select>
        </div>
        <div className="field">
          <label>Min GPA</label>
          <input type="number" step="0.1" min="0" max="5" value={f.gpaMin} onChange={(e) => set("gpaMin", e.target.value)} style={{ minWidth: 70, width: 80 }} placeholder="3.0" />
        </div>
        <div className="field">
          <label>Height (e.g. 6&apos;0 to 6&apos;4)</label>
          <div style={{ display: "flex", gap: 4 }}>
            <input value={f.htMin} onChange={(e) => set("htMin", e.target.value)} style={{ minWidth: 60, width: 70 }} placeholder="min" />
            <input value={f.htMax} onChange={(e) => set("htMax", e.target.value)} style={{ minWidth: 60, width: 70 }} placeholder="max" />
          </div>
        </div>
        <div className="field">
          <label>Weight (lbs)</label>
          <div style={{ display: "flex", gap: 4 }}>
            <input type="number" value={f.wtMin} onChange={(e) => set("wtMin", e.target.value)} style={{ minWidth: 60, width: 70 }} placeholder="min" />
            <input type="number" value={f.wtMax} onChange={(e) => set("wtMax", e.target.value)} style={{ minWidth: 60, width: 70 }} placeholder="max" />
          </div>
        </div>
        <div className="field">
          <label>Sort by</label>
          <select
            value={sort}
            onChange={(e) => {
              setSort(e.target.value);
              forgetScroll();
            }}
          >
            <option value="name">Name A to Z</option>
            <option value="year">Class year</option>
            <option value="school">School</option>
            <option value="updated">Recently updated</option>
            <option value="newest">Newest added</option>
            <option value="gpa">GPA, high to low</option>
            <option value="weight">Weight, high to low</option>
            <option value="forty">40 time, fastest first</option>
          </select>
        </div>
        <div className="field" style={{ justifyContent: "flex-end" }}>
          <button className="btn btn-sm" onClick={clearAll} disabled={!anyFilter}>
            Clear filters
          </button>
          <div className="sub" style={{ marginTop: 4 }}>Your filters are remembered on this computer.</div>
        </div>
      </div>

      {canBulkAdd && (
        <div className="card" style={{ marginBottom: 12, padding: 12 }}>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
            <strong>AI scouting</strong>
            <span style={{ fontSize: 13, color: "#697386" }}>
              {selected.size} selected. Tick players below, or{" "}
              <a
                href="#"
                onClick={(e) => {
                  e.preventDefault();
                  selectAllFiltered();
                }}
              >
                select all {filtered.length} in this filtered list
              </a>
              .
            </span>
            <label style={{ fontSize: 13, display: "flex", gap: 4, alignItems: "center" }}>
              <input type="checkbox" checked={redo} onChange={(e) => { setRedo(e.target.checked); setPlan(null); }} disabled={aiBusy} />
              Also redo players that already have AI scouting
            </label>
            <button className="btn btn-sm" onClick={previewAi} disabled={!selected.size || aiBusy}>
              Check what a run would do
            </button>
            <button className="btn btn-sm" onClick={clearSel} disabled={!selected.size || aiBusy}>
              Clear selection
            </button>
          </div>
          <p style={{ margin: "6px 0 0", fontSize: 12, color: "#697386" }}>
            The AI only uses facts already in the database (size, GPA, measurables, lifts, offers, coach notes). It does not watch film or open Hudl or X, and it is never sent phone numbers or emails. Results are labeled "AI-generated, not verified."
          </p>
          {plan && !aiRun && (
            <div className="notice info" style={{ marginTop: 10 }}>
              <div>
                Of {plan.chosen} selected: <strong>{plan.eligible.length}</strong> can be scouted, {plan.thin.length} skipped for too little information (they need a position plus two more facts), {plan.already.length} already have AI scouting
                {plan.missing ? `, ${plan.missing} not found` : ""}.
              </div>
              {plan.eligible.length > 0 ? (
                <div style={{ marginTop: 6 }}>
                  {plan.eligible.length > MAX_RUN
                    ? `One run does at most ${MAX_RUN} players, so this run will do the first ${MAX_RUN}; run it again for the rest. `
                    : ""}
                  Estimated cost: about ${(Math.min(plan.eligible.length, MAX_RUN) * EST_COST).toFixed(2)} for {Math.min(plan.eligible.length, MAX_RUN)} players.{" "}
                  <button className="btn btn-sm" onClick={runAi} disabled={aiBusy}>
                    Run AI scouting on {Math.min(plan.eligible.length, MAX_RUN)} players
                  </button>
                </div>
              ) : (
                <div style={{ marginTop: 6 }}>Nothing to run for this selection.</div>
              )}
            </div>
          )}
          {aiRun && (
            <div className="notice info" style={{ marginTop: 10 }}>
              {aiRun.finished
                ? `${aiRun.stopped ? "Stopped" : "Finished"}: ${aiRun.done} scouted${aiRun.skipped ? `, ${aiRun.skipped} skipped` : ""}${aiRun.failed ? `, ${aiRun.failed} failed` : ""}. Open a row's AI Scouting to read it; use the AI scouting filter for Sleepers only.`
                : `Scouting ${aiRun.done + aiRun.skipped + aiRun.failed} of ${aiRun.total}…`}{" "}
              {!aiRun.finished && (
                <button className="btn btn-sm" onClick={() => (stopRef.current = true)}>
                  Stop after this batch
                </button>
              )}
              {aiRun.errors.length > 0 && (
                <div style={{ marginTop: 6, fontSize: 12 }}>{aiRun.errors.slice(0, 5).join(" · ")}</div>
              )}
            </div>
          )}
        </div>
      )}

      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              {canBulkAdd && <th title="Pick players for AI scouting">AI</th>}
              <th>Reviewed</th>
              <th>Name</th>
              <th>Class</th>
              <th>Pos</th>
              <th>Ht / Wt</th>
              <th>GPA</th>
              <th>40</th>
              <th>School</th>
              <th>Cell</th>
              <th>X</th>
              <th>Hudl</th>
              <th>AI scouting</th>
              <th>Updated</th>
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr>
                <td colSpan={canBulkAdd ? 14 : 13} style={{ textAlign: "center", color: "#697386", padding: 20 }}>Loading prospects…</td>
              </tr>
            ) : !visible.length ? (
              <tr>
                <td colSpan={canBulkAdd ? 14 : 13} style={{ textAlign: "center", color: "#697386", padding: 20 }}>No prospects match these filters.</td>
              </tr>
            ) : (
              visible.map((p) => {
                const canManage = canBulkAdd || p.submitted_by === user?.id;
                return (
                  <Fragment key={p.id}>
                  <tr style={{ cursor: "default" }}>
                    {canBulkAdd && (
                      <td>
                        <input type="checkbox" checked={selected.has(p.id)} onChange={() => toggleSel(p.id)} disabled={aiBusy} title="Select for AI scouting" />
                      </td>
                    )}
                    <td>
                      <input
                        type="checkbox"
                        checked={p.status !== "submitted"}
                        disabled={!canManage || p.status === "contacted"}
                        onChange={() => toggleReviewed(p)}
                        title={p.status === "contacted" ? "Contacted" : "Tick when you have finished checking this prospect"}
                      />
                    </td>
                    <td>
                      <Link href={`/prospects/${p.id}`}>
                        <strong>{p.athlete_name}</strong>
                      </Link>
                    </td>
                    <td>{p.grad_year || "—"}</td>
                    <td>{p.position || "—"}</td>
                    <td>{[p.height, p.weight ? `${p.weight}` : ""].filter(Boolean).join(" / ") || "—"}</td>
                    <td>{p.gpa || "—"}</td>
                    <td>{hasForty(p) ? Number(p.forty_yard_dash).toFixed(2) : <span style={{ color: "#b3bac6" }}>—</span>}</td>
                    <td>
                      {p.schools?.name ? <Link href={`/schools/${p.school_id}`}>{p.schools.name}</Link> : "—"}
                      <div style={{ fontSize: 11.5, color: "#697386" }}>
                        {p.city || p.schools?.city}{p.state || p.schools?.state ? `, ${p.state || p.schools?.state}` : ""}
                      </div>
                    </td>
                    <td>{p.athlete_cell || <span style={{ color: "#b3bac6" }}>—</span>}</td>
                    <td>{link(p.x_url || p.x_profile, "X")}</td>
                    <td>{link(p.hudl_url, "Hudl")}</td>
                    <td style={{ whiteSpace: "nowrap" }}>
                      {p.ai_summary ? (
                        <a
                          href="#"
                          onClick={(e) => {
                            e.preventDefault();
                            setExpanded(expanded === p.id ? null : p.id);
                          }}
                        >
                          {p.ai_sleeper_flag ? "Sleeper · " : ""}
                          {expanded === p.id ? "Hide" : "Read"}
                        </a>
                      ) : (
                        <span style={{ color: "#b3bac6" }}>—</span>
                      )}
                    </td>
                    <td style={{ whiteSpace: "nowrap", fontSize: 12 }}>
                      {p.updated_at ? new Date(p.updated_at).toLocaleDateString("en-US", { month: "short", day: "numeric" }) : "—"}
                    </td>
                  </tr>
                  {expanded === p.id && p.ai_summary && (
                    <tr>
                      <td colSpan={canBulkAdd ? 14 : 13} style={{ background: "#f7f9fc", fontSize: 13 }}>
                        <div style={{ fontSize: 11, color: "#9aa2b1", marginBottom: 2 }}>
                          AI-generated, not verified{p.ai_evaluated_at ? ` · ${new Date(p.ai_evaluated_at).toLocaleDateString("en-US")}` : ""}
                        </div>
                        {p.ai_summary}
                        {p.ai_sleeper_flag && p.ai_sleeper_reason && (
                          <div style={{ marginTop: 4, color: "#697386" }}>Sleeper: {p.ai_sleeper_reason}</div>
                        )}
                      </td>
                    </tr>
                  )}
                  </Fragment>
                );
              })
            )}
          </tbody>
        </table>
        <div className="pager">
          <span>
            Showing {visible.length} of {filtered.length}
            {filtered.length !== rows.length ? ` (${rows.length} prospects in all)` : ""}
          </span>
          {filtered.length > visible.length && (
            <button className="btn btn-sm" onClick={() => setShown((n) => n + PAGE)}>
              Show {Math.min(PAGE, filtered.length - visible.length)} more
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
