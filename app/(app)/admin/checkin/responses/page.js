"use client";

// Coach replies from the Check-in email. A reply never changes a school by itself: pick the
// changes you accept and click Apply (writes the record and a change-log row with source
// "Coach check-in"), or Dismiss. "That's right" replies are just logged; "No longer the coach"
// flags the school Needs Review with the coach's note.
import { useState, useEffect, useCallback } from "react";
import Link from "next/link";
import { getSupabaseBrowserClient } from "@/lib/supabase/client";
import { useAuth } from "@/lib/auth-context";

const LABEL = {
  hc_first_name: "Coach first name",
  hc_last_name: "Coach last name",
  hc_email: "Coach email",
  hc_cell: "Coach cell",
  ad_name: "AD name",
  ad_email: "AD email",
  new_coach_name: "New coach",
  new_coach_email: "New coach email",
};
const APPLY_FIELDS = ["hc_first_name", "hc_last_name", "hc_email", "hc_cell", "ad_name", "ad_email"];
const KIND = { confirm: "Says it's right", update: "Sent an update", left: "No longer the coach", sheets: "Sent class sheets", nofootball: "Says no football this season" };

export default function CheckinResponsesPage() {
  const supabase = getSupabaseBrowserClient();
  const { profile } = useAuth();
  const canReview = profile?.role === "verifier" || profile?.role === "sysadmin";
  const [tab, setTab] = useState("pending");
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(0);
  const [picked, setPicked] = useState({}); // response id -> { field: bool }

  const authedFetch = useCallback(
    async (url, init = {}) => {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      return fetch(url, { ...init, headers: { ...(init.headers || {}), Authorization: `Bearer ${session?.access_token}`, "Content-Type": "application/json" } });
    },
    [supabase]
  );

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const res = await authedFetch("/api/admin/checkin/responses", { method: "POST", body: JSON.stringify({ action: "list", status: tab }) });
      const j = await res.json();
      if (!res.ok) throw new Error(j.error || "Could not load replies.");
      setRows(j.responses || []);
    } catch (e) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  }, [authedFetch, tab]);
  useEffect(() => {
    if (canReview) load();
  }, [canReview, load]);

  async function act(r, action) {
    setBusy(r.id);
    setError("");
    try {
      const fields = APPLY_FIELDS.filter((f) => r.proposed?.[f] && (picked[r.id]?.[f] ?? true));
      const res = await authedFetch("/api/admin/checkin/responses", { method: "POST", body: JSON.stringify({ action, id: r.id, fields }) });
      const j = await res.json();
      if (!res.ok) throw new Error(j.error || "Could not save.");
      setRows((p) => p.filter((x) => x.id !== r.id));
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(0);
    }
  }

  if (!canReview) return <div className="view"><p>Only verification staff or a system admin can review coach replies.</p></div>;

  return (
    <div className="view">
      <Link href="/admin/checkin" style={{ fontSize: 13 }}>← Back to Check-in Emails</Link>
      <div className="view-header">
        <div>
          <h1>Coach replies</h1>
          <p>What coaches sent back from the check-in email. Nothing changes until you click Apply.</p>
        </div>
      </div>
      <div style={{ display: "flex", gap: 8, marginBottom: 12 }}>
        {["pending", "applied", "dismissed"].map((t) => (
          <button key={t} type="button" className={`btn btn-sm ${tab === t ? "btn-primary" : ""}`} onClick={() => setTab(t)}>{t[0].toUpperCase() + t.slice(1)}</button>
        ))}
      </div>
      {error && <div className="notice danger" style={{ marginBottom: 12 }}>{error}</div>}
      {loading && <p>Loading...</p>}
      {!loading && rows.length === 0 && <p style={{ color: "#697386" }}>Nothing here.</p>}
      {rows.map((r) => {
        const s = r.school;
        const changes = APPLY_FIELDS.filter((f) => r.proposed?.[f]);
        return (
          <div key={r.id} className="card" style={{ padding: 16, marginBottom: 12 }}>
            <div style={{ display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
              <div>
                <strong>{s?.name || `School ${r.school_id}`}</strong> <span style={{ color: "#697386" }}>· {s?.city}, {s?.state}</span>{" "}
                {s && <Link href={`/schools/${s.id}`} target="_blank" rel="noopener noreferrer" style={{ fontSize: 12 }}>Open profile</Link>}
              </div>
              <span className="badge">{KIND[r.kind] || r.kind}</span>
            </div>
            <div style={{ fontSize: 12.5, color: "#697386", margin: "4px 0 8px" }}>
              {String(r.created_at).slice(0, 16).replace("T", " ")} · emailed to {r.sent_to}{r.submitter_name ? ` · from ${r.submitter_name}` : ""}{r.proposed?.submitted_by ? ` · answered as ${r.proposed.submitted_by === "coach" ? "the head coach" : "the AD / school staff"}` : ""}
            </div>
            {r.kind === "update" && (
              <table style={{ fontSize: 14, borderCollapse: "collapse", marginBottom: 8 }}>
                <tbody>
                  {changes.map((f) => (
                    <tr key={f}>
                      <td style={{ padding: "3px 10px 3px 0" }}>
                        {tab === "pending" && (
                          <input type="checkbox" checked={picked[r.id]?.[f] ?? true} onChange={(e) => setPicked({ ...picked, [r.id]: { ...(picked[r.id] || {}), [f]: e.target.checked } })} />
                        )}{" "}
                        {LABEL[f]}
                      </td>
                      <td style={{ padding: "3px 10px", color: "#697386" }}>on file: {s?.[f] || "(none)"}</td>
                      <td style={{ padding: "3px 0" }}>→ <strong>{r.proposed[f]}</strong></td>
                    </tr>
                  ))}
                  {changes.length === 0 && <tr><td style={{ color: "#697386" }}>No field changes, just a note.</td></tr>}
                </tbody>
              </table>
            )}
            {r.kind === "left" && (
              <div style={{ fontSize: 14, marginBottom: 8 }}>
                {r.proposed?.new_coach_name || r.proposed?.new_coach_email ? <>New coach: <strong>{[r.proposed.new_coach_name, r.proposed.new_coach_email].filter(Boolean).join(" · ")}</strong></> : "No replacement named."}
                <div style={{ color: "#697386", fontSize: 12.5 }}>Apply flags the school Needs Review with this note. It does not change the coach on file.</div>
              </div>
            )}
            {r.kind === "nofootball" && (
              <div style={{ fontSize: 14, marginBottom: 8 }}>
                <div style={{ color: "#697386", fontSize: 12.5 }}>Apply flags the school Needs Review with this note. You decide whether to close it as "no football program".</div>
              </div>
            )}
            {r.kind === "sheets" && (
              <div style={{ fontSize: 14, marginBottom: 8 }}>
                {Object.keys(r.proposed || {})
                  .filter((k) => k.startsWith("sheet_"))
                  .sort()
                  .map((k) => (
                    <div key={k}>
                      {k === "sheet_link" ? "Prospect list" : `Class of ${k.replace("sheet_", "")}`}:{" "}
                      {/^https?:\/\//i.test(r.proposed[k]) ? (
                        <a href={r.proposed[k]} target="_blank" rel="noopener noreferrer" style={{ wordBreak: "break-all" }}>{r.proposed[k]}</a>
                      ) : (
                        r.proposed[k]
                      )}
                    </div>
                  ))}
                {r.proposed?.will_email && <div style={{ color: "#8a6100" }}>Says they will email their lists to the reply address, so watch that inbox.</div>}
                <div style={{ color: "#697386", fontSize: 12.5 }}>Mark handled once you've saved or opened the lists. Nothing on the school record changes.</div>
              </div>
            )}
            {r.note && <div style={{ fontSize: 14, background: "#f4f5f7", padding: 8, borderRadius: 6, marginBottom: 8 }}>"{r.note}"</div>}
            {tab === "pending" && (
              <div style={{ display: "flex", gap: 8 }}>
                <button type="button" className="btn btn-sm btn-primary" disabled={busy === r.id} onClick={() => act(r, "apply")}>{busy === r.id ? "Working..." : r.kind === "confirm" ? "Log it" : r.kind === "sheets" ? "Mark handled" : "Apply"}</button>
                <button type="button" className="btn btn-sm" disabled={busy === r.id} onClick={() => act(r, "dismiss")}>Dismiss</button>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
