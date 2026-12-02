"use client";
import { useEffect, useRef, useState } from "react";
import { useParams } from "next/navigation";

// Public page behind the check-in email's buttons (no login). Lives outside app/(app)/ like
// app/submit-prospect. Nothing here changes a school record: the answer goes to a reviewer.
const FIELDS = [
  ["hc_first_name", "Head coach first name"],
  ["hc_last_name", "Head coach last name"],
  ["hc_email", "Coach email"],
  ["hc_cell", "Coach cell phone"],
  ["ad_name", "Athletic director name"],
  ["ad_email", "Athletic director email"],
];

const css = {
  page: { minHeight: "100vh", background: "#f4f5f7", padding: "24px 16px", fontFamily: "Arial, Helvetica, sans-serif", color: "#1c2330" },
  card: { maxWidth: 560, margin: "0 auto", background: "#fff", border: "1px solid #e3e6eb", borderRadius: 12, padding: 24 },
  h1: { fontSize: 22, margin: "0 0 4px" },
  sub: { fontSize: 14, color: "#666", margin: "0 0 18px" },
  label: { display: "block", fontSize: 13, color: "#555", margin: "12px 0 4px" },
  input: { width: "100%", boxSizing: "border-box", padding: "10px 12px", fontSize: 16, border: "1px solid #c9ced6", borderRadius: 8 },
  btn: { display: "inline-block", padding: "12px 18px", fontSize: 15, fontWeight: 600, borderRadius: 8, border: "1px solid #1c3d6e", background: "#1c3d6e", color: "#fff", cursor: "pointer", marginRight: 8, marginTop: 8 },
  btnGreen: { background: "#1f7a3d", borderColor: "#1f7a3d" },
  btnGhost: { background: "#fff", color: "#444", borderColor: "#c9ced6" },
  row: { display: "flex", gap: 12, fontSize: 15, padding: "6px 0", borderBottom: "1px solid #f0f1f4" },
  rowL: { color: "#666", width: 170, flexShrink: 0 },
  err: { background: "#fdecec", color: "#9b1c1c", padding: "10px 12px", borderRadius: 8, fontSize: 14, margin: "12px 0" },
};

export default function CheckinPage() {
  const { token } = useParams();
  const [state, setState] = useState("loading"); // loading | ready | invalid | done
  const [data, setData] = useState(null);
  const [mode, setMode] = useState("yes");
  const [form, setForm] = useState({});
  const [leftForm, setLeftForm] = useState({ new_coach_name: "", new_coach_email: "" });
  const [note, setNote] = useState("");
  const [name, setName] = useState("");
  const [website, setWebsite] = useState(""); // honeypot
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [doneKind, setDoneKind] = useState("");
  const [years, setYears] = useState([]);
  const [links, setLinks] = useState({});
  const [willEmail, setWillEmail] = useState(false);
  const [sheetNote, setSheetNote] = useState("");
  const [sheetBusy, setSheetBusy] = useState(false);
  const [sheetErr, setSheetErr] = useState("");
  const [sheetState, setSheetState] = useState("form"); // form | sent | skipped
  const shownAt = useRef(Date.now());

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const res = await fetch(`/api/public/checkin/${token}`);
        const j = await res.json();
        if (!alive) return;
        if (!res.ok) return setState("invalid");
        setData(j);
        setYears(Array.isArray(j.sheet_years) ? j.sheet_years : []);
        const f = {};
        for (const [k] of FIELDS) f[k] = j.snapshot?.[k] || "";
        setForm(f);
        const a = new URLSearchParams(window.location.search).get("a");
        setMode(a === "update" ? "update" : a === "left" ? "left" : "yes");
        shownAt.current = Date.now();
        setState("ready");
      } catch {
        if (alive) setState("invalid");
      }
    })();
    return () => {
      alive = false;
    };
  }, [token]);

  async function submit(kind) {
    setBusy(true);
    setErr("");
    try {
      let proposed = {};
      if (kind === "update") {
        for (const [k] of FIELDS) {
          const v = (form[k] || "").trim();
          if (v && v !== (data.snapshot?.[k] || "")) proposed[k] = v;
        }
      } else if (kind === "left") {
        proposed = { ...leftForm };
      }
      const res = await fetch(`/api/public/checkin/${token}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind, proposed, note, submitter_name: name, website, t: shownAt.current }),
      });
      const j = await res.json();
      if (!res.ok) throw new Error(j.error || "Something went wrong.");
      setDoneKind(kind);
      setState("done");
    } catch (e) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  }

  async function sendSheets() {
    setSheetBusy(true);
    setSheetErr("");
    try {
      const proposed = {};
      for (const y of years) if ((links[y] || "").trim()) proposed[`sheet_${y}`] = links[y].trim();
      if (willEmail) proposed.will_email = true;
      const res = await fetch(`/api/public/checkin/${token}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "sheets", proposed, note: sheetNote, submitter_name: name, website }),
      });
      const j = await res.json();
      if (!res.ok) throw new Error(j.error || "Something went wrong.");
      setSheetState("sent");
    } catch (e) {
      setSheetErr(e.message);
    } finally {
      setSheetBusy(false);
    }
  }

  if (state === "loading") return <div style={css.page}><div style={css.card}>Loading...</div></div>;
  if (state === "invalid")
    return (
      <div style={css.page}>
        <div style={css.card}>
          <h1 style={css.h1}>This link isn't valid</h1>
          <p style={css.sub}>It may have been copied incorrectly. Reply to the email and we'll sort it out.</p>
        </div>
      </div>
    );
  if (state === "done") {
    const yearsText = years.length > 1 ? `${years.slice(0, -1).join(", ")} and ${years[years.length - 1]}` : years.join("");
    return (
      <div style={css.page}>
        <div style={css.card}>
          <h1 style={css.h1}>Thank you, Coach.</h1>
          <p style={css.sub}>
            {doneKind === "confirm" ? "We've noted that your information is correct." : "We got your update and will review it shortly."}
          </p>

          {years.length > 0 && sheetState === "form" && (
            <div style={{ borderTop: "1px solid #eceef2", paddingTop: 16 }}>
              <h2 style={{ fontSize: 18, margin: "0 0 6px" }}>One more thing{doneKind === "left" ? " -- for the new head coach" : ""}</h2>
              <p style={{ fontSize: 14, color: "#444", margin: "0 0 8px" }}>
                {doneKind === "left"
                  ? `Please forward the email to the new head coach so they can send us their ${yearsText} prospect lists. If you still have lists yourself, you can add them here.`
                  : `If you keep a prospect list for the ${yearsText} classes, we'd love a copy. Small college programs use these lists to find players they would otherwise miss. Paste a link for each class you have (a Google Sheet or Drive file, Hudl, MaxPreps, anything that opens in a browser).`}
              </p>
              {years.map((y) => (
                <div key={y}>
                  <label style={css.label}>Class of {y} (optional)</label>
                  <input style={css.input} value={links[y] || ""} onChange={(e) => setLinks({ ...links, [y]: e.target.value })} placeholder="https://" inputMode="url" />
                </div>
              ))}
              <label style={{ ...css.label, display: "flex", alignItems: "center", gap: 8, marginTop: 14 }}>
                <input type="checkbox" checked={willEmail} onChange={(e) => setWillEmail(e.target.checked)} /> I'll email my lists instead (just reply to the email we sent, with the file attached)
              </label>
              <label style={css.label}>Anything we should know (optional)</label>
              <textarea style={{ ...css.input, minHeight: 60 }} value={sheetNote} onChange={(e) => setSheetNote(e.target.value)} maxLength={800} />
              {sheetErr && <div style={css.err}>{sheetErr}</div>}
              <button type="button" disabled={sheetBusy} style={css.btn} onClick={sendSheets}>{sheetBusy ? "Sending..." : "Send"}</button>
              <button type="button" disabled={sheetBusy} style={{ ...css.btn, ...css.btnGhost }} onClick={() => setSheetState("skipped")}>Not right now</button>
            </div>
          )}
          {sheetState === "sent" && <p style={{ ...css.sub, borderTop: "1px solid #eceef2", paddingTop: 16 }}>Thanks, we received your {years.length > 0 ? "list information" : "reply"}. If you have more, reply to our email any time.</p>}
          {sheetState === "skipped" && <p style={{ ...css.sub, borderTop: "1px solid #eceef2", paddingTop: 16 }}>No problem. You can always reply to our email with a list attached.</p>}
        </div>
      </div>
    );
  }

  const snap = data.snapshot || {};
  const where = [snap.school_name, [snap.city, snap.state].filter(Boolean).join(", ")].filter(Boolean).join(" -- ");
  const coachName = [snap.hc_first_name, snap.hc_last_name].filter(Boolean).join(" ");
  const shown = [
    ["Head football coach", coachName],
    ["Coach email", snap.hc_email],
    ["Coach cell", snap.hc_cell],
    ["Athletic director", snap.ad_name],
    ["AD email", snap.ad_email],
  ].filter(([, v]) => v);

  return (
    <div style={css.page}>
      <div style={css.card}>
        <h1 style={css.h1}>{snap.school_name || "Your school"}</h1>
        <p style={css.sub}>{[snap.city, snap.state].filter(Boolean).join(", ")}</p>
        {data.responded && <div style={{ ...css.err, background: "#eef5ff", color: "#1c3d6e" }}>We already have a reply from this link. You can send another if something else needs fixing.</div>}

        <div style={{ margin: "0 0 14px" }}>
          {shown.map(([l, v]) => (
            <div key={l} style={css.row}><span style={css.rowL}>{l}</span><strong>{v}</strong></div>
          ))}
        </div>

        <div>
          <button type="button" style={{ ...css.btn, ...(mode === "yes" ? css.btnGreen : css.btnGhost) }} onClick={() => setMode("yes")}>That's right</button>
          <button type="button" style={{ ...css.btn, ...(mode === "update" ? {} : css.btnGhost) }} onClick={() => setMode("update")}>Update it</button>
          <button type="button" style={{ ...css.btn, ...(mode === "left" ? {} : css.btnGhost) }} onClick={() => setMode("left")}>I'm no longer the coach</button>
        </div>

        {/* Honeypot: hidden from people. */}
        <input type="text" name="website" value={website} onChange={(e) => setWebsite(e.target.value)} tabIndex={-1} autoComplete="off" aria-hidden="true" style={{ position: "absolute", left: "-9999px", height: 0, width: 0, opacity: 0 }} />

        {mode === "yes" && (
          <div style={{ marginTop: 16 }}>
            <p style={{ fontSize: 15 }}>Everything above is correct for {where}.</p>
            <button type="button" disabled={busy} style={{ ...css.btn, ...css.btnGreen }} onClick={() => submit("confirm")}>{busy ? "Sending..." : "Yes, confirm"}</button>
          </div>
        )}

        {mode === "update" && (
          <div style={{ marginTop: 8 }}>
            {FIELDS.map(([k, label]) => (
              <div key={k}>
                <label style={css.label}>{label}</label>
                <input style={css.input} value={form[k] || ""} onChange={(e) => setForm({ ...form, [k]: e.target.value })} inputMode={k.includes("email") ? "email" : k === "hc_cell" ? "tel" : "text"} />
              </div>
            ))}
            <label style={css.label}>Anything else we should know (optional)</label>
            <textarea style={{ ...css.input, minHeight: 70 }} value={note} onChange={(e) => setNote(e.target.value)} maxLength={800} />
            <label style={css.label}>Your name (optional)</label>
            <input style={css.input} value={name} onChange={(e) => setName(e.target.value)} maxLength={200} />
            {err && <div style={css.err}>{err}</div>}
            <button type="button" disabled={busy} style={css.btn} onClick={() => submit("update")}>{busy ? "Sending..." : "Send my update"}</button>
          </div>
        )}

        {mode === "left" && (
          <div style={{ marginTop: 8 }}>
            <p style={{ fontSize: 15 }}>Thanks for telling us. If you know who took over, that helps.</p>
            <label style={css.label}>New head coach name (optional)</label>
            <input style={css.input} value={leftForm.new_coach_name} onChange={(e) => setLeftForm({ ...leftForm, new_coach_name: e.target.value })} />
            <label style={css.label}>New head coach email (optional)</label>
            <input style={css.input} value={leftForm.new_coach_email} onChange={(e) => setLeftForm({ ...leftForm, new_coach_email: e.target.value })} inputMode="email" />
            <label style={css.label}>Anything else (optional)</label>
            <textarea style={{ ...css.input, minHeight: 70 }} value={note} onChange={(e) => setNote(e.target.value)} maxLength={800} />
            <label style={css.label}>Your name (optional)</label>
            <input style={css.input} value={name} onChange={(e) => setName(e.target.value)} maxLength={200} />
            {err && <div style={css.err}>{err}</div>}
            <button type="button" disabled={busy} style={css.btn} onClick={() => submit("left")}>{busy ? "Sending..." : "Send"}</button>
          </div>
        )}
        {mode === "yes" && err && <div style={css.err}>{err}</div>}
      </div>
    </div>
  );
}
