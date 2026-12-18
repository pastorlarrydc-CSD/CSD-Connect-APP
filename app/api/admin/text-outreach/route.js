// app/api/admin/text-outreach/route.js
//
// The Text Outreach worklist: every coach phone number worth texting to learn who the
// NEW head coach is and what their cell is.
//
// GET  /api/admin/text-outreach
//   -> one card per phone number, built from two sources:
//        1. DUPLICATES -- the same number is the live cell at 2+ open schools (a coach moved
//           and one school's record was never updated). Reads EVERY school with a cell, in
//           pages of 1,000 (a single unpaged read stops at 1,000 of ~3,800 and used to hide
//           most duplicates).
//        2. DEPARTED COACHES -- the view text_outreach_departed: each school's most recent
//           real coach turnover and the cell that belonged to the old coach. When that same
//           number is live at a different school the card is "moved" (the coach probably
//           landed there).
//      plus the progress saved in cell_text_outreach (texted / replied / saved).
//
// POST /api/admin/text-outreach
//   { action: "status", phone, school_ids, status, note }  -- texted | replied | no_answer |
//        wrong_number | skip | reset
//   { action: "save", phone, school_id, first_name, last_name, cell, confirm_only }  -- writes
//        the coach's reply to the school (one change-log row per field) and marks it saved.
//
//   { action: "trace", phones: [..up to 25..] }  -- FOLLOW THE COACH: for each number, find where the departed
//        coach is coaching now (other schools with a head coach of the same name), scored with reasons.
//        Read-only.
//   { action: "trace_web", phone }  -- on-demand web check (Serper + AI) for where he coaches now. Read-only.
//   { action: "follow", phone, from_school_id, to_school_id, clear_old, overwrite, dry_run }  -- move the cell
//        to the school he is coaching at now (and optionally clear it from the old school). Safety rules in
//        lib/coachTrail.js. Writes one change-log row per field.
//   { action: "follow_bulk", moves: [{phone, from_school_id, to_school_id}], dry_run }  -- the same, many at once;
//        never replaces a different cell; always run as a dry run first.
//   { action: "clear_stale", phone, school_id }  -- "Coach moved" cards: remove the number from the old school
//        because it is live at another school.
//   { action: "school_search", q, state }  -- find a school by name (to move a cell to a school he told you about).
//   { action: "mark_handled", items: [{phone, school_ids, kind}] }  -- close "Looks handled" cards (max 200 per call).
//   { action: "keep_open", phone, school_ids }  -- keep a "Looks handled" card on the To-text list.
//   { action: "not_him", phone, school_id }  -- remember that a suggested school is a different man.
//   { action: "coop", phone, school_ids }  -- same coach at both schools: mark them a co-op and close the card.
//   { action: "bulk_no_answer", items: [{phone, school_ids}] }  -- numbers whose follow-up text also got nothing: move
//        the ones still marked "texted" to "No answer" (max 300 per call).
//
// Reviewer-only (verifier / sysadmin), admin client for the reads and writes, same bearer-token
// pattern as /api/admin/finish-line.
import { NextResponse } from "next/server";
import { getSupabaseRouteClient } from "@/lib/supabase/routeClient";
import { getSupabaseAdminClient } from "@/lib/supabase/admin";
import { rankCandidates, checkFollow, checkClearStale, webQuery, schoolCore, classifyHandled, last10 as trailLast10, FOLLOW_NOTE, NOT_HIM_NOTE, HANDLED_NOTE, KEEP_NOTE } from "@/lib/coachTrail";
import { searchWeb, serperLocationForState, parseModelJson, MODEL } from "@/lib/coachInfoLookup";

const REVIEWER_ROLES = ["verifier", "sysadmin"];

// SAME COACH AT BOTH SCHOOLS: the co-op shortcut writes this source to the change log.
const COOP_SOURCE = "Text outreach - same coach at both schools; marked as a co-op / combined program";
const PRIORITY_STATES = ["TX", "FL", "GA", "CA", "OH", "IN"];
const SCHOOL_COLS = "id,name,city,state,hc_first_name,hc_last_name,hc_cell,hc_office,phone,verification_status";
const TRACE_COLS = `${SCHOOL_COLS},is_closed`;
const TRACE_BATCH = 25;
const BULK_MAX = 60;
const STATUSES = ["texted", "replied", "no_answer", "wrong_number", "skip"];
const PAGE = 1000;
const IN_CHUNK = 150;

const last10 = (v) => String(v || "").replace(/\D/g, "").slice(-10);
const clean = (v) => String(v || "").trim();

function chunk(arr, n) {
  const out = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}

// Reads every row of a query in pages of 1,000 -- build(from, to) returns the ranged query.
async function fetchAll(build) {
  const out = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await build(from, from + PAGE - 1);
    if (error) throw error;
    out.push(...(data || []));
    if (!data || data.length < PAGE) break;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// SAVE + CO-OP helpers
// ---------------------------------------------------------------------------------------------

// Writes a coach's reply to one school: the new head coach's name and cell, or "the number is right".
// Returns { code, body }. Used by the typed reply form.
async function saveReply(admin, userId, { phone, schoolId, first, last, cell, confirmOnly, source }) {
  const nowIso = new Date().toISOString();
  const { data: school, error: sErr } = await admin
    .from("schools")
    .select("id,name,hc_first_name,hc_last_name,hc_cell,hc_office,phone,is_closed")
    .eq("id", schoolId)
    .maybeSingle();
  if (sErr) throw sErr;
  if (!school || school.is_closed) return { code: 404, body: { error: "That school is closed or not found." } };

  const updates = {};
  const logs = [];
  const queue = (field, oldVal, newVal) => {
    updates[field] = newVal;
    logs.push({ school_id: schoolId, field_name: field, old_value: oldVal ?? null, new_value: newVal, source, changed_by: userId, changed_at: nowIso });
  };

  let nameChanged = false;
  if (!confirmOnly) {
    const f = clean(first);
    const l = clean(last);
    if (f && f !== clean(school.hc_first_name)) {
      queue("hc_first_name", school.hc_first_name, f);
      nameChanged = true;
    }
    if (l && l !== clean(school.hc_last_name)) {
      queue("hc_last_name", school.hc_last_name, l);
      nameChanged = true;
    }
    const cellRaw = clean(cell);
    if (cellRaw) {
      const c = last10(cellRaw);
      if (c.length !== 10) return { code: 400, body: { error: "Enter the cell as a 10-digit number." } };
      if (c === last10(school.hc_office) || c === last10(school.phone)) {
        return { code: 400, body: { error: "That is the school's own phone line, not a cell. Enter the coach's cell." } };
      }
      if (c !== last10(school.hc_cell)) queue("hc_cell", school.hc_cell, c);
    }
    if (Object.keys(updates).length === 0) {
      return { code: 400, body: { error: "Nothing new to save. Enter the new coach's cell or name, or use \"Number is right\"." } };
    }
    // A new head coach's name means the email on file may still be the OLD coach's, so flag the
    // school for review instead of leaving a verified-looking record that can't be trusted.
    if (nameChanged) {
      updates.needs_review = true;
      updates.needs_review_note = "Text outreach: a new head coach name was entered from a text reply. Confirm the email belongs to the new coach before the next send.";
      updates.needs_review_marked_at = nowIso;
      logs.push({ school_id: schoolId, field_name: "needs_review", old_value: null, new_value: "true", source, changed_by: userId, changed_at: nowIso });
    }
    const { error: uErr } = await admin.from("schools").update(updates).eq("id", schoolId);
    if (uErr) throw uErr;
    const { error: lErr } = await admin.from("school_change_log").insert(logs);
    if (lErr) throw lErr;
  }

  const { error: pErr } = await admin
    .from("cell_text_outreach")
    .upsert([{ phone, school_id: schoolId, status: "replied", saved_at: nowIso, saved_by: userId, updated_at: nowIso }], { onConflict: "phone,school_id" });
  if (pErr) throw pErr;
  return { code: 200, body: { ok: true, saved_at: nowIso, changed: Object.keys(updates), flagged_for_review: nameChanged } };
}

// "Same coach at both schools": mark the schools as a co-op and close the card. Only for numbers that really are
// the live cell at 2+ open schools.
async function markCoop(admin, userId, phone, schoolIds) {
  const nowIso = new Date().toISOString();
  const live = await schoolsWithCell(admin, phone);
  const liveIds = new Set(live.map((s) => s.id));
  const ids = Array.from(new Set((schoolIds || []).map(Number).filter((x) => Number.isFinite(x) && liveIds.has(x))));
  if (ids.length < 2) return { code: 400, body: { error: "This number is not the live cell at two or more open schools any more. Refresh the list." } };
  const { data: rows, error } = await admin.from("schools").select("id,is_co_op").in("id", ids);
  if (error) throw error;
  const todo = (rows || []).filter((r) => r.is_co_op !== "Yes");
  if (todo.length > 0) {
    const { error: uErr } = await admin.from("schools").update({ is_co_op: "Yes" }).in("id", todo.map((r) => r.id));
    if (uErr) throw uErr;
    const logRows = todo.map((r) => ({ school_id: r.id, field_name: "is_co_op", old_value: r.is_co_op == null ? null : String(r.is_co_op), new_value: "Yes", source: COOP_SOURCE, changed_by: userId, changed_at: nowIso }));
    const { error: lErr } = await admin.from("school_change_log").insert(logRows);
    if (lErr) throw lErr;
  }
  const { error: pErr } = await admin
    .from("cell_text_outreach")
    .upsert(ids.map((school_id) => ({ phone, school_id, status: "replied", saved_at: nowIso, saved_by: userId, note: "coop", updated_at: nowIso })), { onConflict: "phone,school_id" });
  if (pErr) throw pErr;
  return { code: 200, body: { ok: true, saved_at: nowIso, marked: todo.length, schools: ids.length } };
}


// ---------------------------------------------------------------------------------------------
// FOLLOW THE COACH helpers
// ---------------------------------------------------------------------------------------------

// Every open school that has this number as a head-coach cell, whatever format it was typed in
// ("5039302112", "503-930-2112", "(503) 930-2112", "15039302112").
async function schoolsWithCell(admin, phone) {
  const p = last10(phone);
  if (p.length !== 10) return [];
  const { data, error } = await admin
    .from("schools")
    .select(TRACE_COLS)
    .eq("is_closed", false)
    .ilike("hc_cell", `%${p.slice(0, 3)}%${p.slice(3, 6)}%${p.slice(6)}%`)
    .limit(50);
  if (error) throw error;
  return (data || []).filter((s) => last10(s.hc_cell) === p);
}

const titleCase = (v) => String(v || "").toLowerCase().replace(/(^|[\s'-])([a-z])/g, (m, a, b) => a + b.toUpperCase());

// The most recent time each school's head-coach last name changed.
async function coachChangeDates(admin, ids) {
  const out = new Map();
  for (const part of chunk(ids, IN_CHUNK)) {
    const { data, error } = await admin
      .from("school_change_log")
      .select("school_id,changed_at")
      .eq("field_name", "hc_last_name")
      .in("school_id", part)
      .order("changed_at", { ascending: false })
      .limit(1000);
    if (error) throw error;
    (data || []).forEach((r) => {
      if (!out.has(r.school_id)) out.set(r.school_id, r.changed_at);
    });
  }
  return out;
}

// For up to TRACE_BATCH numbers: where is the departed coach now? Read-only.
async function traceNumbers(admin, phones) {
  const wanted = Array.from(new Set((phones || []).map(last10).filter((p) => p.length === 10))).slice(0, TRACE_BATCH);
  const result = {};
  if (wanted.length === 0) return result;

  const { data: depRows, error: dErr } = await admin.from("text_outreach_departed").select("*").in("dep_cell", wanted);
  if (dErr) throw dErr;
  const depByPhone = new Map();
  (depRows || []).forEach((d) => {
    const prev = depByPhone.get(d.dep_cell);
    if (!prev || new Date(d.turnover_at) > new Date(prev.turnover_at)) depByPhone.set(d.dep_cell, d);
  });

  const oldIds = Array.from(new Set(Array.from(depByPhone.values()).map((d) => d.school_id)));
  const oldSchools = new Map();
  for (const part of chunk(oldIds, IN_CHUNK)) {
    const { data, error } = await admin.from("schools").select(TRACE_COLS).in("id", part);
    if (error) throw error;
    (data || []).forEach((s) => oldSchools.set(s.id, s));
  }

  // Dismissed ("Not him") schools for these numbers.
  const { data: dismissRows, error: nErr } = await admin.from("cell_text_outreach").select("phone,school_id").in("phone", wanted).eq("note", NOT_HIM_NOTE);
  if (nErr) throw nErr;
  const dismissed = new Map();
  (dismissRows || []).forEach((r) => {
    if (!dismissed.has(r.phone)) dismissed.set(r.phone, new Set());
    dismissed.get(r.phone).add(r.school_id);
  });

  // Every open school whose head coach has one of these last names.
  const variants = new Set();
  depByPhone.forEach((d) => {
    const l = String(d.dep_last || "").trim();
    if (!l) return;
    [l, titleCase(l), l.toUpperCase(), l.toLowerCase()].forEach((v) => variants.add(v));
  });
  let candRows = [];
  const varList = Array.from(variants);
  for (const part of chunk(varList, 60)) {
    const rows = await fetchAll((a, b) => admin.from("schools").select(TRACE_COLS).eq("is_closed", false).in("hc_last_name", part).order("id").range(a, b));
    candRows = candRows.concat(rows);
  }
  const changeDates = await coachChangeDates(admin, Array.from(new Set(candRows.map((r) => r.id))));
  candRows.forEach((r) => {
    r.coach_changed_at = changeDates.get(r.id) || null;
  });

  for (const phone of wanted) {
    const d = depByPhone.get(phone);
    if (!d) {
      result[phone] = { departed: null, candidates: [] };
      continue;
    }
    const old = oldSchools.get(d.school_id) || {};
    const dep = { first: d.dep_first || "", last: d.dep_last || "", cell: phone, state: old.state || "", turnover_at: d.turnover_at, school_id: d.school_id };
    const candidates = rankCandidates(dep, candRows, { dismissed: dismissed.get(phone) });
    result[phone] = {
      departed: {
        school_id: d.school_id,
        school: old.name || "",
        city: old.city || "",
        state: old.state || "",
        first: dep.first,
        last: dep.last,
        turnover_at: d.turnover_at,
        current_first: old.hc_first_name || "",
        current_last: old.hc_last_name || "",
        cell_still_on_old: trailLast10(old.hc_cell) === phone,
      },
      candidates,
    };
  }
  return result;
}

// Apply (or dry-run) moving a cell from the old school to the one the coach is at now.
async function applyFollow(admin, userId, { phone, from_school_id, to_school_id, clear_old, overwrite, dry_run }) {
  const p = last10(phone);
  const fromId = Number(from_school_id);
  const toId = Number(to_school_id);
  if (p.length !== 10 || !Number.isFinite(fromId) || !Number.isFinite(toId)) return { ok: false, errors: ["Missing number or school."] };
  const { data: both, error } = await admin.from("schools").select(TRACE_COLS).in("id", [fromId, toId]);
  if (error) throw error;
  const from = (both || []).find((s) => s.id === fromId);
  const to = (both || []).find((s) => s.id === toId);
  const others = await schoolsWithCell(admin, p);
  const check = checkFollow({ phone: p, from, to, others, overwrite: Boolean(overwrite), clearOld: Boolean(clear_old) });
  const plan = {
    to: to ? { id: to.id, name: to.name, city: to.city, state: to.state, coach: [to.hc_first_name, to.hc_last_name].filter(Boolean).join(" "), had_cell: to.hc_cell || "" } : null,
    from: from ? { id: from.id, name: from.name, city: from.city, state: from.state } : null,
    set_cell_on_new: !check.already_there,
    clear_on_old: check.clear_old,
    clear_old_reason: check.clear_old_reason || "",
    warnings: check.warnings,
  };
  if (!check.ok) return { ok: false, errors: check.errors, needs_overwrite: check.needs_overwrite, plan };
  if (dry_run) return { ok: true, dry_run: true, plan };

  const nowIso = new Date().toISOString();
  const logs = [];
  const toOldCell = to.hc_cell || null;
  const fromOldCell = from.hc_cell || null;
  if (!check.already_there) {
    const { error: uErr } = await admin.from("schools").update({ hc_cell: p }).eq("id", toId);
    if (uErr) throw uErr;
    logs.push({ school_id: toId, field_name: "hc_cell", old_value: toOldCell, new_value: p, source: `Text outreach (cell followed the coach from ${from.name}, ${from.state})`, changed_by: userId, changed_at: nowIso });
  }
  if (check.clear_old) {
    const { error: cErr } = await admin.from("schools").update({ hc_cell: null }).eq("id", fromId);
    if (cErr) throw cErr;
    logs.push({ school_id: fromId, field_name: "hc_cell", old_value: fromOldCell, new_value: null, source: `Text outreach (cell left with the departed coach, now at ${to.name}, ${to.state})`, changed_by: userId, changed_at: nowIso });
  }
  if (logs.length > 0) {
    const { error: lErr } = await admin.from("school_change_log").insert(logs);
    if (lErr) throw lErr;
  }
  const { error: pErr } = await admin
    .from("cell_text_outreach")
    .upsert([{ phone: p, school_id: fromId, status: "replied", saved_at: nowIso, saved_by: userId, note: FOLLOW_NOTE(toId), updated_at: nowIso }], { onConflict: "phone,school_id" });
  if (pErr) throw pErr;
  return { ok: true, saved_at: nowIso, followed_to: toId, plan };
}

// On-demand web check: one Serper search + one AI read. Read-only; the answer is evidence, never an edit.
async function webCheck(admin, phone) {
  const p = last10(phone);
  const serperKey = process.env.SERPER_API_KEY;
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!serperKey || !apiKey) return { ok: false, error: "The web check is not set up (SERPER_API_KEY or ANTHROPIC_API_KEY is missing)." };
  const { data: dRows, error: dErr } = await admin.from("text_outreach_departed").select("*").eq("dep_cell", p).order("turnover_at", { ascending: false }).limit(1);
  if (dErr) throw dErr;
  const d = (dRows || [])[0];
  if (!d) return { ok: false, error: "No departed coach on record for this number." };
  const { data: old } = await admin.from("schools").select(TRACE_COLS).eq("id", d.school_id).maybeSingle();
  const dep = { first: d.dep_first || "", last: d.dep_last || "" };
  if (!dep.last) return { ok: false, error: "The departed coach's name is not on record." };

  const query = webQuery(dep, old);
  const results = await searchWeb(query, serperKey, old ? serperLocationForState(old.state) : undefined);
  const results2 = await searchWeb(`${dep.first} ${dep.last} named head football coach`, serperKey);
  const seen = new Set();
  const merged = [...results, ...results2].filter((r) => (seen.has(r.link) ? false : seen.add(r.link))).slice(0, 12);
  if (merged.length === 0) return { ok: true, found: false, evidence: "The web search returned nothing.", results: [] };

  const system = `You help a college football recruiting service keep high-school head football coaches up to date. You are given web search results about ONE coach: ${[dep.first, dep.last].filter(Boolean).join(" ")}, who used to be the head football coach at ${old ? `${old.name} (${old.city}, ${old.state})` : "a high school"} and has since left that job. Decide from the search results ONLY where he is head football coach NOW. Rules: use only what the results actually say; he must be head coach (not assistant) at a high school; it must be a different school from the old one; the result must clearly be the same man (same name and football). If it is unclear, say so. Reply with JSON only: {"found": true|false, "school_name": "...", "city": "...", "state": "XX", "confidence": "high"|"medium"|"low", "evidence": "one or two sentences naming what the result says", "source_url": "the url of the best result"}.`;
  const user = merged.map((r, i) => `${i + 1}. ${r.title}\n${r.link}\n${r.snippet}`).join("\n\n");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 40000);
  let aiRes;
  try {
    aiRes = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: MODEL, max_tokens: 1100, system, messages: [{ role: "user", content: user }] }),
      signal: controller.signal,
    });
  } catch (_) {
    return { ok: false, error: "The AI check took too long. Try again." };
  } finally {
    clearTimeout(timer);
  }
  if (!aiRes.ok) return { ok: false, error: "The AI check returned an error. Try again in a moment." };
  const aiJson = await aiRes.json();
  const block = (aiJson?.content || []).find((b) => b && b.type === "text");
  const parsed = parseModelJson(block?.text || "");
  if (!parsed) return { ok: false, error: "Could not read the AI's answer. Try again." };

  const out = {
    ok: true,
    found: Boolean(parsed.found) && Boolean(parsed.school_name),
    confidence: ["high", "medium", "low"].includes(parsed.confidence) ? parsed.confidence : "low",
    evidence: String(parsed.evidence || "").slice(0, 500),
    source_url: String(parsed.source_url || "").slice(0, 400),
    school_name: String(parsed.school_name || ""),
    city: String(parsed.city || ""),
    state: String(parsed.state || "").toUpperCase().slice(0, 2),
    matches: [],
  };
  if (out.found && out.state) {
    const core = schoolCore(out.school_name).split(" ").filter(Boolean)[0] || "";
    if (core.length >= 3) {
      const { data: found } = await admin
        .from("schools")
        .select(TRACE_COLS)
        .eq("is_closed", false)
        .eq("state", out.state)
        .ilike("name", `%${core.replace(/[\\%_]/g, "")}%`)
        .limit(8);
      const cityKey = String(out.city || "").toLowerCase();
      out.matches = (found || [])
        .map((s) => ({ id: s.id, name: s.name, city: s.city, state: s.state, first: s.hc_first_name || "", last: s.hc_last_name || "", cell_on_file: s.hc_cell || "", city_match: Boolean(cityKey) && String(s.city || "").toLowerCase() === cityKey }))
        .sort((a, b) => Number(b.city_match) - Number(a.city_match));
    }
  }
  return out;
}

async function authorize(req) {
  const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) return { error: NextResponse.json({ error: "Not signed in." }, { status: 401 }) };
  const supabase = getSupabaseRouteClient(token);
  const { data: userData, error: userErr } = await supabase.auth.getUser();
  if (userErr || !userData?.user) return { error: NextResponse.json({ error: "Not signed in." }, { status: 401 }) };
  const { data: profile } = await supabase.from("profiles").select("role").eq("id", userData.user.id).maybeSingle();
  if (!profile || !REVIEWER_ROLES.includes(profile.role)) {
    return { error: NextResponse.json({ error: "Only verification staff or a system admin can use Text Outreach." }, { status: 403 }) };
  }
  return { user: userData.user };
}

export async function GET(req) {
  try {
    const auth = await authorize(req);
    if (auth.error) return auth.error;
    const admin = getSupabaseAdminClient();

    // 1. Every open school with a cell on file.
    const withCell = await fetchAll((a, b) =>
      admin.from("schools").select(SCHOOL_COLS).eq("is_closed", false).not("hc_cell", "is", null).neq("hc_cell", "").order("id").range(a, b)
    );
    const byId = new Map();
    withCell.forEach((s) => byId.set(s.id, s));

    // 2. Departed coaches (old cell retained), and the schools they belong to.
    const departed = await fetchAll((a, b) => admin.from("text_outreach_departed").select("*").order("school_id").range(a, b));
    const missing = Array.from(new Set(departed.map((d) => d.school_id))).filter((id) => !byId.has(id));
    for (const part of chunk(missing, IN_CHUNK)) {
      const { data, error } = await admin.from("schools").select(SCHOOL_COLS).in("id", part);
      if (error) throw error;
      (data || []).forEach((s) => byId.set(s.id, s));
    }

    // 3. Progress so far.
    const progress = await fetchAll((a, b) => admin.from("cell_text_outreach").select("*").order("phone").order("school_id").range(a, b));
    const progressByPhone = new Map(); // phone -> [rows]
    progress.forEach((r) => {
      if (!progressByPhone.has(r.phone)) progressByPhone.set(r.phone, []);
      progressByPhone.get(r.phone).push(r);
    });

    // Every cell change on record (about 3,000 rows): fixes made anywhere in the app show up here, so a card
    // can tell by itself that its number was already dealt with (see classifyHandled in lib/coachTrail.js).
    const cellLogs = await fetchAll((a, b) =>
      admin.from("school_change_log").select("school_id,old_value,new_value,changed_at,source").eq("field_name", "hc_cell").order("id").range(a, b)
    );

    // Group by 10-digit number.
    const groups = new Map();
    const group = (p) => {
      if (!groups.has(p)) groups.set(p, { phone: p, cur: new Map(), dep: new Map() });
      return groups.get(p);
    };
    withCell.forEach((s) => {
      const p = last10(s.hc_cell);
      if (p.length !== 10) return;
      if (p === last10(s.hc_office) || p === last10(s.phone)) return; // the school's own line, not a coach's cell
      group(p).cur.set(s.id, s);
    });
    departed.forEach((d) => {
      if (byId.has(d.school_id)) group(d.dep_cell).dep.set(d.school_id, d);
    });

    const items = [];
    for (const g of groups.values()) {
      const curIds = Array.from(g.cur.keys());
      const depIds = Array.from(g.dep.keys());
      let type = null;
      if (curIds.length >= 2) type = "duplicate";
      else if (depIds.length >= 1 && curIds.some((c) => depIds.some((d) => d !== c))) type = "moved";
      else if (depIds.length >= 1) type = "departed";
      if (!type) continue;

      const targetIds = type === "moved" ? depIds : Array.from(new Set([...curIds, ...depIds]));
      const rows = progressByPhone.get(g.phone) || [];
      const savedAt = new Map(rows.filter((r) => r.saved_at).map((r) => [r.school_id, r.saved_at]));
      const withStatus = rows.filter((r) => r.status).sort((x, y) => new Date(y.updated_at) - new Date(x.updated_at))[0] || null;
      const keepRow = rows.find((r) => r.note === KEEP_NOTE);
      const followedRow = rows.find((r) => r.saved_at && /^followed:\d+$/.test(r.note || ""));

      const mk = (id, role) => {
        const s = byId.get(id);
        const d = g.dep.get(id);
        return {
          id,
          role,
          name: s.name,
          city: s.city,
          state: s.state,
          first: s.hc_first_name || "",
          last: s.hc_last_name || "",
          cell_on_file: s.hc_cell || "",
          departed_name: d ? [d.dep_first, d.dep_last].filter(Boolean).join(" ").trim() : "",
          departed_last: d ? d.dep_last || "" : "",
          cell_never_changed: d ? Boolean(d.cell_never_changed) : false,
          saved_at: savedAt.get(id) || null,
        };
      };
      const targets = targetIds.filter((id) => byId.has(id)).map((id) => mk(id, "target"));
      const context = type === "moved" ? curIds.filter((id) => !targetIds.includes(id)).map((id) => mk(id, "context")) : [];
      if (targets.length === 0) continue;

      // Already fixed somewhere else? (duplicates are left alone: more than one school still holds the number)
      let handled = null;
      if (type !== "duplicate" && !targets.every((t) => t.saved_at)) {
        handled = classifyHandled({
          phone: g.phone,
          targets: targets.map((t) => ({ id: t.id, cell_on_file: t.cell_on_file, turnover_at: g.dep.get(t.id)?.turnover_at || null })),
          liveElsewhere: curIds.filter((id) => !targetIds.includes(id)),
          logs: cellLogs,
        });
      }
      const nameOf = (id) => {
        const s = byId.get(id);
        return s ? `${s.name} (${s.city}, ${s.state})` : "another school";
      };
      let autoClosed = null;
      let looksHandled = null;
      if (handled && handled.level === "closed") {
        const where = nameOf(handled.school_id);
        autoClosed = {
          kind: handled.kind,
          school_id: handled.school_id,
          at: handled.at,
          source: handled.source,
          text: handled.kind === "entered" ? `His number was entered at ${where}.` : `The old school's cell was replaced with a different number.`,
        };
      } else if (handled && !keepRow) {
        looksHandled = { kind: handled.kind, at: handled.at || null, source: handled.source || "", text: handled.text };
      }

      items.push({
        key: g.phone,
        auto_closed: autoClosed,
        looks_handled: looksHandled,
        keep: Boolean(keepRow),
        phone: g.phone,
        type,
        status: withStatus ? withStatus.status : null,
        texted_at: withStatus ? withStatus.texted_at : null,
        note: withStatus ? withStatus.note || "" : "",
        all_saved: targets.every((t) => t.saved_at),
        followed_to_id: followedRow ? Number(followedRow.note.split(":")[1]) : null,
        never_changed: targets.some((t) => t.cell_never_changed),
        targets,
        context,
      });
    }

    const typeRank = { duplicate: 0, moved: 1, departed: 2 };
    const prio = (it) => (it.targets.some((t) => PRIORITY_STATES.includes(t.state)) ? 0 : 1);
    items.sort(
      (a, b) =>
        typeRank[a.type] - typeRank[b.type] ||
        prio(a) - prio(b) ||
        Number(b.never_changed) - Number(a.never_changed) ||
        String(a.targets[0].state).localeCompare(String(b.targets[0].state)) ||
        String(a.targets[0].name).localeCompare(String(b.targets[0].name))
    );

    // Where did a followed coach go? (names for the "Moved to ..." line on finished cards)
    const followIds = Array.from(new Set(items.map((i) => i.followed_to_id).filter(Boolean)));
    if (followIds.length > 0) {
      const names = new Map();
      for (const part of chunk(followIds, IN_CHUNK)) {
        const { data } = await admin.from("schools").select("id,name,city,state").in("id", part);
        (data || []).forEach((s) => names.set(s.id, s));
      }
      items.forEach((i) => {
        const s = i.followed_to_id ? names.get(i.followed_to_id) : null;
        i.followed_to = s ? { id: s.id, name: s.name, city: s.city, state: s.state } : null;
      });
    }

    return NextResponse.json({ items });
  } catch (err) {
    console.error("text-outreach GET error", err);
    return NextResponse.json({ error: "Could not load the Text Outreach list. Please try again." }, { status: 500 });
  }
}

export async function POST(req) {
  try {
    const auth = await authorize(req);
    if (auth.error) return auth.error;
    const admin = getSupabaseAdminClient();
    const body = await req.json().catch(() => ({}));

    // ---- Follow the coach: actions that do not start from a single phone number ----
    if (body.action === "trace") {
      const phones = (Array.isArray(body.phones) ? body.phones : []).slice(0, TRACE_BATCH);
      const traces = await traceNumbers(admin, phones);
      return NextResponse.json({ ok: true, traces });
    }
    if (body.action === "mark_handled") {
      const list = (Array.isArray(body.items) ? body.items : []).slice(0, 200);
      const nowIso2 = new Date().toISOString();
      const rows = [];
      list.forEach((it) => {
        const ph = last10(it.phone);
        if (ph.length !== 10) return;
        (Array.isArray(it.school_ids) ? it.school_ids : []).map(Number).filter((x) => Number.isFinite(x) && x > 0).forEach((sid) => {
          rows.push({ phone: ph, school_id: sid, status: "replied", saved_at: nowIso2, saved_by: auth.user.id, note: HANDLED_NOTE(String(it.kind || "gone").replace(/[^a-z_]/g, "").slice(0, 20) || "gone"), updated_at: nowIso2 });
        });
      });
      if (rows.length === 0) return NextResponse.json({ error: "Nothing to mark." }, { status: 400 });
      const { error } = await admin.from("cell_text_outreach").upsert(rows, { onConflict: "phone,school_id" });
      if (error) throw error;
      return NextResponse.json({ ok: true, saved_at: nowIso2, marked: list.length });
    }
    if (body.action === "bulk_no_answer") {
      // After the follow-up text also got nothing: move these numbers to "No answer". Only numbers still marked "texted" are touched.
      const list = (Array.isArray(body.items) ? body.items : []).slice(0, 300);
      const pairs = [];
      list.forEach((it) => {
        const ph = last10(it.phone);
        if (ph.length !== 10) return;
        (Array.isArray(it.school_ids) ? it.school_ids : []).map(Number).filter((x) => Number.isFinite(x) && x > 0).forEach((sid) => pairs.push({ phone: ph, school_id: sid }));
      });
      if (pairs.length === 0) return NextResponse.json({ error: "Nothing to move." }, { status: 400 });
      const phones = [...new Set(pairs.map((x) => x.phone))];
      const texted = new Set();
      for (let i = 0; i < phones.length; i += IN_CHUNK) {
        const { data, error } = await admin.from("cell_text_outreach").select("phone,school_id").in("phone", phones.slice(i, i + IN_CHUNK)).eq("status", "texted");
        if (error) throw error;
        (data || []).forEach((r) => texted.add(`${r.phone}|${r.school_id}`));
      }
      const nowIso3 = new Date().toISOString();
      const rows = pairs.filter((x) => texted.has(`${x.phone}|${x.school_id}`)).map((x) => ({ phone: x.phone, school_id: x.school_id, status: "no_answer", note: "No answer after the follow-up text", updated_at: nowIso3 }));
      if (rows.length) {
        const { error } = await admin.from("cell_text_outreach").upsert(rows, { onConflict: "phone,school_id" });
        if (error) throw error;
      }
      return NextResponse.json({ ok: true, moved: rows.length });
    }
    if (body.action === "follow_bulk") {
      const moves = (Array.isArray(body.moves) ? body.moves : []).slice(0, BULK_MAX);
      if (moves.length === 0) return NextResponse.json({ error: "No moves given." }, { status: 400 });
      const dry = body.dry_run !== false; // anything but an explicit false is a dry run
      const results = [];
      for (const m of moves) {
        try {
          // Bulk never replaces a different cell at the new school, and always clears the old school when that is safe.
          const r = await applyFollow(admin, auth.user.id, { phone: m.phone, from_school_id: m.from_school_id, to_school_id: m.to_school_id, clear_old: true, overwrite: false, dry_run: dry });
          results.push({ phone: last10(m.phone), from_school_id: Number(m.from_school_id), to_school_id: Number(m.to_school_id), ...r });
        } catch (e) {
          console.error("follow_bulk item error", e);
          results.push({ phone: last10(m.phone), from_school_id: Number(m.from_school_id), to_school_id: Number(m.to_school_id), ok: false, errors: ["Could not process this one."] });
        }
      }
      return NextResponse.json({ ok: true, dry_run: dry, results, applied: results.filter((r) => r.ok && !dry).length, blocked: results.filter((r) => !r.ok).length });
    }

    const phone = last10(body.phone);
    if (phone.length !== 10 && body.action !== "school_search") return NextResponse.json({ error: "Missing phone number." }, { status: 400 });
    const nowIso = new Date().toISOString();

    if (body.action === "trace_web") {
      const r = await webCheck(admin, phone);
      return NextResponse.json(r, { status: r.ok ? 200 : 502 });
    }

    if (body.action === "follow") {
      const r = await applyFollow(admin, auth.user.id, { phone, from_school_id: body.from_school_id, to_school_id: body.to_school_id, clear_old: body.clear_old !== false, overwrite: Boolean(body.overwrite), dry_run: false });
      if (!r.ok) return NextResponse.json({ error: (r.errors || ["Could not move the cell."]).join(" "), needs_overwrite: Boolean(r.needs_overwrite), plan: r.plan || null }, { status: 400 });
      return NextResponse.json(r);
    }

    if (body.action === "clear_stale") {
      const schoolId = Number(body.school_id);
      const { data: school, error: sErr } = await admin.from("schools").select(TRACE_COLS).eq("id", schoolId).maybeSingle();
      if (sErr) throw sErr;
      const live = (await schoolsWithCell(admin, phone)).filter((s) => s.id !== schoolId);
      const chk = checkClearStale({ phone, school, liveElsewhere: live });
      if (!chk.ok) return NextResponse.json({ error: chk.error }, { status: 400 });
      const { error: uErr } = await admin.from("schools").update({ hc_cell: null }).eq("id", schoolId);
      if (uErr) throw uErr;
      const where = live[0];
      const { error: lErr } = await admin.from("school_change_log").insert([
        { school_id: schoolId, field_name: "hc_cell", old_value: school.hc_cell || null, new_value: null, source: `Text outreach (cell left with the departed coach, now at ${where.name}, ${where.state})`, changed_by: auth.user.id, changed_at: nowIso },
      ]);
      if (lErr) throw lErr;
      const { error: pErr } = await admin
        .from("cell_text_outreach")
        .upsert([{ phone, school_id: schoolId, status: "replied", saved_at: nowIso, saved_by: auth.user.id, note: FOLLOW_NOTE(where.id), updated_at: nowIso }], { onConflict: "phone,school_id" });
      if (pErr) throw pErr;
      return NextResponse.json({ ok: true, saved_at: nowIso, followed_to: where.id });
    }

    if (body.action === "keep_open") {
      const ids = (Array.isArray(body.school_ids) ? body.school_ids : []).map(Number).filter((x) => Number.isFinite(x) && x > 0);
      if (ids.length === 0) return NextResponse.json({ error: "No schools given." }, { status: 400 });
      const { error } = await admin.from("cell_text_outreach").upsert(ids.map((school_id) => ({ phone, school_id, note: KEEP_NOTE, updated_at: nowIso })), { onConflict: "phone,school_id" });
      if (error) throw error;
      return NextResponse.json({ ok: true });
    }

    if (body.action === "school_search") {
      const q = clean(body.q).replace(/[\\%_,()]/g, " ").trim();
      if (q.length < 3) return NextResponse.json({ error: "Type at least 3 letters of the school name." }, { status: 400 });
      let query = admin.from("schools").select(TRACE_COLS).eq("is_closed", false).ilike("name", `%${q}%`).order("name").limit(12);
      const st = clean(body.state).toUpperCase();
      if (/^[A-Z]{2}$/.test(st)) query = query.eq("state", st);
      const { data, error } = await query;
      if (error) throw error;
      return NextResponse.json({
        ok: true,
        schools: (data || []).map((s) => ({ id: s.id, name: s.name, city: s.city, state: s.state, first: s.hc_first_name || "", last: s.hc_last_name || "", cell_on_file: s.hc_cell || "" })),
      });
    }

    if (body.action === "not_him") {
      const schoolId = Number(body.school_id);
      if (!Number.isFinite(schoolId) || schoolId <= 0) return NextResponse.json({ error: "Unknown school." }, { status: 400 });
      const { error } = await admin.from("cell_text_outreach").upsert([{ phone, school_id: schoolId, note: NOT_HIM_NOTE, updated_at: nowIso }], { onConflict: "phone,school_id" });
      if (error) throw error;
      return NextResponse.json({ ok: true });
    }

    if (body.action === "status") {
      const ids = (Array.isArray(body.school_ids) ? body.school_ids : []).map(Number).filter((n) => Number.isFinite(n) && n > 0);
      if (ids.length === 0) return NextResponse.json({ error: "No schools given." }, { status: 400 });
      const status = body.status === "reset" ? null : body.status;
      if (status !== null && !STATUSES.includes(status)) return NextResponse.json({ error: "Unknown status." }, { status: 400 });
      const rows = ids.map((school_id) => {
        const r = { phone, school_id, status, updated_at: nowIso };
        if (status === "texted") {
          r.texted_at = nowIso;
          r.texted_by = auth.user.id;
        }
        if (typeof body.note === "string") r.note = body.note.slice(0, 500);
        return r;
      });
      const { error } = await admin.from("cell_text_outreach").upsert(rows, { onConflict: "phone,school_id" });
      if (error) throw error;
      return NextResponse.json({ ok: true, status, texted_at: status === "texted" ? nowIso : null });
    }

    if (body.action === "coop") {
      const r = await markCoop(admin, auth.user.id, phone, body.school_ids);
      return NextResponse.json(r.body, { status: r.code });
    }

    if (body.action === "save") {
      const schoolId = Number(body.school_id);
      if (!Number.isFinite(schoolId) || schoolId <= 0) return NextResponse.json({ error: "Unknown school." }, { status: 400 });
      const r = await saveReply(admin, auth.user.id, {
        phone,
        schoolId,
        first: body.first_name,
        last: body.last_name,
        cell: body.cell,
        confirmOnly: Boolean(body.confirm_only),
        source: "Text outreach (coach replied by text)",
      });
      return NextResponse.json(r.body, { status: r.code });
    }

    return NextResponse.json({ error: "Unknown action." }, { status: 400 });
  } catch (err) {
    console.error("text-outreach POST error", err);
    return NextResponse.json({ error: "Could not save. Please try again." }, { status: 500 });
  }
}
