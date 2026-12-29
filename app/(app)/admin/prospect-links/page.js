"use client";
import { useState, useEffect, useCallback, useRef } from "react";
import Link from "next/link";
import { getSupabaseBrowserClient } from "@/lib/supabase/client";
import { useAuth } from "@/lib/auth-context";

// Find Prospect Links: finds each prospect's public X profile and Hudl profile and lets a person approve the right one.
//
// How it works, in plain terms: the page loads prospects that are missing a link, asks the search engine for each player's X
// profile and/or Hudl profile, and rates every link it gets back from what the search result itself says (the player's name,
// school, class year and position). Nothing here ever opens x.com or hudl.com, and nothing is read from a profile page. These
// are high-school students, so a link is rated "High" only when the name AND the school AND the class year or position agree;
// a name match alone is never High. Nothing is saved until a person ticks a link and clicks Apply, and Apply only fills a box
// that is still empty.
const BATCH_SIZES = [5, 10, 25, 50, 100];
const DEFAULT_BATCH_SIZE = 10;
const SEARCH_CONCURRENCY = 3;
const MODES = {
  neither: { label: "Missing both X and Hudl (search both)", wantX: true, wantHudl: true },
  x: { label: "Missing an X link (search X only)", wantX: true, wantHudl: false },
  hudl: { label: "Missing a Hudl link (search Hudl only)", wantX: false, wantHudl: true },
};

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
  low: { background: "#f1f2f4", color: "#697386", border: "1px solid #d9dce1" },
};
const CHIP_LABEL = { high: "High", medium: "Medium", low: "Low" };

function isBlank(v) {
  return v == null || String(v).trim() === "";
}

export default function FindProspectLinksPage() {
  const supabase = getSupabaseBrowserClient();
  const { profile } = useAuth();
  const canReview = profile?.role === "verifier" || profile?.role === "sysadmin";

  const [mode, setMode] = useState("neither");
  const [batchSize, setBatchSize] = useState(DEFAULT_BATCH_SIZE);
  const [cursorId, setCursorId] = useState("");
  const [missingCount, setMissingCount] = useState(null);

  const [loadingBatch, setLoadingBatch] = useState(false);
  const [batchError, setBatchError] = useState("");
  const [batch, setBatch] = useState([]); // prospects with .schoolLabel

  const [results, setResults] = useState({}); // prospectId -> {status, x?, hudl?, error?}
  const [selections, setSelections] = useState({}); // prospectId -> {x: url|undefined, hudl: url|undefined}
  const [searching, setSearching] = useState(false);
  const [searchedCount, setSearchedCount] = useState(0);
  const [searchTotal, setSearchTotal] = useState(0);
  const [searchStopped, setSearchStopped] = useState("");
  const stopRef = useRef(false);

  const [appliedIds, setAppliedIds] = useState(new Set());
  const [applying, setApplying] = useState(false);
  const [applyStatus, setApplyStatus] = useState("");
  const [applyError, setApplyError] = useState("");
  const [applyResult, setApplyResult] = useState(null);
  const [sessionApplied, setSessionApplied] = useState(0);
  const [hideApplied, setHideApplied] = useState(true);

  const cfg = MODES[mode];

  function missingFilter(q) {
    if (mode === "neither") {
      return q
        .or("x_url.is.null,x_url.eq.")
        .or("x_profile.is.null,x_profile.eq.")
        .or("hudl_url.is.null,hudl_url.eq.");
    }
    if (mode === "x") return q.or("x_url.is.null,x_url.eq.").or("x_profile.is.null,x_profile.eq.");
    return q.or("hudl_url.is.null,hudl_url.eq.");
  }

  const refreshMissingCount = useCallback(async () => {
    try {
      const { count, error } = await missingFilter(supabase.from("prospects").select("id", { count: "exact", head: true }));
      if (error) throw error;
      setMissingCount(count ?? null);
    } catch (_) {
      // Non-critical.
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [supabase, mode]);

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
    setSearchStopped("");
    try {
      let q = missingFilter(supabase.from("prospects").select("id,athlete_name,grad_year,position,school_id,state,x_url,x_profile,hudl_url"));
      if (!fromTop && cursorId) q = q.gt("id", cursorId);
      const { data, error } = await q.order("id", { ascending: true }).limit(batchSize);
      if (error) throw error;
      const rows = data || [];
      const schoolIds = [...new Set(rows.map((r) => r.school_id).filter(Boolean))];
      const labels = {};
      if (schoolIds.length) {
        const { data: schools } = await supabase.from("schools").select("id,name,city,state").in("id", schoolIds);
        (schools || []).forEach((s) => {
          labels[s.id] = `${s.name} (${s.city}, ${s.state})`;
        });
      }
      setBatch(rows.map((r) => ({ ...r, schoolLabel: labels[r.school_id] || "No school linked" })));
      if (rows.length) setCursorId(rows[rows.length - 1].id);
      else setBatchError("No more prospects missing this link were found further down the list. Click Start Over to begin again from the top.");
    } catch (err) {
      setBatchError(err.message || "Could not load a batch of prospects.");
    } finally {
      setLoadingBatch(false);
    }
  }

  async function searchOne(p) {
    setResults((prev) => ({ ...prev, [p.id]: { status: "searching" } }));
    try {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      const res = await fetch("/api/admin/prospect-links/search", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${session?.access_token}` },
        body: JSON.stringify({ prospect_id: p.id, want_x: cfg.wantX && isBlank(p.x_url) && isBlank(p.x_profile), want_hudl: cfg.wantHudl && isBlank(p.hudl_url) }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (json.fatal) {
          stopRef.current = true;
          setSearchStopped(json.error || "The search service is unavailable.");
        }
        throw new Error(json.error || "Search failed.");
      }
      setResults((prev) => ({ ...prev, [p.id]: { status: "done", x: json.x || [], hudl: json.hudl || [] } }));
    } catch (err) {
      setResults((prev) => ({ ...prev, [p.id]: { status: "error", error: err.message || "Search failed." } }));
    }
  }

  async function runSearch() {
    const toSearch = batch.filter((p) => !appliedIds.has(p.id) && results[p.id]?.status !== "done");
    if (!toSearch.length) return;
    stopRef.current = false;
    setSearchStopped("");
    setSearching(true);
    setSearchedCount(0);
    setSearchTotal(toSearch.length);
    await runWithConcurrency(toSearch, SEARCH_CONCURRENCY, async (p) => {
      if (stopRef.current) return;
      await searchOne(p);
      setSearchedCount((n) => n + 1);
    });
    setSearching(false);
  }

  function choose(pid, kind, url) {
    setSelections((prev) => ({ ...prev, [pid]: { ...(prev[pid] || {}), [kind]: url } }));
  }

  function pickAllHigh() {
    const next = { ...selections };
    batch.forEach((p) => {
      if (appliedIds.has(p.id)) return;
      const r = results[p.id];
      if (!r || r.status !== "done") return;
      const sel = { ...(next[p.id] || {}) };
      if (r.x?.[0]?.confidence === "high") sel.x = r.x[0].url;
      if (r.hudl?.[0]?.confidence === "high") sel.hudl = r.hudl[0].url;
      next[p.id] = sel;
    });
    setSelections(next);
  }

  const toApply = batch.filter((p) => !appliedIds.has(p.id) && (selections[p.id]?.x || selections[p.id]?.hudl));
  const highCount = batch.filter((p) => !appliedIds.has(p.id) && (results[p.id]?.x?.[0]?.confidence === "high" || results[p.id]?.hudl?.[0]?.confidence === "high")).length;
  const nothingCount = batch.filter((p) => results[p.id]?.status === "done" && !results[p.id].x.length && !results[p.id].hudl.length).length;

  async function applySelections() {
    if (!toApply.length) return;
    setApplying(true);
    setApplyError("");
    setApplyResult(null);
    const doneIds = [];
    let linksSaved = 0;
    let skipped = 0;
    try {
      for (let i = 0; i < toApply.length; i++) {
        const p = toApply[i];
        setApplyStatus(`Applying ${i + 1} of ${toApply.length}…`);
        const sel = selections[p.id] || {};
        if (sel.x) {
          const handle = (results[p.id]?.x || []).find((c) => c.url === sel.x)?.handle || null;
          // Only fills X boxes that are still empty, so a link someone saved in the meantime is never overwritten.
          const { data, error } = await supabase
            .from("prospects")
            .update({ x_url: sel.x, x_profile: handle })
            .eq("id", p.id)
            .or("x_url.is.null,x_url.eq.")
            .or("x_profile.is.null,x_profile.eq.")
            .select("id");
          if (error) throw error;
          if (data && data.length) {
            linksSaved++;
          } else skipped++;
        }
        if (sel.hudl) {
          const { data, error } = await supabase.from("prospects").update({ hudl_url: sel.hudl }).eq("id", p.id).or("hudl_url.is.null,hudl_url.eq.").select("id");
          if (error) throw error;
          if (data && data.length) {
            linksSaved++;
          } else skipped++;
        }
        doneIds.push(p.id);
      }
      setApplyResult({ saved: linksSaved, players: doneIds.length, skipped });
    } catch (err) {
      setApplyError(`${err.message || "Could not apply these updates."}${doneIds.length ? ` ${doneIds.length} player${doneIds.length === 1 ? " was" : "s were"} finished before it stopped; click Apply again to finish the rest.` : ""}`);
    } finally {
      if (doneIds.length) {
        setAppliedIds((prev) => new Set([...prev, ...doneIds]));
        setSessionApplied((n) => n + doneIds.length);
        refreshMissingCount();
      }
      setApplying(false);
      setApplyStatus("");
    }
  }

  if (!canReview) {
    return (
      <div className="view">
        <div className="notice danger">Finding prospect links is limited to Verification Staff and System Admins.</div>
      </div>
    );
  }

  const hasSearchedAny = Object.keys(results).length > 0;
  const allApplied = batch.length > 0 && batch.every((p) => appliedIds.has(p.id));
  const visible = hideApplied ? batch.filter((p) => !appliedIds.has(p.id)) : batch;

  function renderCandidates(p, kind, list, label) {
    const sel = selections[p.id]?.[kind];
    return (
      <div style={{ marginTop: 8 }}>
        <div style={{ fontSize: 12, fontWeight: 700, color: "#3b4350", marginBottom: 4 }}>{label}</div>
        {list.length === 0 ? (
          <div style={{ fontSize: 12, color: "#697386" }}>Nothing found. That is fine: not every player has one.</div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {list.map((c) => (
              <label key={c.url} style={{ display: "flex", gap: 8, fontSize: 12, alignItems: "flex-start" }}>
                <input type="radio" name={`${kind}-${p.id}`} checked={sel === c.url} onChange={() => choose(p.id, kind, c.url)} style={{ marginTop: 3 }} />
                <span>
                  <span style={{ ...CHIP[c.confidence], borderRadius: 10, padding: "1px 7px", fontWeight: 700, marginRight: 6 }}>{CHIP_LABEL[c.confidence]}</span>
                  {c.handle && <strong style={{ marginRight: 6 }}>{c.handle}</strong>}
                  <a href={c.url} target="_blank" rel="noopener noreferrer" style={{ color: "#2f5fa8", wordBreak: "break-all" }}>
                    {c.url}
                  </a>
                  {c.title && <div style={{ color: "#3b4350" }}>{c.title}</div>}
                  {c.snippet && <div style={{ color: "#697386" }}>{c.snippet}</div>}
                  <div style={{ color: "#9aa1ab" }}>{c.reasons.join("; ")}</div>
                </span>
              </label>
            ))}
            <label style={{ display: "flex", gap: 8, fontSize: 12, alignItems: "center" }}>
              <input type="radio" name={`${kind}-${p.id}`} checked={!sel} onChange={() => choose(p.id, kind, "")} />
              None of these are correct
            </label>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="view">
      <Link href="/admin" className="btn btn-sm" style={{ marginBottom: 12, display: "inline-flex" }}>
        ← Back to Admin
      </Link>
      <div className="view-header">
        <div>
          <h1>Find Prospect Links</h1>
          <p>
            Find each prospect's public X profile and Hudl profile, then approve the right one before anything is saved. The search reads search results only; it never opens x.com or hudl.com. Many players share a
            name, so check the school, class year and position before ticking a link.
          </p>
        </div>
      </div>

      {sessionApplied > 0 && (
        <div className="notice info" style={{ marginBottom: 14 }}>
          Finished {sessionApplied} player{sessionApplied === 1 ? "" : "s"} so far this session.
        </div>
      )}

      <div className="card" style={{ marginBottom: 14 }}>
        <h3>1. Load a batch of prospects</h3>
        <p style={{ fontSize: 12.5, color: "#697386", marginTop: -4 }}>
          Each player uses one or two searches for each link type (Serper.dev). Start with a small batch to see how well it finds your players.
        </p>
        <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
          <label style={{ fontSize: 13 }}>
            Find:{" "}
            <select
              value={mode}
              onChange={(e) => {
                setMode(e.target.value);
                setCursorId("");
                setBatch([]);
                setResults({});
                setSelections({});
              }}
              disabled={loadingBatch || searching}
            >
              {Object.entries(MODES).map(([k, m]) => (
                <option key={k} value={k}>
                  {m.label}
                </option>
              ))}
            </select>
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
          {missingCount != null && <span style={{ fontSize: 12.5, color: "#697386" }}>{missingCount} prospect{missingCount === 1 ? "" : "s"} match this filter</span>}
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
              2. Search &amp; review — {batch.length} player{batch.length === 1 ? "" : "s"}
            </h3>
            <div style={{ display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap" }}>
              <label style={{ fontSize: 12.5, display: "flex", gap: 6, alignItems: "center" }}>
                <input type="checkbox" checked={hideApplied} onChange={(e) => setHideApplied(e.target.checked)} />
                Hide finished
              </label>
              <button className="btn btn-sm" onClick={runSearch} disabled={searching || loadingBatch || allApplied}>
                {searching ? `Searching ${searchedCount} of ${searchTotal}…` : hasSearchedAny ? "Retry Unfinished" : `Search This Batch (${batch.length} players)`}
              </button>
            </div>
          </div>

          {searchStopped && (
            <div className="notice danger" style={{ marginBottom: 10 }}>
              Searching stopped: {searchStopped} Players not reached were left unsearched, and nothing was marked as "nothing found".
            </div>
          )}

          {hasSearchedAny && !searching && (
            <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap", marginBottom: 10, fontSize: 12.5 }}>
              <span style={{ ...CHIP.high, borderRadius: 10, padding: "2px 8px", fontWeight: 600 }}>{highCount} with a high match</span>
              <span style={{ color: "#697386" }}>{nothingCount} nothing found</span>
              <button className="btn btn-sm" onClick={pickAllHigh} disabled={highCount === 0}>
                Tick all high-confidence
              </button>
              <span style={{ fontSize: 11.5, color: "#9aa1ab" }}>Medium and Low matches are never ticked for you.</span>
            </div>
          )}

          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            {visible.length === 0 && <div className="empty-state">Every player in this batch is finished. Load the next batch above, or uncheck "Hide finished" to see them.</div>}
            {visible.map((p) => {
              const r = results[p.id];
              const applied = appliedIds.has(p.id);
              return (
                <div key={p.id} style={{ border: "1px solid #e3e6ea", borderRadius: 8, padding: 12 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: 6 }}>
                    <div>
                      <Link href={`/prospects/${p.id}`} style={{ fontWeight: 700 }} target="_blank">
                        {p.athlete_name}
                      </Link>
                      <div style={{ fontSize: 12, color: "#697386" }}>
                        {[p.grad_year ? `Class of ${p.grad_year}` : null, p.position || null, p.schoolLabel].filter(Boolean).join(" · ")}
                      </div>
                    </div>
                    {applied && <span style={{ fontSize: 12, color: "#1e7145", fontWeight: 700 }}>✓ Finished</span>}
                  </div>

                  {!r && <div style={{ fontSize: 12, color: "#9aa1ab", marginTop: 8 }}>Not searched yet.</div>}
                  {r?.status === "searching" && <div style={{ fontSize: 12, color: "#697386", marginTop: 8 }}>Searching…</div>}
                  {r?.status === "error" && (
                    <div className="notice danger" style={{ marginTop: 8, fontSize: 12 }}>
                      {r.error}{" "}
                      <button type="button" className="btn btn-sm" style={{ marginLeft: 8 }} onClick={() => searchOne(p)}>
                        Retry
                      </button>
                    </div>
                  )}
                  {r?.status === "done" && !applied && (
                    <>
                      {cfg.wantX && isBlank(p.x_url) && isBlank(p.x_profile) && renderCandidates(p, "x", r.x, "X profile")}
                      {cfg.wantHudl && isBlank(p.hudl_url) && renderCandidates(p, "hudl", r.hudl, "Hudl profile")}
                    </>
                  )}
                </div>
              );
            })}
          </div>

          {applyError && (
            <div className="notice danger" style={{ marginTop: 12 }}>
              {applyError}
            </div>
          )}
          {applyResult && (
            <div className="notice info" style={{ marginTop: 12 }}>
              Saved {applyResult.saved} link{applyResult.saved === 1 ? "" : "s"} for {applyResult.players} player{applyResult.players === 1 ? "" : "s"}.
              {applyResult.skipped > 0 ? ` ${applyResult.skipped} already had a link saved by someone else, so they were left alone.` : ""}
            </div>
          )}
          <button className="btn btn-gold" style={{ marginTop: 12 }} onClick={applySelections} disabled={applying || toApply.length === 0}>
            {applying ? applyStatus || "Applying…" : `Apply Selections for ${toApply.length} Player${toApply.length === 1 ? "" : "s"}`}
          </button>
        </div>
      )}
    </div>
  );
}
