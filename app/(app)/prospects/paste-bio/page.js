"use client";
import { useState, useRef, useEffect } from "react";
import Link from "next/link";
import { getSupabaseBrowserClient } from "@/lib/supabase/client";
import { useAuth } from "@/lib/auth-context";
import { parseBio } from "@/lib/prospectBio";

// Add a prospect from the text copied off a player's public X profile, or add that information to a prospect who is
// already in the database. The person pastes the profile text, the page reads out the recruiting facts (class year,
// position, size, GPA, email, cell, Hudl link), and the person checks them and either saves a new prospect or updates
// an existing one. Nothing is fetched from X: only the pasted text is read.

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

const EXISTING_COLS =
  "id,athlete_name,grad_year,position,height,weight,gpa,athlete_email,athlete_cell,hudl_url,x_url,x_profile,city,state,school_id,created_at";

const today = () => new Date().toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
const norm = (v) => String(v == null ? "" : v).trim();
const sameVal = (a, b) => norm(a).toLowerCase() === norm(b).toLowerCase();

export default function PasteBioPage() {
  const supabase = getSupabaseBrowserClient();
  const { user, profile } = useAuth();
  const debounceRef = useRef(null);
  const existingDebounceRef = useRef(null);
  const busyRef = useRef(false);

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

  // updating a prospect who is already in the database
  const [target, setTarget] = useState(null); // the existing prospect row
  const [picked, setPicked] = useState({}); // field key -> true when that change will be applied
  const [existingQuery, setExistingQuery] = useState("");
  const [existingResults, setExistingResults] = useState([]);

  const canAdd = profile?.role === "verifier" || profile?.role === "sysadmin";
  const set = (k, v) => setForm((f) => ({ ...f, [k]: v }));

  // Opened from a school's page (?school=ID): that school is chosen from the start. With &manual=1 the form opens empty,
  // for typing one player in by hand.
  const [lockedSchool, setLockedSchool] = useState(null);
  useEffect(() => {
    const qs = new URLSearchParams(window.location.search);
    const sid = parseInt(qs.get("school") || "", 10);
    if (!sid) return undefined;
    let alive = true;
    supabase
      .from("schools")
      .select("id,name,city,state")
      .eq("id", sid)
      .maybeSingle()
      .then(({ data }) => {
        if (!alive || !data) return;
        setLockedSchool(data);
        setSelectedSchool(data);
        setSchoolQuery(`${data.name} — ${data.city}, ${data.state}`);
        if (qs.get("manual") === "1") {
          setForm({ ...EMPTY, state: data.state || "" });
          setHints(null);
          setRead(true);
          setSource(`Added by hand (${today()})`);
        }
      });
    return () => {
      alive = false;
    };
  }, [supabase]);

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
    setTarget(null);
    const out = parseBio(pasted);
    setForm({ ...EMPTY, ...out.fields });
    setHints(out.hints);
    setRead(true);
    setSource(`Public X bio (${today()})${out.hints.coach_tag ? `, HC tag @${out.hints.coach_tag}` : ""}`);
    if (lockedSchool) {
      setSelectedSchool(lockedSchool);
      setSchoolQuery(`${lockedSchool.name} — ${lockedSchool.city}, ${lockedSchool.state}`);
      setSchoolResults([]);
    } else {
      setSelectedSchool(null);
      if (out.hints.school_guess) searchSchools(out.hints.school_guess, out.fields.state);
      else {
        setSchoolQuery("");
        setSchoolResults([]);
      }
    }
  }

  function startOver() {
    setPasted("");
    setForm(EMPTY);
    setHints(null);
    setRead(false);
    setSelectedSchool(lockedSchool || null);
    setSchoolQuery(lockedSchool ? `${lockedSchool.name} — ${lockedSchool.city}, ${lockedSchool.state}` : "");
    setSchoolResults([]);
    setSource("");
    setGuardianOk(false);
    setError("");
    setDupes([]);
    setSaved(null);
    setTarget(null);
    setPicked({});
    setExistingQuery("");
    setExistingResults([]);
  }

  // Look for the same player already in the database: same X handle, same email, or a similar name at the chosen school.
  async function findDuplicates() {
    const ids = new Map(); // id -> why
    const handle = form.x_profile.trim();
    const email = form.athlete_email.trim().toLowerCase();
    if (handle) {
      const h = handle.startsWith("@") ? handle : `@${handle}`;
      const { data } = await supabase.from("prospects").select("id").ilike("x_profile", h.replace(/_/g, "\\_")).limit(3);
      (data || []).forEach((r) => ids.set(r.id, "same X handle"));
    }
    if (email) {
      const { data } = await supabase.from("prospects").select("id").ilike("athlete_email", email.replace(/_/g, "\\_")).limit(3);
      (data || []).forEach((r) => {
        if (!ids.has(r.id)) ids.set(r.id, "same email");
      });
    }
    if (selectedSchool?.id && form.athlete_name.trim()) {
      const { data } = await supabase.rpc("find_similar_prospects", {
        p_school_id: selectedSchool.id,
        p_athlete_name: form.athlete_name.trim(),
        p_grad_year: form.grad_year ? parseInt(form.grad_year, 10) : null,
      });
      (data || []).forEach((r) => {
        if (!ids.has(r.id)) ids.set(r.id, "similar name at this school");
      });
    }
    if (!ids.size) return [];
    const { data: rows } = await supabase.from("prospects").select(EXISTING_COLS).in("id", [...ids.keys()]);
    return (rows || []).map((r) => ({ ...r, why: ids.get(r.id) }));
  }

  // Search the prospects already in the database by name, for adding this information to one of them.
  function searchExisting(value) {
    setExistingQuery(value);
    if (existingDebounceRef.current) clearTimeout(existingDebounceRef.current);
    if (value.trim().length < 2) {
      setExistingResults([]);
      return;
    }
    existingDebounceRef.current = setTimeout(async () => {
      const { data } = await supabase
        .from("prospects")
        .select(EXISTING_COLS)
        .ilike("athlete_name", `%${value.trim()}%`)
        .order("created_at", { ascending: false })
        .limit(8);
      setExistingResults(data || []);
    }, 250);
  }

  // What would change on an existing prospect. Blank fields are filled in; fields that already hold a different value are
  // shown too, but are only replaced if ticked.
  function buildChanges(existing) {
    const handle = form.x_profile.trim().replace(/^@/, "");
    const validHandle = /^[A-Za-z0-9_]{1,15}$/.test(handle);
    const incoming = [
      ["athlete_email", "Email", form.athlete_email.trim().toLowerCase()],
      ["athlete_cell", "Cell", form.athlete_cell.trim()],
      ["grad_year", "Class of", form.grad_year ? String(parseInt(form.grad_year, 10) || "") : ""],
      ["position", "Position", form.position.trim()],
      ["height", "Height", form.height.trim()],
      ["weight", "Weight", form.weight.trim()],
      ["gpa", "GPA", form.gpa ? String(parseFloat(form.gpa) || "") : ""],
      ["hudl_url", "Hudl link", form.hudl_url.trim()],
      ["x_profile", "X handle", validHandle ? `@${handle}` : ""],
      ["city", "City", form.city.trim()],
      ["state", "State", form.state.trim().toUpperCase()],
      ["school_id", "School", selectedSchool ? String(selectedSchool.id) : ""],
    ];
    const out = [];
    for (const [key, label, val] of incoming) {
      if (!val) continue;
      const cur = norm(existing[key]);
      if (sameVal(cur, val)) continue;
      out.push({ key, label, oldVal: cur, newVal: val, blank: !cur, shown: key === "school_id" ? selectedSchool?.name || val : val });
    }
    return out;
  }

  function chooseTarget(row) {
    setError("");
    setDupes([]);
    setTarget(row);
    const changes = buildChanges(row);
    const start = {};
    changes.forEach((c) => {
      start[c.key] = c.blank; // blanks are filled by default; replacing a value needs a tick
    });
    setPicked(start);
  }

  async function applyUpdate() {
    if (busyRef.current || !target) return;
    busyRef.current = true;
    setSaving(true);
    setError("");
    try {
      const changes = buildChanges(target).filter((c) => picked[c.key]);
      if (!changes.length) throw new Error("Nothing is ticked to change.");
      const patch = {};
      for (const c of changes) {
        if (c.key === "grad_year") patch.grad_year = parseInt(c.newVal, 10);
        else if (c.key === "gpa") patch.gpa = parseFloat(c.newVal);
        else if (c.key === "school_id") patch.school_id = parseInt(c.newVal, 10);
        else if (c.key === "x_profile") {
          patch.x_profile = c.newVal;
          patch.x_url = `https://x.com/${c.newVal.replace(/^@/, "")}`;
        } else patch[c.key] = c.newVal;
      }
      const { error: err } = await supabase.from("prospects").update(patch).eq("id", target.id);
      if (err) throw err;
      setSaved({ id: target.id, name: target.athlete_name, updated: true, count: changes.length });
      setTarget(null);
    } catch (e) {
      setError(e.message || "Could not update this prospect.");
    } finally {
      busyRef.current = false;
      setSaving(false);
    }
  }

  async function save(skipCheck) {
    if (busyRef.current) return;
    setError("");
    if (!form.athlete_name.trim()) return setError("Type the player's name first.");
    if (!/\s/.test(form.athlete_name.trim()) && !confirm(`"${form.athlete_name.trim()}" is only one word. Save it without a last name?`)) return;
    busyRef.current = true;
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
      busyRef.current = false;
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

  const rowLabel = (r) => `${r.athlete_name}${r.grad_year ? ` (${r.grad_year})` : ""}${r.position ? `, ${r.position}` : ""}`;
  const changes = target ? buildChanges(target) : [];

  return (
    <div className="view">
      <Link href="/prospects" className="btn btn-sm" style={{ marginBottom: 12, display: "inline-flex" }}>
        ← Back to Prospects
      </Link>
      <div className="view-header">
        <div>
          <h1>Add a Prospect from an X Bio</h1>
          <p>Copy the text of a player's public X profile and paste it here. Save it as a new prospect, or add it to a prospect who is already in the database. Nothing is saved until you check it and press the button.</p>
        </div>
      </div>

      {lockedSchool && (
        <div className="notice" style={{ marginBottom: 14 }}>
          Adding to <strong>{lockedSchool.name}</strong> ({lockedSchool.city}, {lockedSchool.state}).{" "}
          <Link href={`/schools/${lockedSchool.id}`}>Back to the school</Link>
        </div>
      )}

      {saved && (
        <div className="notice" style={{ marginBottom: 14 }}>
          {saved.updated ? `Updated ${saved.name} (${saved.count} field${saved.count === 1 ? "" : "s"}).` : `Saved ${saved.name}.`}{" "}
          <Link href={`/prospects/${saved.id}`}>Open the prospect</Link>
          {!saved.updated && !saved.linked && " It is not linked to a school yet; you can link it from the prospect page."}{" "}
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

          {error && <div className="notice danger" style={{ marginBottom: 12 }}>{error}</div>}

          {/* Updating a prospect who is already in the database */}
          {target ? (
            <div className="notice" style={{ marginBottom: 14 }}>
              <strong>Update {rowLabel(target)}</strong> instead of adding a new prospect.
              {changes.length === 0 ? (
                <div style={{ margin: "8px 0" }}>This prospect already has everything that was read. Nothing to change.</div>
              ) : (
                <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13, margin: "8px 0" }}>
                  <tbody>
                    {changes.map((c) => (
                      <tr key={c.key}>
                        <td style={{ padding: "3px 8px 3px 0", width: 28 }}>
                          <input type="checkbox" checked={Boolean(picked[c.key])} onChange={(e) => setPicked((p) => ({ ...p, [c.key]: e.target.checked }))} />
                        </td>
                        <td style={{ padding: "3px 8px 3px 0", color: "#697386", whiteSpace: "nowrap" }}>{c.label}</td>
                        <td style={{ padding: "3px 0" }}>
                          {c.blank ? (
                            <span>add <strong>{c.shown}</strong></span>
                          ) : (
                            <span>
                              replace {c.key === "school_id" ? "the linked school" : <em>{c.oldVal}</em>} with <strong>{c.shown}</strong>
                            </span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              <div style={{ fontSize: 12, color: "#697386", marginBottom: 8 }}>Empty fields are ticked and will be filled in. Fields that already hold a different value are left unticked; tick one to replace it.</div>
              <div style={{ display: "flex", gap: 8 }}>
                <button type="button" className="btn btn-primary btn-sm" onClick={applyUpdate} disabled={saving || changes.length === 0}>
                  {saving ? "Updating…" : "Update this prospect"}
                </button>
                <button type="button" className="btn btn-sm" onClick={() => setTarget(null)} disabled={saving}>
                  Cancel
                </button>
              </div>
            </div>
          ) : (
            <>
              {dupes.length > 0 && (
                <div className="notice" style={{ marginBottom: 12 }}>
                  This player may already be in the database. To avoid a second copy, add this information to the existing prospect:
                  <ul style={{ margin: "6px 0 8px 18px" }}>
                    {dupes.map((d) => (
                      <li key={d.id} style={{ marginBottom: 4 }}>
                        <Link href={`/prospects/${d.id}`} target="_blank">{rowLabel(d)}</Link> — {d.why}{" "}
                        <button type="button" className="btn btn-sm btn-primary" onClick={() => chooseTarget(d)} disabled={saving}>
                          Update this one
                        </button>
                      </li>
                    ))}
                  </ul>
                  <button type="button" className="btn btn-sm" onClick={() => save(true)} disabled={saving}>
                    This is a different player: save as new
                  </button>
                </div>
              )}

              <div className="form-field" style={{ position: "relative" }}>
                <label>Already in the database? Find the prospect to update</label>
                <input value={existingQuery} onChange={(e) => searchExisting(e.target.value)} placeholder="Type the player's name…" autoComplete="off" />
                {existingResults.length > 0 && (
                  <div style={{ position: "absolute", top: "100%", left: 0, right: 0, zIndex: 9, background: "#fff", border: "1px solid #dde1e7", borderRadius: 8, boxShadow: "0 4px 14px rgba(11,31,58,.12)", maxHeight: 220, overflow: "auto" }}>
                    {existingResults.map((r) => (
                      <div
                        key={r.id}
                        onClick={() => {
                          chooseTarget(r);
                          setExistingResults([]);
                          setExistingQuery("");
                        }}
                        style={{ padding: "7px 10px", fontSize: 13, cursor: "pointer", borderBottom: "1px solid #f2f3f5" }}
                      >
                        <strong>{r.athlete_name}</strong>{" "}
                        <span style={{ color: "#697386" }}>
                          {r.grad_year ? `class of ${r.grad_year}` : ""}
                          {r.position ? `, ${r.position}` : ""}
                          {r.x_profile ? `, ${r.x_profile}` : ""}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="form-field">
                <label>Where this came from (new prospects only)</label>
                <input value={source} onChange={(e) => setSource(e.target.value)} />
              </div>
              <label style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 13, margin: "4px 0 14px" }}>
                <input type="checkbox" checked={guardianOk} onChange={(e) => setGuardianOk(e.target.checked)} />
                A parent or the coach has confirmed we may contact this player directly (leave off for a public bio; new prospects only)
              </label>

              <div style={{ display: "flex", gap: 8 }}>
                <button type="button" className="btn btn-primary" onClick={() => save(false)} disabled={saving}>
                  {saving ? "Saving…" : "Save as new prospect"}
                </button>
                <button type="button" className="btn" onClick={startOver} disabled={saving}>
                  Start over
                </button>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
