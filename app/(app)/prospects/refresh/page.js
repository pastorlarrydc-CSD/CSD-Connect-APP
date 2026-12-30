"use client";
import { useEffect, useMemo, useRef, useState, useCallback } from "react";
import Link from "next/link";
import Papa from "papaparse";
import { getSupabaseBrowserClient } from "@/lib/supabase/client";
import { useAuth } from "@/lib/auth-context";
import { parsePlayerPaste } from "@/lib/playerSheetParse";
import {
  MEASURE_KEYS,
  REFRESH_FIELDS,
  FILL_FIELDS,
  blank,
  normSchool,
  schoolCore,
  findCandidates,
  compareRow,
  toValue,
} from "@/lib/prospectRefresh";

// "Refresh from spreadsheet": bring last year's players up to date from a new sheet (heights, weights, 40s, lifts, GPA).
// Every row on the sheet is matched to the player already on file (same school and name), the differences are shown
// side by side, and nothing is saved until you click Apply. Measurements that went the wrong way (shorter, slower, lighter by
// a lot) start unticked. The old values are kept, so each player's page can show how they have grown.

const SELECT =
  "id,athlete_name,grad_year,position,height,weight,gpa,forty_yard_dash,vertical_jump,broad_jump,shuttle_time,bench_press_reps,bench_max,squat_max,clean_max,test_score,jersey_number,athlete_cell,athlete_email,hudl_url,highlight_url,x_url,x_profile,city,state,school_id,measures_updated_at,schools(id,name,city,state)";

const today = () => new Date().toISOString().slice(0, 10);

function prettyDate(d) {
  if (!d) return "";
  const dt = new Date(`${d}T12:00:00`);
  return Number.isNaN(dt.getTime()) ? d : dt.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

export default function RefreshFromSpreadsheetPage() {
  const supabase = getSupabaseBrowserClient();
  const { user, profile } = useAuth();
  const allowed = profile?.role === "verifier" || profile?.role === "sysadmin";

  const [prospects, setProspects] = useState([]);
  const [loadingProspects, setLoadingProspects] = useState(true);
  const [loadError, setLoadError] = useState("");

  const [text, setText] = useState("");
  const [fileBusy, setFileBusy] = useState(false);
  const [fileNote, setFileNote] = useState("");
  const [fileName, setFileName] = useState("");
  const [measuredOn, setMeasuredOn] = useState(today());
  const [classFilter, setClassFilter] = useState("");
  const [guardianOk, setGuardianOk] = useState(false);

  const [rows, setRows] = useState(null);
  const [notes, setNotes] = useState([]);
  const [reading, setReading] = useState(false);
  const [view, setView] = useState("changes");
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState("");
  const busy = useRef(false);

  const load = useCallback(async () => {
    setLoadingProspects(true);
    setLoadError("");
    try {
      const all = [];
      let offset = 0;
      for (;;) {
        const { data, error } = await supabase.from("prospects").select(SELECT).order("id", { ascending: true }).range(offset, offset + 999);
        if (error) throw error;
        all.push(...(data || []));
        if (!data || data.length < 1000) break;
        offset += 1000;
      }
      setProspects(all);
    } catch (e) {
      setLoadError(`Could not load the players on file: ${e.message || e}`);
    }
    setLoadingProspects(false);
  }, [supabase]);

  useEffect(() => {
    load();
  }, [load]);

  async function onFile(e) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setFileBusy(true);
    setFileNote("");
    setMsg("");
    try {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      const fd = new FormData();
      fd.append("file", file);
      const res = await fetch("/api/admin/read-player-file", {
        method: "POST",
        headers: { Authorization: `Bearer ${session?.access_token}` },
        body: fd,
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || "Could not read that file.");
      setText(json.text);
      setFileName(file.name);
      setFileNote(json.note || `Read ${file.name}.`);
      setRows(null);
    } catch (err) {
      setFileNote(err.message || "Could not read that file.");
    } finally {
      setFileBusy(false);
    }
  }

  // Finds the school for sheet players who are not on file yet, so they can be added. First among schools that already have
  // players, then in the schools list. When it can't be sure which school, the player is left out with a note.
  async function resolveSchool(schoolText, state) {
    const target = normSchool(schoolText);
    if (!target) return null;
    const st = /^[A-Za-z]{2}$/.test(String(state || "").trim()) ? String(state).trim().toUpperCase() : "";
    const seen = new Map();
    for (const p of prospects) {
      const s = p.schools;
      if (!s || seen.has(s.id)) continue;
      if (st && String(s.state || "").toUpperCase() !== st) continue;
      if (normSchool(s.name) === target) seen.set(s.id, s);
    }
    if (seen.size === 1) return [...seen.values()][0];
    const core = schoolCore(schoolText);
    if (!core || core.length < 3) return null;
    let q = supabase.from("schools").select("id,name,city,state").ilike("name", `%${core.replace(/[%_]/g, " ")}%`).limit(8);
    if (st) q = q.eq("state", st);
    const { data } = await q;
    const list = data || [];
    const exact = list.filter((s) => normSchool(s.name) === target);
    if (exact.length === 1) return exact[0];
    if (list.length === 1) return list[0];
    return null;
  }

  async function readIt() {
    setMsg("");
    setReading(true);
    const out = parsePlayerPaste(text);
    setNotes(out.notes || []);
    const pool = classFilter ? prospects.filter((p) => !p.grad_year || String(p.grad_year) === classFilter) : prospects;
    const built = [];
    const cache = new Map();
    for (let i = 0; i < out.rows.length; i += 1) {
      const r = out.rows[i];
      const cands = findCandidates(r, pool);
      const row = {
        key: i,
        name: r.name,
        schoolText: r.school || "",
        stateText: r.state || "",
        fields: r.fields,
        warnings: r.warnings || [],
        suspect: r.suspect,
        candidates: cands,
        pick: cands.length === 1 ? cands[0].id : "",
        items: [],
        status: "",
        newSchool: null,
        addNew: false,
      };
      if (cands.length === 1) {
        row.items = compareRow(cands[0], r.fields);
        row.status = row.items.length ? "update" : "same";
      } else if (cands.length > 1) {
        row.status = "pick";
      } else if (!r.school) {
        row.status = "nomatch";
      } else {
        const k = `${normSchool(r.school)}|${String(r.state || "").toUpperCase()}`;
        if (!cache.has(k)) cache.set(k, await resolveSchool(r.school, r.state));
        const sch = cache.get(k);
        if (sch) {
          row.status = "new";
          row.newSchool = sch;
          row.addNew = !r.suspect;
        } else row.status = "noschool";
      }
      built.push(row);
    }
    setRows(built);
    setReading(false);
  }

  function choose(rowKey, idValue) {
    setRows((all) =>
      all.map((r) => {
        if (r.key !== rowKey) return r;
        const p = r.candidates.find((c) => String(c.id) === String(idValue));
        if (!p) return { ...r, pick: "", items: [], status: "pick" };
        const items = compareRow(p, r.fields);
        return { ...r, pick: p.id, items, status: items.length ? "update" : "same" };
      })
    );
  }

  function toggleItem(rowKey, itemKey, on) {
    setRows((all) => all.map((r) => (r.key === rowKey ? { ...r, items: r.items.map((it) => (it.key === itemKey ? { ...it, tick: on } : it)) } : r)));
  }

  function setAll(on) {
    setRows((all) =>
      all.map((r) => {
        if (r.status === "update") return { ...r, items: r.items.map((it) => ({ ...it, tick: on ? !it.flag : false })) };
        if (r.status === "new") return { ...r, addNew: on && !r.suspect };
        return r;
      })
    );
  }

  const summary = useMemo(() => {
    if (!rows) return null;
    const s = { total: rows.length, update: 0, same: 0, newOk: 0, risers: 0, flagged: 0, look: 0 };
    for (const r of rows) {
      if (r.status === "update") {
        s.update += 1;
        if (r.items.some((i) => i.riser)) s.risers += 1;
        if (r.items.some((i) => i.flag)) s.flagged += 1;
      } else if (r.status === "same") s.same += 1;
      else if (r.status === "new") s.newOk += 1;
      else s.look += 1;
    }
    return s;
  }, [rows]);

  const shownRows = useMemo(() => {
    if (!rows) return [];
    return rows.filter((r) => {
      if (view === "all") return true;
      if (view === "changes") return r.status === "update";
      if (view === "risers") return r.status === "update" && r.items.some((i) => i.riser);
      if (view === "flagged") return r.status === "update" && r.items.some((i) => i.flag);
      if (view === "new") return r.status === "new";
      if (view === "look") return ["pick", "nomatch", "noschool"].includes(r.status);
      return true;
    });
  }, [rows, view]);

  const toApply = useMemo(() => {
    if (!rows) return { rows: 0, items: 0, news: 0 };
    let n = 0;
    let items = 0;
    let news = 0;
    for (const r of rows) {
      if (r.status === "update") {
        const t = r.items.filter((i) => i.tick).length;
        if (t) {
          n += 1;
          items += t;
        }
      } else if (r.status === "new" && r.addNew) news += 1;
    }
    return { rows: n, items, news };
  }, [rows]);

  async function apply() {
    if (busy.current) return;
    busy.current = true;
    setSaving(true);
    setMsg("");
    const source = `Refresh from ${fileName || "pasted sheet"} (${prettyDate(measuredOn)})`;
    let updated = 0;
    let added = 0;
    let logged = 0;
    const problems = [];
    for (const r of rows) {
      if (r.status === "update") {
        const ticked = r.items.filter((i) => i.tick);
        if (!ticked.length) continue;
        const patch = {};
        for (const it of ticked) {
          const v = r.fields[it.key];
          if (blank(v)) continue;
          if (it.key === "x_profile") {
            const h = String(v).replace(/^@/, "");
            patch.x_profile = `@${h}`;
            patch.x_url = `https://x.com/${h}`;
          } else patch[it.key] = toValue(it.key, v);
        }
        if (ticked.some((i) => MEASURE_KEYS.includes(i.key))) patch.measures_updated_at = measuredOn || today();
        const { error } = await supabase.from("prospects").update(patch).eq("id", r.pick);
        if (error) {
          problems.push(`${r.name}: ${error.message}`);
          continue;
        }
        updated += 1;
        const history = ticked
          .filter((i) => REFRESH_FIELDS.some((f) => f.key === i.key))
          .map((i) => ({ prospect_id: r.pick, field: i.key, old_value: i.old === "" ? null : i.old, new_value: i.next, source, changed_by: user.id }));
        if (history.length) {
          const { error: hErr } = await supabase.from("prospect_measure_history").insert(history);
          if (hErr) problems.push(`${r.name} (history): ${hErr.message}`);
          else logged += history.length;
        }
      } else if (r.status === "new" && r.addNew && r.name.trim()) {
        const row = {
          submitted_by: user.id,
          athlete_name: r.name.trim(),
          school_id: r.newSchool.id,
          city: r.newSchool.city || null,
          state: r.newSchool.state || null,
          guardian_authorized: guardianOk,
          sheet_source: source,
        };
        for (const f of [...REFRESH_FIELDS, ...FILL_FIELDS]) {
          const v = r.fields[f.key];
          if (!blank(v)) row[f.key] = toValue(f.key, v);
        }
        if (!blank(r.fields.x_profile)) {
          const h = r.fields.x_profile.replace(/^@/, "");
          row.x_profile = `@${h}`;
          row.x_url = `https://x.com/${h}`;
        }
        if (MEASURE_KEYS.some((k) => !blank(r.fields[k]))) row.measures_updated_at = measuredOn || today();
        const { error } = await supabase.from("prospects").insert(row);
        if (error) problems.push(`${r.name}: ${error.message}`);
        else added += 1;
      }
    }
    busy.current = false;
    setSaving(false);
    const parts = [];
    if (updated) parts.push(`${updated} player${updated === 1 ? "" : "s"} updated`);
    if (added) parts.push(`${added} new player${added === 1 ? "" : "s"} added`);
    if (logged) parts.push(`${logged} old value${logged === 1 ? "" : "s"} kept in their history`);
    setMsg(`${parts.join(", ") || "Nothing was changed"}.${problems.length ? ` Problems: ${problems.join("; ")}` : ""}`);
    if (!problems.length) {
      setRows(null);
      setText("");
      setFileName("");
      setFileNote("");
    }
    load();
  }

  function downloadReport() {
    const out = [];
    for (const r of rows || []) {
      const p = r.candidates.find((c) => String(c.id) === String(r.pick));
      if (r.status === "update") {
        for (const it of r.items) out.push({ Player: r.name, School: p?.schools?.name || r.schoolText, Field: it.label, Was: it.old, Now: it.next, Note: it.flag || (it.riser ? "Riser" : ""), Applied: it.tick ? "yes" : "no" });
      } else out.push({ Player: r.name, School: r.schoolText, Field: "", Was: "", Now: "", Note: r.status === "same" ? "No changes" : r.status === "new" ? "New player" : "Needs a look", Applied: "" });
    }
    const blob = new Blob([Papa.unparse(out)], { type: "text/csv" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "refresh-report.csv";
    a.click();
  }

  if (!profile) return <div className="card">Loading…</div>;

  if (!allowed) {
    return (
      <div className="card">
        <h2 style={{ marginTop: 0 }}>Refresh from spreadsheet</h2>
        <p>Only verification staff or a system admin can refresh player measurements.</p>
        <Link href="/prospects" className="btn btn-sm">Back to Prospects</Link>
      </div>
    );
  }

  return (
    <div>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8, marginBottom: 6 }}>
        <h2 style={{ margin: 0 }}>Refresh from spreadsheet</h2>
        <div style={{ display: "flex", gap: 8 }}>
          <Link href="/prospects/all" className="btn btn-sm">All Prospects</Link>
          <Link href="/prospects" className="btn btn-sm">Back to Prospects</Link>
        </div>
      </div>
      <p style={{ fontSize: 13, color: "#697386", marginTop: 0 }}>
        Upload a spreadsheet with a column for School (and State if you have it), Name, and any of Class, Pos, Ht, Wt, 40, Vert, Broad, Bench, Shuttle,
        Squat, Clean, GPA, Test, Cell, Email, Hudl, X. Each row is matched to the player already on file. Nothing saves until you click Apply.
      </p>
      {loadError && <div className="notice" style={{ marginBottom: 10 }}>{loadError}</div>}
      {msg && <div className="notice" style={{ marginBottom: 10 }}>{msg}</div>}

      <div className="card" style={{ marginBottom: 14 }}>
        <div style={{ display: "flex", gap: 14, alignItems: "flex-end", flexWrap: "wrap", marginBottom: 10 }}>
          <label className="btn btn-sm" style={{ cursor: fileBusy ? "wait" : "pointer" }}>
            {fileBusy ? "Reading the file…" : "Upload a spreadsheet (Excel, CSV, Word, PDF)"}
            <input type="file" accept=".xlsx,.csv,.tsv,.txt,.docx,.pptx,.pdf,.png,.jpg,.jpeg" onChange={onFile} disabled={fileBusy} style={{ display: "none" }} />
          </label>
          <div className="field">
            <label>These numbers were measured around</label>
            <input type="date" value={measuredOn} onChange={(e) => setMeasuredOn(e.target.value)} />
          </div>
          <div className="field">
            <label>Only match players in class</label>
            <select value={classFilter} onChange={(e) => setClassFilter(e.target.value)}>
              <option value="">Any class</option>
              {["2026", "2027", "2028", "2029", "2030"].map((y) => (
                <option key={y} value={y}>
                  {y}
                </option>
              ))}
            </select>
          </div>
        </div>
        {fileNote && <div className="notice" style={{ marginBottom: 8 }}>{fileNote}</div>}
        <textarea
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setRows(null);
          }}
          rows={5}
          placeholder={"Or paste rows copied from your spreadsheet, with the heading row:\nName\tSchool\tState\tClass\tPos\tHt\tWt\t40\nDeandre Adams\tEast Paulding HS\tGA\t2028\tWR\t6'1\t182\t4.55"}
          style={{ width: "100%", border: "1px solid #dde1e7", borderRadius: 7, padding: "8px 10px", fontFamily: "inherit", fontSize: 13 }}
        />
        <div style={{ marginTop: 8, display: "flex", gap: 10, alignItems: "center" }}>
          <button type="button" className="btn btn-sm btn-primary" onClick={readIt} disabled={!text.trim() || reading || loadingProspects}>
            {reading ? "Matching…" : loadingProspects ? "Loading players on file…" : "Compare with what's on file"}
          </button>
          <span style={{ fontSize: 12, color: "#697386" }}>{loadingProspects ? "" : `${prospects.length} players on file`}</span>
        </div>
      </div>

      {rows && summary && (
        <div className="card">
          {notes.map((n) => (
            <div key={n} style={{ fontSize: 12, color: "#697386", marginBottom: 6 }}>
              {n}
            </div>
          ))}
          <div style={{ marginBottom: 10, fontSize: 13.5 }}>
            <strong>{summary.total}</strong> rows on the sheet: <strong>{summary.update}</strong> players with changes
            {summary.risers > 0 && (
              <>
                {" "}(<strong style={{ color: "#1e7a3d" }}>{summary.risers} risers</strong>)
              </>
            )}
            , {summary.same} unchanged, {summary.newOk} new players, <strong style={{ color: summary.look ? "#b45309" : undefined }}>{summary.look}</strong> need a look.
            {summary.flagged > 0 && <> {summary.flagged} have a number that went down and start unticked.</>}
          </div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", marginBottom: 8 }}>
            <select value={view} onChange={(e) => setView(e.target.value)}>
              <option value="changes">Players with changes</option>
              <option value="risers">Risers only</option>
              <option value="flagged">Numbers that went down</option>
              <option value="new">New players</option>
              <option value="look">Need a look</option>
              <option value="all">Every row</option>
            </select>
            <button type="button" className="btn btn-sm" onClick={() => setAll(true)}>Tick all (except flagged)</button>
            <button type="button" className="btn btn-sm" onClick={() => setAll(false)}>Untick all</button>
            <button type="button" className="btn btn-sm" onClick={downloadReport}>Download report</button>
          </div>
          <div style={{ overflowX: "auto" }}>
            <table style={{ width: "100%", fontSize: 12.5, borderCollapse: "collapse" }}>
              <thead>
                <tr style={{ textAlign: "left", color: "#697386" }}>
                  <th style={{ padding: "4px 6px" }}>Player</th>
                  <th style={{ padding: "4px 6px" }}>What changed (tick to apply)</th>
                </tr>
              </thead>
              <tbody>
                {shownRows.map((r) => {
                  const p = r.candidates.find((c) => String(c.id) === String(r.pick));
                  return (
                    <tr key={r.key} style={{ borderTop: "1px solid #eef0f3", verticalAlign: "top" }}>
                      <td style={{ padding: "6px", minWidth: 190 }}>
                        <div style={{ fontWeight: 600 }}>{p ? <Link href={`/prospects/${p.id}`}>{p.athlete_name}</Link> : r.name}</div>
                        <div style={{ color: "#697386" }}>
                          {p?.schools?.name || r.newSchool?.name || r.schoolText || "school not on sheet"}
                          {(p?.grad_year || r.fields.grad_year) && ` · ${p?.grad_year || r.fields.grad_year}`}
                        </div>
                        {p?.measures_updated_at && <div style={{ color: "#697386" }}>numbers as of {prettyDate(p.measures_updated_at)}</div>}
                      </td>
                      <td style={{ padding: "6px" }}>
                        {r.status === "update" &&
                          r.items.map((it) => (
                            <label key={it.key} style={{ display: "flex", gap: 6, alignItems: "baseline", marginBottom: 2 }}>
                              <input type="checkbox" checked={it.tick} onChange={(e) => toggleItem(r.key, it.key, e.target.checked)} />
                              <span>
                                <strong>{it.label}</strong>{" "}
                                {it.kind === "change" ? (
                                  <>
                                    {it.old} → <strong>{it.next}</strong>
                                  </>
                                ) : (
                                  <>
                                    <span style={{ color: "#1e7a3d" }}>add</span> {it.next}
                                  </>
                                )}
                                {it.riser && <span style={{ marginLeft: 6, color: "#1e7a3d", fontWeight: 700 }}>Riser</span>}
                                {it.flag && <span style={{ marginLeft: 6, color: "#b45309" }}>{it.flag}</span>}
                              </span>
                            </label>
                          ))}
                        {r.status === "same" && <span style={{ color: "#697386" }}>Already matches what is on file.</span>}
                        {r.status === "new" && (
                          <label style={{ display: "flex", gap: 6, alignItems: "baseline" }}>
                            <input type="checkbox" checked={r.addNew} onChange={(e) => setRows((all) => all.map((x) => (x.key === r.key ? { ...x, addNew: e.target.checked } : x)))} />
                            <span>
                              <span style={{ color: "#1e7a3d", fontWeight: 600 }}>New player</span> at {r.newSchool.name}: tick to add them with everything on the sheet.
                            </span>
                          </label>
                        )}
                        {r.status === "pick" && (
                          <div>
                            <span style={{ color: "#b45309" }}>More than one player could be this one. Which is it?</span>{" "}
                            <select value={r.pick} onChange={(e) => choose(r.key, e.target.value)}>
                              <option value="">Skip this row</option>
                              {r.candidates.map((c) => (
                                <option key={c.id} value={c.id}>
                                  {c.athlete_name} · {c.schools?.name || "no school"} · {c.grad_year || "?"}
                                </option>
                              ))}
                            </select>
                          </div>
                        )}
                        {r.status === "nomatch" && <span style={{ color: "#b45309" }}>Not found, and the sheet has no School column, so I can't add them. Add a School column, or add this player from the school's page.</span>}
                        {r.status === "noschool" && <span style={{ color: "#b45309" }}>Not found, and I couldn't tell which school "{r.schoolText}" is. Add this player from that school's page.</span>}
                        {r.warnings.map((w) => (
                          <div key={w} style={{ color: "#b45309" }}>
                            {w}
                          </div>
                        ))}
                      </td>
                    </tr>
                  );
                })}
                {!shownRows.length && (
                  <tr>
                    <td colSpan={2} style={{ padding: 12, color: "#697386" }}>
                      Nothing in this view.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          <label style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 13, margin: "12px 0 10px" }}>
            <input type="checkbox" checked={guardianOk} onChange={(e) => setGuardianOk(e.target.checked)} />
            The coach confirmed we may contact new players directly (applies to new players only)
          </label>
          <button type="button" className="btn btn-sm btn-primary" onClick={apply} disabled={saving || (!toApply.items && !toApply.news)}>
            {saving ? "Saving…" : `Apply ${toApply.items} change${toApply.items === 1 ? "" : "s"} to ${toApply.rows} player${toApply.rows === 1 ? "" : "s"}${toApply.news ? ` and add ${toApply.news} new` : ""}`}
          </button>
          <div style={{ fontSize: 12, color: "#697386", marginTop: 6 }}>
            Old numbers are kept in each player's history. Numbers measured date: {prettyDate(measuredOn)}.
          </div>
        </div>
      )}
    </div>
  );
}
