"use client";
import { useState, useRef } from "react";
import Link from "next/link";
import { getSupabaseBrowserClient } from "@/lib/supabase/client";
import { useAuth } from "@/lib/auth-context";
import { parseBio } from "@/lib/prospectBio";

// Add a prospect from the text copied off a player's public X profile. The person pastes the profile text, the page
// reads out the recruiting facts (class year, position, size, GPA, email, cell, Hudl link), and the person checks
// them, picks the school and saves. Nothing is fetched from X: only the pasted text is read.

const EMPTY = {
  athlete_name: "",
  x_profile: "",
  grad_year: "",
  position: "",
  height: "",
  weight: "",
  gpa: "",
  athlete_email: "",
  athlete_cell: "",
  hudl_url: "",
  city: "",
  state: "",
};

const today = () => new Date().toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });

export default function PasteBioPage() {
  const supabase = getSupabaseBrowserClient();
  const { user, profile } = useAuth();
  const debounceRef = useRef(null);

  const [pasted, setPasted] = useState("");
  const [form, setForm] = useState(EMPTY);
  const [hints, setHints] = useState(null);
  const [read, setRead] = useState(false);

  const [schoolQuery, setSchoolQuery] = useState("");
  const [schoolResults, setSchoolResults] = useState([]);
  const [selectedSchool, setSelectedSchool] = useState(null);

  const [source, setSource] = useState("");
  const [guardianOk, setGuardianOk] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [dupes, setDupes] = useState([]);
  const [saved, setSaved] = useState(null);

  const canAdd = profile?.role === "verifier" || profile?.role === "sysadmin";
  const set = (k, v) => setForm((f) => ({ ...f, [k]: v }));

  function searchSchools(value, stateOverride) {
    setSchoolQuery(value);
    setSelectedSchool(null);
    if (debounceRef.current) clearTimeout(debounceRef.current);
    if (value.trim().length < 2) {
      setSchoolResults([]);
      return;
    }
    debounceRef.current = setTimeout(async () => {
      const st = String(stateOverride !== undefined ? stateOverride : form.state || "").trim().toUpperCase();
      let q = supabase.from("schools").select("id,name,city,state").eq("is_closed", false).ilike("name", `%${value.trim()}%`);
      if (/^[A-Z]{2}$/.test(st)) q = q.eq("state", st);
      const { data } = await q.order("name", { ascending: true }).limit(10);
      setSchoolResults(data || []);
    }, 250);
  }

  function pickSchool(s) {
    setSelectedSchool(s);
    setSchoolQuery(`${s.name} — ${s.city}, ${s.state}`);
    setSchoolResults([]);
    setDupes([]);
  }

  function readIt() {
    setError("");
    setSaved(null);
    setDupes([]);
    const out = parseBio(pasted);
    setForm({ ...EMPTY, ...out.fields });
    setHints(out.hints);
    setRead(true);
    setSelectedSchool(null);
    setSource(`Public X bio (${today()})${out.hints.coach_tag ? `, HC tag @${out.hints.coach_tag}` : ""}`);
    if (out.hints.school_guess) searchSchools(out.hints.school_guess, out.fields.state);
    else {
      setSchoolQuery("");
      setSchoolResults([]);
    }
  }

  function startOver() {
    setPasted("");
    setForm(EMPTY);
    setHints(null);
    setRead(false);
    setSelectedSchool(null);
    setSchoolQuery("");
    setSchoolResults([]);
    setSource("");
    setGuardianOk(false);
    setError("");
    setDupes([]);
    setSaved(null);
  }

  async function findDuplicates() {
    const found = [];
    const handle = form.x_profile.trim();
    const email = form.athlete_email.trim().toLowerCase();
    if (handle) {
      const { data } = await supabase.from("prospects").select("id,athlete_name,grad_year,position").ilike("x_profile", handle.startsWith("@") ? handle : `@${handle}`).limit(3);
      (data || []).forEach((r) => found.push({ ...r, why: "same X handle" }));
    }
    if (email) {
      const { data } = await supabase.from("prospects").select("id,athlete_name,grad_year,position").ilike("athlete_email", email).limit(3);
      (data || []).forEach((r) => {
        if (!found.some((f) => f.id === r.id)) found.push({ ...r, why: "same email" });
      });
    }
    if (selectedSchool?.id && form.athlete_name.trim()) {
      const { data } = await supabase.rpc("find_similar_prospects", {
        p_school_id: selectedSchool.id,
        p_athlete_name: form.athlete_name.trim(),
        p_grad_year: form.grad_year ? parseInt(form.grad_year, 10) : null,
      });
      (data || []).forEach((r) => {
        if (!found.some((f) => f.id === r.id)) found.push({ id: r.id, athlete_name: r.athlete_name, grad_year: r.grad_year, position: r.position, why: "similar name at this school" });
      });
    }
    return found;
  }

  async function save(skipCheck) {
    setError("");
    if (!form.athlete_name.trim()) return setError("Type the player's name first.");
    setSaving(true);
    try {
      if (!skipCheck) {
        const found = await findDuplicates();
        if (found.length) {
          setDupes(found);
          return;
        }
      }
      const handle = form.x_profile.trim().replace(/^@/, "");
      const validHandle = /^[A-Za-z0-9_]{1,15}$/.test(handle);
      const row = {
        submitted_by: user.id,
        athlete_name: form.athlete_name.trim(),
        grad_year: form.grad_year ? parseInt(form.grad_year, 10) || null : null,
        position: form.position.trim() || null,
        height: form.height.trim() || null,
        weight: form.weight.trim() || null,
        gpa: form.gpa ? parseFloat(form.gpa) || null : null,
        athlete_email: form.athlete_email.trim().toLowerCase() || null,
        athlete_cell: form.athlete_cell.trim() || null,
        city: form.city.trim() || null,
        state: form.state.trim().toUpperCase() || null,
        school_id: selectedSchool?.id || null,
        hudl_url: form.hudl_url.trim() || null,
        x_url: validHandle ? `https://x.com/${handle}` : null,
        x_profile: validHandle ? `@${handle}` : null,
        guardian_authorized: guardianOk,
        sheet_source: source.trim() || null,
      };
      const { data, error: err } = await supabase.from("prospects").insert(row).select("id").single();
      if (err) throw err;
      setSaved({ id: data.id, name: row.athlete_name, linked: Boolean(selectedSchool) });
      setDupes([]);
    } catch (e) {
      setError(e.message || "Could not save this prospect.");
    } finally {
      setSaving(false);
    }
  }

  if (!canAdd) {
    return (
      <div className="view">
        <div className="notice danger">Adding prospects from a pasted bio is limited to Verification Staff and System Admins.</div>
      </div>
    );
  }

  const field = (label, key, placeholder, extra = {}) => (
    <div className="form-field" key={key}>
      <label>{label}</label>
      <input value={form[key]} onChange={(e) => set(key, e.target.value)} placeholder={placeholder} {...extra} />
    </div>
  );

  return (
    <div className="view">
      <Link href="/prospects" className="btn btn-sm" style={{ marginBottom: 12, display: "inline-flex" }}>
        ← Back to Prospects
      </Link>
      <div className="view-header">
        <div>
          <h1>Add a Prospect from an X Bio</h1>
          <p>Copy the text of a player's public X profile, paste it here, and the page reads out the recruiting details. Nothing is saved until you check it and press Save.</p>
        </div>
      </div>

      {saved && (
        <div className="notice" style={{ marginBottom: 14 }}>
          Saved {saved.name}.{" "}
          <Link href={`/prospects/${saved.id}`}>Open the prospect</Link>
          {!saved.linked && " It is not linked to a school yet; you can link it from the prospect page."}{" "}
          <button type="button" className="btn btn-sm" onClick={startOver} style={{ marginLeft: 8 }}>
            Add another
          </button>
        </div>
      )}

      {!saved && (
        <div className="card" style={{ marginBottom: 16 }}>
          <div className="form-field">
            <label>Paste the player's X profile text</label>
            <textarea
              rows={7}
              value={pasted}
              onChange={(e) => setPasted(e.target.value)}
              placeholder={"On the player's X page, select from the name down through the bio, copy, and paste here. Example:\nMark Muroki\n@muroki_mark\nCO 28 | DB | 6'0 165 lbs | 3.8 GPA | Email name@gmail.com | cell - 555-555-0100\nWinter Garden, FL"}
              style={{ width: "100%", fontFamily: "inherit" }}
            />
          </div>
          <button type="button" className="btn btn-primary" onClick={readIt} disabled={!pasted.trim()}>
            Read it
          </button>
          {read && <span style={{ marginLeft: 10, fontSize: 13, color: "#697386" }}>Read again after changing the text. It replaces what is below.</span>}
        </div>
      )}

      {read && !saved && (
        <div className="card">
          <h3 style={{ marginTop: 0 }}>Check what was read</h3>
          {hints?.hudl_truncated && (
            <div className="notice" style={{ marginBottom: 12 }}>
              The Hudl link in the bio is cut off by X (it ends with "..."). Click it on X, copy the full address from the Hudl page, and paste it in the Hudl box below.
            </div>
          )}
          {!form.athlete_email && !form.athlete_cell && (
            <div className="notice" style={{ marginBottom: 12 }}>No email or cell was found in the pasted text. You can still save the player.</div>
          )}
          <div className="grid grid-2">
            {field("Player name", "athlete_name", "First Last")}
            {field("X handle", "x_profile", "@handle")}
            {field("Class of", "grad_year", "2028")}
            {field("Position", "position", "DB")}
            {field("Height", "height", `6'0"`)}
            {field("Weight (lbs)", "weight", "165")}
            {field("GPA", "gpa", "3.8")}
            {field("Email", "athlete_email", "name@gmail.com")}
            {field("Cell", "athlete_cell", "555-555-0100")}
            {field("Hudl profile link", "hudl_url", "https://www.hudl.com/profile/…")}
            {field("City", "city", "Winter Garden")}
            {field("State", "state", "FL", { maxLength: 2 })}
          </div>

          <div className="form-field" style={{ position: "relative", marginTop: 8 }}>
            <label>School</label>
            <input value={schoolQuery} onChange={(e) => searchSchools(e.target.value)} placeholder="Start typing a school name…" autoComplete="off" />
            {hints?.team_tag && !selectedSchool && (
              <div style={{ fontSize: 12, color: "#697386", marginTop: 3 }}>
                The bio tags @{hints.team_tag}
                {hints.coach_tag ? ` and head coach @${hints.coach_tag}` : ""}. Pick the school it points to
                {form.state ? ` (searching ${form.state.toUpperCase()} schools)` : ""}.
              </div>
            )}
            {schoolResults.length > 0 && (
              <div style={{ position: "absolute", top: "100%", left: 0, right: 0, zIndex: 10, background: "#fff", border: "1px solid #dde1e7", borderRadius: 8, boxShadow: "0 4px 14px rgba(11,31,58,.12)", maxHeight: 220, overflow: "auto" }}>
                {schoolResults.map((s) => (
                  <div key={s.id} onClick={() => pickSchool(s)} style={{ padding: "7px 10px", fontSize: 13, cursor: "pointer", borderBottom: "1px solid #f2f3f5" }}>
                    <strong>{s.name}</strong> <span style={{ color: "#697386" }}>— {s.city}, {s.state}</span>
                  </div>
                ))}
              </div>
            )}
            {!selectedSchool && schoolQuery.trim().length >= 2 && schoolResults.length === 0 && (
              <div style={{ fontSize: 11, color: "#697386", marginTop: 3 }}>No match yet. Keep typing, or save without a school and link it later.</div>
            )}
          </div>

          <div className="form-field">
            <label>Where this came from</label>
            <input value={source} onChange={(e) => setSource(e.target.value)} />
          </div>
          <label style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 13, margin: "4px 0 14px" }}>
            <input type="checkbox" checked={guardianOk} onChange={(e) => setGuardianOk(e.target.checked)} />
            A parent or the coach has confirmed we may contact this player directly (leave off for a public bio)
          </label>

          {error && <div className="notice danger" style={{ marginBottom: 12 }}>{error}</div>}
          {dupes.length > 0 && (
            <div className="notice" style={{ marginBottom: 12 }}>
              This player may already be in the database:
              <ul style={{ margin: "6px 0 8px 18px" }}>
                {dupes.map((d) => (
                  <li key={d.id}>
                    <Link href={`/prospects/${d.id}`} target="_blank">
                      {d.athlete_name}
                      {d.grad_year ? ` (${d.grad_year})` : ""}
                      {d.position ? `, ${d.position}` : ""}
                    </Link>{" "}
                    — {d.why}
                  </li>
                ))}
              </ul>
              <button type="button" className="btn btn-sm" onClick={() => save(true)} disabled={saving}>
                Save anyway
              </button>
            </div>
          )}

          <div style={{ display: "flex", gap: 8 }}>
            <button type="button" className="btn btn-primary" onClick={() => save(false)} disabled={saving}>
              {saving ? "Saving…" : "Save prospect"}
            </button>
            <button type="button" className="btn" onClick={startOver} disabled={saving}>
              Start over
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
