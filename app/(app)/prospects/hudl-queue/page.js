"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { getSupabaseBrowserClient } from "@/lib/supabase/client";
import { useAuth } from "@/lib/auth-context";
import { parseLabeledInfo } from "@/lib/prospectBio";

// Hudl work queue. Walks through the players who have an X link but no Hudl link, one at a time.
// For each player: open their X page (or a search) in a new tab yourself, copy the Hudl link or the bio text,
// paste it here, check what was read, and save. Nothing is fetched from X or Hudl by this page: only the text you paste is read,
// and nothing is saved until the boxes you want are ticked.

const VIEW_KEY = "csd.hudlQueue.view.v1"; // class and school filter, remembered on this computer
const SKIP_KEY = "csd.hudlQueue.skipped.v1"; // players you skipped, remembered on this computer
const DEFAULT_YEAR = "2028";

const COLS =
  "id,athlete_name,grad_year,position,jersey_number,height,weight,gpa,forty_yard_dash,vertical_jump,broad_jump,shuttle_time,bench_press_reps,squat_max,bench_max,clean_max,test_score,athlete_email,athlete_cell,hudl_url,highlight_url,x_url,x_profile,city,state,school_id,submitted_by,schools(id,name,city,state)";

const PASTE_FIELDS = [
  ["hudl_url", "Hudl link", "text"],
  ["highlight_url", "Highlight video link", "text"],
  ["grad_year", "Class of", "int"],
  ["position", "Position", "text"],
  ["jersey_number", "Jersey #", "text"],
  ["height", "Height", "text"],
  ["weight", "Weight", "text"],
  ["gpa", "GPA", "num"],
  ["forty_yard_dash", "40-Yard Dash (sec)", "num"],
  ["vertical_jump", "Vertical Jump (in)", "num"],
  ["broad_jump", "Broad Jump (in)", "num"],
  ["bench_press_reps", "Bench Press (reps @225)", "int"],
  ["shuttle_time", "Shuttle (sec)", "num"],
  ["squat_max", "Squat (max, lbs)", "num"],
  ["bench_max", "Bench (max, lbs)", "num"],
  ["clean_max", "Clean (max, lbs)", "num"],
  ["test_score", "Test score (SAT/ACT/PSAT)", "text"],
  ["athlete_email", "Athlete email", "text"],
  ["athlete_cell", "Athlete cell", "text"],
];
const MEASURE_KEYS = ["height", "weight", "forty_yard_dash", "vertical_jump", "broad_jump", "shuttle_time", "bench_press_reps", "bench_max", "squat_max", "clean_max"];

const blank = (v) => v === null || v === undefined || String(v).trim() === "";
const hasX = (p) => !blank(p.x_url) || !blank(p.x_profile);

function xLink(p) {
  const url = String(p.x_url || "").trim();
  if (/^https?:\/\/(www\.)?(x|twitter)\.com\//i.test(url)) return url;
  const h = String(p.x_profile || "").trim().replace(/^@/, "");
  return /^[A-Za-z0-9_]{1,15}$/.test(h) ? `https://x.com/${h}` : "";
}

function searchLink(p) {
  const q = `"${p.athlete_name}" ${p.schools?.name || ""} ${p.schools?.state || p.state || ""} football hudl`;
  return `https://www.google.com/search?q=${encodeURIComponent(q.replace(/\s+/g, " ").trim())}`;
}

const letters = (v) => String(v || "").toLowerCase().replace(/[^a-z]/g, "");

export default function HudlQueuePage() {
  const supabase = getSupabaseBrowserClient();
  const { user, profile } = useAuth();
  const canWork = profile?.role === "verifier" || profile?.role === "sysadmin";

  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [year, setYear] = useState(DEFAULT_YEAR);
  const [schoolQ, setSchoolQ] = useState("");
  const [showSkipped, setShowSkipped] = useState(false);
  const [skipped, setSkipped] = useState(() => new Set());
  const [done, setDone] = useState(() => new Set());
  const [saved, setSaved] = useState(0);
  const [viewReady, setViewReady] = useState(false);

  const [text, setText] = useState("");
  const [items, setItems] = useState(null);
  const [notes, setNotes] = useState([]);
  const [msg, setMsg] = useState("");
  const [saving, setSaving] = useState(false);
  const boxRef = useRef(null);

  // Put back the filter and the skipped list from the last visit.
  useEffect(() => {
    try {
      const v = JSON.parse(window.localStorage.getItem(VIEW_KEY) || "null");
      if (v && typeof v === "object") {
        if (typeof v.year === "string") setYear(v.year);
        if (typeof v.schoolQ === "string") setSchoolQ(v.schoolQ);
        if (typeof v.showSkipped === "boolean") setShowSkipped(v.showSkipped);
      }
      const s = JSON.parse(window.localStorage.getItem(SKIP_KEY) || "[]");
      if (Array.isArray(s)) setSkipped(new Set(s.map(Number)));
    } catch (_) {
      // a bad or blocked saved copy just means the page starts with the default filter
    }
    setViewReady(true);
  }, []);

  useEffect(() => {
    if (!viewReady) return;
    try {
      window.localStorage.setItem(VIEW_KEY, JSON.stringify({ year, schoolQ, showSkipped }));
      window.localStorage.setItem(SKIP_KEY, JSON.stringify([...skipped]));
    } catch (_) {}
  }, [viewReady, year, schoolQ, showSkipped, skipped]);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const all = [];
      let offset = 0;
      for (;;) {
        const { data, error: err } = await supabase.from("prospects").select(COLS).order("id", { ascending: true }).range(offset, offset + 999);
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

  // Everyone with an X link and no Hudl link, before the class and school filters.
  const pool = useMemo(() => rows.filter((p) => hasX(p) && blank(p.hudl_url)), [rows]);
  const years = useMemo(() => [...new Set(pool.map((p) => p.grad_year).filter(Boolean))].sort((a, b) => a - b), [pool]);

  const queue = useMemo(() => {
    const sq = schoolQ.trim().toLowerCase();
    const out = pool.filter((p) => {
      if (done.has(p.id)) return false;
      if (year && String(p.grad_year) !== year) return false;
      if (sq && !String(p.schools?.name || "").toLowerCase().includes(sq)) return false;
      if (!showSkipped && skipped.has(p.id)) return false;
      return true;
    });
    out.sort((a, b) => String(a.schools?.name || "").localeCompare(String(b.schools?.name || "")) || String(a.athlete_name || "").localeCompare(String(b.athlete_name || "")));
    return out;
  }, [pool, year, schoolQ, showSkipped, skipped, done]);

  const current = queue[0] || null;
  const currentId = current?.id;

  // A new player starts with an empty paste box.
  useEffect(() => {
    setText("");
    setItems(null);
    setNotes([]);
    setMsg("");
  }, [currentId]);

  function read(raw) {
    if (!current) return;
    setMsg("");
    const out = parseLabeledInfo(raw);
    const found = { ...out.fields };
    const nts = [...(out.hints.notes || [])];
    if (/fan\.hudl\.com/i.test(String(found.hudl_url || ""))) {
      nts.push("That is a Hudl team page, not this player's own link, so it was not read.");
      found.hudl_url = "";
    }
    const list = [];
    let same = 0;
    for (const [key, label, kind] of PASTE_FIELDS) {
      const f = found[key];
      if (f === undefined || f === null || String(f).trim() === "") continue;
      const cur = current[key];
      const curBlank = blank(cur);
      const alike = !curBlank && (kind === "text" ? String(cur).trim().toLowerCase() === String(f).trim().toLowerCase() : parseFloat(cur) === parseFloat(f));
      if (alike) {
        same += 1;
        continue;
      }
      list.push({ key, label, kind, found: String(f), current: curBlank ? "" : String(cur), conflict: !curBlank, tick: curBlank });
    }
    // A name at the top of the paste that is not this player: nothing starts ticked.
    const seen = String(out.hints.nameSeen || "").trim().split(/\s+/);
    const mine = String(current.athlete_name || "").trim().split(/\s+/);
    if (seen.length >= 2 && mine.length >= 2 && letters(seen[seen.length - 1]) !== letters(mine[mine.length - 1])) {
      nts.unshift(`This paste is headed "${out.hints.nameSeen}", but this player is ${current.athlete_name}. Check that it belongs here; nothing is ticked.`);
      for (const r of list) r.tick = false;
    }
    if (out.hints.hudl_truncated) nts.push("The Hudl link in the paste looks cut off, so it was not read. Paste the full link.");
    if (same) nts.push(`${same} item${same === 1 ? "" : "s"} already match${same === 1 ? "es" : ""} what is on file.`);
    if (!list.length && !out.hints.hudl_truncated) nts.push("No Hudl link or other new facts found in that paste.");
    setNotes(nts);
    setItems(list);
  }

  async function saveAndNext() {
    if (!current || !items) return;
    const chosen = items.filter((r) => r.tick);
    if (!chosen.length) return;
    setSaving(true);
    setMsg("");
    const patch = {};
    for (const r of chosen) patch[r.key] = r.kind === "int" ? parseInt(r.found, 10) : r.kind === "num" ? parseFloat(r.found) : r.found;
    const measureRows = chosen.filter((r) => MEASURE_KEYS.includes(r.key));
    if (measureRows.length) patch.measures_updated_at = new Date().toISOString().slice(0, 10);
    const { error: err } = await supabase.from("prospects").update(patch).eq("id", current.id);
    if (err) {
      setSaving(false);
      setMsg(`Could not save: ${err.message}`);
      return;
    }
    const history = measureRows.filter((r) => r.current !== "").map((r) => ({ prospect_id: current.id, field: r.key, old_value: r.current, new_value: r.found, source: "Hudl work queue paste", changed_by: user?.id }));
    if (history.length) await supabase.from("prospect_measure_history").insert(history);
    setSaving(false);
    const id = current.id;
    setRows((cur) => cur.map((r) => (r.id === id ? { ...r, ...patch } : r)));
    setDone((cur) => new Set(cur).add(id));
    setSaved((n) => n + 1);
    window.scrollTo(0, 0);
  }

  function skip() {
    if (!current) return;
    setSkipped((cur) => new Set(cur).add(current.id));
  }

  function unskip(id) {
    setSkipped((cur) => {
      const next = new Set(cur);
      next.delete(id);
      return next;
    });
  }

  function onKey(e) {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      if (items && items.some((r) => r.tick)) saveAndNext();
      else read(text);
    }
  }

  if (!canWork) {
    return (
      <div className="view">
        <div className="notice danger">The Hudl work queue is limited to Verification Staff and System Admins.</div>
      </div>
    );
  }

  const x = current ? xLink(current) : "";
  const skippedHere = current ? skipped.has(current.id) : false;
  const nTicked = items ? items.filter((r) => r.tick).length : 0;

  return (
    <div className="view">
      <Link href="/prospects/all" className="btn btn-sm" style={{ marginBottom: 12, display: "inline-flex" }}>
        ← Back to All Prospects
      </Link>
      <div className="view-header">
        <div>
          <h1>Hudl work queue</h1>
          <p>Players with an X link and no Hudl link. Open their X page, copy the Hudl link or the bio, paste it below, and save.</p>
        </div>
      </div>

      <div className="card" style={{ padding: 12, marginBottom: 12, display: "flex", gap: 12, flexWrap: "wrap", alignItems: "flex-end" }}>
        <div className="field">
          <label>Class</label>
          <select value={year} onChange={(e) => setYear(e.target.value)}>
            <option value="">All classes</option>
            {years.map((y) => (
              <option key={y} value={String(y)}>
                {y}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label>School</label>
          <input value={schoolQ} onChange={(e) => setSchoolQ(e.target.value)} placeholder="Search a school" />
        </div>
        <label style={{ display: "flex", gap: 6, alignItems: "center", fontSize: 13.5 }}>
          <input type="checkbox" checked={showSkipped} onChange={(e) => setShowSkipped(e.target.checked)} />
          Show players I skipped ({skipped.size})
        </label>
        <div className="sub" style={{ marginLeft: "auto", textAlign: "right" }}>
          <strong>{queue.length}</strong> left in this list · <strong>{saved}</strong> saved this visit
          <br />
          Your filter and skipped list are remembered on this computer.
        </div>
      </div>

      {error && <div className="notice danger">{error}</div>}
      {loading && <div className="card" style={{ padding: 16 }}>Loading players…</div>}

      {!loading && !current && (
        <div className="card" style={{ padding: 16 }}>
          {pool.length === 0
            ? "Every player with an X link has a Hudl link."
            : "Nothing left in this list. Change the class or school above, or tick \u201cShow players I skipped\u201d to go back through them."}
        </div>
      )}

      {!loading && current && (
        <div className="card" style={{ padding: 16 }}>
          <div style={{ display: "flex", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
            <div>
              <h2 style={{ margin: 0 }}>
                <Link href={`/prospects/${current.id}`} target="_blank" rel="noopener noreferrer">
                  {current.athlete_name}
                </Link>
              </h2>
              <div className="sub">
                Class of {current.grad_year || "?"} · {current.position || "no position"} · {current.height || "—"} / {current.weight || "—"} ·{" "}
                {current.schools?.name || "No school"}
                {current.schools?.city ? `, ${current.schools.city}` : ""} {current.schools?.state || current.state || ""}
              </div>
              <div className="sub">
                X: {current.x_profile || x || "—"}
                {!blank(current.highlight_url) && <> · a highlight link is already saved</>}
              </div>
            </div>
            <div style={{ display: "flex", gap: 8, alignItems: "flex-start", flexWrap: "wrap" }}>
              {x ? (
                <a href={x} target="_blank" rel="noopener noreferrer" className="btn btn-sm btn-primary">
                  Open X
                </a>
              ) : (
                <span className="sub">No usable X link</span>
              )}
              <a href={searchLink(current)} target="_blank" rel="noopener noreferrer" className="btn btn-sm">
                Search for Hudl
              </a>
              {skippedHere ? (
                <button type="button" className="btn btn-sm" onClick={() => unskip(current.id)}>
                  Put back in queue
                </button>
              ) : (
                <button type="button" className="btn btn-sm" onClick={skip}>
                  Skip, no Hudl found
                </button>
              )}
            </div>
          </div>

          <div className="field" style={{ marginTop: 14 }}>
            <label>Paste the Hudl link, or the whole bio from their X page</label>
            <textarea
              ref={boxRef}
              key={current.id}
              rows={4}
              value={text}
              autoFocus
              onChange={(e) => {
                setText(e.target.value);
                setItems(null);
              }}
              onPaste={(e) => {
                const pasted = e.clipboardData?.getData("text") || "";
                if (pasted.trim()) setTimeout(() => read(`${text}${pasted}`), 0);
              }}
              onKeyDown={onKey}
              placeholder="Paste here. It is read as soon as you paste. Ctrl+Enter saves and moves to the next player."
            />
          </div>

          {items && (
            <div style={{ marginTop: 8 }}>
              {items.length > 0 && (
                <table className="table" style={{ width: "100%" }}>
                  <thead>
                    <tr>
                      <th style={{ width: 40 }}>Add</th>
                      <th>Item</th>
                      <th>Found in the paste</th>
                      <th>Already on file</th>
                    </tr>
                  </thead>
                  <tbody>
                    {items.map((r, i) => (
                      <tr key={r.key}>
                        <td>
                          <input
                            type="checkbox"
                            checked={r.tick}
                            onChange={(e) => setItems((cur) => cur.map((x2, j) => (j === i ? { ...x2, tick: e.target.checked } : x2)))}
                          />
                        </td>
                        <td>{r.label}</td>
                        <td style={{ wordBreak: "break-all" }}>{r.found}</td>
                        <td style={{ wordBreak: "break-all" }}>{r.current ? <span style={{ color: "#b45309" }}>{r.current} (replaces it if ticked)</span> : "—"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              {notes.map((n, i) => (
                <div key={i} className="sub" style={{ marginTop: 4 }}>
                  {n}
                </div>
              ))}
            </div>
          )}

          {msg && <div className="notice danger" style={{ marginTop: 8 }}>{msg}</div>}

          <div style={{ display: "flex", gap: 8, marginTop: 12, flexWrap: "wrap" }}>
            <button type="button" className="btn btn-primary" onClick={saveAndNext} disabled={saving || nTicked === 0}>
              {saving ? "Saving…" : nTicked ? `Save ${nTicked} and go to the next player` : "Save and go to the next player"}
            </button>
            {!items && text.trim() && (
              <button type="button" className="btn" onClick={() => read(text)}>
                Read it
              </button>
            )}
            <button type="button" className="btn" onClick={skip} disabled={skippedHere}>
              Skip
            </button>
          </div>

          {queue.length > 1 && (
            <div className="sub" style={{ marginTop: 14 }}>
              Up next: {queue.slice(1, 6).map((p) => `${p.athlete_name} (${p.schools?.name || "no school"})`).join(" · ")}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
