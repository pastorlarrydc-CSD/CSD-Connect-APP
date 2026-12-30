"use client";
import { useRef, useState, useMemo } from "react";
import Link from "next/link";
import { getSupabaseBrowserClient } from "@/lib/supabase/client";
import { useAuth } from "@/lib/auth-context";

// Find X Links for a Spreadsheet: upload a player spreadsheet, find each missing X profile from SEARCH RESULTS ONLY (nothing
// here opens x.com), tick the right one for each player, and download the same spreadsheet with the X column filled in.
//
// These are high-school students. A link is rated "High" only when the player's name AND school AND class year or position
// agree in the search result; a name alone is never High. Only High matches are pre-ticked, and nothing goes into the
// downloaded file unless it is ticked. This page never writes to the database.
const SEARCH_CONCURRENCY = 3;

const CHIP = {
  high: { background: "#e6f4ea", color: "#1e7145", border: "1px solid #b7dfc4" },
  medium: { background: "#fff4d6", color: "#8a6100", border: "1px solid #f0d58a" },
  low: { background: "#f1f2f4", color: "#697386", border: "1px solid #d9dce1" },
};
const CHIP_LABEL = { high: "High", medium: "Medium", low: "Low" };

const GUESS = {
  name: /^(full\s*name|athlete\s*name|player(\s*name)?|name|athlete|prospect)$/i,
  school: /^(school(\s*name)?|high\s*school|team)$/i,
  city: /^city$/i,
  state: /^(state|st)$/i,
  year: /^(class(\s*year)?|grad(uation)?\s*year|year|class\s*of)$/i,
  position: /^(position|pos|positions)$/i,
  x: /^(x|x\s*profile|x\s*url|xurl|x\s*link|x\s*handle|twitter(\s*(handle|url|link|profile))?)$/i,
};

function guess(columns, re) {
  const i = columns.findIndex((c) => re.test(String(c).trim()));
  return i;
}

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

const hasTwoNames = (n) => String(n || "").trim().split(/\s+/).filter(Boolean).length >= 2;

export default function SheetXLinksPage() {
  const supabase = getSupabaseBrowserClient();
  const { profile } = useAuth();
  const canUse = profile?.role === "verifier" || profile?.role === "sysadmin";

  const fileRef = useRef(null);
  const [file, setFile] = useState(null);
  const [sheet, setSheet] = useState(null); // { kind, fileName, headerRow, columns, rows }
  const [reading, setReading] = useState(false);
  const [error, setError] = useState("");
  const [map, setMap] = useState({ name: -1, school: -1, city: -1, state: -1, year: -1, position: -1, x: -1 });
  const [defaultYear, setDefaultYear] = useState("");

  const [results, setResults] = useState({}); // key -> { status, candidates, error }
  const [picks, setPicks] = useState({}); // key -> chosen url ("" = none)
  const [searching, setSearching] = useState(false);
  const [done, setDone] = useState(0);
  const [creditsUsed, setCreditsUsed] = useState(0);
  const [stopMsg, setStopMsg] = useState("");
  const stopRef = useRef(false);
  const [downloading, setDownloading] = useState(false);

  async function authHeaders() {
    const {
      data: { session },
    } = await supabase.auth.getSession();
    return { Authorization: `Bearer ${session?.access_token}` };
  }

  async function onFile(e) {
    const f = e.target.files?.[0];
    e.target.value = "";
    if (!f) return;
    setError("");
    setSheet(null);
    setResults({});
    setPicks({});
    setDone(0);
    setCreditsUsed(0);
    setStopMsg("");
    setFile(f);
    setReading(true);
    try {
      const fd = new FormData();
      fd.append("mode", "read");
      fd.append("file", f);
      const res = await fetch("/api/admin/sheet-x-links/file", { method: "POST", headers: await authHeaders(), body: fd });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Could not read that file.");
      setSheet(json);
      setMap({
        name: guess(json.columns, GUESS.name),
        school: guess(json.columns, GUESS.school),
        city: guess(json.columns, GUESS.city),
        state: guess(json.columns, GUESS.state),
        year: guess(json.columns, GUESS.year),
        position: guess(json.columns, GUESS.position),
        x: guess(json.columns, GUESS.x),
      });
    } catch (err) {
      setError(err.message || "Could not read that file.");
      setFile(null);
    }
    setReading(false);
  }

  // Players whose X cell is empty, one entry per different player (the same name + school + state is searched once and fills
  // every row for that player).
  const plan = useMemo(() => {
    if (!sheet || map.name < 0) return null;
    const cell = (r, i) => (i >= 0 ? String(r.cells[i] ?? "").trim() : "");
    const byKey = new Map();
    let haveX = 0;
    let skippedShortName = 0;
    for (const r of sheet.rows) {
      const name = cell(r, map.name);
      if (!name) continue;
      if (map.x >= 0 && cell(r, map.x)) {
        haveX++;
        continue;
      }
      if (!hasTwoNames(name)) {
        skippedShortName++;
        continue;
      }
      const school = cell(r, map.school);
      const state = cell(r, map.state);
      const key = `${name.toLowerCase()}|${school.toLowerCase()}|${state.toLowerCase()}`;
      let p = byKey.get(key);
      if (!p) {
        p = {
          key,
          name,
          school,
          city: cell(r, map.city),
          state,
          position: cell(r, map.position),
          year: cell(r, map.year).match(/20\d{2}/)?.[0] || defaultYear.trim(),
          rowNumbers: [],
        };
        byKey.set(key, p);
      }
      p.rowNumbers.push(r.rowNumber);
    }
    const players = [...byKey.values()];
    return { players, haveX, skippedShortName, rowsToFill: players.reduce((n, p) => n + p.rowNumbers.length, 0) };
  }, [sheet, map, defaultYear]);

  async function searchAll() {
    if (!plan || !plan.players.length) return;
    setError("");
    setStopMsg("");
    stopRef.current = false;
    setSearching(true);
    setDone(0);
    setCreditsUsed(0);
    setResults({});
    setPicks({});
    const headers = { ...(await authHeaders()), "Content-Type": "application/json" };
    let fatal = false;
    await runWithConcurrency(plan.players, SEARCH_CONCURRENCY, async (p) => {
      if (stopRef.current || fatal) return;
      setResults((cur) => ({ ...cur, [p.key]: { status: "searching" } }));
      try {
        const res = await fetch("/api/admin/sheet-x-links/search", {
          method: "POST",
          headers,
          body: JSON.stringify({ name: p.name, school: p.school, city: p.city, state: p.state, year: p.year, position: p.position }),
        });
        const json = await res.json().catch(() => ({}));
        if (!res.ok) {
          if (json.fatal) {
            fatal = true;
            setStopMsg(json.error || "The search service stopped.");
          }
          setResults((cur) => ({ ...cur, [p.key]: { status: "error", error: json.error || "Search failed." } }));
          return;
        }
        const cands = json.candidates || [];
        setResults((cur) => ({ ...cur, [p.key]: { status: "done", candidates: cands } }));
        setCreditsUsed((n) => n + (json.searches || 0));
        const highs = cands.filter((c) => c.confidence === "high");
        if (highs.length === 1) setPicks((cur) => ({ ...cur, [p.key]: highs[0].url }));
        setDone((n) => n + 1);
      } catch (err) {
        setResults((cur) => ({ ...cur, [p.key]: { status: "error", error: "Search failed. Try Search Again for the unfinished players." } }));
      }
    });
    if (stopRef.current) setStopMsg((m) => m || "Stopped. Click Search to run again; players already searched are searched again.");
    setSearching(false);
  }

  const ticked = useMemo(() => {
    if (!plan) return 0;
    return plan.players.filter((p) => picks[p.key]).length;
  }, [plan, picks]);

  async function download() {
    if (!plan || !file) return;
    setError("");
    setDownloading(true);
    try {
      const items = [];
      for (const p of plan.players) {
        const url = picks[p.key];
        if (!url) continue;
        const cand = (results[p.key]?.candidates || []).find((c) => c.url === url);
        const note = cand ? `${cand.handle}: ${(cand.reasons || []).join("; ")}` : "";
        for (const rowNumber of p.rowNumbers) items.push({ rowNumber, url, confidence: cand ? CHIP_LABEL[cand.confidence] : "", note });
      }
      if (!items.length) throw new Error("Tick at least one link first.");
      const fd = new FormData();
      fd.append("mode", "export");
      fd.append("file", file);
      fd.append("fills", JSON.stringify({ headerRow: sheet.headerRow, xCol: map.x, items }));
      const res = await fetch("/api/admin/sheet-x-links/file", { method: "POST", headers: await authHeaders(), body: fd });
      if (!res.ok) {
        const json = await res.json().catch(() => ({}));
        throw new Error(json.error || "Could not build the spreadsheet.");
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = file.name.replace(/\.[^.]+$/, "") + `_with_X_links.${sheet.kind === "csv" ? "csv" : "xlsx"}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(err.message || "Could not build the spreadsheet.");
    }
    setDownloading(false);
  }

  function tickAllHigh() {
    const next = { ...picks };
    for (const p of plan?.players || []) {
      const cands = results[p.key]?.candidates || [];
      const highs = cands.filter((c) => c.confidence === "high");
      if (highs.length === 1) next[p.key] = highs[0].url;
    }
    setPicks(next);
  }

  if (!canUse) {
    return (
      <div className="view">
        <div className="notice danger">Finding X links is limited to Verification Staff and System Admins.</div>
      </div>
    );
  }

  const colOpts = sheet ? sheet.columns : [];
  const select = (label, key, optional) => (
    <div className="field">
      <label>{label}</label>
      <select value={map[key]} onChange={(e) => setMap((m) => ({ ...m, [key]: Number(e.target.value) }))} style={{ minWidth: 150 }}>
        <option value={-1}>{optional ? "(none)" : "Choose a column"}</option>
        {colOpts.map((c, i) => (
          <option key={i} value={i}>{c}</option>
        ))}
      </select>
    </div>
  );

  const finished = plan && Object.values(results).some((r) => r.status === "done" || r.status === "error");
  const found = plan ? plan.players.filter((p) => (results[p.key]?.candidates || []).length).length : 0;

  return (
    <div className="view">
      <div className="view-header">
        <div>
          <h1>Find X Links for a Spreadsheet</h1>
          <p>
            Upload a player spreadsheet, find the missing X profiles from search results, tick the right ones, and download the same spreadsheet with the X column filled in.{" "}
            <Link href="/admin">Back to Admin</Link>
          </p>
        </div>
      </div>

      <div className="notice info" style={{ marginBottom: 14 }}>
        Nothing here opens x.com, and nothing is saved to the database. These are high-school students, so a link is rated High only when the search result shows the player&apos;s name, the school, and the class year or position. Only High matches are pre-ticked. Every ticked link goes into the downloaded file, so check them.
      </div>
      {error && <div className="notice danger" style={{ marginBottom: 12 }}>{error}</div>}

      <div className="card" style={{ marginBottom: 14, padding: 14 }}>
        <strong>1. Choose the spreadsheet</strong>
        <div style={{ marginTop: 8 }}>
          <button className="btn btn-sm btn-primary" onClick={() => fileRef.current?.click()} disabled={reading || searching}>
            {reading ? "Reading…" : file ? "Choose a different file" : "Choose a spreadsheet (.xlsx or .csv)"}
          </button>
          <input ref={fileRef} type="file" accept=".xlsx,.csv,.tsv,.txt" onChange={onFile} style={{ display: "none" }} />
          {file && <span style={{ marginLeft: 10, fontSize: 13, color: "#697386" }}>{file.name}</span>}
        </div>
      </div>

      {sheet && (
        <div className="card" style={{ marginBottom: 14, padding: 14 }}>
          <strong>2. Check the columns</strong>
          <p style={{ margin: "4px 0 8px", fontSize: 12.5, color: "#697386" }}>
            I guessed these from the headings. Fix any that are wrong. The X column is where links get filled in; if the sheet has none, a new "X profile" column is added.
          </p>
          <div className="filters">
            {select("Player name", "name")}
            {select("School", "school", true)}
            {select("City", "city", true)}
            {select("State", "state", true)}
            {select("Class year", "year", true)}
            {select("Position", "position", true)}
            {select("X column", "x", true)}
            <div className="field">
              <label>Class year if the sheet has no class column</label>
              <input value={defaultYear} onChange={(e) => setDefaultYear(e.target.value)} placeholder="2028" style={{ width: 90 }} />
            </div>
          </div>
          {plan ? (
            <p style={{ margin: "10px 0 0", fontSize: 13 }}>
              {sheet.rows.length} rows read. {plan.haveX} already have an X link and are left alone. <strong>{plan.players.length} different players</strong> need a search ({plan.rowsToFill} rows
              {plan.rowsToFill !== plan.players.length ? ", duplicates share one search" : ""}
              {plan.skippedShortName ? `; ${plan.skippedShortName} skipped because the name has only one word` : ""}). This uses about {plan.players.length} to {plan.players.length * 2} Serper credits.
            </p>
          ) : (
            <p style={{ margin: "10px 0 0", fontSize: 13, color: "#8a6100" }}>Choose the player name column to continue.</p>
          )}
          {plan && plan.players.length > 0 && (
            <div style={{ marginTop: 10 }}>
              <button className="btn btn-sm btn-primary" onClick={searchAll} disabled={searching}>
                {searching ? `Searching… ${done} of ${plan.players.length}` : finished ? "Search again" : `3. Search for ${plan.players.length} players`}
              </button>
              {searching && (
                <button className="btn btn-sm" style={{ marginLeft: 8 }} onClick={() => (stopRef.current = true)}>
                  Stop
                </button>
              )}
            </div>
          )}
          {stopMsg && <div className="notice danger" style={{ marginTop: 10 }}>{stopMsg}</div>}
        </div>
      )}

      {plan && finished && (
        <div className="card" style={{ marginBottom: 14, padding: 14 }}>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center", marginBottom: 10 }}>
            <strong>4. Tick the right profile for each player</strong>
            <span style={{ fontSize: 13, color: "#697386" }}>
              {found} of {plan.players.length} have at least one candidate · {ticked} ticked · {creditsUsed} searches used
            </span>
            <button className="btn btn-sm" onClick={tickAllHigh} disabled={searching}>Tick every single High match</button>
            <button className="btn btn-sm btn-primary" onClick={download} disabled={searching || downloading || !ticked}>
              {downloading ? "Building…" : `Download the spreadsheet with ${ticked} X links`}
            </button>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Player</th>
                  <th>School</th>
                  <th>Candidates (pick one)</th>
                </tr>
              </thead>
              <tbody>
                {plan.players.map((p) => {
                  const r = results[p.key];
                  const cands = r?.candidates || [];
                  return (
                    <tr key={p.key} style={{ cursor: "default", verticalAlign: "top" }}>
                      <td>
                        <strong>{p.name}</strong>
                        <div style={{ fontSize: 11.5, color: "#697386" }}>{[p.position, p.year].filter(Boolean).join(" · ")}{p.rowNumbers.length > 1 ? ` · ${p.rowNumbers.length} rows` : ""}</div>
                      </td>
                      <td>
                        {p.school || "—"}
                        <div style={{ fontSize: 11.5, color: "#697386" }}>{[p.city, p.state].filter(Boolean).join(", ")}</div>
                      </td>
                      <td>
                        {!r || r.status === "searching" ? (
                          <span style={{ color: "#697386" }}>{r ? "Searching…" : "Not searched yet"}</span>
                        ) : r.status === "error" ? (
                          <span style={{ color: "#b42318" }}>{r.error}</span>
                        ) : !cands.length ? (
                          <span style={{ color: "#697386" }}>No profile found in the search results.</span>
                        ) : (
                          <div>
                            {cands.map((c) => (
                              <label key={c.url} style={{ display: "block", marginBottom: 8, cursor: "pointer" }}>
                                <input
                                  type="radio"
                                  name={p.key}
                                  checked={picks[p.key] === c.url}
                                  onChange={() => setPicks((cur) => ({ ...cur, [p.key]: c.url }))}
                                />{" "}
                                <a href={c.url} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()}>{c.handle}</a>{" "}
                                <span style={{ ...CHIP[c.confidence], borderRadius: 10, padding: "1px 8px", fontSize: 11.5 }}>{CHIP_LABEL[c.confidence]}</span>
                                <div style={{ fontSize: 12, color: "#697386", marginLeft: 22 }}>{c.snippet}</div>
                                <div style={{ fontSize: 11.5, color: "#9aa2b1", marginLeft: 22 }}>{(c.reasons || []).join(" · ")}</div>
                              </label>
                            ))}
                            <label style={{ fontSize: 12.5, cursor: "pointer" }}>
                              <input type="radio" name={p.key} checked={!picks[p.key]} onChange={() => setPicks((cur) => ({ ...cur, [p.key]: "" }))} /> None of these
                            </label>
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
