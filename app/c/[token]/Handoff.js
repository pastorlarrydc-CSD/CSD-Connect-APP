"use client";
import { useRef, useState } from "react";

// The page behind the "Ask the AD" email (public, no login). The athletic director -- or the coach,
// if the AD forwards the email -- says who the head football coach is and which email they use.
// Nothing here changes a school record: the answer goes to a reviewer (Bounce Desk / Replies page).
const css = {
  page: { minHeight: "100vh", background: "#f4f5f7", padding: "24px 16px", fontFamily: "Arial, Helvetica, sans-serif", color: "#1c2330" },
  card: { maxWidth: 560, margin: "0 auto", background: "#fff", border: "1px solid #e3e6eb", borderRadius: 12, padding: 24 },
  h1: { fontSize: 22, margin: "0 0 4px" },
  sub: { fontSize: 14, color: "#666", margin: "0 0 16px" },
  label: { display: "block", fontSize: 13, color: "#555", margin: "12px 0 4px" },
  input: { width: "100%", boxSizing: "border-box", padding: "10px 12px", fontSize: 16, border: "1px solid #c9ced6", borderRadius: 8 },
  btn: { display: "inline-block", padding: "12px 18px", fontSize: 15, fontWeight: 600, borderRadius: 8, border: "1px solid #1c3d6e", background: "#1c3d6e", color: "#fff", cursor: "pointer", marginRight: 8, marginTop: 8, textDecoration: "none" },
  btnGreen: { background: "#1f7a3d", borderColor: "#1f7a3d" },
  btnGhost: { background: "#fff", color: "#444", borderColor: "#c9ced6" },
  err: { background: "#fdecec", color: "#9b1c1c", padding: "10px 12px", borderRadius: 8, fontSize: 14, margin: "12px 0" },
  note: { background: "#eef5ff", color: "#1c3d6e", padding: "10px 12px", borderRadius: 8, fontSize: 14, margin: "0 0 14px" },
};

export default function Handoff({ token, data }) {
  const snap = data.snapshot || {};
  const startsAsCoach = typeof window !== "undefined" && new URLSearchParams(window.location.search).get("by") === "coach";
  const [who, setWho] = useState(startsAsCoach ? "coach" : "ad");
  const [first, setFirst] = useState(snap.vacant ? "" : snap.hc_first_name || "");
  const [last, setLast] = useState(snap.vacant ? "" : snap.hc_last_name || "");
  const [email, setEmail] = useState("");
  const [cell, setCell] = useState("");
  const [xHandle, setXHandle] = useState("");
  const [fbLink, setFbLink] = useState("");
  const [igLink, setIgLink] = useState("");
  const [noFootball, setNoFootball] = useState(false);
  const [name, setName] = useState("");
  const [note, setNote] = useState("");
  const [website, setWebsite] = useState(""); // honeypot
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [done, setDone] = useState("");
  const [copied, setCopied] = useState(false);
  const [link, setLink] = useState("");
  const [sheetState, setSheetState] = useState("form");
  const [sheetErr, setSheetErr] = useState("");
  const shownAt = useRef(Date.now());

  const school = snap.school_name || "your school";
  const where = [snap.city, snap.state].filter(Boolean).join(", ");
  const coachOnFile = snap.vacant ? "" : [snap.hc_first_name, snap.hc_last_name].filter(Boolean).join(" ");
  const dead = snap.vacant ? "" : String(snap.bounced_email || "").toLowerCase();
  const asCoach = who === "coach";
  const noEmail = Boolean(snap.no_email) && !snap.vacant && Boolean(coachOnFile);
  const forwardUrl = typeof window !== "undefined" ? `${window.location.origin}/c/${token}?by=coach` : "";
  const mailto = `mailto:?subject=${encodeURIComponent(`${school}: your football contact info`)}&body=${encodeURIComponent(
    `Coach,\n\nCollegiate Sports Data keeps the directory college coaches use to find high school football players. Please take one minute to tell them the best email to reach you:\n\n${forwardUrl}\n`
  )}`;

  async function submit() {
    setErr("");
    const e = email.trim().toLowerCase();
    if (!noFootball) {
      if (!e) return setErr("Please enter the head coach's email address.");
      if (!/^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(e)) return setErr("That email address doesn't look right.");
      if (dead && e === dead) return setErr("That is the address that didn't work. Is there another email the coach checks?");
    }
    const proposed = { submitted_by: who };
    if (!noFootball) {
      proposed.hc_email = e;
      if (first.trim() && first.trim() !== (snap.hc_first_name || "")) proposed.hc_first_name = first.trim();
      if (last.trim() && last.trim() !== (snap.hc_last_name || "")) proposed.hc_last_name = last.trim();
      if (cell.trim()) proposed.hc_cell = cell.trim();
      if (xHandle.trim()) proposed.hc_twitter = xHandle.trim();
      if (fbLink.trim()) proposed.hc_facebook = fbLink.trim();
      if (igLink.trim()) proposed.hc_instagram = igLink.trim();
    }
    setBusy(true);
    try {
      const res = await fetch(`/api/public/checkin/${token}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: noFootball ? "nofootball" : "update", proposed, note, submitter_name: name, website, t: shownAt.current }),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(j.error || "Something went wrong.");
      setDone(noFootball ? "nofootball" : "contact");
    } catch (x) {
      setErr(x.message);
    } finally {
      setBusy(false);
    }
  }

  async function sendList(emailInstead) {
    setSheetErr("");
    const proposed = {};
    if (emailInstead) proposed.will_email = true;
    else if (link.trim()) proposed.sheet_link = link.trim();
    else return setSheetErr("Paste a link above, or choose \"I'll email it instead\".");
    try {
      const res = await fetch(`/api/public/checkin/${token}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "sheets", proposed, note: "", submitter_name: name, website }),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(j.error || "Something went wrong.");
      setSheetState(emailInstead ? "emailing" : "sent");
    } catch (x) {
      setSheetErr(x.message);
    }
  }

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(forwardUrl);
      setCopied(true);
    } catch {
      window.prompt("Copy this link:", forwardUrl);
    }
  }

  if (done) {
    return (
      <div style={css.page}>
        <div style={css.card}>
          <h1 style={css.h1}>Thank you{asCoach ? ", Coach" : ""}.</h1>
          <p style={css.sub}>
            {done === "nofootball"
              ? `We've noted that ${school} isn't playing football this season. We'll take it from here.`
              : "We have it. We'll check it and update our records shortly."}
          </p>

          {done === "contact" && !asCoach && (
            <div style={{ borderTop: "1px solid #eceef2", paddingTop: 14 }}>
              <p style={{ fontSize: 14, color: "#444", margin: "0 0 4px" }}>
                One optional thing: coaches often like to add their own details, such as a cell number or the email they prefer. Pass this along if you'd like.
              </p>
              <a href={mailto} style={{ ...css.btn, ...css.btnGhost }}>Email this to your coach</a>
              <button type="button" style={{ ...css.btn, ...css.btnGhost }} onClick={copyLink}>{copied ? "Link copied" : "Copy link"}</button>
            </div>
          )}

          {done === "contact" && asCoach && sheetState === "form" && (
            <div style={{ borderTop: "1px solid #eceef2", paddingTop: 14 }}>
              <h2 style={{ fontSize: 18, margin: "0 0 6px" }}>One more thing, Coach</h2>
              <p style={{ fontSize: 14, color: "#444", margin: "0 0 8px" }}>
                Send us your list of 2027 seniors, and add your 2028 juniors while you're at it. College coaches are building their 2028 boards right now and are still looking for 2027 players. One list is perfect.
              </p>
              <label style={css.label}>Link to your list (Google Sheet, Drive file, or any link that opens in a browser)</label>
              <input style={css.input} value={link} onChange={(e) => setLink(e.target.value)} placeholder="https://" inputMode="url" />
              {sheetErr && <div style={css.err}>{sheetErr}</div>}
              <button type="button" style={css.btn} onClick={() => sendList(false)}>Send my list</button>
              <button type="button" style={{ ...css.btn, ...css.btnGhost }} onClick={() => sendList(true)}>I'll email it instead</button>
            </div>
          )}
          {sheetState === "sent" && <p style={{ ...css.sub, borderTop: "1px solid #eceef2", paddingTop: 14 }}>Thank you, we received your list.</p>}
          {sheetState === "emailing" && <p style={{ ...css.sub, borderTop: "1px solid #eceef2", paddingTop: 14 }}>Thank you. Just reply to the email we sent and attach your list.</p>}
        </div>
      </div>
    );
  }

  return (
    <div style={css.page}>
      <div style={css.card}>
        <h1 style={css.h1}>{asCoach ? "What's the best email to reach you, Coach?" : noEmail ? `What email does Coach ${snap.hc_last_name} check?` : "Who is the head football coach?"}</h1>
        <p style={css.sub}>{[school, where].filter(Boolean).join(" -- ")}</p>
        {data.responded && <div style={css.note}>We already have an answer from this link. You can send another if something changed.</div>}

        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 4 }}>
          <button type="button" style={{ ...css.btn, marginTop: 0, ...(asCoach ? css.btnGhost : css.btnGreen) }} onClick={() => setWho("ad")}>I'm the AD or school staff</button>
          <button type="button" style={{ ...css.btn, marginTop: 0, ...(asCoach ? css.btnGreen : css.btnGhost) }} onClick={() => setWho("coach")}>I'm the head football coach</button>
        </div>

        {noEmail && !asCoach && (
          <p style={{ fontSize: 13, color: "#666", margin: "12px 0 0" }}>
            We have <strong>{coachOnFile}</strong> listed as head coach, but no email address for them. If someone else is the head coach this season, change the name below.
          </p>
        )}
        {coachOnFile && dead && (
          <p style={{ fontSize: 13, color: "#666", margin: "12px 0 0" }}>
            We had {coachOnFile} at <strong>{dead}</strong>, and that address didn't work.
          </p>
        )}

        {/* Honeypot: hidden from people. */}
        <input type="text" name="website" value={website} onChange={(e) => setWebsite(e.target.value)} tabIndex={-1} autoComplete="off" aria-hidden="true" style={{ position: "absolute", left: "-9999px", height: 0, width: 0, opacity: 0 }} />

        {!noFootball && (
          <div>
            <div style={{ display: "flex", gap: 10 }}>
              <div style={{ flex: 1 }}>
                <label style={css.label}>{asCoach ? "Your first name" : "Coach first name"}</label>
                <input style={css.input} value={first} onChange={(e) => setFirst(e.target.value)} maxLength={80} />
              </div>
              <div style={{ flex: 1 }}>
                <label style={css.label}>{asCoach ? "Your last name" : "Coach last name"}</label>
                <input style={css.input} value={last} onChange={(e) => setLast(e.target.value)} maxLength={80} />
              </div>
            </div>
            <label style={css.label}>{asCoach ? "The email you check (personal is fine)" : "Coach's email (personal is fine)"}</label>
            <input style={{ ...css.input, borderColor: "#1f7a3d", borderWidth: 2 }} value={email} onChange={(e) => setEmail(e.target.value)} inputMode="email" autoComplete="email" placeholder="name@gmail.com" />
            <label style={css.label}>{asCoach ? "Your cell phone (optional)" : "Coach's cell phone (optional)"}</label>
            <input style={css.input} value={cell} onChange={(e) => setCell(e.target.value)} inputMode="tel" maxLength={40} />
            <details style={{ margin: "12px 0 0" }}>
              <summary style={{ fontSize: 13, color: "#1c3d6e", cursor: "pointer" }}>{asCoach ? "Optional: add your X, Facebook or Instagram so college coaches can find you" : "Optional: add the coach's X, Facebook or Instagram"}</summary>
              <label style={css.label}>{asCoach ? "Your X (Twitter) handle" : "Coach's X (Twitter) handle"}</label>
              <input style={css.input} value={xHandle} onChange={(e) => setXHandle(e.target.value)} placeholder="@CoachName" autoCapitalize="none" maxLength={120} />
              <label style={css.label}>{asCoach ? "Your Facebook page or profile link" : "Coach's Facebook page or profile link"}</label>
              <input style={css.input} value={fbLink} onChange={(e) => setFbLink(e.target.value)} placeholder="facebook.com/..." inputMode="url" autoCapitalize="none" maxLength={300} />
              <label style={css.label}>{asCoach ? "Your Instagram handle or link" : "Coach's Instagram handle or link"}</label>
              <input style={css.input} value={igLink} onChange={(e) => setIgLink(e.target.value)} placeholder="@CoachName or instagram.com/..." autoCapitalize="none" maxLength={300} />
            </details>
          </div>
        )}

        <label style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 14, margin: "16px 0 0", cursor: "pointer" }}>
          <input type="checkbox" checked={noFootball} onChange={(e) => setNoFootball(e.target.checked)} />
          {school} isn't playing football this season
        </label>

        <label style={css.label}>Anything else we should know (optional)</label>
        <textarea style={{ ...css.input, minHeight: 60 }} value={note} onChange={(e) => setNote(e.target.value)} maxLength={800} />
        <label style={css.label}>Your name (optional)</label>
        <input style={css.input} value={name} onChange={(e) => setName(e.target.value)} maxLength={200} />

        {err && <div style={css.err}>{err}</div>}
        <button type="button" disabled={busy} style={{ ...css.btn, ...css.btnGreen }} onClick={submit}>{busy ? "Sending..." : "Send"}</button>
        <p style={{ fontSize: 12, color: "#888", margin: "14px 0 0" }}>We use this only to reach the head football coach about Collegiate Sports Data's high school football directory.</p>
      </div>
    </div>
  );
}
