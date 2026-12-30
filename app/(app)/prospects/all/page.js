"use client";
import { useEffect, useMemo, useState, useCallback } from "react";
import Link from "next/link";
import Papa from "papaparse";
import { getSupabaseBrowserClient } from "@/lib/supabase/client";
import { useAuth } from "@/lib/auth-context";

const STATUS_LABEL = { submitted: "Submitted", reviewed: "Reviewed", contacted: "Contacted" };
const PAGE = 200;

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

const EMPTY_FILTERS = {
  name: "",
  school: "",
  year: "",
  group: "",
  state: "",
  status: "",
  hudl: "",
  x: "",
  phone: "",
  email: "",
  highlight: "",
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

  const set = (k, v) => {
    setF((cur) => ({ ...cur, [k]: v }));
    setShown(PAGE);
  };

  // ?school=123 (from a school record) and ?year=2028 start the list already filtered.
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    if (q.get("school")) setSchoolId(q.get("school"));
    if (q.get("year")) setF((cur) => ({ ...cur, year: q.get("year") }));
  }, []);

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
            "id,athlete_name,grad_year,position,height,weight,gpa,athlete_email,athlete_cell,x_url,x_profile,hudl_url,highlight_url,city,state,status,created_at,updated_at,level_of_play,submitted_by,school_id,schools(id,name,city,state)"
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
      if (f.state && (p.state || p.schools?.state) !== f.state) return false;
      if (f.status && p.status !== f.status) return false;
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
    }[sort];
    out = [...out].sort(cmp || byName);
    return out;
  }, [rows, f, schoolId, sort]);

  const anyFilter = schoolId || Object.values(f).some((v) => v !== "");

  function clearAll() {
    setF(EMPTY_FILTERS);
    setSchoolId("");
    setShown(PAGE);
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

  function downloadCsv() {
    const data = filtered.map((p) => ({
      Name: p.athlete_name || "",
      Class: p.grad_year || "",
      Position: p.position || "",
      Height: p.height || "",
      Weight: p.weight || "",
      GPA: p.gpa || "",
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
          <select value={sort} onChange={(e) => setSort(e.target.value)}>
            <option value="name">Name A to Z</option>
            <option value="year">Class year</option>
            <option value="school">School</option>
            <option value="updated">Recently updated</option>
            <option value="newest">Newest added</option>
            <option value="gpa">GPA, high to low</option>
            <option value="weight">Weight, high to low</option>
          </select>
        </div>
        <div className="field" style={{ justifyContent: "flex-end" }}>
          <button className="btn btn-sm" onClick={clearAll} disabled={!anyFilter}>
            Clear filters
          </button>
        </div>
      </div>

      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Reviewed</th>
              <th>Name</th>
              <th>Class</th>
              <th>Pos</th>
              <th>Ht / Wt</th>
              <th>GPA</th>
              <th>School</th>
              <th>Cell</th>
              <th>X</th>
              <th>Hudl</th>
              <th>Updated</th>
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr>
                <td colSpan={11} style={{ textAlign: "center", color: "#697386", padding: 20 }}>Loading prospects…</td>
              </tr>
            ) : !visible.length ? (
              <tr>
                <td colSpan={11} style={{ textAlign: "center", color: "#697386", padding: 20 }}>No prospects match these filters.</td>
              </tr>
            ) : (
              visible.map((p) => {
                const canManage = canBulkAdd || p.submitted_by === user?.id;
                return (
                  <tr key={p.id} style={{ cursor: "default" }}>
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
                    <td>
                      {p.schools?.name ? <Link href={`/schools/${p.school_id}`}>{p.schools.name}</Link> : "—"}
                      <div style={{ fontSize: 11.5, color: "#697386" }}>
                        {p.city || p.schools?.city}{p.state || p.schools?.state ? `, ${p.state || p.schools?.state}` : ""}
                      </div>
                    </td>
                    <td>{p.athlete_cell || <span style={{ color: "#b3bac6" }}>—</span>}</td>
                    <td>{link(p.x_url || p.x_profile, "X")}</td>
                    <td>{link(p.hudl_url, "Hudl")}</td>
                    <td style={{ whiteSpace: "nowrap", fontSize: 12 }}>
                      {p.updated_at ? new Date(p.updated_at).toLocaleDateString("en-US", { month: "short", day: "numeric" }) : "—"}
                    </td>
                  </tr>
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
