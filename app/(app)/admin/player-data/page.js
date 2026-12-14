"use client";

// Player Data tracker -- mark off the schools whose coach sent you their player data.
// "Contacted" shows every school that was sent a check-in email; "Marked" shows what you already
// marked off; "All schools" lets you mark any school (pick a state or search by name).
// Each school can be Received, Partial or Declined, with the date, how many players, how it came in,
// and a note. Data comes from /api/admin/player-data (table school_player_data).
import { useState, useEffect, useCallback } from "react";
import Link from "next/link";
import { getSupabaseBrowserClient } from "@/lib/supabase/client";
import { useAuth } from "@/lib/auth-context";

const STATES = "AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY".split(" ");
const SCOPES = [
  { key: "contacted", label: "Contacted by check-in" },
  { key: "marked", label: "Marked" },
  { key: "all", label: "All schools" },
];
const STATUS_FILTERS = [
  { key: "any", label: "Any status" },
  { key: "none", label: "Not marked yet" },
  { key: "received", label: "Received" },
  { key: "partial", label: "Partial" },
  { key: "declined", label: "Declined" },
];
const STATUS = {
  received: { label: "Received", color: "#1e7145" },
  partial: { label: "Partial", color: "#8a6100" },
  declined: { label: "Declined / none", color: "#b3261e" },
};
const HOWS = [
  { key: "email", label: "Email reply" },
  { key: "checkin_link", label: "Check-in link" },
  { key: "text", label: "Text message" },
  { key: "other", label: "Other" },
];
const n = (x) => Number(x || 0).toLocaleString("en-US");
const today = () => new Date().toISOString().slice(0, 10);
const day = (ts) => (ts ? String(ts).slice(0, 10) : "");

function Row({ r, busy, onSet, onClear }) {
  const [open, setOpen] = useState(false);
  const [f, setF] = useState({ status: "received", received_on: today(), player_count: "", how: "email", notes: "" });
  const m = r.mark;
  function openWith(status) {
    setF(m ? { status: m.status, received_on: m.received_on || today(), player_count: m.player_count ?? "", how: m.how || "email", notes: m.notes || "" } : { status, received_on: today(), player_count: "", how: "email", notes: "" });
    if (!m) setF((p) => ({ ...p, status }));
    setOpen(true);
  }
  const isBusy = Boolean(busy[r.id]);
  const st = m ? STATUS[m.status] : null;
  return (
    <div className="card" style={{ marginBottom: 8, padding: "10px 14px" }}>
      <div style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        <div>
          <strong>{r.name}</strong> <span style={{ color: "#697386" }}>· {r.city}, {r.state}</span>{" "}
          <Link href={`/schools/${r.id}`} target="_blank" rel="noopener noreferrer" style={{ fontSize: 12 }}>
            Open profile
          </Link>
          <div style={{ fontSize: 12.5, color: "#697386" }}>
            Coach: {r.coach || "(none on file)"}
            {r.contact?.sent_at ? ` · check-in sent ${day(r.contact.sent_at)}` : ""}
            {r.contact?.responded_at ? <span style={{ color: "#1e7145", fontWeight: 600 }}> · replied on the check-in page {day(r.contact.responded_at)}</span> : ""}
          </div>
        </div>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
          {st && (
            <span className="badge" style={{ color: st.color, background: `${st.color}1a`, fontWeight: 600 }}>
              {st.label}
            </span>
          )}
          {!m && !open && (
            <>
              <button type="button" className="btn btn-sm btn-primary" disabled={isBusy} onClick={() => openWith("received")}>
                Got the player data
              </button>
              <button type="button" className="btn btn-sm" disabled={isBusy} onClick={() => openWith("partial")}>
                Partial
              </button>
              <button type="button" className="btn btn-sm" disabled={isBusy} onClick={() => openWith("declined")}>
                Declined / none
              </button>
            </>
          )}
          {m && !open && (
            <>
              <button type="button" className="btn btn-sm" disabled={isBusy} onClick={() => openWith(m.status)}>
                Edit
              </button>
              <button type="button" className="btn btn-sm" disabled={isBusy} onClick={() => onClear(r)}>
                Clear
              </button>
            </>
          )}
        </div>
      </div>

      {m && !open && (
        <div style={{ fontSize: 12.5, color: "#444", marginTop: 4 }}>
          {m.received_on ? `Date: ${m.received_on}` : ""}
          {m.player_count != null ? ` · ${n(m.player_count)} players` : ""}
          {m.how ? ` · via ${HOWS.find((h) => h.key === m.how)?.label || m.how}` : ""}
          {m.notes ? ` · ${m.notes}` : ""}
        </div>
      )}

      {open && (
        <div style={{ marginTop: 8, padding: "8px 10px", background: "#f7f8fa", border: "1px solid #dde1e7", borderRadius: 8, display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          <select value={f.status} onChange={(e) => setF({ ...f, status: e.target.value })} style={{ border: "1px solid #dde1e7", borderRadius: 7, padding: "5px 8px" }} aria-label="Status">
            <option value="received">Received</option>
            <option value="partial">Partial</option>
            <option value="declined">Declined / none</option>
          </select>
          <input type="date" value={f.received_on} onChange={(e) => setF({ ...f, received_on: e.target.value })} style={{ border: "1px solid #dde1e7", borderRadius: 7, padding: "5px 8px" }} aria-label="Date received" />
          <input
            type="number"
            min={0}
            max={500}
            value={f.player_count}
            onChange={(e) => setF({ ...f, player_count: e.target.value })}
            placeholder="# players"
            style={{ border: "1px solid #dde1e7", borderRadius: 7, padding: "5px 8px", width: 100 }}
            aria-label="Number of players"
          />
          <select value={f.how} onChange={(e) => setF({ ...f, how: e.target.value })} style={{ border: "1px solid #dde1e7", borderRadius: 7, padding: "5px 8px" }} aria-label="How it came in">
            {HOWS.map((h) => (
              <option key={h.key} value={h.key}>
                {h.label}
              </option>
            ))}
          </select>
          <input
            value={f.notes}
            onChange={(e) => setF({ ...f, notes: e.target.value })}
            placeholder="Note (optional)"
            style={{ border: "1px solid #dde1e7", borderRadius: 7, padding: "5px 8px", minWidth: 200, flex: 1 }}
            aria-label="Note"
          />
          <button
            type="button"
            className="btn btn-sm btn-primary"
            disabled={isBusy}
            onClick={async () => {
              const ok = await onSet(r, f);
              if (ok) setOpen(false);
            }}
          >
            {isBusy ? "Saving…" : "Save"}
          </button>
          <button type="button" className="btn btn-sm" onClick={() => setOpen(false)}>
            Cancel
          </button>
        </div>
      )}
    </div>
  );
}

function PasteBox({ authedFetch, onDone }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [preview, setPreview] = useState(null);
  const [result, setResult] = useState(null);

  async function run(apply) {
    setBusy(true);
    setErr("");
    if (!apply) setResult(null);
    try {
      const res = await authedFetch("/api/admin/player-data", { method: "POST", body: JSON.stringify({ action: "bulk_mark", text, apply }) });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(j.error || "Could not check the list.");
      if (apply) {
        setResult(j);
        setPreview(null);
        setText("");
        onDone();
      } else {
        setPreview(j);
      }
    } catch (e) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="card" style={{ padding: "12px 14px", marginBottom: 12 }}>
      <h3 style={{ margin: "0 0 4px" }}>Mark a list as received</h3>
      <p style={{ fontSize: 12.5, color: "#697386", margin: "0 0 8px" }}>
        Paste the coaches who sent their sheets — head-coach emails (or a coach name, first and last), one per line or separated by commas. Check the list first; nothing is saved until you click Mark.
        Marked schools are never emailed again, and any check-in email still waiting for them is taken out of the queue.
      </p>
      <textarea
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          setPreview(null);
        }}
        rows={5}
        placeholder={"coach@school.k12.ga.us\nanother@district.org\nFirst Last"}
        style={{ width: "100%", border: "1px solid #dde1e7", borderRadius: 7, padding: 8, fontSize: 13, fontFamily: "inherit" }}
      />
      <div style={{ display: "flex", gap: 8, marginTop: 8, flexWrap: "wrap" }}>
        <button type="button" className="btn btn-sm" disabled={busy || !text.trim()} onClick={() => run(false)}>
          {busy && !preview ? "Checking…" : "Check the list"}
        </button>
        {preview && preview.to_mark > 0 && (
          <button type="button" className="btn btn-sm btn-primary" disabled={busy} onClick={() => run(true)}>
            {busy ? "Saving…" : `Mark ${preview.to_mark} as received`}
          </button>
        )}
      </div>
      {err && <div className="notice danger" style={{ marginTop: 8 }}>{err}</div>}
      {preview && (
        <div style={{ marginTop: 10, fontSize: 13 }}>
          <div>
            <strong>{preview.matched.length}</strong> matched ({preview.to_mark} to mark{preview.already_marked ? `, ${preview.already_marked} already marked received` : ""}) ·{" "}
            <strong style={{ color: preview.unmatched.length ? "#b3261e" : undefined }}>{preview.unmatched.length}</strong> not found
          </div>
          {preview.matched.length > 0 && (
            <div style={{ marginTop: 6, maxHeight: 220, overflow: "auto", border: "1px solid #eef0f4", borderRadius: 7, padding: "6px 10px" }}>
              {preview.matched.map((m, i) => (
                <div key={`${m.id}-${i}`} style={{ color: m.already ? "#697386" : undefined }}>
                  {m.name} · {m.city}, {m.state} — {m.coach || "no coach on file"}
                  {m.by === "name" ? " (matched by name)" : ""}
                  {m.already ? " (already received)" : ""}
                </div>
              ))}
            </div>
          )}
          {preview.unmatched.length > 0 && (
            <div style={{ marginTop: 6, color: "#b3261e" }}>
              Not found: {preview.unmatched.map((u) => `${u.input} (${u.reason})`).join(" · ")}
            </div>
          )}
        </div>
      )}
      {result && (
        <div className="notice info" style={{ marginTop: 10 }}>
          Marked {result.marked} as received{result.already_marked ? `, ${result.already_marked} were already marked` : ""}. {result.skipped_emails} waiting check-in email{result.skipped_emails === 1 ? "" : "s"} taken out of the queue.
          {result.unmatched?.length ? ` ${result.unmatched.length} not found.` : ""}
        </div>
      )}
    </div>
  );
}

export default function PlayerDataPage() {
  const supabase = getSupabaseBrowserClient();
  const { profile } = useAuth();
  const canReview = profile?.role === "verifier" || profile?.role === "sysadmin";

  const [scope, setScope] = useState("contacted");
  const [state, setState] = useState("");
  const [status, setStatus] = useState("any");
  const [q, setQ] = useState("");
  const [page, setPage] = useState(1);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState({});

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
      const params = new URLSearchParams({ scope, status, page: String(page) });
      if (state) params.set("state", state);
      if (q.trim()) params.set("q", q.trim());
      const res = await authedFetch(`/api/admin/player-data?${params.toString()}`);
      const j = await res.json();
      if (!res.ok) throw new Error(j.error || "Could not load.");
      setData(j);
    } catch (e) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  }, [authedFetch, scope, status, page, state, q]);

  useEffect(() => {
    if (!canReview) return undefined;
    const t = setTimeout(load, q ? 350 : 0);
    return () => clearTimeout(t);
  }, [canReview, load, q]);

  async function post(body) {
    const res = await authedFetch("/api/admin/player-data", { method: "POST", body: JSON.stringify(body) });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(j.error || "Could not save.");
    return j;
  }

  async function setMark(r, f) {
    setBusy((p) => ({ ...p, [r.id]: true }));
    setError("");
    try {
      await post({ action: "set", school_id: r.id, status: f.status, received_on: f.received_on, player_count: f.player_count, how: f.how, notes: f.notes });
      await load();
      return true;
    } catch (e) {
      setError(e.message);
      return false;
    } finally {
      setBusy((p) => ({ ...p, [r.id]: false }));
    }
  }

  async function clearMark(r) {
    setBusy((p) => ({ ...p, [r.id]: true }));
    setError("");
    try {
      await post({ action: "clear", school_id: r.id });
      await load();
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy((p) => ({ ...p, [r.id]: false }));
    }
  }

  if (!canReview) {
    return (
      <div className="view">
        <div className="notice danger">Only verification staff or a system admin can open the player-data tracker.</div>
      </div>
    );
  }

  const sm = data?.summary;
  const pages = data ? Math.max(Math.ceil(data.total / data.page_size), 1) : 1;
  const stateRow = sm && state ? sm.by_state.find((s) => s.state === state) : null;
  const selStyle = { border: "1px solid #dde1e7", borderRadius: 7, padding: "5px 8px" };

  return (
    <div className="view">
      <Link href="/admin" className="btn btn-sm" style={{ marginBottom: 12, display: "inline-flex" }}>
        ← Back to Admin
      </Link>
      <div className="view-header">
        <div>
          <h1>Player Data</h1>
          <p>Mark off the schools that sent you their player data, so you always know who is in, who is partial, and who still needs a nudge.</p>
        </div>
      </div>

      {error && (
        <div className="notice danger" style={{ marginBottom: 12 }}>
          {error}
        </div>
      )}

      <PasteBox authedFetch={authedFetch} onDone={load} />

      {sm && (
        <div className="card" style={{ padding: "10px 14px", marginBottom: 12 }}>
          <div style={{ fontSize: 14 }}>
            <strong style={{ color: "#1e7145" }}>{n(sm.received)}</strong> received · <strong style={{ color: "#8a6100" }}>{n(sm.partial)}</strong> partial · <strong style={{ color: "#b3261e" }}>{n(sm.declined)}</strong> declined ·{" "}
            <strong>{n(sm.contacted)}</strong> schools contacted by check-in
            {state && data.state_total != null ? ` · ${state}: ${n(stateRow ? stateRow.received + stateRow.partial : 0)} of ${n(data.state_total)} schools have sent data` : ""}
          </div>
          {sm.by_state.length > 0 && (
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 8 }}>
              {sm.by_state.slice(0, 20).map((s) => (
                <button
                  key={s.state}
                  type="button"
                  className="btn btn-sm"
                  onClick={() => {
                    setState(s.state);
                    setPage(1);
                  }}
                  style={state === s.state ? { background: "#0b5fff", borderColor: "#0b5fff", color: "#fff" } : undefined}
                  title={`${s.received} received, ${s.partial} partial, ${s.declined} declined, ${s.contacted} contacted`}
                >
                  {s.state}: {s.received + s.partial}/{s.contacted || "–"}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 10 }}>
        {SCOPES.map((s) => (
          <button
            key={s.key}
            type="button"
            className="btn btn-sm"
            onClick={() => {
              setScope(s.key);
              setPage(1);
            }}
            style={scope === s.key ? { background: "#0b5fff", borderColor: "#0b5fff", color: "#fff" } : undefined}
          >
            {s.label}
          </button>
        ))}
      </div>
      <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center", marginBottom: 12 }}>
        <label style={{ fontSize: 12.5 }}>
          State:{" "}
          <select
            value={state}
            onChange={(e) => {
              setState(e.target.value);
              setPage(1);
            }}
            style={selStyle}
          >
            <option value="">All states</option>
            {STATES.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </label>
        <label style={{ fontSize: 12.5 }}>
          Status:{" "}
          <select
            value={status}
            onChange={(e) => {
              setStatus(e.target.value);
              setPage(1);
            }}
            style={selStyle}
          >
            {STATUS_FILTERS.map((s) => (
              <option key={s.key} value={s.key}>
                {s.label}
              </option>
            ))}
          </select>
        </label>
        <input
          type="search"
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setPage(1);
          }}
          placeholder="Search school or coach"
          style={{ border: "1px solid #dde1e7", borderRadius: 7, padding: "6px 9px", minWidth: 220 }}
        />
        <button type="button" className="btn btn-sm" onClick={load}>
          Refresh
        </button>
      </div>

      {loading && !data ? (
        <div className="empty-state">Loading…</div>
      ) : !data || data.rows.length === 0 ? (
        <div className="empty-state">{data?.note || (scope === "marked" ? "Nothing marked yet." : "No schools match these filters.")}</div>
      ) : (
        <>
          <div style={{ fontSize: 12.5, color: "#697386", marginBottom: 8 }}>
            {n(data.total)} school{data.total === 1 ? "" : "s"} · page {page} of {pages}
          </div>
          {data.rows.map((r) => (
            <Row key={r.id} r={r} busy={busy} onSet={setMark} onClear={clearMark} />
          ))}
          {pages > 1 && (
            <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
              <button type="button" className="btn btn-sm" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>
                ← Previous
              </button>
              <button type="button" className="btn btn-sm" disabled={page >= pages} onClick={() => setPage((p) => p + 1)}>
                Next →
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
