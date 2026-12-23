"use client";

// Email Checks -- a record of which email addresses have been checked with ZeroBounce.
//   1. Upload the results file ZeroBounce gives you (CSV), or paste a list of addresses you checked and found good.
//   2. Preview: shows how many are valid / invalid / catch-all / unknown and which schools they belong to. Nothing changes.
//   3. Save: every address gets today's date and its result. INVALID addresses that are on a school record right now go
//      to the Bounce Desk. Valid, catch-all and unknown results are only recorded.
// A check belongs to the address, so if a school's address is changed later it shows as "not checked" again by itself,
// and a "valid" check goes stale after 90 days. Data comes from /api/admin/email-checks.
import { useState, useCallback, useEffect } from "react";
import Link from "next/link";
import Papa from "papaparse";
import { getSupabaseBrowserClient } from "@/lib/supabase/client";
import { useAuth } from "@/lib/auth-context";
import { rowsFromCsv, rowsFromValidList, emailsFromText, FRESH_DAYS } from "@/lib/emailChecks";

const n = (x) => Number(x || 0).toLocaleString("en-US");
const cell = { padding: "4px 8px", borderBottom: "1px solid #eef0f3", verticalAlign: "top", fontSize: 12.5 };
const head = { textAlign: "left", padding: "4px 8px", borderBottom: "1px solid #dde1e7", color: "#697386", fontWeight: 600, fontSize: 12.5 };

function Overview({ title, o }) {
  if (!o) return null;
  const rows = [
    ["Checked valid (within " + FRESH_DAYS + " days)", o.valid],
    ["Checked valid, more than " + FRESH_DAYS + " days ago", o.expired],
    ["Catch-all (the mail server accepts anything)", o.catch_all],
    ["Unknown (ZeroBounce could not tell)", o.unknown],
    ["Invalid, still on the record", o.invalid],
    ["Not checked", o.unchecked],
  ];
  return (
    <div className="card" style={{ padding: 12, flex: "1 1 280px" }}>
      <strong>{title}</strong> <span style={{ color: "#697386" }}>({n(o.total)} addresses)</span>
      <table style={{ borderCollapse: "collapse", width: "100%", marginTop: 6 }}>
        <tbody>
          {rows.map(([label, v]) => (
            <tr key={label}>
              <td style={cell}>{label}</td>
              <td style={{ ...cell, textAlign: "right", fontWeight: 600 }}>{n(v)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default function EmailChecksPage() {
  const supabase = getSupabaseBrowserClient();
  const { profile } = useAuth();
  const canReview = profile?.role === "verifier" || profile?.role === "sysadmin";

  const [rows, setRows] = useState([]);
  const [fileName, setFileName] = useState("");
  const [pasted, setPasted] = useState("");
  const [readNote, setReadNote] = useState("");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [preview, setPreview] = useState(null);
  const [done, setDone] = useState("");
  const [ov, setOv] = useState(null);
  const [showStates, setShowStates] = useState(false);

  const authedFetch = useCallback(
    async (url, init = {}) => {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      return fetch(url, { ...init, headers: { ...(init.headers || {}), Authorization: `Bearer ${session?.access_token}`, "Content-Type": "application/json" } });
    },
    [supabase]
  );

  const call = useCallback(
    async (body) => {
      const res = await authedFetch("/api/admin/email-checks", { method: "POST", body: JSON.stringify(body) });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || "That did not work.");
      return json;
    },
    [authedFetch]
  );

  const loadOverview = useCallback(async () => {
    setBusy((b) => b || "overview");
    try {
      setOv(await call({ action: "overview" }));
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy((b) => (b === "overview" ? "" : b));
    }
  }, [call]);

  useEffect(() => {
    if (canReview) loadOverview();
  }, [canReview, loadOverview]);

  function resetResults() {
    setPreview(null);
    setDone("");
    setError("");
  }

  function onFile(e) {
    const file = e.target.files && e.target.files[0];
    resetResults();
    setRows([]);
    setReadNote("");
    setFileName(file ? file.name : "");
    if (!file) return;
    Papa.parse(file, {
      header: true,
      skipEmptyLines: true,
      complete: (res) => {
        const r = rowsFromCsv(res.data);
        if (!r.hasEmail) {
          setReadNote("I could not find an email column in that file. ZeroBounce files have a column called \"Email Address\".");
          return;
        }
        if (!r.hasStatus) {
          setReadNote("That file has an email column but no result column (ZeroBounce calls it \"ZB Status\"). If these are all good addresses, paste them in the box below instead.");
          return;
        }
        setRows(r.rows);
        setReadNote(`Read ${n(r.rows.length)} rows from the file${r.skipped ? `; ${n(r.skipped)} rows had no usable address or result and were skipped` : ""}.`);
      },
      error: () => setReadNote("I could not read that file. Please make sure it is a CSV."),
    });
  }

  // What will be sent: the uploaded file, or (when nothing is uploaded) the pasted list marked valid.
  function currentRows() {
    if (rows.length > 0) return rows;
    return rowsFromValidList(emailsFromText(pasted));
  }
  const pastedCount = emailsFromText(pasted).length;
  const sourceCount = rows.length > 0 ? rows.length : pastedCount;

  async function runPreview() {
    setBusy("preview");
    resetResults();
    try {
      setPreview(await call({ action: "preview", rows: currentRows() }));
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy("");
    }
  }

  async function runApply() {
    setBusy("apply");
    setError("");
    try {
      const r = await call({ action: "apply", rows: currentRows() });
      const bits = [`${n(r.saved)} address${r.saved === 1 ? "" : "es"} saved with today's date`];
      if (r.sent_to_bounce_desk) bits.push(`${n(r.sent_to_bounce_desk)} invalid address${r.sent_to_bounce_desk === 1 ? "" : "es"} sent to the Bounce Desk`);
      setDone(`Done: ${bits.join("; ")}.`);
      setPreview(null);
      setRows([]);
      setFileName("");
      setPasted("");
      setReadNote("");
      loadOverview();
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy("");
    }
  }

  if (!canReview) {
    return (
      <div className="view">
        <div className="notice danger">Only verification staff or a system admin can open Email Checks.</div>
      </div>
    );
  }

  const s = preview?.summary;

  return (
    <div className="view">
      <Link href="/admin" className="btn btn-sm" style={{ marginBottom: 12, display: "inline-flex" }}>
        ← Back to Admin
      </Link>
      <div className="view-header">
        <div>
          <h1>Email Checks</h1>
          <p>
            Keep a record of which addresses you have run through ZeroBounce. Upload the results file (or paste addresses you checked and found good). You see a preview first and nothing changes until you press Save.
            Invalid addresses on a school record go to the Bounce Desk; everything else is only recorded. If a school's address is changed later it shows as not checked again on its own, and a valid check goes stale after {FRESH_DAYS} days.
          </p>
        </div>
      </div>

      {error && (
        <div className="notice danger" style={{ marginBottom: 12 }}>
          {error}
        </div>
      )}
      {done && (
        <div className="notice" style={{ marginBottom: 12, background: "#eef6f0", border: "1px solid #cfe3d6" }}>
          {done}
        </div>
      )}

      <div className="card" style={{ padding: 14, marginBottom: 14 }}>
        <strong>Where things stand</strong>{" "}
        <button type="button" className="btn btn-sm" onClick={loadOverview} disabled={busy === "overview"}>
          {busy === "overview" ? "Counting…" : "Refresh"}
        </button>
        {ov && (
          <div style={{ fontSize: 12.5, color: "#697386", marginTop: 4 }}>
            {n(ov.saved_checks)} checks saved{ov.last_checked_at ? `; the newest was ${new Date(ov.last_checked_at).toLocaleDateString("en-US")}` : ""}.
          </div>
        )}
        <div style={{ display: "flex", gap: 12, flexWrap: "wrap", marginTop: 10 }}>
          <Overview title="Head coach emails" o={ov?.hc_email} />
          <Overview title="Athletic director emails" o={ov?.ad_email} />
        </div>
        {ov && ov.by_state && ov.by_state.length > 0 && (
          <div style={{ marginTop: 10 }}>
            <button type="button" className="btn btn-sm" onClick={() => setShowStates((v) => !v)}>
              {showStates ? "Hide" : "Show"} head coach emails by state
            </button>
            {showStates && (
              <div style={{ overflowX: "auto", marginTop: 6 }}>
                <table style={{ borderCollapse: "collapse", width: "100%" }}>
                  <thead>
                    <tr>
                      {["State", "Addresses", "Checked valid", "Valid, old", "Catch-all", "Unknown", "Invalid", "Not checked"].map((h) => (
                        <th key={h} style={head}>
                          {h}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {ov.by_state.map((r) => (
                      <tr key={r.state}>
                        <td style={cell}>{r.state}</td>
                        <td style={cell}>{n(r.total)}</td>
                        <td style={cell}>{n(r.valid)}</td>
                        <td style={cell}>{n(r.expired)}</td>
                        <td style={cell}>{n(r.catch_all)}</td>
                        <td style={cell}>{n(r.unknown)}</td>
                        <td style={cell}>{n(r.invalid)}</td>
                        <td style={cell}>{n(r.unchecked)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </div>

      <div className="card" style={{ padding: 14, marginBottom: 14 }}>
        <strong>1. Add results</strong>
        <div style={{ marginTop: 8 }}>
          <label style={{ fontSize: 13, display: "block", marginBottom: 4 }}>The ZeroBounce results file (CSV)</label>
          <input type="file" accept=".csv,text/csv" onChange={onFile} />
          {fileName && <span style={{ fontSize: 12.5, color: "#697386", marginLeft: 8 }}>{fileName}</span>}
          {readNote && <div style={{ fontSize: 12.5, marginTop: 4, color: rows.length ? "#2f6b3f" : "#9a3b2e" }}>{readNote}</div>}
        </div>
        <div style={{ marginTop: 12 }}>
          <label style={{ fontSize: 13, display: "block", marginBottom: 4 }}>
            Or paste addresses you checked and found good (one per line, or copied from a sheet). Used only when no file is loaded above.
          </label>
          <textarea
            value={pasted}
            onChange={(e) => {
              setPasted(e.target.value);
              resetResults();
            }}
            rows={5}
            style={{ width: "100%", fontFamily: "monospace", fontSize: 12.5 }}
            placeholder="coach@school.org"
          />
          {rows.length === 0 && pastedCount > 0 && <div style={{ fontSize: 12.5, color: "#697386" }}>{n(pastedCount)} addresses found; they will be recorded as valid.</div>}
        </div>
        <div style={{ marginTop: 12 }}>
          <button type="button" className="btn btn-gold" onClick={runPreview} disabled={Boolean(busy) || sourceCount === 0}>
            {busy === "preview" ? "Checking…" : `2. Preview ${sourceCount ? n(sourceCount) : ""} result${sourceCount === 1 ? "" : "s"}`}
          </button>
        </div>
      </div>

      {s && (
        <div className="card" style={{ padding: 14 }}>
          <strong>What saving this would do</strong>
          <table style={{ borderCollapse: "collapse", marginTop: 6 }}>
            <tbody>
              {[
                ["Addresses in the results (after removing repeats)", s.unique],
                ["Valid", s.valid],
                ["Invalid (includes spam traps, abuse and do-not-mail)", s.invalid],
                ["Catch-all", s.catch_all],
                ["Unknown", s.unknown],
                ["Not on any current school record (still saved)", s.not_on_any_school],
                ["Schools these addresses belong to", s.schools_matched],
                ["Invalid addresses that will go to the Bounce Desk", s.to_bounce_desk],
                ["Invalid addresses already on the Bounce Desk (left alone)", s.already_on_bounce_desk],
                ["Valid addresses that still have an open Bounce Desk row (left alone)", s.valid_with_open_bounce_row],
              ].map(([label, v]) => (
                <tr key={label}>
                  <td style={cell}>{label}</td>
                  <td style={{ ...cell, textAlign: "right", fontWeight: 600 }}>{n(v)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {s.valid_with_open_bounce_row > 0 && (
            <div style={{ fontSize: 12.5, color: "#697386", marginTop: 6 }}>
              Those valid addresses were flagged earlier. Clear them on the ZeroBounce Results page (or the Bounce Desk) if you want them back in the queue; this page does not touch them.
            </div>
          )}
          {s.catch_all + s.unknown > 0 && (
            <div style={{ fontSize: 12.5, color: "#697386", marginTop: 6 }}>Catch-all and unknown results are recorded as "not confirmed", not as good addresses.</div>
          )}
          {preview.to_bounce && preview.to_bounce.length > 0 && (
            <div style={{ overflowX: "auto", marginTop: 10 }}>
              <strong style={{ fontSize: 13 }}>Going to the Bounce Desk</strong>
              <table style={{ borderCollapse: "collapse", width: "100%", marginTop: 4 }}>
                <thead>
                  <tr>
                    {["School", "Coach", "Which email", "Address", "ZeroBounce says"].map((h) => (
                      <th key={h} style={head}>
                        {h}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {preview.to_bounce.map((b, i) => (
                    <tr key={i}>
                      <td style={cell}>
                        {b.school} <span style={{ color: "#697386" }}>({[b.city, b.state].filter(Boolean).join(", ")})</span>
                      </td>
                      <td style={cell}>{b.coach}</td>
                      <td style={cell}>{b.field === "ad_email" ? "AD" : "Head coach"}</td>
                      <td style={cell}>{b.address}</td>
                      <td style={cell}>{b.zb}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {s.to_bounce_desk > preview.to_bounce.length && (
                <div style={{ fontSize: 12, color: "#697386", marginTop: 4 }}>
                  Showing the first {n(preview.to_bounce.length)}. Saving covers all {n(s.to_bounce_desk)}.
                </div>
              )}
            </div>
          )}
          <button type="button" className="btn btn-gold" style={{ marginTop: 12 }} onClick={runApply} disabled={Boolean(busy)}>
            {busy === "apply" ? "Saving…" : `3. Save ${n(s.unique)} result${s.unique === 1 ? "" : "s"}${s.to_bounce_desk ? ` and send ${n(s.to_bounce_desk)} to the Bounce Desk` : ""}`}
          </button>
        </div>
      )}
    </div>
  );
}
