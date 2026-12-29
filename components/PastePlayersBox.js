"use client";
import { useRef, useState } from "react";
import Link from "next/link";
import { getSupabaseBrowserClient } from "@/lib/supabase/client";
import { parsePlayerPaste } from "@/lib/playerSheetParse";

// "Paste players from a sheet" box for a school's page. The person pastes rows from a recruiting sheet, reviews the
// players it found, and chooses which to save. Players already on this school's list are shown as "already here" and
// are only ever filled in where the record is blank, never overwritten.

const INT_FIELDS = ["grad_year", "bench_press_reps"];
const NUM_FIELDS = ["gpa", "forty_yard_dash", "vertical_jump", "broad_jump", "shuttle_time", "squat_max", "bench_max", "clean_max"];
const TEXT_FIELDS = ["position", "height", "weight", "athlete_email", "athlete_cell", "hudl_url", "highlight_url", "jersey_number", "test_score"];

function norm(s) {
  return String(s || "").toLowerCase().replace(/[^a-z]/g, "");
}

function findExisting(name, gradYear, existing) {
  const n = norm(name);
  if (!n) return null;
  const parts = String(name).trim().split(/\s+/);
  const first = norm(parts[0]);
  const last = norm(parts[parts.length - 1]);
  for (const p of existing) {
    if (norm(p.athlete_name) === n) return p;
  }
  for (const p of existing) {
    const q = String(p.athlete_name || "").trim().split(/\s+/);
    const pf = norm(q[0]);
    const pl = norm(q[q.length - 1]);
    const yearsAgree = !gradYear || !p.grad_year || String(p.grad_year) === String(gradYear);
    if (last && last === pl && first && pf && first[0] === pf[0] && yearsAgree) return p;
  }
  return null;
}

function blank(v) {
  return v === null || v === undefined || String(v).trim() === "";
}

function toValue(key, v) {
  if (INT_FIELDS.includes(key)) return parseInt(v, 10);
  if (NUM_FIELDS.includes(key)) return parseFloat(v);
  if (key === "athlete_email") return String(v).trim().toLowerCase();
  return String(v).trim();
}

const SHOW = [
  ["jersey_number", "#"],
  ["grad_year", "Class"],
  ["position", "Pos"],
  ["height", "Ht"],
  ["weight", "Wt"],
  ["gpa", "GPA"],
  ["forty_yard_dash", "40"],
  ["vertical_jump", "Vert"],
  ["broad_jump", "Broad"],
  ["bench_press_reps", "Bench reps"],
  ["bench_max", "Bench max"],
  ["shuttle_time", "Shuttle"],
  ["squat_max", "Squat"],
  ["clean_max", "Clean"],
  ["test_score", "Test"],
  ["athlete_cell", "Cell"],
  ["athlete_email", "Email"],
  ["hudl_url", "Hudl"],
  ["highlight_url", "Highlight"],
  ["x_profile", "X"],
];

export default function PastePlayersBox({ school, existing, userId, onSaved }) {
  const supabase = getSupabaseBrowserClient();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [rows, setRows] = useState(null);
  const [notes, setNotes] = useState([]);
  const [sheetInfo, setSheetInfo] = useState([]);
  const [guardianOk, setGuardianOk] = useState(false);
  const today = new Date().toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
  const [source, setSource] = useState(`Pasted sheet (${today})`);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState("");
  const busy = useRef(false);
  const [fileBusy, setFileBusy] = useState(false);
  const [fileNote, setFileNote] = useState("");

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
      setSource(`Uploaded ${file.name} (${today})`);
      setFileNote(json.note || `Read ${file.name}.`);
      readIt(json.text);
    } catch (err) {
      setFileNote(err.message || "Could not read that file.");
    } finally {
      setFileBusy(false);
    }
  }

  function readIt(overrideText) {
    setMsg("");
    const out = parsePlayerPaste(typeof overrideText === "string" ? overrideText : text);
    setNotes(out.notes);
    setSheetInfo(out.sheetInfo || []);
    setRows(
      out.rows.map((r, i) => {
        const dup = findExisting(r.name, r.fields.grad_year, existing);
        return { ...r, key: i, dup, tick: !dup && !r.suspect };
      })
    );
  }

  function patchFor(row) {
    const patch = {};
    for (const key of [...INT_FIELDS, ...NUM_FIELDS, ...TEXT_FIELDS]) {
      const v = row.fields[key];
      if (blank(v) || !blank(row.dup[key])) continue;
      patch[key] = toValue(key, v);
    }
    if (!blank(row.fields.x_profile) && blank(row.dup.x_profile) && blank(row.dup.x_url)) {
      const h = row.fields.x_profile.replace(/^@/, "");
      patch.x_profile = `@${h}`;
      patch.x_url = `https://x.com/${h}`;
    }
    return patch;
  }

  async function save() {
    if (busy.current) return;
    const chosen = rows.filter((r) => r.tick && r.name.trim());
    if (!chosen.length) return;
    busy.current = true;
    setSaving(true);
    setMsg("");
    let added = 0;
    let filled = 0;
    const problems = [];
    for (const r of chosen) {
      if (r.dup) {
        const patch = patchFor(r);
        if (!Object.keys(patch).length) continue;
        const { error } = await supabase.from("prospects").update(patch).eq("id", r.dup.id);
        if (error) problems.push(`${r.name}: ${error.message}`);
        else filled += 1;
      } else {
        const row = {
          submitted_by: userId,
          athlete_name: r.name.trim(),
          school_id: school.id,
          city: school.city || null,
          state: school.state || null,
          guardian_authorized: guardianOk,
          sheet_source: source.trim() || null,
        };
        for (const key of [...INT_FIELDS, ...NUM_FIELDS, ...TEXT_FIELDS]) {
          if (!blank(r.fields[key])) row[key] = toValue(key, r.fields[key]);
        }
        if (!blank(r.fields.x_profile)) {
          const h = r.fields.x_profile.replace(/^@/, "");
          row.x_profile = `@${h}`;
          row.x_url = `https://x.com/${h}`;
        }
        const { error } = await supabase.from("prospects").insert(row);
        if (error) problems.push(`${r.name}: ${error.message}`);
        else added += 1;
      }
    }
    busy.current = false;
    setSaving(false);
    const parts = [];
    if (added) parts.push(`${added} new player${added === 1 ? "" : "s"} added`);
    if (filled) parts.push(`${filled} existing record${filled === 1 ? "" : "s"} filled in`);
    setMsg(`${parts.join(", ") || "Nothing was changed"}.${problems.length ? ` Problems: ${problems.join("; ")}` : ""}`);
    if (!problems.length) {
      setRows(null);
      setText("");
    }
    if (onSaved) onSaved();
  }

  if (!open) {
    return (
      <div style={{ marginBottom: 10 }}>
        <button type="button" className="btn btn-sm" onClick={() => setOpen(true)}>
          Paste players from a sheet
        </button>
        {msg && <div className="notice" style={{ marginTop: 8 }}>{msg}</div>}
      </div>
    );
  }

  const ticked = rows ? rows.filter((r) => r.tick && r.name.trim()).length : 0;

  return (
    <div style={{ border: "1px solid #dde1e7", borderRadius: 8, padding: 12, marginBottom: 12 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <strong>Paste players from a sheet</strong>
        <button type="button" className="btn btn-sm" onClick={() => setOpen(false)}>
          Close
        </button>
      </div>
      <p style={{ fontSize: 12.5, color: "#697386", margin: "6px 0 8px" }}>
        Copy the rows from the coach's Google Sheet, Excel file, Word doc, PDF or slide and paste them here, one player per line. Rows copied from a
        spreadsheet with column headings are matched by heading. Players go onto {school.name}. Nothing saves until you click Add.
      </p>
      {msg && <div className="notice" style={{ marginBottom: 8 }}>{msg}</div>}
      <div style={{ marginBottom: 8, display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
        <label className="btn btn-sm" style={{ cursor: fileBusy ? "wait" : "pointer" }}>
          {fileBusy ? "Reading the file…" : "Upload a file (PDF, Excel, Word, PowerPoint, CSV, picture)"}
          <input type="file" accept=".pdf,.xlsx,.docx,.pptx,.csv,.tsv,.txt,.png,.jpg,.jpeg" onChange={onFile} disabled={fileBusy} style={{ display: "none" }} />
        </label>
        <span style={{ fontSize: 12, color: "#697386" }}>or paste below. Files up to 4 MB.</span>
      </div>
      {fileNote && <div className="notice" style={{ marginBottom: 8 }}>{fileNote}</div>}
      <textarea
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          setRows(null);
        }}
        rows={6}
        placeholder={"Deandre Adams WR 2028 6'3 185 GPA 2.3 40: 4.62 squat 315 407-555-1234\nMarcus Adams DB 2027 5'11 175 3.4 GPA"}
        style={{ width: "100%", border: "1px solid #dde1e7", borderRadius: 7, padding: "8px 10px", fontFamily: "inherit", fontSize: 13 }}
      />
      <div style={{ marginTop: 8 }}>
        <button type="button" className="btn btn-sm btn-primary" onClick={() => readIt()} disabled={!text.trim()}>
          Read it
        </button>
      </div>

      {rows && (
        <div style={{ marginTop: 12 }}>
          {notes.map((n) => (
            <div key={n} style={{ fontSize: 12, color: "#697386", marginBottom: 6 }}>
              {n}
            </div>
          ))}
          {sheetInfo.length > 0 && (
            <div className="notice" style={{ marginBottom: 10, fontSize: 12.5 }}>
              <strong>Also on the sheet (not added automatically):</strong>
              {sheetInfo.map((l) => (
                <div key={l}>{l}</div>
              ))}
              <div style={{ color: "#697386", marginTop: 4 }}>Compare this with the school record: coach contact details and team social links.</div>
            </div>
          )}
          {rows.length === 0 ? (
            <div className="empty-state">No players were found in that paste.</div>
          ) : (
            <>
              <div style={{ display: "flex", gap: 8, marginBottom: 8 }}>
                <button type="button" className="btn btn-sm" onClick={() => setRows((all) => all.map((x) => ({ ...x, tick: Boolean(x.name.trim()) })))}>
                  Tick all
                </button>
                <button type="button" className="btn btn-sm" onClick={() => setRows((all) => all.map((x) => ({ ...x, tick: false })))}>
                  Untick all
                </button>
              </div>
              <div style={{ overflowX: "auto" }}>
                <table style={{ width: "100%", fontSize: 12.5, borderCollapse: "collapse" }}>
                  <thead>
                    <tr style={{ textAlign: "left", color: "#697386" }}>
                      <th style={{ padding: "4px 6px" }}>Add</th>
                      <th style={{ padding: "4px 6px" }}>Name</th>
                      <th style={{ padding: "4px 6px" }}>What was found</th>
                      <th style={{ padding: "4px 6px" }}>Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((r, i) => {
                      const found = SHOW.filter(([k]) => !blank(r.fields[k])).map(([k, label]) => `${label} ${k === "hudl_url" || k === "highlight_url" ? "link" : r.fields[k]}`);
                      return (
                        <tr key={r.key} style={{ borderTop: "1px solid #eef0f3", verticalAlign: "top" }}>
                          <td style={{ padding: "6px" }}>
                            <input
                              type="checkbox"
                              checked={r.tick}
                              onChange={(e) => setRows((all) => all.map((x, j) => (j === i ? { ...x, tick: e.target.checked } : x)))}
                            />
                          </td>
                          <td style={{ padding: "6px", minWidth: 150 }}>
                            <input
                              value={r.name}
                              onChange={(e) => setRows((all) => all.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))}
                              style={{ width: "100%", border: "1px solid #dde1e7", borderRadius: 6, padding: "4px 6px", fontSize: 12.5 }}
                            />
                          </td>
                          <td style={{ padding: "6px" }}>{found.length ? found.join(" · ") : <span style={{ color: "#697386" }}>nothing beyond the name</span>}</td>
                          <td style={{ padding: "6px", minWidth: 150 }}>
                            {r.dup ? (
                              <span>
                                Already here:{" "}
                                <Link href={`/prospects/${r.dup.id}`}>{r.dup.athlete_name}</Link>
                                <div style={{ color: "#697386" }}>Tick to fill in only the blanks on that record.</div>
                              </span>
                            ) : (
                              <span style={{ color: "#1e7a3d", fontWeight: 600 }}>New player</span>
                            )}
                            {r.warnings.map((w) => (
                              <div key={w} style={{ color: "#b45309" }}>
                                {w}
                              </div>
                            ))}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <div className="form-field" style={{ marginTop: 10 }}>
                <label>Where this came from</label>
                <input value={source} onChange={(e) => setSource(e.target.value)} />
              </div>
              <label style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 13, margin: "4px 0 10px" }}>
                <input type="checkbox" checked={guardianOk} onChange={(e) => setGuardianOk(e.target.checked)} />
                The coach confirmed we may contact these players directly (applies to the new players only)
              </label>
              <button type="button" className="btn btn-sm btn-primary" onClick={save} disabled={saving || !ticked}>
                {saving ? "Saving…" : `Add ${ticked} selected`}
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
