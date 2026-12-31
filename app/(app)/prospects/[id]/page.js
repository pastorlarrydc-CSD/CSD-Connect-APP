"use client";
import { useEffect, useState, useCallback, useRef } from "react";
import { useParams, useRouter } from "next/navigation";
import Link from "next/link";
import { getSupabaseBrowserClient } from "@/lib/supabase/client";
import { useAuth } from "@/lib/auth-context";
import { parseLabeledInfo } from "@/lib/prospectBio";
import MeasureHistory from "@/components/MeasureHistory";

function fmtPhone(v) {
  if (!v) return "";
  const digits = String(v).replace(/\D/g, "");
  return digits.length === 10 ? `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}` : v;
}

const INTAKE_STATUSES = ["submitted", "reviewed", "contacted"];
const LEVELS_OF_PLAY = ["", "FBS", "FCS", "D2", "D3", "NAIA", "JUCO", "Prep/Post-Grad"];

// Per-college recruiting interest -- separate from the intake status above.
// Intake status ("submitted/reviewed/contacted") tracks whether college
// staff have processed an HS coach's submission; recruiting status tracks
// where THIS college actually stands with the athlete, same idea as a
// physical recruiting board. Every college sees/sets its own value on the
// same shared prospect record (see prospect_recruiting_status table).
const RECRUITING_STATUSES = ["watching", "offered", "committed"];
const RECRUITING_LABEL = { watching: "Watching", offered: "Offered", committed: "Committed" };
const RECRUITING_BADGE_CLASS = { watching: "badge-watching", offered: "badge-offered", committed: "badge-committed" };

// Predefined scouting tags -- kept as a fixed list so the board stays
// consistent/filterable across a whole staff. See prospect_tags table.
const TAG_OPTIONS = ["Priority", "Sleeper", "Needs Film", "Camp Invite", "Grayshirt", "Preferred Walk-on", "Do Not Pursue"];

// Optional scouting category for a note -- lets film/observation notes be
// tagged and skimmed without forcing every note into a rigid structure.
// See prospect_notes.note_category (checked against this same list in the DB).
const NOTE_CATEGORIES = ["General", "Speed/Athleticism", "Technique", "Football IQ", "Effort/Competitiveness", "Concern", "Big Play"];

// Camps/combines/showcases this athlete is tagged to -- mirrors the same
// event_type vocabulary and badge styling as app/(app)/events/page.js and
// app/(app)/events/[id]/page.js so an event reads the same everywhere.
const EVENT_TYPE_LABEL = { camp: "Camp", combine: "Combine", showcase: "Showcase", tournament: "Tournament", other: "Other" };
const EVENT_TYPE_BADGE = {
  camp: "badge-unverified",
  combine: "badge-contacted",
  showcase: "badge-watching",
  tournament: "badge-offered",
  other: "badge-not-contacted",
};

function fmtEventDateRange(start, end) {
  if (!start) return "";
  const s = new Date(start + "T00:00:00").toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
  if (!end || end === start) return s;
  const e = new Date(end + "T00:00:00").toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
  return `${s} – ${e}`;
}

export default function ProspectDetailPage() {
  const { id } = useParams();
  const router = useRouter();
  const supabase = getSupabaseBrowserClient();
  const { user, profile, college } = useAuth();

  const [prospect, setProspect] = useState(null);
  const [loading, setLoading] = useState(true);

  const [statusSaving, setStatusSaving] = useState(false);
  const [statusError, setStatusError] = useState("");

  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState("");

  const [editingName, setEditingName] = useState(false);
  const [nameValue, setNameValue] = useState("");
  const [nameSaving, setNameSaving] = useState(false);
  const [nameError, setNameError] = useState("");

  const [editingContact, setEditingContact] = useState(false);
  const [contactForm, setContactForm] = useState({
    athlete_email: "",
    athlete_cell: "",
    guardian_authorized: false,
    guardian_first_name: "",
    guardian_last_name: "",
    guardian_email: "",
    guardian_cell: "",
  });
  const [contactSaving, setContactSaving] = useState(false);
  const [contactError, setContactError] = useState("");

  const [editingOutcome, setEditingOutcome] = useState(false);
  const [outcomeForm, setOutcomeForm] = useState({ offers_received: "", committed_to: "" });
  const [outcomeSaving, setOutcomeSaving] = useState(false);
  const [outcomeError, setOutcomeError] = useState("");

  const [editingLinks, setEditingLinks] = useState(false);
  const [linksForm, setLinksForm] = useState({ hudl_url: "", highlight_url: "", x_url: "", level_of_play: "", grad_year: "", gpa: "", position: "", height: "", weight: "" });
  const [linksSaving, setLinksSaving] = useState(false);
  const [linksError, setLinksError] = useState("");

  // Combine-style measurables -- optional, position-agnostic set (40-yard
  // dash, vertical, broad jump, bench reps, shuttle). Same inline-edit
  // pattern as the cards above.
  const [editingMeasurables, setEditingMeasurables] = useState(false);
  const [measurablesForm, setMeasurablesForm] = useState({
    forty_yard_dash: "",
    vertical_jump: "",
    broad_jump: "",
    bench_press_reps: "",
    shuttle_time: "",
    squat_max: "",
    bench_max: "",
    clean_max: "",
    test_score: "",
  });
  const [measurablesSaving, setMeasurablesSaving] = useState(false);
  const [measurablesError, setMeasurablesError] = useState("");

  // AI scouting insight -- on-demand, opt-in, never automatic. Result is
  // stored on the prospect (ai_summary/ai_sleeper_flag/ai_sleeper_reason/
  // ai_evaluated_at) by app/api/prospects/[id]/ai-evaluate, and is always
  // rendered in its own clearly-labeled card, separate from verified facts.
  const [aiLoading, setAiLoading] = useState(false);
  const [aiError, setAiError] = useState("");

  // Recruiting interest (this college's own watching/offered/committed mark).
  const [recruitingStatus, setRecruitingStatus] = useState(null); // null = not tracked yet
  const [recruitingLoading, setRecruitingLoading] = useState(true);
  const [recruitingSaving, setRecruitingSaving] = useState(false);
  const [recruitingError, setRecruitingError] = useState("");

  // Scouting: this college's own private 1-5 star rating, predefined tags,
  // and timestamped notes on this athlete. See prospect_ratings,
  // prospect_tags, and prospect_notes tables.
  const [scoutingRating, setScoutingRating] = useState(0);
  const [scoutingTags, setScoutingTags] = useState([]);
  const [scoutingNotes, setScoutingNotes] = useState([]);
  const [scoutingLoading, setScoutingLoading] = useState(true);
  const [ratingSaving, setRatingSaving] = useState(false);
  const [tagSaving, setTagSaving] = useState("");
  const [noteDraft, setNoteDraft] = useState("");
  const [noteTimestamp, setNoteTimestamp] = useState("");
  const [noteCategory, setNoteCategory] = useState("General");
  const [noteSaving, setNoteSaving] = useState(false);
  const [scoutingError, setScoutingError] = useState("");

  // Events this athlete is tagged to (camps/combines/showcases), plus a
  // lightweight search-and-tag flow so a new event link can be added right
  // from this page instead of only from the event's own detail page.
  const [taggedEvents, setTaggedEvents] = useState([]);
  const [loadingEvents, setLoadingEvents] = useState(true);
  const [eventsError, setEventsError] = useState("");
  const [removingEventId, setRemovingEventId] = useState(null);
  const [eventQuery, setEventQuery] = useState("");
  const [eventResults, setEventResults] = useState([]);
  const [addingEventId, setAddingEventId] = useState(null);
  const eventDebounceRef = useRef(null);

  const canManageIntake = profile?.role === "verifier" || profile?.role === "sysadmin" || prospect?.submitted_by === user?.id;
  const canSetRecruitingStatus = !!college?.id;
  const canModerateEvents = profile?.role === "verifier" || profile?.role === "sysadmin";

  const load = useCallback(async () => {
    const { data } = await supabase
      .from("prospects")
      .select("*, schools(id,name,city,state,hc_first_name,hc_last_name,hc_email,hc_cell,hc_office)")
      .eq("id", id)
      .maybeSingle();
    setProspect(data || null);
    setLoading(false);
  }, [supabase, id]);

  useEffect(() => {
    load();
  }, [load]);

  // On Watchlist / Last Contact -- same data the Recruiting Board shows,
  // sourced from the linked school so it stays in sync with one source of
  // truth. Read-only here; managed from the school profile page.
  const [schoolContext, setSchoolContext] = useState({ watchlisted: false, lastContact: null });
  const [schoolContextLoading, setSchoolContextLoading] = useState(true);

  const loadSchoolContext = useCallback(async () => {
    if (!college?.id || !prospect?.school_id) {
      setSchoolContext({ watchlisted: false, lastContact: null });
      setSchoolContextLoading(false);
      return;
    }
    setSchoolContextLoading(true);
    const [{ data: watch }, { data: contacts }] = await Promise.all([
      supabase.from("watchlist_items").select("id").eq("college_id", college.id).eq("school_id", prospect.school_id).maybeSingle(),
      supabase
        .from("contact_logs")
        .select("contact_date,contact_type")
        .eq("college_id", college.id)
        .eq("school_id", prospect.school_id)
        .order("contact_date", { ascending: false })
        .limit(1),
    ]);
    setSchoolContext({ watchlisted: !!watch, lastContact: contacts?.[0] || null });
    setSchoolContextLoading(false);
  }, [supabase, college, prospect]);

  useEffect(() => {
    loadSchoolContext();
  }, [loadSchoolContext]);

  const loadRecruitingStatus = useCallback(async () => {
    if (!college?.id) {
      setRecruitingLoading(false);
      return;
    }
    setRecruitingLoading(true);
    const { data } = await supabase
      .from("prospect_recruiting_status")
      .select("status")
      .eq("college_id", college.id)
      .eq("prospect_id", id)
      .maybeSingle();
    setRecruitingStatus(data?.status || null);
    setRecruitingLoading(false);
  }, [supabase, college, id]);

  useEffect(() => {
    loadRecruitingStatus();
  }, [loadRecruitingStatus]);

  const loadScouting = useCallback(async () => {
    if (!college?.id) {
      setScoutingLoading(false);
      return;
    }
    setScoutingLoading(true);
    const [{ data: ratingRow }, { data: tagRows }, { data: noteRows }] = await Promise.all([
      supabase.from("prospect_ratings").select("rating").eq("college_id", college.id).eq("prospect_id", id).maybeSingle(),
      supabase.from("prospect_tags").select("tag").eq("college_id", college.id).eq("prospect_id", id),
      supabase
        .from("prospect_notes")
        .select("id,note,created_at,film_timestamp,note_category")
        .eq("college_id", college.id)
        .eq("prospect_id", id)
        .order("created_at", { ascending: false }),
    ]);
    setScoutingRating(ratingRow?.rating || 0);
    setScoutingTags((tagRows || []).map((t) => t.tag));
    setScoutingNotes(noteRows || []);
    setScoutingLoading(false);
  }, [supabase, college, id]);

  useEffect(() => {
    loadScouting();
  }, [loadScouting]);

  const loadTaggedEvents = useCallback(async () => {
    setLoadingEvents(true);
    setEventsError("");
    const { data, error } = await supabase
      .from("prospect_events")
      .select("id,note,added_by,events(id,name,event_type,event_date,end_date,city,state)")
      .eq("prospect_id", id)
      .order("event_date", { foreignTable: "events", ascending: true });
    if (error) {
      setEventsError(error.message);
      setLoadingEvents(false);
      return;
    }
    setTaggedEvents(data || []);
    setLoadingEvents(false);
  }, [supabase, id]);

  useEffect(() => {
    loadTaggedEvents();
  }, [loadTaggedEvents]);

  function searchEvents(value) {
    setEventQuery(value);
    if (eventDebounceRef.current) clearTimeout(eventDebounceRef.current);
    if (value.trim().length < 2) {
      setEventResults([]);
      return;
    }
    eventDebounceRef.current = setTimeout(async () => {
      const { data } = await supabase
        .from("events")
        .select("id,name,event_date,end_date")
        .ilike("name", `%${value.trim()}%`)
        .order("event_date", { ascending: true })
        .limit(8);
      const taggedIds = new Set(taggedEvents.map((te) => te.events?.id));
      setEventResults((data || []).filter((ev) => !taggedIds.has(ev.id)));
    }, 250);
  }

  async function addEventTag(ev) {
    setAddingEventId(ev.id);
    try {
      const { error } = await supabase.from("prospect_events").insert({ prospect_id: Number(id), event_id: ev.id, added_by: user.id });
      if (error) throw error;
      setEventQuery("");
      setEventResults([]);
      await loadTaggedEvents();
    } catch (err) {
      setEventsError(err.message || "Could not tag this event.");
    } finally {
      setAddingEventId(null);
    }
  }

  async function removeEventTag(linkId, addedBy) {
    if (!(addedBy === user.id || canModerateEvents)) return;
    if (!confirm("Remove this event tag?")) return;
    setRemovingEventId(linkId);
    try {
      await supabase.from("prospect_events").delete().eq("id", linkId);
      await loadTaggedEvents();
    } finally {
      setRemovingEventId(null);
    }
  }

  async function setRating(next) {
    if (!college?.id) return;
    setScoutingError("");
    setRatingSaving(true);
    try {
      if (scoutingRating === next) {
        const { error } = await supabase.from("prospect_ratings").delete().eq("college_id", college.id).eq("prospect_id", id);
        if (error) throw error;
        setScoutingRating(0);
      } else {
        const { error } = await supabase
          .from("prospect_ratings")
          .upsert(
            { college_id: college.id, prospect_id: Number(id), rating: next, rated_by: user.id, updated_at: new Date().toISOString() },
            { onConflict: "college_id,prospect_id" }
          );
        if (error) throw error;
        setScoutingRating(next);
      }
    } catch (err) {
      setScoutingError(err.message || "Could not save rating.");
    } finally {
      setRatingSaving(false);
    }
  }

  async function toggleTag(tag) {
    if (!college?.id) return;
    setScoutingError("");
    setTagSaving(tag);
    try {
      if (scoutingTags.includes(tag)) {
        const { error } = await supabase.from("prospect_tags").delete().eq("college_id", college.id).eq("prospect_id", id).eq("tag", tag);
        if (error) throw error;
        setScoutingTags((prev) => prev.filter((t) => t !== tag));
      } else {
        const { error } = await supabase.from("prospect_tags").insert({ college_id: college.id, prospect_id: Number(id), tag, tagged_by: user.id });
        if (error) throw error;
        setScoutingTags((prev) => [...prev, tag]);
      }
    } catch (err) {
      setScoutingError(err.message || "Could not update tags.");
    } finally {
      setTagSaving("");
    }
  }

  async function addNote(e) {
    e.preventDefault();
    if (!college?.id || !noteDraft.trim()) return;
    setScoutingError("");
    setNoteSaving(true);
    try {
      const { error } = await supabase.from("prospect_notes").insert({
        college_id: college.id,
        prospect_id: Number(id),
        note: noteDraft.trim(),
        written_by: user.id,
        film_timestamp: noteTimestamp.trim() || null,
        note_category: noteCategory || null,
      });
      if (error) throw error;
      setNoteDraft("");
      setNoteTimestamp("");
      setNoteCategory("General");
      loadScouting();
    } catch (err) {
      setScoutingError(err.message || "Could not save note.");
    } finally {
      setNoteSaving(false);
    }
  }

  async function setIntakeStatus(next) {
    setStatusError("");
    setStatusSaving(true);
    const { error } = await supabase.from("prospects").update({ status: next }).eq("id", id);
    setStatusSaving(false);
    if (error) {
      setStatusError(error.message);
      return;
    }
    load();
  }

  async function setRecruiting(next) {
    if (!college?.id) return;
    setRecruitingError("");
    setRecruitingSaving(true);
    const { error } = await supabase
      .from("prospect_recruiting_status")
      .upsert(
        { college_id: college.id, prospect_id: Number(id), status: next, updated_by: user.id, updated_at: new Date().toISOString() },
        { onConflict: "college_id,prospect_id" }
      );
    setRecruitingSaving(false);
    if (error) {
      setRecruitingError(error.message || "Could not update recruiting status.");
      return;
    }
    setRecruitingStatus(next);
  }

  function startEditName() {
    setNameValue(prospect.athlete_name || "");
    setNameError("");
    setEditingName(true);
  }

  async function saveName(e) {
    e.preventDefault();
    const clean = nameValue.replace(/\s+/g, " ").trim();
    if (!clean) {
      setNameError("The name can't be blank.");
      return;
    }
    if (clean === (prospect.athlete_name || "").trim()) {
      setEditingName(false);
      return;
    }
    if (!/\s/.test(clean) && !confirm(`"${clean}" is only one word. Save it without a last name?`)) return;
    setNameSaving(true);
    setNameError("");
    const { error } = await supabase.from("prospects").update({ athlete_name: clean, updated_at: new Date().toISOString(), updated_by: user?.id }).eq("id", id);
    setNameSaving(false);
    if (error) {
      setNameError(error.message);
      return;
    }
    setEditingName(false);
    load();
  }

  function startEditContact() {
    setContactForm({
      athlete_email: prospect.athlete_email || "",
      athlete_cell: prospect.athlete_cell || "",
      guardian_authorized: !!prospect.guardian_authorized,
      guardian_first_name: prospect.guardian_first_name || "",
      guardian_last_name: prospect.guardian_last_name || "",
      guardian_email: prospect.guardian_email || "",
      guardian_cell: prospect.guardian_cell || "",
    });
    setContactError("");
    setEditingContact(true);
  }

  async function saveContact(e) {
    e.preventDefault();
    setContactError("");
    setContactSaving(true);
    const { error } = await supabase
      .from("prospects")
      .update({
        athlete_email: contactForm.athlete_email.trim() || null,
        athlete_cell: contactForm.athlete_cell.trim() || null,
        guardian_authorized: contactForm.guardian_authorized,
        guardian_first_name: contactForm.guardian_first_name.trim() || null,
        guardian_last_name: contactForm.guardian_last_name.trim() || null,
        guardian_email: contactForm.guardian_email.trim() || null,
        guardian_cell: contactForm.guardian_cell.trim() || null,
      })
      .eq("id", id);
    setContactSaving(false);
    if (error) {
      setContactError(error.message);
      return;
    }
    setEditingContact(false);
    load();
  }

  function startEditOutcome() {
    setOutcomeForm({ offers_received: prospect.offers_received || "", committed_to: prospect.committed_to || "" });
    setOutcomeError("");
    setEditingOutcome(true);
  }

  async function saveOutcome(e) {
    e.preventDefault();
    setOutcomeError("");
    setOutcomeSaving(true);
    const { error } = await supabase
      .from("prospects")
      .update({
        offers_received: outcomeForm.offers_received.trim() || null,
        committed_to: outcomeForm.committed_to.trim() || null,
      })
      .eq("id", id);
    setOutcomeSaving(false);
    if (error) {
      setOutcomeError(error.message);
      return;
    }
    setEditingOutcome(false);
    load();
  }

  function startEditLinks() {
    setLinksForm({
      hudl_url: prospect.hudl_url || "",
      highlight_url: prospect.highlight_url || "",
      x_url: prospect.x_url || "",
      level_of_play: prospect.level_of_play || "",
      grad_year: prospect.grad_year ?? "",
      gpa: prospect.gpa ?? "",
      position: prospect.position || "",
      height: prospect.height || "",
      weight: prospect.weight || "",
    });
    setLinksError("");
    setEditingLinks(true);
  }

  async function saveLinks(e) {
    e.preventDefault();
    setLinksError("");
    const gradYear = String(linksForm.grad_year).trim() === "" ? null : parseInt(linksForm.grad_year, 10);
    const gpa = String(linksForm.gpa).trim() === "" ? null : parseFloat(linksForm.gpa);
    if (gradYear !== null && (!Number.isInteger(gradYear) || gradYear < 2020 || gradYear > 2040)) {
      setLinksError("Class of should be a four-digit year, like 2028.");
      return;
    }
    if (gpa !== null && (Number.isNaN(gpa) || gpa < 0 || gpa > 5)) {
      setLinksError("GPA should be a number between 0 and 5, like 3.8.");
      return;
    }
    setLinksSaving(true);
    const { error } = await supabase
      .from("prospects")
      .update({
        hudl_url: linksForm.hudl_url.trim() || null,
        highlight_url: String(linksForm.highlight_url).trim() || null,
        x_url: linksForm.x_url.trim() || null,
        level_of_play: linksForm.level_of_play || null,
        grad_year: gradYear,
        gpa,
        position: String(linksForm.position).trim() || null,
        height: String(linksForm.height).trim() || null,
        weight: String(linksForm.weight).trim() || null,
      })
      .eq("id", id);
    setLinksSaving(false);
    if (error) {
      setLinksError(error.message);
      return;
    }
    setEditingLinks(false);
    load();
  }

  function startEditMeasurables() {
    setMeasurablesForm({
      forty_yard_dash: prospect.forty_yard_dash ?? "",
      vertical_jump: prospect.vertical_jump ?? "",
      broad_jump: prospect.broad_jump ?? "",
      bench_press_reps: prospect.bench_press_reps ?? "",
      shuttle_time: prospect.shuttle_time ?? "",
      squat_max: prospect.squat_max ?? "",
      bench_max: prospect.bench_max ?? "",
      clean_max: prospect.clean_max ?? "",
      test_score: prospect.test_score ?? "",
    });
    setMeasurablesError("");
    setEditingMeasurables(true);
  }

  async function saveMeasurables(e) {
    e.preventDefault();
    setMeasurablesError("");
    setMeasurablesSaving(true);
    const { error } = await supabase
      .from("prospects")
      .update({
        forty_yard_dash: measurablesForm.forty_yard_dash === "" ? null : parseFloat(measurablesForm.forty_yard_dash),
        vertical_jump: measurablesForm.vertical_jump === "" ? null : parseFloat(measurablesForm.vertical_jump),
        broad_jump: measurablesForm.broad_jump === "" ? null : parseFloat(measurablesForm.broad_jump),
        bench_press_reps: measurablesForm.bench_press_reps === "" ? null : parseInt(measurablesForm.bench_press_reps, 10),
        shuttle_time: measurablesForm.shuttle_time === "" ? null : parseFloat(measurablesForm.shuttle_time),
        squat_max: measurablesForm.squat_max === "" ? null : parseFloat(measurablesForm.squat_max),
        bench_max: measurablesForm.bench_max === "" ? null : parseFloat(measurablesForm.bench_max),
        clean_max: measurablesForm.clean_max === "" ? null : parseFloat(measurablesForm.clean_max),
        test_score: measurablesForm.test_score.trim() === "" ? null : measurablesForm.test_score.trim(),
      })
      .eq("id", id);
    setMeasurablesSaving(false);
    if (error) {
      setMeasurablesError(error.message);
      return;
    }
    setEditingMeasurables(false);
    load();
  }

  // Paste box: read a sheet row, message or bio and add the chosen facts to this record.
  const PASTE_FIELDS = [
    ["grad_year", "Class of", "int"],
    ["gpa", "GPA", "num"],
    ["position", "Position", "text"],
    ["jersey_number", "Jersey #", "text"],
    ["height", "Height", "text"],
    ["weight", "Weight", "text"],
    ["forty_yard_dash", "40-Yard Dash (sec)", "num"],
    ["vertical_jump", "Vertical Jump (in)", "num"],
    ["broad_jump", "Broad Jump (in)", "num"],
    ["bench_press_reps", "Bench Press (reps @225)", "int"],
    ["shuttle_time", "Shuttle (sec)", "num"],
    ["squat_max", "Squat (max, lbs)", "num"],
    ["bench_max", "Bench (max, lbs)", "num"],
    ["clean_max", "Clean (max, lbs)", "num"],
    ["test_score", "Test score (SAT/ACT/PSAT)", "text"],
    ["athlete_email", "Athlete email", "text"],
    ["athlete_cell", "Athlete cell", "text"],
    ["hudl_url", "Hudl link", "text"],
    ["highlight_url", "Highlight video link", "text"],
    ["x_profile", "X handle", "text"],
  ];
  const [pasteText, setPasteText] = useState("");
  const [pasteRows, setPasteRows] = useState(null);
  const [pasteNotes, setPasteNotes] = useState([]);
  const [pasteMsg, setPasteMsg] = useState("");
  const [pasteSaving, setPasteSaving] = useState(false);

  function readPaste() {
    setPasteMsg("");
    const out = parseLabeledInfo(pasteText);
    const rows = [];
    let same = 0;
    for (const [key, label, kind] of PASTE_FIELDS) {
      const found = out.fields[key];
      if (found === undefined || found === null || String(found).trim() === "") continue;
      const cur = prospect[key];
      const curBlank = cur === null || cur === undefined || String(cur).trim() === "";
      const alike = !curBlank && (kind === "text" ? String(cur).trim().toLowerCase() === String(found).trim().toLowerCase() : parseFloat(cur) === parseFloat(found));
      if (alike) {
        same += 1;
        continue;
      }
      rows.push({ key, label, kind, found: String(found), current: curBlank ? "" : String(cur), conflict: !curBlank, tick: curBlank });
    }
    const notes = [...(out.hints.notes || [])];
    // A name at the top of the paste that is not this player: nothing starts ticked, so a paste on the wrong page is easy to catch.
    const letters = (v) => String(v || "").toLowerCase().replace(/[^a-z]/g, "");
    const seen = String(out.hints.nameSeen || "").trim().split(/\s+/);
    const mine = String(prospect.athlete_name || "").trim().split(/\s+/);
    if (seen.length >= 2 && mine.length >= 2 && letters(seen[seen.length - 1]) !== letters(mine[mine.length - 1])) {
      notes.unshift(`This paste is headed "${out.hints.nameSeen}", but this record is ${prospect.athlete_name}. Check that it belongs here; nothing is ticked.`);
      for (const r of rows) r.tick = false;
    }
    if (out.hints.hudl_truncated) notes.push("The Hudl link in the paste looks cut off, so it was not read. Paste the full link.");
    if (same) notes.push(`${same} item${same === 1 ? "" : "s"} already match${same === 1 ? "es" : ""} what is on file.`);
    setPasteNotes(notes);
    setPasteRows(rows);
  }

  async function applyPaste() {
    const chosen = pasteRows.filter((r) => r.tick);
    if (!chosen.length) return;
    setPasteSaving(true);
    setPasteMsg("");
    const patch = {};
    for (const r of chosen) {
      patch[r.key] = r.kind === "int" ? parseInt(r.found, 10) : r.kind === "num" ? parseFloat(r.found) : r.found;
    }
    // Numbers that can change as a player grows are dated, and the old value is kept in the player's measurement history.
    const MEASURE_KEYS = ["height", "weight", "forty_yard_dash", "vertical_jump", "broad_jump", "shuttle_time", "bench_press_reps", "bench_max", "squat_max", "clean_max"];
    const measureRows = chosen.filter((r) => MEASURE_KEYS.includes(r.key));
    if (measureRows.length) patch.measures_updated_at = new Date().toISOString().slice(0, 10);
    const { error } = await supabase.from("prospects").update(patch).eq("id", id);
    if (error) {
      setPasteSaving(false);
      setPasteMsg(`Could not save: ${error.message}`);
      return;
    }
    const history = measureRows.filter((r) => r.current !== "").map((r) => ({ prospect_id: prospect.id, field: r.key, old_value: r.current, new_value: r.found, source: "Pasted info on prospect page", changed_by: user?.id }));
    if (history.length) await supabase.from("prospect_measure_history").insert(history);
    setPasteSaving(false);
    setPasteMsg(`Added ${chosen.length} item${chosen.length === 1 ? "" : "s"} to this record.`);
    setPasteRows(null);
    setPasteText("");
    load();
  }

  async function generateAiInsight() {
    setAiError("");
    setAiLoading(true);
    try {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      const res = await fetch(`/api/prospects/${id}/ai-evaluate`, {
        method: "POST",
        headers: { Authorization: `Bearer ${session?.access_token}` },
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Could not generate an AI insight.");
      await load();
    } catch (err) {
      setAiError(err.message || "Could not generate an AI insight.");
    } finally {
      setAiLoading(false);
    }
  }

  async function deleteProspect() {
    if (!confirm(`Delete ${prospect.athlete_name}? This cannot be undone.`)) return;
    setDeleteError("");
    setDeleting(true);
    const { error } = await supabase.from("prospects").delete().eq("id", id);
    setDeleting(false);
    if (error) {
      setDeleteError(error.message);
      return;
    }
    router.push("/prospects");
  }

  if (loading) {
    return (
      <div className="view">
        <div className="empty-state">Loading prospect…</div>
      </div>
    );
  }

  if (!prospect) {
    return (
      <div className="view">
        <div className="notice danger">Prospect not found.</div>
      </div>
    );
  }

  return (
    <div className="view">
      <button className="btn btn-sm" style={{ marginBottom: 12 }} onClick={() => router.back()}>
        ← Back
      </button>
      <div className="view-header">
        <div>
          {editingName ? (
            <form onSubmit={saveName} style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap", marginBottom: 6 }}>
              <input
                value={nameValue}
                onChange={(e) => setNameValue(e.target.value)}
                autoFocus
                placeholder="First Last"
                style={{ fontSize: 20, fontWeight: 700, padding: "4px 8px", border: "1px solid #dde1e7", borderRadius: 7, minWidth: 260 }}
              />
              <button type="submit" className="btn btn-sm btn-primary" disabled={nameSaving}>
                {nameSaving ? "Saving…" : "Save name"}
              </button>
              <button type="button" className="btn btn-sm" onClick={() => setEditingName(false)} disabled={nameSaving}>
                Cancel
              </button>
              {nameError && <span style={{ color: "#b42318", fontSize: 13 }}>{nameError}</span>}
            </form>
          ) : (
            <h1>
              {prospect.athlete_name}
              {canManageIntake && (
                <button type="button" className="btn btn-sm" style={{ marginLeft: 10, verticalAlign: "middle" }} onClick={startEditName}>
                  Edit name
                </button>
              )}
            </h1>
          )}
          <p>
            {prospect.grad_year ? `Class of ${prospect.grad_year}` : "Grad year not on file"}
            {prospect.position ? ` · ${prospect.position}` : ""}
            {prospect.jersey_number ? ` · #${prospect.jersey_number}` : ""}
            {prospect.level_of_play ? ` · ${prospect.level_of_play}` : ""}
          </p>
        </div>
        <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
          {prospect.committed_to && <span className="badge badge-committed">Committed — {prospect.committed_to}</span>}
          {recruitingStatus && <span className={`badge ${RECRUITING_BADGE_CLASS[recruitingStatus]}`}>{RECRUITING_LABEL[recruitingStatus]}</span>}
          {prospect.is_underexposed && (
            <span className="badge badge-not-contacted" title="No offers/commitment on file yet, but the profile has substance — worth a look.">
              Underexposed
            </span>
          )}
          <span className="badge badge-contacted">{prospect.status}</span>
        </div>
      </div>

      <div className="grid grid-2">
        <div>
          <div className="card" style={{ marginBottom: 14 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
              <h3 style={{ margin: 0 }}>Athlete Info</h3>
              {canManageIntake && !editingLinks && (
                <button className="btn btn-sm" onClick={startEditLinks}>
                  Edit
                </button>
              )}
            </div>
            <div className="kv" style={{ marginTop: 10 }}>
              <div className="k">Class of</div>
              <div className="v">{prospect.grad_year ?? "—"}</div>
              <div className="k">Position</div>
              <div className="v">{prospect.position || "—"}</div>
              <div className="k">Height / Weight</div>
              <div className="v">{prospect.height || "—"} {prospect.weight ? `/ ${prospect.weight}` : ""}</div>
              <div className="k">GPA</div>
              <div className="v">{prospect.gpa ?? "—"}</div>
              <div className="k">City / State</div>
              <div className="v">
                {prospect.city || prospect.schools?.city || "—"}
                {prospect.state || prospect.schools?.state ? `, ${prospect.state || prospect.schools?.state}` : ""}
              </div>
              <div className="k">High School</div>
              <div className="v">
                {prospect.schools ? (
                  <Link href={`/schools/${prospect.schools.id}`}>{prospect.schools.name}</Link>
                ) : (
                  <span className="empty-state">not linked to a school</span>
                )}
              </div>
              <div className="k">HS Head Coach</div>
              <div className="v">
                {prospect.schools?.hc_first_name || prospect.schools?.hc_last_name ? (
                  `${prospect.schools?.hc_first_name || ""} ${prospect.schools?.hc_last_name || ""}`.trim()
                ) : (
                  <span className="empty-state">not on file</span>
                )}
              </div>
              <div className="k">HC Email</div>
              <div className="v">{prospect.schools?.hc_email || <span className="empty-state">not on file</span>}</div>
              <div className="k">HC Cell</div>
              <div className="v">{fmtPhone(prospect.schools?.hc_cell) || <span className="empty-state">not on file</span>}</div>
              <div className="k">HC Office</div>
              <div className="v">{fmtPhone(prospect.schools?.hc_office) || <span className="empty-state">not on file</span>}</div>
              {!editingLinks && (
                <>
                  <div className="k">Level of Play</div>
                  <div className="v">{prospect.level_of_play || "—"}</div>
                  <div className="k">Hudl</div>
                  <div className="v">
                    {prospect.hudl_url ? (
                      <a href={prospect.hudl_url} target="_blank" rel="noopener noreferrer">
                        {prospect.hudl_url}
                      </a>
                    ) : (
                      "—"
                    )}
                  </div>
                  <div className="k">Highlight video</div>
                  <div className="v">
                    {prospect.highlight_url ? (
                      <a href={prospect.highlight_url} target="_blank" rel="noopener noreferrer" style={{ wordBreak: "break-all" }}>
                        {prospect.highlight_url}
                      </a>
                    ) : (
                      "—"
                    )}
                  </div>
                  <div className="k">X (Twitter)</div>
                  <div className="v">
                    {prospect.x_url ? (
                      <a href={prospect.x_url} target="_blank" rel="noopener noreferrer">
                        {prospect.x_url}
                      </a>
                    ) : (
                      "—"
                    )}
                  </div>
                </>
              )}
            </div>

            {editingLinks && (
              <form onSubmit={saveLinks} style={{ marginTop: 10, borderTop: "1px solid #eef0f3", paddingTop: 12 }}>
                {linksError && <div className="notice danger" style={{ marginBottom: 10 }}>{linksError}</div>}
                <div className="form-field">
                  <label>Class of (graduation year)</label>
                  <input value={linksForm.grad_year} onChange={(e) => setLinksForm((f) => ({ ...f, grad_year: e.target.value }))} placeholder="2028" inputMode="numeric" />
                </div>
                <div className="form-field">
                  <label>GPA</label>
                  <input value={linksForm.gpa} onChange={(e) => setLinksForm((f) => ({ ...f, gpa: e.target.value }))} placeholder="3.8" inputMode="decimal" />
                </div>
                <div className="form-field">
                  <label>Position</label>
                  <input value={linksForm.position} onChange={(e) => setLinksForm((f) => ({ ...f, position: e.target.value }))} placeholder="WR" />
                </div>
                <div className="form-field">
                  <label>Height</label>
                  <input value={linksForm.height} onChange={(e) => setLinksForm((f) => ({ ...f, height: e.target.value }))} placeholder={"6'3\""} />
                </div>
                <div className="form-field">
                  <label>Weight</label>
                  <input value={linksForm.weight} onChange={(e) => setLinksForm((f) => ({ ...f, weight: e.target.value }))} placeholder="185" />
                </div>
                <div className="form-field">
                  <label>Level of Play</label>
                  <select value={linksForm.level_of_play} onChange={(e) => setLinksForm((f) => ({ ...f, level_of_play: e.target.value }))}>
                    {LEVELS_OF_PLAY.map((l) => (
                      <option key={l} value={l}>
                        {l || "— Select —"}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="form-field">
                  <label>Hudl URL</label>
                  <input value={linksForm.hudl_url} onChange={(e) => setLinksForm((f) => ({ ...f, hudl_url: e.target.value }))} placeholder="https://www.hudl.com/profile/…" />
                </div>
                <div className="form-field">
                  <label>Highlight video link (QwikCut, YouTube, other)</label>
                  <input value={linksForm.highlight_url} onChange={(e) => setLinksForm((f) => ({ ...f, highlight_url: e.target.value }))} placeholder="https://access.qwikcut.com/highlights/…" />
                </div>
                <div className="form-field">
                  <label>X (Twitter) URL</label>
                  <input value={linksForm.x_url} onChange={(e) => setLinksForm((f) => ({ ...f, x_url: e.target.value }))} placeholder="https://x.com/username" />
                </div>
                <div style={{ display: "flex", gap: 8 }}>
                  <button className="btn btn-sm btn-primary" disabled={linksSaving}>
                    {linksSaving ? "Saving…" : "Save"}
                  </button>
                  <button type="button" className="btn btn-sm" onClick={() => setEditingLinks(false)} disabled={linksSaving}>
                    Cancel
                  </button>
                </div>
              </form>
            )}
          </div>

          <div className="card" style={{ marginBottom: 14 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
              <h3 style={{ margin: 0 }}>Measurables</h3>
              {canManageIntake && !editingMeasurables && (
                <button className="btn btn-sm" onClick={startEditMeasurables}>
                  Edit
                </button>
              )}
            </div>
            <p style={{ fontSize: 12.5, color: "#697386", marginTop: -4 }}>Combine-style testing numbers, self- or coach-reported. Leave blank if not tested.</p>
            {measurablesError && <div className="notice danger" style={{ marginBottom: 10 }}>{measurablesError}</div>}
            {editingMeasurables ? (
              <form onSubmit={saveMeasurables} style={{ marginTop: 8 }}>
                <div className="grid grid-2">
                  <div className="form-field">
                    <label>40-Yard Dash (sec)</label>
                    <input value={measurablesForm.forty_yard_dash} onChange={(e) => setMeasurablesForm((f) => ({ ...f, forty_yard_dash: e.target.value }))} placeholder="4.53" />
                  </div>
                  <div className="form-field">
                    <label>Vertical Jump (in)</label>
                    <input value={measurablesForm.vertical_jump} onChange={(e) => setMeasurablesForm((f) => ({ ...f, vertical_jump: e.target.value }))} placeholder="34.5" />
                  </div>
                  <div className="form-field">
                    <label>Broad Jump (in)</label>
                    <input value={measurablesForm.broad_jump} onChange={(e) => setMeasurablesForm((f) => ({ ...f, broad_jump: e.target.value }))} placeholder="118" />
                  </div>
                  <div className="form-field">
                    <label>Bench Press (reps @225)</label>
                    <input value={measurablesForm.bench_press_reps} onChange={(e) => setMeasurablesForm((f) => ({ ...f, bench_press_reps: e.target.value }))} placeholder="14" />
                  </div>
                  <div className="form-field">
                    <label>Shuttle (sec)</label>
                    <input value={measurablesForm.shuttle_time} onChange={(e) => setMeasurablesForm((f) => ({ ...f, shuttle_time: e.target.value }))} placeholder="4.25" />
                  </div>
                  <div className="form-field">
                    <label>Squat (max, lbs)</label>
                    <input value={measurablesForm.squat_max} onChange={(e) => setMeasurablesForm((f) => ({ ...f, squat_max: e.target.value }))} placeholder="315" />
                  </div>
                  <div className="form-field">
                    <label>Bench (max, lbs)</label>
                    <input value={measurablesForm.bench_max} onChange={(e) => setMeasurablesForm((f) => ({ ...f, bench_max: e.target.value }))} placeholder="225" />
                  </div>
                  <div className="form-field">
                    <label>Clean (max, lbs)</label>
                    <input value={measurablesForm.clean_max} onChange={(e) => setMeasurablesForm((f) => ({ ...f, clean_max: e.target.value }))} placeholder="225" />
                  </div>
                  <div className="form-field">
                    <label>Test score (SAT/ACT/PSAT)</label>
                    <input value={measurablesForm.test_score} onChange={(e) => setMeasurablesForm((f) => ({ ...f, test_score: e.target.value }))} placeholder="SAT 1090" />
                  </div>
                </div>
                <div style={{ display: "flex", gap: 8 }}>
                  <button className="btn btn-sm btn-primary" disabled={measurablesSaving}>
                    {measurablesSaving ? "Saving…" : "Save"}
                  </button>
                  <button type="button" className="btn btn-sm" onClick={() => setEditingMeasurables(false)} disabled={measurablesSaving}>
                    Cancel
                  </button>
                </div>
              </form>
            ) : (
              <div className="kv">
                <div className="k">40-Yard Dash</div>
                <div className="v">{prospect.forty_yard_dash != null ? `${prospect.forty_yard_dash}s` : <span className="empty-state">not on file</span>}</div>
                <div className="k">Vertical Jump</div>
                <div className="v">{prospect.vertical_jump != null ? `${prospect.vertical_jump}"` : <span className="empty-state">not on file</span>}</div>
                <div className="k">Broad Jump</div>
                <div className="v">{prospect.broad_jump != null ? `${prospect.broad_jump}"` : <span className="empty-state">not on file</span>}</div>
                <div className="k">Bench Press</div>
                <div className="v">{prospect.bench_press_reps != null ? `${prospect.bench_press_reps} reps @225` : <span className="empty-state">not on file</span>}</div>
                <div className="k">Shuttle</div>
                <div className="v">{prospect.shuttle_time != null ? `${prospect.shuttle_time}s` : <span className="empty-state">not on file</span>}</div>
                <div className="k">Squat (max)</div>
                <div className="v">{prospect.squat_max != null ? `${prospect.squat_max} lbs` : <span className="empty-state">not on file</span>}</div>
                <div className="k">Bench (max)</div>
                <div className="v">{prospect.bench_max != null ? `${prospect.bench_max} lbs` : <span className="empty-state">not on file</span>}</div>
                <div className="k">Clean (max)</div>
                <div className="v">{prospect.clean_max != null ? `${prospect.clean_max} lbs` : <span className="empty-state">not on file</span>}</div>
                <div className="k">Test score</div>
                <div className="v">{prospect.test_score ? prospect.test_score : <span className="empty-state">not on file</span>}</div>
              </div>
            )}
          </div>

          <MeasureHistory prospectId={prospect.id} measuresUpdatedAt={prospect.measures_updated_at} />

          {canManageIntake && (
            <div className="card" style={{ marginBottom: 14 }}>
              <h3 style={{ marginTop: 0 }}>Paste info from a sheet, bio or message</h3>
              <p style={{ fontSize: 12.5, color: "#697386", marginTop: -4 }}>
                Paste a recruiting-sheet row, a message, an X bio or a "Label: value" list (Jersey #, Positions, Height &amp; Weight, 40, Shuttle, Bench, Squat), such as "GPA 2.3, 40: 4.7, vertical 31, bench 225x12, squat 315, 6'3 185, WR, 2028, cell 407-555-1234". You choose what gets added; nothing saves until you click Add.
              </p>
              {pasteMsg && <div className="notice" style={{ marginBottom: 10 }}>{pasteMsg}</div>}
              <textarea
                value={pasteText}
                onChange={(e) => {
                  setPasteText(e.target.value);
                  setPasteRows(null);
                }}
                rows={4}
                placeholder="Paste here…"
                style={{ width: "100%", border: "1px solid #dde1e7", borderRadius: 7, padding: "8px 10px", fontFamily: "inherit", fontSize: 13 }}
              />
              <div style={{ marginTop: 8 }}>
                <button type="button" className="btn btn-sm btn-primary" onClick={readPaste} disabled={!pasteText.trim()}>
                  Read it
                </button>
              </div>
              {pasteRows && (
                <div style={{ marginTop: 12 }}>
                  {pasteRows.length ? (
                    <table style={{ width: "100%", fontSize: 13, borderCollapse: "collapse" }}>
                      <thead>
                        <tr style={{ textAlign: "left", color: "#697386" }}>
                          <th style={{ padding: "4px 6px" }}>Add</th>
                          <th style={{ padding: "4px 6px" }}>Item</th>
                          <th style={{ padding: "4px 6px" }}>On file now</th>
                          <th style={{ padding: "4px 6px" }}>From the paste</th>
                        </tr>
                      </thead>
                      <tbody>
                        {pasteRows.map((r, i) => (
                          <tr key={r.key} style={{ borderTop: "1px solid #eef0f3" }}>
                            <td style={{ padding: "5px 6px" }}>
                              <input
                                type="checkbox"
                                checked={r.tick}
                                onChange={(e) => setPasteRows((rows) => rows.map((x, j) => (j === i ? { ...x, tick: e.target.checked } : x)))}
                              />
                            </td>
                            <td style={{ padding: "5px 6px" }}>{r.label}</td>
                            <td style={{ padding: "5px 6px", color: r.conflict ? "#b45309" : "#697386" }}>{r.current || "blank"}</td>
                            <td style={{ padding: "5px 6px", fontWeight: 600, wordBreak: "break-all" }}>
                              {r.found}
                              {r.conflict ? <span style={{ color: "#b45309", fontWeight: 400 }}> (differs; tick to replace)</span> : null}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  ) : (
                    <div className="empty-state">Nothing new was found in that paste.</div>
                  )}
                  {pasteNotes.map((n) => (
                    <div key={n} style={{ fontSize: 12, color: "#697386", marginTop: 6 }}>
                      {n}
                    </div>
                  ))}
                  {pasteRows.length > 0 && (
                    <div style={{ marginTop: 10 }}>
                      <button type="button" className="btn btn-sm btn-primary" onClick={applyPaste} disabled={pasteSaving || !pasteRows.some((r) => r.tick)}>
                        {pasteSaving ? "Saving…" : `Add ${pasteRows.filter((r) => r.tick).length} selected`}
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          <div className="card">
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
              <h3 style={{ margin: 0 }}>Contact Info</h3>
              {canManageIntake && !editingContact && (
                <button className="btn btn-sm" onClick={startEditContact}>
                  {prospect.athlete_email || prospect.athlete_cell ? "Edit" : "Add email / cell"}
                </button>
              )}
            </div>

            {!editingContact && !prospect.guardian_authorized && (
              <div className="notice" style={{ marginBottom: 10 }}>
                Guardian authorization not confirmed for this submission — contact carefully and verify eligibility to be reached directly.
              </div>
            )}

            {editingContact ? (
              <form onSubmit={saveContact} style={{ marginTop: 8 }}>
                {contactError && <div className="notice danger" style={{ marginBottom: 10 }}>{contactError}</div>}
                <div className="form-field">
                  <label>Email</label>
                  <input type="email" value={contactForm.athlete_email} onChange={(e) => setContactForm((f) => ({ ...f, athlete_email: e.target.value }))} placeholder="athlete@email.com" />
                </div>
                <div className="form-field">
                  <label>Cell</label>
                  <input value={contactForm.athlete_cell} onChange={(e) => setContactForm((f) => ({ ...f, athlete_cell: e.target.value }))} placeholder="(555) 555-5555" />
                </div>
                <label style={{ display: "flex", gap: 6, alignItems: "center", fontSize: 12.5, margin: "10px 0" }}>
                  <input type="checkbox" checked={contactForm.guardian_authorized} onChange={(e) => setContactForm((f) => ({ ...f, guardian_authorized: e.target.checked }))} />
                  Guardian authorization confirmed for contacting this athlete directly (required if under 18)
                </label>
                <div style={{ borderTop: "1px solid #eef0f3", paddingTop: 10, marginBottom: 10 }}>
                  <div style={{ fontSize: 12.5, fontWeight: 600, color: "#3a4557", marginBottom: 6 }}>Parent / Guardian Contact</div>
                  <div className="grid grid-2">
                    <div className="form-field">
                      <label>Guardian First Name</label>
                      <input value={contactForm.guardian_first_name} onChange={(e) => setContactForm((f) => ({ ...f, guardian_first_name: e.target.value }))} />
                    </div>
                    <div className="form-field">
                      <label>Guardian Last Name</label>
                      <input value={contactForm.guardian_last_name} onChange={(e) => setContactForm((f) => ({ ...f, guardian_last_name: e.target.value }))} />
                    </div>
                    <div className="form-field">
                      <label>Guardian Email</label>
                      <input type="email" value={contactForm.guardian_email} onChange={(e) => setContactForm((f) => ({ ...f, guardian_email: e.target.value }))} placeholder="parent@email.com" />
                    </div>
                    <div className="form-field">
                      <label>Guardian Cell</label>
                      <input value={contactForm.guardian_cell} onChange={(e) => setContactForm((f) => ({ ...f, guardian_cell: e.target.value }))} placeholder="(555) 555-5555" />
                    </div>
                  </div>
                </div>
                <div style={{ display: "flex", gap: 8 }}>
                  <button className="btn btn-sm btn-primary" disabled={contactSaving}>
                    {contactSaving ? "Saving…" : "Save"}
                  </button>
                  <button type="button" className="btn btn-sm" onClick={() => setEditingContact(false)} disabled={contactSaving}>
                    Cancel
                  </button>
                </div>
              </form>
            ) : (
              <div className="kv">
                <div className="k">Email</div>
                <div className="v">{prospect.athlete_email || <span className="empty-state">not on file</span>}</div>
                <div className="k">Cell</div>
                <div className="v">{fmtPhone(prospect.athlete_cell) || <span className="empty-state">not on file</span>}</div>
                <div className="k">Guardian Auth.</div>
                <div className="v">{prospect.guardian_authorized ? "Confirmed" : "Not confirmed"}</div>
                <div className="k">Guardian Name</div>
                <div className="v">
                  {prospect.guardian_first_name || prospect.guardian_last_name ? (
                    `${prospect.guardian_first_name || ""} ${prospect.guardian_last_name || ""}`.trim()
                  ) : (
                    <span className="empty-state">not on file</span>
                  )}
                </div>
                <div className="k">Guardian Email</div>
                <div className="v">{prospect.guardian_email || <span className="empty-state">not on file</span>}</div>
                <div className="k">Guardian Cell</div>
                <div className="v">{fmtPhone(prospect.guardian_cell) || <span className="empty-state">not on file</span>}</div>
              </div>
            )}
          </div>
        </div>

        <div>
          <div className="card" style={{ marginBottom: 14 }}>
            <h3>Coach Evaluation</h3>
            <p style={{ margin: 0, fontSize: 13.5 }}>{prospect.coach_evaluation || <span className="empty-state">No evaluation submitted.</span>}</p>
          </div>

          {(prospect.hc_rating || prospect.scout_rating || prospect.best_rating || prospect.strengths || prospect.weaknesses || prospect.scout_comments || prospect.combine_stats || prospect.x_profile || prospect.x_followers || prospect.hudl_team_url || prospect.sheet_source) && (
            <div className="card" style={{ marginBottom: 14 }}>
              <h3>Scouting Sheet Details</h3>
              <div className="kv">
                {prospect.hc_rating && (<><div className="k">HC Rating</div><div className="v">{prospect.hc_rating}</div></>)}
                {prospect.scout_rating && (<><div className="k">Scout Rating</div><div className="v">{prospect.scout_rating}</div></>)}
                {prospect.best_rating && (<><div className="k">Best Rating</div><div className="v">{prospect.best_rating}</div></>)}
                {prospect.strengths && (<><div className="k">Strengths</div><div className="v">{prospect.strengths}</div></>)}
                {prospect.weaknesses && (<><div className="k">Weaknesses</div><div className="v">{prospect.weaknesses}</div></>)}
                {prospect.scout_comments && (<><div className="k">Scout Comments</div><div className="v">{prospect.scout_comments}</div></>)}
                {prospect.combine_stats && (<><div className="k">Combine Stats</div><div className="v">{prospect.combine_stats}</div></>)}
                {prospect.x_profile && (<><div className="k">X Handle</div><div className="v">{prospect.x_profile}</div></>)}
                {(prospect.x_views || prospect.x_following || prospect.x_followers) && (
                  <>
                    <div className="k">X Stats</div>
                    <div className="v">
                      {[prospect.x_views && `${prospect.x_views} views`, prospect.x_following && `${prospect.x_following} following`, prospect.x_followers && `${prospect.x_followers} followers`].filter(Boolean).join(" · ")}
                    </div>
                  </>
                )}
                {prospect.hudl_team_url && (
                  <>
                    <div className="k">Hudl Team</div>
                    <div className="v"><a href={prospect.hudl_team_url} target="_blank" rel="noopener noreferrer">{prospect.hudl_team_url}</a></div>
                  </>
                )}
                {prospect.sheet_source && (<><div className="k">Source</div><div className="v">{prospect.sheet_source}</div></>)}
              </div>
            </div>
          )}

          <div className="card" style={{ marginBottom: 14 }}>
            <h3>Events</h3>
            <p style={{ fontSize: 12.5, color: "#697386", marginTop: -4 }}>
              Camps, combines, and showcases this athlete is tagged to attend.
            </p>
            {eventsError && <div className="notice danger" style={{ marginBottom: 10 }}>{eventsError}</div>}
            {loadingEvents ? (
              <div className="empty-state">Loading…</div>
            ) : taggedEvents.length === 0 ? (
              <div className="empty-state" style={{ marginBottom: 10 }}>Not tagged to any events yet.</div>
            ) : (
              <div style={{ marginBottom: 10 }}>
                {taggedEvents.map((te) =>
                  te.events ? (
                    <div className="log-item" key={te.id}>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 8 }}>
                        <div>
                          <Link href={`/events/${te.events.id}`} style={{ fontWeight: 700 }}>
                            {te.events.name}
                          </Link>{" "}
                          <span
                            className={EVENT_TYPE_BADGE[te.events.event_type]}
                            style={{ padding: "2px 8px", borderRadius: 20, fontSize: 11, fontWeight: 700, marginLeft: 4 }}
                          >
                            {EVENT_TYPE_LABEL[te.events.event_type]}
                          </span>
                          <div style={{ fontSize: 12, color: "#697386", marginTop: 2 }}>
                            {fmtEventDateRange(te.events.event_date, te.events.end_date)}
                            {(te.events.city || te.events.state) ? ` · ${[te.events.city, te.events.state].filter(Boolean).join(", ")}` : ""}
                          </div>
                          {te.note && <div style={{ fontSize: 12, color: "#3c4658", marginTop: 2 }}>{te.note}</div>}
                        </div>
                        {(te.added_by === user?.id || canModerateEvents) && (
                          <button className="btn btn-sm btn-danger" onClick={() => removeEventTag(te.id, te.added_by)} disabled={removingEventId === te.id}>
                            {removingEventId === te.id ? "…" : "Remove"}
                          </button>
                        )}
                      </div>
                    </div>
                  ) : null
                )}
              </div>
            )}
            <div className="form-field">
              <label>Tag to an Event</label>
              <input value={eventQuery} onChange={(e) => searchEvents(e.target.value)} placeholder="Search events by name…" />
            </div>
            {eventResults.length > 0 && (
              <div style={{ border: "1px solid var(--gray-200)", borderRadius: 8, maxHeight: 200, overflow: "auto" }}>
                {eventResults.map((ev) => (
                  <div key={ev.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "6px 10px", borderBottom: "1px solid var(--gray-100)" }}>
                    <div style={{ fontSize: 12.5 }}>
                      {ev.name}
                      {ev.event_date ? ` · ${fmtEventDateRange(ev.event_date, ev.end_date)}` : ""}
                    </div>
                    <button className="btn btn-sm btn-primary" onClick={() => addEventTag(ev)} disabled={addingEventId === ev.id}>
                      {addingEventId === ev.id ? "Adding…" : "+ Add"}
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="card" style={{ marginBottom: 14 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
              <h3 style={{ margin: 0 }}>AI Scouting Insight</h3>
              <button className="btn btn-sm" onClick={generateAiInsight} disabled={aiLoading}>
                {aiLoading ? "Generating…" : prospect.ai_summary ? "Refresh" : "Generate AI Insight"}
              </button>
            </div>
            <p style={{ fontSize: 12.5, color: "#697386", marginTop: -4 }}>
              AI-generated from the facts on this page — <strong>not verified</strong>, and not a substitute for film or a coach&apos;s own evaluation. Generated on demand only.
            </p>
            {aiError && <div className="notice danger" style={{ marginBottom: 10 }}>{aiError}</div>}
            {prospect.ai_summary ? (
              <div style={{ background: "#f7f8fa", border: "1px solid #eef0f3", borderRadius: 8, padding: 10 }}>
                <div style={{ display: "flex", gap: 6, alignItems: "center", marginBottom: 6 }}>
                  <span className="badge" style={{ background: "#e8e2f7", color: "#4b3a8f" }}>AI-generated · not verified</span>
                  {prospect.ai_sleeper_flag && (
                    <span className="badge badge-not-contacted" title={prospect.ai_sleeper_reason || ""}>
                      AI Flag: Possible Sleeper
                    </span>
                  )}
                </div>
                <p style={{ margin: 0, fontSize: 13.5 }}>{prospect.ai_summary}</p>
                {prospect.ai_sleeper_flag && prospect.ai_sleeper_reason && (
                  <p style={{ margin: "6px 0 0", fontSize: 12.5, color: "#697386" }}>Why: {prospect.ai_sleeper_reason}</p>
                )}
                {prospect.ai_evaluated_at && (
                  <p style={{ margin: "6px 0 0", fontSize: 11, color: "#9aa2b1" }}>Generated {new Date(prospect.ai_evaluated_at).toLocaleString()}</p>
                )}
              </div>
            ) : (
              <div className="empty-state">No AI insight generated yet.</div>
            )}
          </div>

          {canSetRecruitingStatus && (
            <div className="card" style={{ marginBottom: 14 }}>
              <h3>Scouting ({college?.name || "your college"})</h3>
              <p style={{ fontSize: 12.5, color: "#697386", marginTop: -4 }}>
                Your college&apos;s own rating, tags, and notes on this athlete — private to your staff, not visible to other colleges.
              </p>
              {scoutingError && <div className="notice danger" style={{ marginBottom: 10 }}>{scoutingError}</div>}
              {scoutingLoading ? (
                <div className="empty-state">Loading…</div>
              ) : (
                <>
                  <div style={{ marginBottom: 12 }}>
                    <div style={{ fontSize: 12, fontWeight: 600, color: "#3a4557", marginBottom: 4 }}>Rating</div>
                    <div style={{ display: "flex", gap: 3 }}>
                      {[1, 2, 3, 4, 5].map((n) => (
                        <button
                          key={n}
                          type="button"
                          title={`${n} star${n > 1 ? "s" : ""} — click again to clear`}
                          onClick={() => setRating(n)}
                          disabled={ratingSaving}
                          style={{ border: "none", background: "none", cursor: "pointer", padding: 0, fontSize: 22, lineHeight: 1, color: n <= scoutingRating ? "#c9971f" : "#dde1e7" }}
                        >
                          ★
                        </button>
                      ))}
                    </div>
                  </div>

                  <div style={{ marginBottom: 12 }}>
                    <div style={{ fontSize: 12, fontWeight: 600, color: "#3a4557", marginBottom: 6 }}>Tags</div>
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                      {TAG_OPTIONS.map((tag) => {
                        const active = scoutingTags.includes(tag);
                        return (
                          <button
                            key={tag}
                            type="button"
                            className="btn btn-sm"
                            disabled={tagSaving === tag}
                            onClick={() => toggleTag(tag)}
                            style={active ? { background: "#131a2b", color: "#fff", borderColor: "#131a2b" } : undefined}
                          >
                            {tag}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div>
                    <div style={{ fontSize: 12, fontWeight: 600, color: "#3a4557", marginBottom: 2 }}>Notes</div>
                    <p style={{ fontSize: 11, color: "#9aa2b1", margin: "0 0 8px" }}>
                      Referencing the Hudl film above? Add a moment marker (e.g. &quot;2:15&quot;) and a category so film breakdowns are easy to skim later. Hudl doesn&apos;t let us jump the player to it automatically — it&apos;s a note to yourself/your staff.
                    </p>
                    <form onSubmit={addNote} style={{ marginBottom: 10 }}>
                      <div style={{ display: "flex", gap: 6, marginBottom: 6, flexWrap: "wrap" }}>
                        <input
                          value={noteTimestamp}
                          onChange={(e) => setNoteTimestamp(e.target.value)}
                          placeholder="Film marker (optional, e.g. 2:15)"
                          style={{ width: 190 }}
                        />
                        <select value={noteCategory} onChange={(e) => setNoteCategory(e.target.value)} style={{ width: 190 }}>
                          {NOTE_CATEGORIES.map((c) => (
                            <option key={c} value={c}>
                              {c}
                            </option>
                          ))}
                        </select>
                      </div>
                      <div style={{ display: "flex", gap: 6 }}>
                        <input
                          value={noteDraft}
                          onChange={(e) => setNoteDraft(e.target.value)}
                          placeholder="Add a scouting note…"
                          style={{ flex: 1 }}
                        />
                        <button className="btn btn-sm btn-primary" disabled={noteSaving || !noteDraft.trim()}>
                          {noteSaving ? "Saving…" : "Add"}
                        </button>
                      </div>
                    </form>
                    {scoutingNotes.length ? (
                      scoutingNotes.map((n) => (
                        <div className="log-item" key={n.id}>
                          <span className="when">
                            {new Date(n.created_at).toLocaleString()}
                            {n.film_timestamp ? ` · film @ ${n.film_timestamp}` : ""}
                          </span>
                          {n.note_category && (
                            <span className="badge badge-not-contacted" style={{ marginRight: 6, marginBottom: 4, display: "inline-block" }}>
                              {n.note_category}
                            </span>
                          )}
                          <div style={{ fontSize: 13 }}>{n.note}</div>
                        </div>
                      ))
                    ) : (
                      <div className="empty-state">No notes yet.</div>
                    )}
                  </div>
                </>
              )}
            </div>
          )}

          <div className="card" style={{ marginBottom: 14 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
              <h3 style={{ margin: 0 }}>Offers &amp; Commitment</h3>
              {canManageIntake && !editingOutcome && (
                <button className="btn btn-sm" onClick={startEditOutcome}>
                  Edit
                </button>
              )}
            </div>
            <p style={{ fontSize: 12.5, color: "#697386", marginTop: -4 }}>
              Self- or coach-reported, independent of any one college&apos;s own Recruiting Interest above.
            </p>
            {editingOutcome ? (
              <form onSubmit={saveOutcome} style={{ marginTop: 8 }}>
                {outcomeError && <div className="notice danger" style={{ marginBottom: 10 }}>{outcomeError}</div>}
                <div className="form-field">
                  <label>Offers Received</label>
                  <input value={outcomeForm.offers_received} onChange={(e) => setOutcomeForm((f) => ({ ...f, offers_received: e.target.value }))} placeholder="Texas A&amp;M, Ole Miss, Duke" />
                </div>
                <div className="form-field">
                  <label>Committed To</label>
                  <input value={outcomeForm.committed_to} onChange={(e) => setOutcomeForm((f) => ({ ...f, committed_to: e.target.value }))} placeholder="Leave blank if uncommitted" />
                </div>
                <div style={{ display: "flex", gap: 8 }}>
                  <button className="btn btn-sm btn-primary" disabled={outcomeSaving}>
                    {outcomeSaving ? "Saving…" : "Save"}
                  </button>
                  <button type="button" className="btn btn-sm" onClick={() => setEditingOutcome(false)} disabled={outcomeSaving}>
                    Cancel
                  </button>
                </div>
              </form>
            ) : (
              <div className="kv">
                <div className="k">Offers Received</div>
                <div className="v">{prospect.offers_received || <span className="empty-state">none on file</span>}</div>
                <div className="k">Committed To</div>
                <div className="v">{prospect.committed_to || <span className="empty-state">not yet committed</span>}</div>
              </div>
            )}
          </div>

          {canSetRecruitingStatus && (
            <div className="card" style={{ marginBottom: 14 }}>
              <h3>Watchlist &amp; Contact ({college?.name || "your college"})</h3>
              <p style={{ fontSize: 12.5, color: "#697386", marginTop: -4 }}>
                Same data shown on the Recruiting Board, tied to this athlete&apos;s high school.
              </p>
              {schoolContextLoading ? (
                <div className="empty-state">Loading…</div>
              ) : !prospect.school_id ? (
                <div className="empty-state">Not linked to a school yet.</div>
              ) : (
                <div className="kv">
                  <div className="k">On Watchlist</div>
                  <div className="v">
                    {schoolContext.watchlisted ? <span className="badge badge-contacted">Watchlisted</span> : "No"}
                  </div>
                  <div className="k">Last Contact</div>
                  <div className="v">
                    {schoolContext.lastContact ? (
                      `${schoolContext.lastContact.contact_date} — ${schoolContext.lastContact.contact_type}`
                    ) : (
                      <span className="badge badge-not-contacted">None logged</span>
                    )}
                  </div>
                </div>
              )}
              {prospect.schools?.id && (
                <Link href={`/schools/${prospect.schools.id}`} className="btn btn-sm" style={{ marginTop: 10, display: "inline-flex" }}>
                  Manage on school profile →
                </Link>
              )}
            </div>
          )}

          {canSetRecruitingStatus && (
            <div className="card" style={{ marginBottom: 14 }}>
              <h3>Recruiting Interest</h3>
              <p style={{ fontSize: 12.5, color: "#697386", marginTop: -4 }}>
                Your college&apos;s own board status for this athlete — separate from the submission status below, and not visible to other colleges.
              </p>
              {recruitingError && <div className="notice danger" style={{ marginBottom: 10 }}>{recruitingError}</div>}
              {recruitingLoading ? (
                <div className="empty-state">Loading…</div>
              ) : (
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  {RECRUITING_STATUSES.map((s) => (
                    <button
                      key={s}
                      className={`btn btn-sm ${recruitingStatus === s ? "btn-gold" : ""}`}
                      disabled={recruitingSaving || recruitingStatus === s}
                      onClick={() => setRecruiting(s)}
                    >
                      {RECRUITING_LABEL[s]}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {canManageIntake && (
            <div className="card" style={{ marginBottom: 14 }}>
              <h3>Submission Status</h3>
              <p style={{ fontSize: 12.5, color: "#697386", marginTop: -4 }}>Where this submission stands in the intake/review pipeline.</p>
              {statusError && <div className="notice danger" style={{ marginBottom: 10 }}>{statusError}</div>}
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                {INTAKE_STATUSES.map((s) => (
                  <button
                    key={s}
                    className={`btn btn-sm ${prospect.status === s ? "btn-primary" : ""}`}
                    disabled={statusSaving || prospect.status === s}
                    onClick={() => setIntakeStatus(s)}
                  >
                    {s.charAt(0).toUpperCase() + s.slice(1)}
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="card" style={{ marginBottom: 14 }}>
            <h3>Submission Info</h3>
            <div className="kv">
              <div className="k">Submitted</div>
              <div className="v">{new Date(prospect.created_at).toLocaleDateString()}</div>
            </div>
          </div>

          {canManageIntake && (
            <div className="card">
              <h3>Danger Zone</h3>
              {deleteError && <div className="notice danger" style={{ marginBottom: 10 }}>{deleteError}</div>}
              <button className="btn btn-sm btn-danger" onClick={deleteProspect} disabled={deleting}>
                {deleting ? "Deleting…" : "Delete Prospect"}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
