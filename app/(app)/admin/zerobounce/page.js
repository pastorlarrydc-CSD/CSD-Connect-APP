"use client";

// ZeroBounce Results -- paste the addresses ZeroBounce marked VALID and one click does the rest.
//   - held emails whose address is on the list go back in the queue (with the school's current coach details),
//   - open Bounce Desk rows for addresses on the list are marked confirmed valid,
//   - optionally, held emails and queued Ask-the-AD emails whose address is NOT on the list go to the Bounce Desk.
// Every run starts with a preview that changes nothing. A second tool scans the queue for emails that no longer
// match the school's record (an address that changed after the email was queued, or a coach who left) and holds them.
// Data comes from /api/admin/zerobounce.
import { useState, useCallback } from "react";
import Link from "next/link";
import { getSupabaseBrowserClient } from "@/lib/supabase/client";
import { useAuth } from "@/lib/auth-context";

const n = (x) => Number(x || 0).toLocaleString("en-US");

function Rows({ rows, cols }) {
  if (!rows || rows.length === 0) return null;
  return (
    <div style={{ overflowX: "auto", marginTop: 6 }}>
      <table style={{ borderCollapse: "collapse", fontSize: 12.5, width: "100%" }}>
        <thead>
          <tr>
            {cols.map((c) => (
              <th key={c.label} style={{ textAlign: "left", padding: "4px 8px", borderBottom: "1px solid #dde1e7", color: "#697386", fontWeight: 600 }}>
                {c.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>
              {cols.map((c) => (
                <td key={c.label} style={{ padding: "3px 8px", borderBottom: "1px solid #eef0f3", verticalAlign: "top" }}>
                  {c.get(r)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const schoolCell = (r) => (
  <span>
    {r.school} <span style={{ color: "#697386" }}>({[r.city, r.state].filter(Boolean).join(", ")})</span>
  </span>
);

function Group({ title, count, shown, note, children, open }) {
  const [on, setOn] = useState(Boolean(open));
  if (!count) return null;
  return (
    <div style={{ borderTop: "1px solid #eef0f3", padding: "8px 0" }}>
      <button type="button" className="btn btn-sm" onClick={() => setOn((v) => !v)}>
        {on ? "Hide" : "Show"}
      </button>{" "}
      <strong>{title}</strong> <span style={{ color: "#697386" }}>({n(count)})</span>
      {note && <div style={{ fontSize: 12.5, color: "#697386", marginTop: 4 }}>{note}</div>}
      {on && (
        <>
          {children}
          {shown < count && <div style={{ fontSize: 12, color: "#697386", marginTop: 4 }}>Showing the first {n(shown)}. The action covers all {n(count)}.</div>}
        </>
      )}
    </div>
  );
}

export default function ZeroBouncePage() {
  const supabase = getSupabaseBrowserClient();
  const { profile } = useAuth();
  const canReview = profile?.role === "verifier" || profile?.role === "sysadmin";

  const [text, setText] = useState("");
  const [moveHeld, setMoveHeld] = useState(false);
  const [pullAds, setPullAds] = useState(false);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [preview, setPreview] = useState(null);
  const [done, setDone] = useState("");
  const [scan, setScan] = useState(null);
  const [scanDone, setScanDone] = useState("");

  const authedFetch = useCallback(
    async (url, init = {}) => {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      return fetch(url, { ...init, headers: { ...(init.headers || {}), Authorization: `Bearer ${session?.access_token}`, "Content-Type": "application/json" } });
    },
    [supabase]
  );

  async function call(body) {
    const res = await authedFetch("/api/admin/zerobounce", { method: "POST", body: JSON.stringify(body) });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json.error || "That did not work.");
    return json;
  }

  async function runPreview() {
    setBusy("preview");
    setError("");
    setDone("");
    try {
      setPreview(await call({ action: "preview", text, move_held_not_listed: moveHeld, pull_ad_not_listed: pullAds }));
    } catch (e) {
      setPreview(null);
      setError(e.message);
    } finally {
      setBusy("");
    }
  }

  async function runApply() {
    setBusy("apply");
    setError("");
    try {
      const r = await call({ action: "apply", text, move_held_not_listed: moveHeld, pull_ad_not_listed: pullAds });
      const bits = [
        `${n(r.released)} email${r.released === 1 ? "" : "s"} released to the queue`,
        r.cleared ? `${n(r.cleared)} Bounce Desk row${r.cleared === 1 ? "" : "s"} confirmed valid` : "",
        r.moved_held ? `${n(r.moved_held)} held address${r.moved_held === 1 ? "" : "es"} sent to the Bounce Desk` : "",
        r.pulled_ads ? `${n(r.pulled_ads)} AD email${r.pulled_ads === 1 ? "" : "s"} pulled from the queue` : "",
        r.failed ? `${n(r.failed)} could not be changed (already moved by someone else)` : "",
      ].filter(Boolean);
      setDone(`Done: ${bits.join("; ")}.`);
      setPreview(null);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy("");
    }
  }

  async function runScan() {
    setBusy("scan");
    setError("");
    setScanDone("");
    try {
      setScan(await call({ action: "scan_queue" }));
    } catch (e) {
      setScan(null);
      setError(e.message);
    } finally {
      setBusy("");
    }
  }

  async function runFix(hold, refresh) {
    setBusy("fix");
    setError("");
    try {
      const r = await call({ action: "fix_queue", hold, refresh });
      setScanDone(`Done: ${n(r.held)} held, ${n(r.refreshed)} refreshed.`);
      setScan(null);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy("");
    }
  }

  if (!canReview) {
    return (
      <div className="view">
        <div className="notice danger">Only verification staff or a system admin can open ZeroBounce Results.</div>
      </div>
    );
  }

  const s = preview?.summary;
  const nothing = s && s.release + s.clear_only + s.will_move_held + s.will_pull_ads === 0;

  return (
    <div className="view">
      <Link href="/admin" className="btn btn-sm" style={{ marginBottom: 12, display: "inline-flex" }}>
        ← Back to Admin
      </Link>
      <div className="view-header">
        <div>
          <h1>ZeroBounce Results</h1>
          <p>
            Paste the addresses ZeroBounce marked <strong>valid</strong>. The emails that were held for those addresses go back in the queue with the coach's current name, and the matching Bounce Desk rows are
            cleared. You see a preview first and nothing changes until you press Apply.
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

      <div className="card" style={{ padding: "12px 14px", marginBottom: 16 }}>
        <h2 style={{ fontSize: 16, marginTop: 0 }}>1. Paste the valid addresses</h2>
        <textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          rows={8}
          placeholder="One address per line (or copied from your ZeroBounce file). Only the addresses ZeroBounce marked valid."
          style={{ width: "100%", border: "1px solid #dde1e7", borderRadius: 8, padding: "8px 10px", fontSize: 13, fontFamily: "inherit" }}
          aria-label="Valid email addresses"
        />
        <div style={{ margin: "8px 0", fontSize: 13 }}>
          <label style={{ display: "block", marginBottom: 4 }}>
            <input type="checkbox" checked={moveHeld} onChange={(e) => setMoveHeld(e.target.checked)} /> Held coach emails whose address is <strong>not</strong> on this list go to the Bounce Desk
          </label>
          <label style={{ display: "block" }}>
            <input type="checkbox" checked={pullAds} onChange={(e) => setPullAds(e.target.checked)} /> Queued Ask-the-AD emails whose address is <strong>not</strong> on this list come out of the queue and go to the Bounce Desk
          </label>
          <div style={{ fontSize: 12, color: "#697386", marginTop: 4 }}>Leave these unticked if your list only covers some of them.</div>
        </div>
        <button type="button" className="btn btn-primary" disabled={busy !== "" || text.trim().length < 5} onClick={runPreview}>
          {busy === "preview" ? "Checking…" : "Check the list (changes nothing)"}
        </button>
      </div>

      {s && (
        <div className="card" style={{ padding: "12px 14px", marginBottom: 16 }}>
          <h2 style={{ fontSize: 16, marginTop: 0 }}>2. Preview. Nothing has changed yet.</h2>
          <div style={{ fontSize: 14, lineHeight: 1.7 }}>
            <div>
              <strong>{n(s.listed)}</strong> addresses read from what you pasted.
            </div>
            <div>
              <strong>{n(s.release)}</strong> held emails will go back in the queue.
            </div>
            {s.clear_only > 0 && (
              <div>
                <strong>{n(s.clear_only)}</strong> Bounce Desk rows will be marked confirmed valid.
              </div>
            )}
            {s.blocked > 0 && (
              <div style={{ color: "#8a6100" }}>
                <strong>{n(s.blocked)}</strong> are on the list but stay held (reason shown below).
              </div>
            )}
            <div style={{ color: "#697386" }}>
              Not on the list: {n(s.held_not_listed)} held coach emails{moveHeld ? " (will go to the Bounce Desk)" : " (left alone)"}, {n(s.ad_not_listed)} queued AD emails{pullAds ? " (will be pulled and go to the Bounce Desk)" : " (left alone)"}. {n(s.ad_listed)} queued AD emails are on the list.
            </div>
          </div>

          <Group title="Going back in the queue" count={s.release} shown={preview.release.length} open>
            <Rows rows={preview.release} cols={[{ label: "School", get: schoolCell }, { label: "Coach", get: (r) => r.coach }, { label: "Address", get: (r) => r.address }]} />
          </Group>
          <Group title="Bounce Desk rows confirmed valid" count={s.clear_only} shown={preview.clear_only.length}>
            <Rows rows={preview.clear_only} cols={[{ label: "School", get: schoolCell }, { label: "Address", get: (r) => r.address }]} />
          </Group>
          <Group title="On the list but staying held" count={s.blocked} shown={preview.blocked.length} open>
            <Rows rows={preview.blocked} cols={[{ label: "School", get: schoolCell }, { label: "Address", get: (r) => r.address }, { label: "Why", get: (r) => r.why }]} />
          </Group>
          <Group title="Held coach emails not on the list" count={s.held_not_listed} shown={preview.held_not_listed.length}>
            <Rows rows={preview.held_not_listed} cols={[{ label: "School", get: schoolCell }, { label: "Address", get: (r) => r.address }]} />
          </Group>
          <Group title="Queued AD emails not on the list" count={s.ad_not_listed} shown={preview.ad_not_listed.length}>
            <Rows rows={preview.ad_not_listed} cols={[{ label: "School", get: schoolCell }, { label: "AD address", get: (r) => r.address }]} />
          </Group>
          <Group
            title="On your list but matched to nothing held or queued"
            count={s.unmatched}
            shown={preview.unmatched.length}
            note="Nothing to do for these: they are not held, not a queued AD email and have no open Bounce Desk row."
          >
            <div style={{ fontSize: 12.5, marginTop: 6, wordBreak: "break-all" }}>{preview.unmatched.join(", ")}</div>
          </Group>

          <div style={{ marginTop: 10 }}>
            <button type="button" className="btn btn-primary" disabled={busy !== "" || nothing} onClick={runApply}>
              {busy === "apply" ? "Applying…" : nothing ? "Nothing to apply" : "Apply"}
            </button>{" "}
            <button type="button" className="btn" disabled={busy !== ""} onClick={() => setPreview(null)}>
              Cancel
            </button>
          </div>
        </div>
      )}

      <div className="card" style={{ padding: "12px 14px", marginBottom: 16 }}>
        <h2 style={{ fontSize: 16, marginTop: 0 }}>Scan the queue for emails that no longer match the school</h2>
        <div style={{ fontSize: 13, color: "#697386", marginBottom: 8 }}>
          Looks at every queued email in a live campaign (test-mode campaigns are ignored) and compares it with the school's record today. An email aimed at an address the school no longer uses is held; if only a coach's name or phone changed, the saved details are refreshed. The daily sender and the Send button make this same check on every email, so this just tidies the queue ahead of time.
        </div>
        <button type="button" className="btn" disabled={busy !== ""} onClick={runScan}>
          {busy === "scan" ? "Scanning…" : "Scan the queue"}
        </button>
        {scanDone && <span style={{ marginLeft: 10, fontSize: 13 }}>{scanDone}</span>}
        {scan && (
          <div style={{ marginTop: 10, fontSize: 13.5 }}>
            <div>
              <strong>{n(scan.queued)}</strong> queued emails checked{scan.test_mode_ignored ? ` (${n(scan.test_mode_ignored)} in test-mode campaigns ignored)` : ""}. <strong>{n(scan.hold_count)}</strong> point at an old address or a changed situation.{" "}
              <strong>{n(scan.refresh_count)}</strong> only need the coach's details refreshed.
            </div>
            <Rows
              rows={scan.hold}
              cols={[
                { label: "School", get: (r) => `${r.school} (${r.state})` },
                { label: "Queued to", get: (r) => r.queued_to },
                { label: "School now", get: (r) => r.school_now || "(none)" },
                { label: "Why", get: (r) => r.why },
              ]}
            />
            {scan.hold_count > scan.hold.length && <div style={{ fontSize: 12, color: "#697386", marginTop: 4 }}>Showing the first {n(scan.hold.length)}. The buttons below cover all {n(scan.hold_count)}.</div>}
            <div style={{ display: "flex", gap: 8, marginTop: 10, flexWrap: "wrap" }}>
              <button type="button" className="btn btn-primary" disabled={busy !== "" || scan.hold_count === 0} onClick={() => runFix(true, false)}>
                Hold the {n(scan.hold_count)} until their new addresses are checked
              </button>
              <button type="button" className="btn" disabled={busy !== "" || scan.refresh_count === 0} onClick={() => runFix(false, true)}>
                Refresh details on the {n(scan.refresh_count)}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
