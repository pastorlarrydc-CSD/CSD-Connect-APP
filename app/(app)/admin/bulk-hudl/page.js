"use client";
import { useState, useEffect, useCallback, useRef } from "react";
import Link from "next/link";
import Papa from "papaparse";
import { getSupabaseBrowserClient } from "@/lib/supabase/client";
import { useAuth } from "@/lib/auth-context";

// Bulk Hudl Discovery: finds each school's Hudl fan page (the public page Hudl builds for a team) and lets a person approve it.
//
// How it works, in plain terms: the page loads a batch of schools that have no Hudl link yet, asks the search engine for each
// school's Hudl fan page, and checks every link it gets back -- state, city, school name and team level are all spelled out in
// the link itself, so the checks are done by code (lib/hudlLookup.js), not guessed. Nothing here ever opens hudl.com. Each school
// shows its best matches with a "High" or "Medium" tag and the reasons. Nothing is saved until a person picks a link and clicks
// Apply, and Apply only fills a Hudl box that is still empty.
//
// A Hudl link is a bonus: saving one never marks a school verified and never touches a review flag.
const BATCH_SIZES = [10, 25, 50, 100, 250, 500, 1000];
const DEFAULT_BATCH_SIZE = 25;
const SEARCH_CONCURRENCY = 5;
// A big batch can hold hundreds of school cards; show them a page at a time so the browser stays quick.
const PAGE_OF_CARDS = 150;
const SOURCE_LABEL = "Hudl bulk discovery (reviewed)";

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

const CHIP = {
  high: { background: "#e6f4ea", color: "#1e7145", border: "1px solid #b7dfc4" },
  medium: { background: "#fff4d6", color: "#8a6100", border: "1px solid #f0d58a" },
};

export default function BulkHudlPage() {
  const supabase = getSupabaseBrowserClient();
  const { user, profile } = useAuth();
  const canReview = profile?.role === "verifier" || profile?.role === "sysadmin";

  const [stateFilter, setStateFilter] = useState("");
  const [missingCount, setMissingCount] = useState(null);
  const [batchSize, setBatchSize] = useState(DEFAULT_BATCH_SIZE);
  const [cursorId, setCursorId] = useState(0);

  const [loadingBatch, setLoadingBatch] = useState(false);
  const [batchError, setBatchError] = useState("");
  const [batch, setBatch] = useState([]); // [{id,name,city,state}]

  const [results, setResults] = useState({}); // schoolId -> {status:'searching'|'done'|'error', candidates?, error?}
  const [selections, setSelections] = useState({}); // schoolId -> link | "" (none of these)
  const [searching, setSearching] = useState(false);
  const [searchedCount, setSearchedCount] = useState(0);
  const [searchTotal, setSearchTotal] = useState(0);

  const [appliedIds, setAppliedIds] = useState(new Set());
  const [applying, setApplying] = useState(false);
  const [applyStatus, setApplyStatus] = useState("");
  const [applyError, setApplyError] = useState("");
  const [applyResult, setApplyResult] = useState(null); // {saved, skipped}
  const [sessionApplied, setSessionApplied] = useState(0);
  const [hideApplied, setHideApplied] = useState(true);
  const [onlyWithMatches, setOnlyWithMatches] = useState(true);
  const [cardLimit, setCardLimit] = useState(PAGE_OF_CARDS);
  const [searchStopped, setSearchStopped] = useState(""); // set when the search service itself is unavailable (for example out of credits)
  const stopRef = useRef(false);

  const stateValue = stateFilter.trim().toUpperCase();

  const refreshMissingCount = useCallback(async () => {
    try {
      let q = supabase
        .from("schools")
        .select("id", { count: "exact", head: true })
        .or("hudl_team_url.is.null,hudl_team_url.eq.")
        .eq("is_closed", false);
      if (stateValue.length === 2) q = q.eq("state", stateValue);
      const { count, error } = await q;
      if (error) throw error;
      setMissingCount(count ?? null);
    } catch (_) {
      // Non-critical: the page works without the count.
    }
  }, [supabase, stateValue]);

  useEffect(() => {
    refreshMissingCount();
  }, [refreshMissingCount]);

  async function loadBatch(fromTop) {
    setBatchError("");
    setLoadingBatch(true);
    setResults({});
    setSelections({});
    setAppliedIds(new Set());
    setApplyResult(null);
    setApplyError("");
    setCardLimit(PAGE_OF_CARDS);
    setSearchStopped("");
    try {
      const start = fromTop ? 0 : cursorId;
      let q = supabase
        .from("schools")
        .select("id,name,city,state")
        .gt("id", start)
        .or("hudl_team_url.is.null,hudl_team_url.eq.")
        .eq("is_closed", false);
      if (stateValue.length === 2) q = q.eq("state", stateValue);
      const { data, error } = await q.order("id", { ascending: true }).limit(batchSize);
      if (error) throw error;
      const rows = data || [];
      setBatch(rows);
      if (rows.length) {
        setCursorId(rows[rows.length - 1].id);
      } else {
        setBatchError("No more schools without a Hudl link were found further down the list. Click Start Over to begin again from the top.");
      }
    } catch (err) {
      setBatchError(err.message || "Could not load a batch of schools.");
    } finally {
      setLoadingBatch(false);
    }
  }

  async function searchOne(school) {
    setResults((prev) => ({ ...prev, [school.id]: { status: "searching" } }));
    try {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      const res = await fetch("/api/admin/bulk-hudl/search", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${session?.access_token}` },
        body: JSON.stringify({ school_id: school.id }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (json.fatal) {
          stopRef.current = true;
          setSearchStopped(json.error || "The search service is unavailable.");
        }
        throw new Error(json.error || "Search failed.");
      }
      setResults((prev) => ({ ...prev, [school.id]: { status: "done", candidates: json.candidates || [] } }));
    } catch (err) {
      setResults((prev) => ({ ...prev, [school.id]: { status: "error", error: err.message || "Search failed." } }));
    }
  }

  async function runSearch() {
    // Schools that were already searched successfully are skipped, so clicking again only retries the ones that failed or were not reached.
    const toSearch = batch.filter((s) => !appliedIds.has(s.id) && results[s.id]?.status !== "done");
    if (!toSearch.length) return;
    stopRef.current = false;
    setSearchStopped("");
    setSearching(true);
    setSearchedCount(0);
    setSearchTotal(toSearch.length);
    await runWithConcurrency(toSearch, SEARCH_CONCURRENCY, async (s) => {
      // Once the search service says it is out of credits (or the key is rejected) there is no point asking for the rest.
      if (stopRef.current) return;
      await searchOne(s);
      setSearchedCount((n) => n + 1);
    });
    setSearching(false);
  }

  function selectCandidate(schoolId, link) {
    setSelections((prev) => ({ ...prev, [schoolId]: link }));
  }

  // One click to take the top match for every school where it is rated High.
  function pickAllHigh() {
    const next = { ...selections };
    batch.forEach((s) => {
      if (appliedIds.has(s.id)) return;
      const top = results[s.id]?.candidates?.[0];
      if (top && top.confidence === "high") next[s.id] = top.url;
    });
    setSelections(next);
  }

  const selectedToApply = batch.filter((s) => selections[s.id] && !appliedIds.has(s.id));
  const highCount = batch.filter((s) => !appliedIds.has(s.id) && results[s.id]?.candidates?.[0]?.confidence === "high").length;
  const mediumOnlyCount = batch.filter((s) => !appliedIds.has(s.id) && results[s.id]?.candidates?.length && results[s.id].candidates[0].confidence !== "high").length;
  const nothingCount = batch.filter((s) => results[s.id]?.status === "done" && !results[s.id].candidates.length).length;

  async function applySelections() {
    if (!selectedToApply.length) return;
    setApplying(true);
    setApplyError("");
    setApplyResult(null);
    const changes = [];
    const doneIds = [];
    let skipped = 0;
    // The change log is written in small groups as we go, so a dropped connection part-way through a big batch never leaves saved links without log rows.
    async function flushLog() {
      if (!changes.length) return;
      const group = changes.splice(0, changes.length);
      const { error: logError } = await supabase.from("school_change_log").insert(group);
      if (logError) throw logError;
    }
    try {
      for (let i = 0; i < selectedToApply.length; i++) {
        const s = selectedToApply[i];
        setApplyStatus(`Applying ${i + 1} of ${selectedToApply.length}…`);
        const link = selections[s.id];
        // Only fills a Hudl box that is still empty, so a link someone saved in the meantime is never overwritten.
        const { data, error } = await supabase
          .from("schools")
          .update({ hudl_team_url: link })
          .eq("id", s.id)
          .or("hudl_team_url.is.null,hudl_team_url.eq.")
          .select("id");
        if (error) throw error;
        if (!data || data.length === 0) {
          skipped++;
          continue;
        }
        doneIds.push(s.id);
        changes.push({ school_id: s.id, field_name: "hudl_team_url", old_value: null, new_value: link, source: SOURCE_LABEL, changed_by: user.id });
        if (changes.length >= 50) await flushLog();
      }
      await flushLog();
      setApplyResult({ saved: doneIds.length, skipped });
    } catch (err) {
      try {
        await flushLog();
      } catch (_) {
        // The original error below is the one to show.
      }
      setApplyError(`${err.message || "Could not apply these updates."}${doneIds.length ? ` ${doneIds.length} link${doneIds.length === 1 ? " was" : "s were"} saved before it stopped; click Apply again to finish the rest.` : ""}`);
    } finally {
      if (doneIds.length) {
        setAppliedIds((prev) => new Set([...prev, ...doneIds]));
        setSessionApplied((n) => n + doneIds.length);
        setMissingCount((prev) => (prev != null ? Math.max(0, prev - doneIds.length) : prev));
      }
      setApplying(false);
      setApplyStatus("");
    }
  }

  function exportBatchCsv() {
    if (!batch.length) return;
    const csv = Papa.unparse({
      fields: ["school_id", "school_name", "city", "state", "best_match", "best_confidence", "selected_link", "applied", "search_status"],
      data: batch.map((s) => {
        const r = results[s.id];
        const top = r?.candidates?.[0];
        const status = !r ? "Not searched" : r.status === "searching" ? "Searching" : r.status === "error" ? "Error" : r.candidates.length ? "Found" : "Nothing found";
        return [s.id, s.name, s.city, s.state, top?.url || "", top?.confidence || "", selections[s.id] || "", appliedIds.has(s.id) ? "Yes" : "No", status];
      }),
    });
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `csd-bulk-hudl-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }

  if (!canReview) {
    return (
      <div className="view">
        <div className="notice danger">Bulk Hudl discovery is limited to Verification Staff and System Admins.</div>
      </div>
    );
  }

  const hasSearchedAny = Object.keys(results).length > 0;
  const allApplied = batch.length > 0 && batch.every((s) => appliedIds.has(s.id));
  const afterSaved = hideApplied ? batch.filter((s) => !appliedIds.has(s.id)) : batch;
  // Once searched, schools where nothing was found are tucked away by default; they need no action.
  const matchFiltered = onlyWithMatches ? afterSaved.filter((s) => !(results[s.id]?.status === "done" && !results[s.id].candidates.length)) : afterSaved;
  const hiddenNoMatchCount = afterSaved.length - matchFiltered.length;
  const visibleBatch = matchFiltered.slice(0, cardLimit);
  const appliedInBatchCount = batch.filter((s) => appliedIds.has(s.id)).length;

  return (
    <div className="view">
      <Link href="/admin" className="btn btn-sm" style={{ marginBottom: 12, display: "inline-flex" }}>
        ← Back to Admin
      </Link>
      <div className="view-header">
        <div>
          <h1>Bulk Hudl Discovery</h1>
          <p>
            Find each school's Hudl fan page across many schools at once, then approve the right link for each one before anything is saved. A Hudl link is a bonus: saving one never marks a school
            verified.
          </p>
        </div>
      </div>

      {sessionApplied > 0 && (
        <div className="notice info" style={{ marginBottom: 14 }}>
          Saved Hudl links for {sessionApplied} school{sessionApplied === 1 ? "" : "s"} so far this session.
        </div>
      )}

      <div className="card" style={{ marginBottom: 14 }}>
        <h3>1. Load a batch of schools with no Hudl link</h3>
        <p style={{ fontSize: 12.5, color: "#697386", marginTop: -4 }}>
          Searches use Serper.dev (one lookup per school, or two when the first finds nothing) and read search results only; nothing opens hudl.com. A small batch first is a good way to see how well it
          finds your schools.
        </p>
        <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
          <label style={{ fontSize: 13 }}>
            State (optional):{" "}
            <input
              value={stateFilter}
              onChange={(e) => setStateFilter(e.target.value.replace(/[^a-zA-Z]/g, "").slice(0, 2))}
              placeholder="e.g. GA"
              style={{ width: 60 }}
              disabled={loadingBatch || searching}
            />
          </label>
          <label style={{ fontSize: 13 }}>
            Batch size:{" "}
            <select value={batchSize} onChange={(e) => setBatchSize(Number(e.target.value))} disabled={loadingBatch || searching}>
              {BATCH_SIZES.map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </label>
          <button className="btn btn-primary btn-sm" onClick={() => loadBatch(false)} disabled={loadingBatch || searching}>
            {loadingBatch ? "Loading…" : batch.length ? "Load Next Batch" : "Load Batch"}
          </button>
          {batch.length > 0 && (
            <button className="btn btn-sm" onClick={() => loadBatch(true)} disabled={loadingBatch || searching}>
              Start Over
            </button>
          )}
          {missingCount != null && (
            <span style={{ fontSize: 12.5, color: "#697386" }}>
              {missingCount} open school{missingCount === 1 ? "" : "s"}
              {stateValue.length === 2 ? ` in ${stateValue}` : ""} still without a Hudl link
            </span>
          )}
        </div>
        {batchError && (
          <div className="notice danger" style={{ marginTop: 10 }}>
            {batchError}
          </div>
        )}
      </div>

      {batch.length > 0 && (
        <div className="card" style={{ marginBottom: 14 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8, marginBottom: 8 }}>
            <h3 style={{ margin: 0 }}>
              2. Search &amp; review — {batch.length} school{batch.length === 1 ? "" : "s"} in this batch
            </h3>
            <div style={{ display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap" }}>
              <label style={{ fontSize: 12.5, display: "flex", gap: 6, alignItems: "center" }}>
                <input type="checkbox" checked={hideApplied} onChange={(e) => setHideApplied(e.target.checked)} />
                Hide saved
              </label>
              <label style={{ fontSize: 12.5, display: "flex", gap: 6, alignItems: "center" }}>
                <input type="checkbox" checked={onlyWithMatches} onChange={(e) => setOnlyWithMatches(e.target.checked)} />
                Hide "nothing found"
              </label>
              <button className="btn btn-sm" onClick={exportBatchCsv}>
                Export to CSV
              </button>
              <button className="btn btn-sm" onClick={runSearch} disabled={searching || loadingBatch || allApplied}>
                {searching ? `Searching ${searchedCount} of ${searchTotal}…` : hasSearchedAny ? "Retry Unfinished" : `Search This Batch (${batch.length} schools)`}
              </button>
            </div>
          </div>

          {searchStopped && (
            <div className="notice danger" style={{ marginBottom: 10 }}>
              Searching stopped: {searchStopped} Schools not reached were left unsearched, and nothing was marked as "nothing found".
            </div>
          )}

          {hasSearchedAny && !searching && (
            <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap", marginBottom: 10, fontSize: 12.5 }}>
              <span style={{ ...CHIP.high, borderRadius: 10, padding: "2px 8px", fontWeight: 600 }}>{highCount} high</span>
              <span style={{ ...CHIP.medium, borderRadius: 10, padding: "2px 8px", fontWeight: 600 }}>{mediumOnlyCount} medium only</span>
              <span style={{ color: "#697386" }}>{nothingCount} nothing found</span>
              <button className="btn btn-sm" onClick={pickAllHigh} disabled={highCount === 0}>
                Pick all {highCount} high-confidence
              </button>
            </div>
          )}

          {hideApplied && appliedInBatchCount > 0 && (
            <div style={{ fontSize: 11.5, color: "#9aa1ab", marginBottom: 8 }}>
              {appliedInBatchCount} saved school{appliedInBatchCount === 1 ? "" : "s"} hidden.
            </div>
          )}

          {hiddenNoMatchCount > 0 && (
            <div style={{ fontSize: 11.5, color: "#9aa1ab", marginBottom: 8 }}>
              {hiddenNoMatchCount} school{hiddenNoMatchCount === 1 ? "" : "s"} with nothing found hidden.
            </div>
          )}
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            {visibleBatch.length === 0 && <div className="empty-state">Every school in this batch has been saved. Load the next batch above, or uncheck "Hide saved" to see them.</div>}
            {visibleBatch.map((s) => {
              const r = results[s.id];
              const applied = appliedIds.has(s.id);
              const sel = selections[s.id];
              return (
                <div key={s.id} style={{ border: "1px solid #e3e6ea", borderRadius: 8, padding: 12 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: 6 }}>
                    <div>
                      <strong>{s.name}</strong>
                      <div style={{ fontSize: 12, color: "#697386" }}>
                        {s.city}, {s.state}
                      </div>
                    </div>
                    {applied && <span style={{ fontSize: 12, color: "#1e7145", fontWeight: 700 }}>✓ Saved</span>}
                  </div>

                  {!r && <div style={{ fontSize: 12, color: "#9aa1ab", marginTop: 8 }}>Not searched yet.</div>}
                  {r?.status === "searching" && <div style={{ fontSize: 12, color: "#697386", marginTop: 8 }}>Searching…</div>}
                  {r?.status === "error" && (
                    <div className="notice danger" style={{ marginTop: 8, fontSize: 12 }}>
                      {r.error}{" "}
                      <button type="button" className="btn btn-sm" style={{ marginLeft: 8 }} onClick={() => searchOne(s)}>
                        Retry
                      </button>
                    </div>
                  )}
                  {r?.status === "done" && !r.candidates.length && <div style={{ fontSize: 12, color: "#697386", marginTop: 8 }}>No Hudl page found for this school. That is fine: a school with no Hudl page is just as complete.</div>}
                  {r?.status === "done" && r.candidates.length > 0 && (
                    <div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 8 }}>
                      {applied ? (
                        <div style={{ fontSize: 12, color: "#697386", wordBreak: "break-all" }}>{sel}</div>
                      ) : (
                        <>
                          {r.candidates.map((c) => (
                            <label key={c.url} style={{ display: "flex", gap: 8, fontSize: 12, alignItems: "flex-start" }}>
                              <input type="radio" name={`hudl-${s.id}`} checked={sel === c.url} onChange={() => selectCandidate(s.id, c.url)} style={{ marginTop: 3 }} />
                              <span>
                                <span style={{ ...CHIP[c.confidence], borderRadius: 10, padding: "1px 7px", fontWeight: 700, marginRight: 6 }}>{c.confidence === "high" ? "High" : "Medium"}</span>
                                <span style={{ color: "#697386" }}>{c.kind}</span>
                                <div>
                                  <a href={c.url} target="_blank" rel="noopener noreferrer" style={{ color: "#2f5fa8", wordBreak: "break-all" }}>
                                    {c.url}
                                  </a>
                                </div>
                                <div style={{ color: "#697386" }}>{c.reasons.join("; ")}</div>
                              </span>
                            </label>
                          ))}
                          <label style={{ display: "flex", gap: 8, fontSize: 12, alignItems: "center" }}>
                            <input type="radio" name={`hudl-${s.id}`} checked={sel === ""} onChange={() => selectCandidate(s.id, "")} />
                            None of these are correct
                          </label>
                        </>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {matchFiltered.length > visibleBatch.length && (
            <div style={{ marginTop: 12 }}>
              <button className="btn btn-sm" onClick={() => setCardLimit((n) => n + PAGE_OF_CARDS)}>
                Show {Math.min(PAGE_OF_CARDS, matchFiltered.length - visibleBatch.length)} more of {matchFiltered.length - visibleBatch.length} not shown
              </button>
              <span style={{ fontSize: 11.5, color: "#9aa1ab", marginLeft: 8 }}>Picking all high-confidence matches and Apply cover the whole batch, shown or not.</span>
            </div>
          )}

          {applyError && (
            <div className="notice danger" style={{ marginTop: 12 }}>
              {applyError}
            </div>
          )}
          {applyResult && (
            <div className="notice info" style={{ marginTop: 12 }}>
              Saved Hudl links for {applyResult.saved} school{applyResult.saved === 1 ? "" : "s"}.
              {applyResult.skipped > 0 ? ` ${applyResult.skipped} already had a Hudl link saved by someone else, so they were left alone.` : ""}
            </div>
          )}
          <button className="btn btn-gold" style={{ marginTop: 12 }} onClick={applySelections} disabled={applying || selectedToApply.length === 0}>
            {applying ? applyStatus || "Applying…" : `Apply Selections for ${selectedToApply.length} School${selectedToApply.length === 1 ? "" : "s"}`}
          </button>
        </div>
      )}
    </div>
  );
}
