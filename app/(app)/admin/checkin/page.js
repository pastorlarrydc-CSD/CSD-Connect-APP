"use client";

// Check-in Emails -- ask each head coach "is this still right for your school?" with one-click
// answers. Pick a state, preview who would get it and who is skipped (and why), send a test to
// yourself, then send in small batches. A new campaign starts in TEST MODE: "Send" only emails
// you and leaves every school queued. Nothing here changes a school record; coach replies wait
// on the Replies page for a reviewer's Apply or Dismiss.
//
// Data and sending go through /api/admin/checkin (reviewer-only).
import { useState, useEffect, useCallback, useRef } from "react";
import Link from "next/link";
import { getSupabaseBrowserClient } from "@/lib/supabase/client";
import { useAuth } from "@/lib/auth-context";

const STATES = "AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY".split(" ");
const SAVED_KEY = "csdCheckin:v1";
const n = (x) => Number(x || 0).toLocaleString("en-US");

function readSaved() {
  if (typeof window === "undefined") return {};
  try {
    return JSON.parse(window.localStorage.getItem(SAVED_KEY) || "{}") || {};
  } catch (_) {
    return {};
  }
}
function writeSaved(patch) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(SAVED_KEY, JSON.stringify({ ...readSaved(), ...patch }));
  } catch (_) {
    /* ignore */
  }
}

export default function CheckinPage() {
  const supabase = getSupabaseBrowserClient();
  const { profile } = useAuth();
  const canReview = profile?.role === "verifier" || profile?.role === "sysadmin";
  const saved = useRef(readSaved()).current;

  const [state, setState] = useState(saved.state || "");
  const [includeNR, setIncludeNR] = useState(false);
  const [name, setName] = useState("");
  const [fromEmail, setFromEmail] = useState(saved.fromEmail || "Larry DeVooght <larry@updates.collegiatesportsdata.com>");
  const [replyTo, setReplyTo] = useState(saved.replyTo || "recruiting@collegiatesportsdata.com");
  const [footer, setFooter] = useState(saved.footer || "");
  const [baseUrl, setBaseUrl] = useState(saved.baseUrl || "");
  const [subject, setSubject] = useState(saved.subject || "");
  const [intro, setIntro] = useState(saved.intro || "");

  const [preview, setPreview] = useState(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [campaigns, setCampaigns] = useState([]);
  const [pending, setPending] = useState(0);
  const [batch, setBatch] = useState(40);
  const [last, setLast] = useState({}); // campaign id -> last send result
  const [confirmLive, setConfirmLive] = useState({}); // campaign id -> checkbox
  const [requeue, setRequeue] = useState({}); // campaign id -> preview result

  useEffect(() => {
    if (!baseUrl && typeof window !== "undefined") setBaseUrl(window.location.origin);
  }, [baseUrl]);
  useEffect(() => writeSaved({ state, fromEmail, replyTo, footer, baseUrl, subject, intro }), [state, fromEmail, replyTo, footer, baseUrl, subject, intro]);

  const authedFetch = useCallback(
    async (url, init = {}) => {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      return fetch(url, { ...init, headers: { ...(init.headers || {}), Authorization: `Bearer ${session?.access_token}`, "Content-Type": "application/json" } });
    },
    [supabase]
  );

  async function call(action, extra = {}) {
    const res = await authedFetch("/api/admin/checkin", { method: "POST", body: JSON.stringify({ action, ...extra }) });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(j.error || "Something went wrong.");
    return j;
  }

  const loadList = useCallback(async () => {
    try {
      const j = await call("list");
      setCampaigns(j.campaigns || []);
      setPending(j.pending_responses || 0);
    } catch (e) {
      setError(e.message);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (canReview) loadList();
  }, [canReview, loadList]);

  async function doPreview() {
    setError("");
    setNotice("");
    setPreview(null);
    if (!state) return setError("Pick a state first.");
    setBusy("preview");
    try {
      setPreview(await call("preview", { state, include_needs_review: includeNR }));
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy("");
    }
  }

  async function doCreate() {
    setError("");
    setNotice("");
    setBusy("create");
    try {
      const j = await call("create", { state, include_needs_review: includeNR, name, subject, intro, from_email: fromEmail, reply_to: replyTo, footer_address: footer, base_url: baseUrl });
      setNotice(`Campaign created in test mode: ${n(j.will_send)} schools queued, ${n(j.skipped)} skipped. Send yourself a test next.`);
      setPreview(null);
      await loadList();
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy("");
    }
  }

  async function run(id, action, extra = {}, label) {
    setError("");
    setNotice("");
    setBusy(`${action}-${id}`);
    try {
      const j = await call(action, { campaign_id: id, ...extra });
      if (action === "test" || action === "send") {
        setLast((p) => ({ ...p, [id]: j }));
        if (j.sent_to) setNotice(`Sent ${j.sent} test email${j.sent === 1 ? "" : "s"} to ${j.sent_to}. Check your inbox (and spam).`);
      } else if (label) setNotice(label);
      await loadList();
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy("");
    }
  }

  async function checkCorrected(id) {
    setError("");
    setNotice("");
    setBusy(`requeue-${id}`);
    try {
      const j = await call("requeue_corrected", { campaign_id: id, dry_run: true });
      setRequeue((p) => ({ ...p, [id]: j }));
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy("");
    }
  }

  async function queueCorrected(id) {
    setError("");
    setNotice("");
    setBusy(`requeue-${id}`);
    try {
      const j = await call("requeue_corrected", { campaign_id: id, dry_run: false });
      setRequeue((p) => ({ ...p, [id]: null }));
      setNotice(`Queued ${n(j.queued)} corrected ${j.queued === 1 ? "address" : "addresses"} in "${j.campaign_name}" (${j.test_mode ? "test mode" : "LIVE"}). Find it below and send from there.`);
      await loadList();
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy("");
    }
  }

  if (!canReview) return <div className="view"><p>Only verification staff or a system admin can use Check-in Emails.</p></div>;

  const field = { width: "100%", boxSizing: "border-box" };
  return (
    <div className="view">
      <Link href="/admin" style={{ fontSize: 13 }}>← Back to Admin</Link>
      <div className="view-header">
        <div>
          <h1>Check-in Emails</h1>
          <p>
            Email each head coach their school's record with three buttons: Yes, that's right / Update it / I'm no longer the coach. A new campaign starts in test mode, so nothing reaches a coach until you turn real sending on.
          </p>
        </div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <Link href="/admin/checkin/schedule" className="btn btn-sm btn-gold">
            Send schedule
          </Link>
          <Link href="/admin/player-data" className="btn btn-sm btn-gold">
            Player data
          </Link>
          <Link href="/admin/checkin/responses" className="btn btn-sm btn-gold">
            Coach replies{pending ? ` (${n(pending)} waiting)` : ""}
          </Link>
        </div>
      </div>

      {error && <div className="notice danger" style={{ marginBottom: 12 }}>{error}</div>}
      {notice && <div className="notice info" style={{ marginBottom: 12 }}>{notice}</div>}

      <div className="card" style={{ padding: 16, marginBottom: 16 }}>
        <h3 style={{ marginTop: 0 }}>1. Pick a state and preview</h3>
        <div style={{ display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap" }}>
          <select value={state} onChange={(e) => setState(e.target.value)} style={{ padding: 8 }}>
            <option value="">Choose a state...</option>
            {STATES.map((s) => <option key={s} value={s}>{s}</option>)}
          </select>
          <label style={{ fontSize: 13 }}>
            <input type="checkbox" checked={includeNR} onChange={(e) => setIncludeNR(e.target.checked)} /> Include schools flagged Needs Review
          </label>
          <button type="button" className="btn btn-primary" disabled={busy === "preview"} onClick={doPreview}>{busy === "preview" ? "Checking..." : "Preview"}</button>
        </div>
        {preview && (
          <div style={{ marginTop: 14, fontSize: 14 }}>
            <strong>{n(preview.will_send)}</strong> of {n(preview.total)} {preview.state} schools would get the email; <strong>{n(preview.skipped)}</strong> are skipped.
            {preview.skip_counts.length > 0 && (
              <ul style={{ margin: "8px 0 0 18px" }}>
                {preview.skip_counts.map((s) => <li key={s.key}>{s.label}: {n(s.n)}</li>)}
              </ul>
            )}
            {preview.sample.length > 0 && (
              <div style={{ marginTop: 8, color: "#697386", fontSize: 13 }}>
                First few: {preview.sample.map((s) => `${s.school} → ${s.to}${s.field === "ad_email" ? " (AD)" : ""}`).join(" · ")}
              </div>
            )}
          </div>
        )}
      </div>

      <div className="card" style={{ padding: 16, marginBottom: 16 }}>
        <h3 style={{ marginTop: 0 }}>2. Message details</h3>
        <div className="form-field"><label>Sender (From)</label><input style={field} value={fromEmail} onChange={(e) => setFromEmail(e.target.value)} /></div>
        <div className="form-field"><label>Replies go to</label><input style={field} value={replyTo} onChange={(e) => setReplyTo(e.target.value)} /></div>
        <div className="form-field"><label>Mailing address for the footer (required for bulk email)</label><input style={field} value={footer} onChange={(e) => setFooter(e.target.value)} placeholder="Street, City, State ZIP" /></div>
        <div className="form-field"><label>Site address the buttons link to</label><input style={field} value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} /></div>
        <div className="form-field"><label>Subject (optional; {"{school}"}, {"{last}"} work)</label><input style={field} value={subject} onChange={(e) => setSubject(e.target.value)} placeholder="Coach {last}: is this still right for {school}?" /></div>
        <div className="form-field"><label>Opening paragraph (optional)</label><textarea style={{ ...field, minHeight: 70 }} value={intro} onChange={(e) => setIntro(e.target.value)} /></div>
        <div className="form-field"><label>Campaign name (optional)</label><input style={field} value={name} onChange={(e) => setName(e.target.value)} placeholder={state ? `${state} check-in` : ""} /></div>
        <button type="button" className="btn btn-gold" disabled={!state || busy === "create"} onClick={doCreate}>{busy === "create" ? "Creating..." : `Create ${state || ""} campaign (test mode)`}</button>
      </div>

      <h3>Campaigns</h3>
      {campaigns.length === 0 && <p style={{ color: "#697386" }}>No campaigns yet.</p>}
      {campaigns.map((c) => {
        const l = last[c.id];
        const live = !c.test_mode;
        return (
          <div key={c.id} className="card" style={{ padding: 16, marginBottom: 12, borderLeft: `4px solid ${live ? "#c2540a" : "#1e7145"}` }}>
            <div style={{ display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
              <div>
                <strong>{c.name}</strong>{" "}
                <span className="badge" style={{ color: live ? "#c2540a" : "#1e7145", background: live ? "#c2540a1a" : "#1e71451a" }}>{live ? "LIVE -- sends to coaches" : "TEST MODE -- sends only to you"}</span>{" "}
                <span className="badge">{c.status}</span>
              </div>
              <div style={{ fontSize: 13, color: "#697386" }}>{c.state_filter} · created {String(c.created_at).slice(0, 10)}</div>
            </div>
            <div style={{ fontSize: 14, margin: "8px 0" }}>
              Queued {n(c.counts.queued)} · Sent {n(c.counts.sent)} · Failed {n(c.counts.failed)} · Bounced {n(c.counts.bounced)} · Skipped {n(c.counts.skipped)} · Answered {n(c.answered)}
              {c.counts.sending > 0 && <span style={{ color: "#c2540a" }}> · {n(c.counts.sending)} stuck "sending"</span>}
            </div>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
              <button type="button" className="btn btn-sm" disabled={!!busy} onClick={() => run(c.id, "test")}>{busy === `test-${c.id}` ? "Sending..." : "Send a test to me"}</button>
              <button type="button" className="btn btn-sm btn-primary" disabled={!!busy || c.counts.queued === 0} onClick={() => run(c.id, "send", { limit: batch })}>
                {busy === `send-${c.id}` ? "Sending..." : live ? `Send next ${batch} to coaches` : "Send 3 samples to me"}
              </button>
              {live && (
                <label style={{ fontSize: 13 }}>
                  Batch <input type="number" min={1} max={80} value={batch} onChange={(e) => setBatch(Number(e.target.value) || 40)} style={{ width: 60 }} />
                </label>
              )}
              {live ? (
                <button type="button" className="btn btn-sm" disabled={!!busy} onClick={() => run(c.id, "set_test_mode", { test_mode: true }, "Back in test mode.")}>Back to test mode</button>
              ) : (
                <>
                  <label style={{ fontSize: 13 }}>
                    <input type="checkbox" checked={!!confirmLive[c.id]} onChange={(e) => setConfirmLive({ ...confirmLive, [c.id]: e.target.checked })} /> I checked the test email and want to send to real coaches
                  </label>
                  <button type="button" className="btn btn-sm btn-gold" disabled={!!busy || !confirmLive[c.id]} onClick={() => run(c.id, "set_test_mode", { test_mode: false, confirm: true }, "Real sending is ON for this campaign.")}>Turn on real sending</button>
                </>
              )}
              <button type="button" className="btn btn-sm" disabled={!!busy} onClick={() => run(c.id, "set_status", { status: c.status === "paused" ? "sending" : "paused" }, c.status === "paused" ? "Resumed." : "Paused.")}>{c.status === "paused" ? "Resume" : "Pause"}</button>
            </div>
            {(c.counts.bounced > 0 || c.counts.failed > 0) && (
              <div style={{ marginTop: 10 }}>
                <button type="button" className="btn btn-sm" disabled={!!busy} onClick={() => checkCorrected(c.id)}>
                  {busy === `requeue-${c.id}` ? "Checking..." : "Re-send corrected addresses"}
                </button>
                {requeue[c.id] && (
                  <div style={{ fontSize: 13, marginTop: 8, padding: 10, background: "#f4f5f7", borderRadius: 8 }}>
                    <div><strong>{n(requeue[c.id].ready.length)}</strong> ready to re-send (the email on file changed since it bounced)</div>
                    {requeue[c.id].ready.map((r) => (
                      <div key={r.send_id} style={{ color: "#3c4658" }}>• {r.school}: {r.old_email} → <strong>{r.new_email}</strong></div>
                    ))}
                    {requeue[c.id].waiting.length > 0 && (
                      <div style={{ marginTop: 6, color: "#8a6100" }}>
                        <strong>{n(requeue[c.id].waiting.length)}</strong> still waiting for a new address:
                        {requeue[c.id].waiting.map((r) => (
                          <div key={r.send_id}>• {r.school}: {r.why}{r.new_email ? ` (${r.new_email})` : ""}</div>
                        ))}
                      </div>
                    )}
                    {requeue[c.id].skipped.length > 0 && (
                      <div style={{ marginTop: 6, color: "#9b1c1c" }}>
                        Not eligible:
                        {requeue[c.id].skipped.map((r) => (
                          <div key={r.send_id}>• {r.school}: {r.why}</div>
                        ))}
                      </div>
                    )}
                    {requeue[c.id].ready.length > 0 && (
                      <button type="button" className="btn btn-sm btn-primary" style={{ marginTop: 8 }} disabled={!!busy} onClick={() => queueCorrected(c.id)}>
                        Queue these {n(requeue[c.id].ready.length)} in a corrections campaign
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}
            {l && (
              <div style={{ fontSize: 13, marginTop: 8, color: l.stopped || l.failed ? "#9b1c1c" : "#1e7145" }}>
                Last run ({l.mode}): sent {n(l.sent)}, failed {n(l.failed)}, skipped at the last check {n(l.skipped)}, still queued {n(l.remaining)}.
                {l.stopped && <> Stopped: {l.stopped}</>}
                {l.errors?.length > 0 && !l.stopped && <> First error: {l.errors[0]}</>}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
