"use client";
import { useEffect, useRef, useState } from "react";
import { useParams } from "next/navigation";
import Handoff from "./Handoff";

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
  const [mode, setMode] = useState("sheet");
  const [form, setForm] = useState({});
  const [leftForm, setLeftForm] = useState({ new_coach_name: "", new_coach_email: "" });
  const [note, setNote] = useState("");
  const [name, setName] = useState("");
  const [website, setWebsite] = useState(""); // honeypot
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [doneKind, setDoneKind] = useState("");
  const [years, setYears] = useState([]);
  const [link, setLink] = useState("");
  const [sheetBusy, setSheetBusy] = useState(false);
  const [sheetErr, setSheetErr] = useState("");
  const [sheetState, setSheetState] = useState("form"); // form | sent | emailing | skipped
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
        setMode(a === "update" ? "update" : a === "left" ? "left" : a === "yes" ? "yes" : "sheet");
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

  async function sendSheets(emailInstead) {
    setSheetErr("");
    const proposed = {};
    if (emailInstead) proposed.will_email = true;
    else if (link.trim()) proposed.sheet_link = link.trim();
    else {
      setSheetErr("Paste a link above, or choose \"I'll email it instead\".");
      return;
    }
    setSheetBusy(true);
    try {
      const res = await fetch(`/api/public/checkin/${token}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "sheets", proposed, note: "", submitter_name: name, website }),
      });
      const j = await res.json();
      if (!res.ok) throw new Error(j.error || "Something went wrong.");
      setSheetState(emailInstead ? "emailing" : "sent");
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
  // The "Ask the AD" email has its own page (see Handoff.js).
  if (data?.snapshot?.mode === "ad_ask") return <Handoff token={token} data={data} />;
  if (state === "done") {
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
                  ? `Please forward our email to the new head coach so they can send us their list of 2027 seniors and 2028 juniors. If you still have your list, you can send it here.`
                  : `Your seniors come first, Coach. Send us your list of 2027 seniors, and add your 2028 juniors while you're at it. College coaches are building their 2028 boards right now and are still looking for 2027 players. One list is perfect.`}
              </p>
              <label style={css.label}>Link to your list (Google Sheet, Drive file, or any link that opens in a browser)</label>
              <input style={css.input} value={link} onChange={(e) => setLink(e.target.value)} placeholder="https://" inputMode="url" />
              {sheetErr && <div style={css.err}>{sheetErr}</div>}
              <button type="button" disabled={sheetBusy} style={css.btn} onClick={() => sendSheets(false)}>{sheetBusy ? "Sending..." : "Send my list"}</button>
              <button type="button" disabled={sheetBusy} style={{ ...css.btn, ...css.btnGhost }} onClick={() => sendSheets(true)}>I'll email it instead</button>
            </div>
          )}
          {sheetState === "sent" && <p style={{ ...css.sub, borderTop: "1px solid #eceef2", paddingTop: 16 }}>Thank you, we received your list. If you have anything else, just reply to our email.</p>}
          {sheetState === "emailing" && <p style={{ ...css.sub, borderTop: "1px solid #eceef2", paddingTop: 16 }}>Thank you. Just reply to the email we sent you and attach your list.</p>}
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

  const sheetBlock = (
    <div>
      <h1 style={css.h1}>Send us your list, Coach</h1>
      <p style={css.sub}>{[snap.school_name, [snap.city, snap.state].filter(Boolean).join(", ")].filter(Boolean).join(" -- ")}</p>
      {sheetState === "sent" && (
        <div style={{ background: "#eef8f0", border: "1px solid #cfe8d6", borderRadius: 10, padding: 16, fontSize: 16 }}>
          <strong>Thank you, Coach.</strong> We received your list. If you have anything else, just reply to our email.
        </div>
      )}
      {sheetState === "emailing" && (
        <div style={{ background: "#eef8f0", border: "1px solid #cfe8d6", borderRadius: 10, padding: 16, fontSize: 16 }}>
          <strong>Thank you, Coach.</strong> Just reply to the email we sent you and attach your list. Your contact info on the sheet is all we need.
        </div>
      )}
      {sheetState === "form" && (
        <div>
          <p style={{ fontSize: 15, color: "#333", margin: "0 0 8px" }}>
            Your seniors come first, Coach. Send us your list of 2027 seniors, and add your 2028 juniors while you're at it. College coaches are building their 2028 boards right now and are still looking for 2027 players. One list is perfect.
          </p>
          <label style={css.label}>Link to your list (Google Sheet, Drive file, or any link that opens in a browser)</label>
          <input style={css.input} value={link} onChange={(e) => setLink(e.target.value)} placeholder="https://" inputMode="url" />
          {sheetErr && <div style={css.err}>{sheetErr}</div>}
          <button type="button" disabled={sheetBusy} style={{ ...css.btn, ...css.btnGreen }} onClick={() => sendSheets(false)}>{sheetBusy ? "Sending..." : "Send my list"}</button>
          <button type="button" disabled={sheetBusy} style={{ ...css.btn, ...css.btnGhost }} onClick={() => sendSheets(true)}>I'll email it instead</button>
          <p style={{ fontSize: 13, color: "#666", margin: "14px 0 0" }}>No link? Just reply to our email with your file attached.</p>
        </div>
      )}
    </div>
  );

  const contactBlock = (
    <div>
      <p style={{ fontSize: 13, color: "#666", margin: "0 0 6px" }}>What we have on file for you:</p>
      <div style={{ margin: "0 0 10px" }}>
        {shown.map(([l, v]) => (
          <div key={l} style={{ ...css.row, fontSize: 13, padding: "3px 0" }}><span style={{ ...css.rowL, width: 140 }}>{l}</span><span>{v}</span></div>
        ))}
      </div>
    </div>
  );

  if (mode === "sheet") {
    return (
      <div style={css.page}>
        <div style={css.card}>
          {data.responded && sheetState === "form" && <div style={{ ...css.err, background: "#eef5ff", color: "#1c3d6e" }}>We already have a reply from this link. You can send another if you have more.</div>}
          {sheetBlock}
          {/* Honeypot: hidden from people. */}
          <input type="text" name="website" value={website} onChange={(e) => setWebsite(e.target.value)} tabIndex={-1} autoComplete="off" aria-hidden="true" style={{ position: "absolute", left: "-9999px", height: 0, width: 0, opacity: 0 }} />
          <div style={{ borderTop: "1px solid #eceef2", marginTop: 20, paddingTop: 14 }}>
            {contactBlock}
            <p style={{ fontSize: 13, color: "#666", margin: 0 }}>
              Still right?{" "}
              <a href="#" style={{ color: "#1c3d6e" }} onClick={(e) => { e.preventDefault(); setMode("yes"); }}>Yes</a>
              {" | "}
              <a href="#" style={{ color: "#1c3d6e" }} onClick={(e) => { e.preventDefault(); setMode("update"); }}>Something changed</a>
              {" | "}
              <a href="#" style={{ color: "#1c3d6e" }} onClick={(e) => { e.preventDefault(); setMode("left"); }}>I'm no longer the coach</a>
            </p>
          </div>
        </div>
      </div>
    );
  }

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
