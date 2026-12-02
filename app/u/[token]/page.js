"use client";
import { useEffect, useState } from "react";
import { useParams } from "next/navigation";

// Public unsubscribe page for the check-in email. A button (not a bare link) does the work, so
// mail scanners that open links can't unsubscribe someone by accident.
export default function UnsubscribePage() {
  const { token } = useParams();
  const [state, setState] = useState("loading"); // loading | ready | done | invalid
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  useEffect(() => {
    (async () => {
      try {
        const res = await fetch(`/api/public/unsubscribe/${token}`);
        const j = await res.json();
        if (!res.ok) return setState("invalid");
        setEmail(j.email || "");
        setState(j.done ? "done" : "ready");
      } catch {
        setState("invalid");
      }
    })();
  }, [token]);

  async function go() {
    setBusy(true);
    setErr("");
    try {
      const res = await fetch(`/api/public/unsubscribe/${token}`, { method: "POST" });
      if (!res.ok) throw new Error("Something went wrong. Please try again.");
      setState("done");
    } catch (e) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  }

  const wrap = { minHeight: "100vh", background: "#f4f5f7", padding: "24px 16px", fontFamily: "Arial, Helvetica, sans-serif", color: "#1c2330" };
  const card = { maxWidth: 480, margin: "0 auto", background: "#fff", border: "1px solid #e3e6eb", borderRadius: 12, padding: 24 };
  return (
    <div style={wrap}>
      <div style={card}>
        {state === "loading" && <p>Loading...</p>}
        {state === "invalid" && (<><h1 style={{ fontSize: 22, margin: "0 0 8px" }}>This link isn't valid</h1><p>Reply to the email and we'll take you off the list.</p></>)}
        {state === "ready" && (
          <>
            <h1 style={{ fontSize: 22, margin: "0 0 8px" }}>Unsubscribe</h1>
            <p style={{ fontSize: 15 }}>Stop Collegiate Sports Data emails to {email}?</p>
            {err && <p style={{ color: "#9b1c1c" }}>{err}</p>}
            <button type="button" disabled={busy} onClick={go} style={{ padding: "12px 18px", fontSize: 15, fontWeight: 600, borderRadius: 8, border: "1px solid #1c3d6e", background: "#1c3d6e", color: "#fff", cursor: "pointer" }}>{busy ? "Working..." : "Yes, unsubscribe me"}</button>
          </>
        )}
        {state === "done" && (<><h1 style={{ fontSize: 22, margin: "0 0 8px" }}>You're unsubscribed</h1><p style={{ fontSize: 15 }}>We won't email {email || "this address"} again.</p></>)}
      </div>
    </div>
  );
}
