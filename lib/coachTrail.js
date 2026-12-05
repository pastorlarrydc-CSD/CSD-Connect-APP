// lib/coachTrail.js
//
// "Follow the coach": when a head coach leaves a school, his cell number usually goes with him
// to his NEW school -- but the database still has that number sitting on the OLD school (as the
// current coach's cell, by mistake) and the NEW school often has no cell at all.
//
// This file is the pure part (no database, no network, easy to test):
//   * rankCandidates()  -- given the departed coach and the schools that have a head coach with the
//                          same last name, score who is most likely the same man and say why.
//   * checkFollow()     -- the safety rules for moving a cell from the old school to the new one.
//   * webMatchSchools() -- helpers for turning a web finding into school rows.
//
// Nothing here ever writes anything. The routes only write when Larry clicks.

const flat = (s) => String(s == null ? "" : s).toLowerCase().replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
export const last10 = (v) => String(v || "").replace(/\D/g, "").slice(-10);

const SUFFIXES = new Set(["jr", "sr", "ii", "iii", "iv", "v"]);

// "Smith Jr." -> "smith"; "O'Brien" -> "obrien"; "De La Cruz" -> "delacruz"
export function normLast(v) {
  const words = flat(v).split(" ").filter(Boolean);
  while (words.length > 1 && SUFFIXES.has(words[words.length - 1])) words.pop();
  return words.join("");
}

export function normFirst(v) {
  return flat(v).split(" ")[0] || "";
}

// Names a coach is commonly listed under both ways. One group = the same first name.
const NICKNAMES = [
  ["mike", "michael", "mick", "mickey"],
  ["bill", "william", "will", "billy", "willie"],
  ["bob", "robert", "rob", "bobby", "robby"],
  ["jim", "james", "jimmy", "jamie"],
  ["tom", "thomas", "tommy"],
  ["dave", "david", "davey"],
  ["dan", "daniel", "danny"],
  ["chris", "christopher", "kit"],
  ["matt", "matthew"],
  ["joe", "joseph", "joey"],
  ["steve", "steven", "stephen"],
  ["tony", "anthony"],
  ["rick", "richard", "rich", "ricky", "dick", "richie"],
  ["ron", "ronald", "ronnie"],
  ["don", "donald", "donnie"],
  ["jeff", "jeffrey", "geoff", "geoffrey"],
  ["greg", "gregory"],
  ["ed", "edward", "eddie", "ted", "teddy", "edwin"],
  ["tim", "timothy", "timmy"],
  ["andy", "andrew", "drew"],
  ["nick", "nicholas", "nicolas"],
  ["ben", "benjamin", "benny"],
  ["sam", "samuel", "sammy"],
  ["jon", "jonathan", "john", "johnny", "jack"],
  ["pat", "patrick", "paddy"],
  ["brad", "bradley"],
  ["josh", "joshua"],
  ["zach", "zachary", "zack", "zachery"],
  ["alex", "alexander", "al"],
  ["jake", "jacob"],
  ["charlie", "charles", "chuck", "chas"],
  ["larry", "lawrence", "laurence"],
  ["jerry", "gerald", "jerome", "gerry"],
  ["ken", "kenneth", "kenny"],
  ["cory", "corey", "cory"],
  ["mitch", "mitchell"],
  ["tyler", "ty"],
  ["tyson", "ty"],
  ["tyrone", "ty"],
  ["tyrell", "ty"],
  ["terry", "terrence", "terence"],
  ["jay", "jason"],
  ["rj", "robert", "ronald"],
  ["tj", "thomas", "timothy"],
  ["cj", "christopher", "charles"],
  ["fred", "frederick", "freddie", "freddy"],
  ["gene", "eugene"],
  ["jerod", "jared", "jarrod", "jerrod"],
  ["marc", "mark", "marcus"],
  ["phil", "phillip", "philip"],
  ["randy", "randall", "randolph"],
  ["russ", "russell"],
  ["stan", "stanley"],
  ["vince", "vincent", "vinny"],
  ["walt", "walter"],
  ["wes", "wesley"],
  ["tom", "thomas"],
  ["dennis", "denny"],
  ["doug", "douglas"],
  ["gary", "garry"],
  ["jeremy", "jerry"],
  ["kris", "kristopher", "christopher"],
  ["lou", "louis", "lewis"],
  ["rod", "rodney", "roderick"],
  ["ray", "raymond"],
  ["ryan", "ry"],
  ["scott", "scotty"],
  ["troy", "troy"],
];
const NICK_INDEX = new Map();
NICKNAMES.forEach((group, gi) => {
  group.forEach((nm) => {
    if (!NICK_INDEX.has(nm)) NICK_INDEX.set(nm, new Set());
    NICK_INDEX.get(nm).add(gi);
  });
});

// "exact" | "nickname" | "initial" | null
export function firstNameMatch(a, b) {
  const x = normFirst(a);
  const y = normFirst(b);
  if (!x || !y) return null;
  if (x === y) return "exact";
  const gx = NICK_INDEX.get(x);
  const gy = NICK_INDEX.get(y);
  if (gx && gy) {
    for (const g of gx) if (gy.has(g)) return "nickname";
  }
  // One side is only an initial ("T." or "T"), the other starts with it.
  if ((x.length === 1 && y[0] === x) || (y.length === 1 && x[0] === y)) return "initial";
  return null;
}

const levelOf = (score) => (score >= 100 ? "strong" : score >= 75 ? "likely" : score >= 50 ? "possible" : "weak");

// dep: { first, last, cell, state, turnover_at, school_id }
// rows: schools with a head coach whose last name matches (any state). Each row:
//   { id, name, city, state, hc_first_name, hc_last_name, hc_cell, hc_office, phone, is_closed,
//     verification_status, coach_changed_at?  (when this school's coach name last changed, if known) }
// dismissed: Set of school ids Larry marked "Not him" for this number.
// Returns candidates best-first: { id, name, city, state, first, last, cell_on_file, score, level,
//   reasons[], warnings[], same_state, has_other_cell, cell_empty, already_has_number, unique }
export function rankCandidates(dep, rows, { dismissed } = {}) {
  const phone = last10(dep.cell);
  const depLast = normLast(dep.last);
  const out = [];
  for (const r of rows || []) {
    if (!r || r.is_closed) continue;
    if (r.id === dep.school_id) continue;
    if (dismissed && dismissed.has(r.id)) continue;
    if (!depLast || normLast(r.hc_last_name) !== depLast) continue;
    const fm = firstNameMatch(dep.first, r.hc_first_name);
    if (!fm) continue;
    let score = 30;
    const reasons = [`Last name matches (${r.hc_last_name})`];
    const warnings = [];
    if (fm === "exact") {
      score += 50;
      reasons.push(`First name matches (${r.hc_first_name})`);
    } else if (fm === "nickname") {
      score += 35;
      reasons.push(`First name is a nickname match (${dep.first} / ${r.hc_first_name})`);
    } else {
      score += 10;
      reasons.push("Only the first initial matches");
    }
    const sameState = Boolean(dep.state) && dep.state === r.state;
    if (sameState) {
      score += 20;
      reasons.push(`Same state (${r.state})`);
    } else {
      warnings.push(`Different state (${r.state})`);
    }
    const theirCell = last10(r.hc_cell);
    const cellEmpty = theirCell.length !== 10;
    const alreadyHas = phone.length === 10 && theirCell === phone;
    const hasOther = !cellEmpty && !alreadyHas;
    if (alreadyHas) {
      score += 40;
      reasons.push("This school already has this number as its coach's cell");
    } else if (cellEmpty) {
      score += 10;
      reasons.push("No cell on file here, so this number would fill a gap");
    } else {
      score -= 10;
      warnings.push(`This school already has a different cell on file (${theirCell})`);
    }
    if (r.coach_changed_at && dep.turnover_at && new Date(r.coach_changed_at) >= new Date(dep.turnover_at)) {
      score += 10;
      reasons.push("This school's coach record changed after he left the old school");
    }
    out.push({
      id: r.id,
      name: r.name,
      city: r.city,
      state: r.state,
      first: r.hc_first_name || "",
      last: r.hc_last_name || "",
      cell_on_file: r.hc_cell || "",
      verification_status: r.verification_status || "",
      score,
      level: levelOf(score),
      reasons,
      warnings,
      same_state: sameState,
      cell_empty: cellEmpty,
      has_other_cell: hasOther,
      already_has_number: alreadyHas,
      first_match: fm,
      unique: false,
    });
  }
  out.sort((a, b) => b.score - a.score || String(a.name).localeCompare(String(b.name)));
  // "Strong" is only trusted when there is exactly one clear leader: a second school scoring within
  // 25 points means two men with the same name (John Smith, Mike Johnson...), so nothing is auto-trusted.
  if (out.length > 0) {
    const second = out[1] ? out[1].score : -Infinity;
    out[0].unique = out[0].score - second >= 25;
    if (out[0].level === "strong" && !out[0].unique) out[0].level = "likely";
  }
  for (let i = 1; i < out.length; i += 1) if (out[i].level === "strong") out[i].level = "likely";
  return out.filter((c) => c.level !== "weak").slice(0, 4);
}

// The old school's record, the new school's record, and every OTHER open school that has this
// number as a cell. Returns { ok, errors[], warnings[], needs_overwrite, clear_old, clear_old_reason }.
//   opts.overwrite  -- Larry confirmed replacing a different cell at the new school.
//   opts.clearOld   -- Larry wants the number removed from the old school (only honoured when safe).
export function checkFollow({ phone, from, to, others, overwrite, clearOld }) {
  const errors = [];
  const warnings = [];
  const p = last10(phone);
  if (p.length !== 10) errors.push("That is not a 10-digit number.");
  if (!from || from.is_closed) errors.push("The old school was not found or is closed.");
  if (!to || to.is_closed) errors.push("The new school was not found or is closed.");
  if (!from || !to || from.is_closed || to.is_closed) return { ok: false, errors, warnings, needs_overwrite: false, clear_old: false };
  if (from.id === to.id) errors.push("The old and new school are the same school.");
  if (p && (p === last10(to.hc_office) || p === last10(to.phone))) errors.push("That number is the new school's own phone line, not a coach's cell.");
  const third = (others || []).filter((o) => o.id !== from.id && o.id !== to.id);
  if (third.length > 0) {
    errors.push(`This number is also the cell at ${third.slice(0, 3).map((o) => `${o.name} (${o.city}, ${o.state})`).join("; ")}. Sort that out first (it is on the Same-number list).`);
  }
  const theirCell = last10(to.hc_cell);
  const alreadyThere = theirCell === p;
  const hasOther = theirCell.length === 10 && !alreadyThere;
  let needsOverwrite = false;
  if (hasOther) {
    if (overwrite) warnings.push(`Replacing the cell on file at ${to.name} (${theirCell}).`);
    else {
      needsOverwrite = true;
      errors.push(`${to.name} already has a different cell on file (${theirCell}). Confirm to replace it.`);
    }
  }
  // Old school: clear only if the number there is this number AND the coach there now is a different man.
  let clear = false;
  let clearReason = "";
  const fromHasIt = last10(from.hc_cell) === p;
  if (!fromHasIt) {
    clearReason = "The old school does not have this number on file, so nothing to clear there.";
  } else if (firstNameMatch(from.hc_first_name, to.hc_first_name) && normLast(from.hc_last_name) === normLast(to.hc_last_name)) {
    clearReason = "The old school's coach on file has the same name as the coach at the new school, so it was left alone.";
  } else if (clearOld) {
    clear = true;
  } else {
    clearReason = "Left on the old school (you chose not to clear it).";
  }
  return { ok: errors.length === 0, errors, warnings, needs_overwrite: needsOverwrite, clear_old: clear, clear_old_reason: clearReason, already_there: alreadyThere };
}

// Is the number safe to simply remove from this (old) school because it lives on at another open
// school? Used by the "Coach moved" cards.
export function checkClearStale({ phone, school, liveElsewhere }) {
  const p = last10(phone);
  if (!school || school.is_closed) return { ok: false, error: "That school was not found or is closed." };
  if (last10(school.hc_cell) !== p) return { ok: false, error: "That school no longer has this number on file." };
  if (!liveElsewhere || liveElsewhere.length === 0) {
    return { ok: false, error: "This number is not on any other open school, so it is not clear the coach moved. Check first." };
  }
  return { ok: true };
}

// Short plain-English summary of what the web check should look for.
export function webQuery(dep, oldSchool) {
  const who = [dep.first, dep.last].filter(Boolean).join(" ").trim();
  return `"${who}" head football coach high school ${oldSchool && oldSchool.state ? oldSchool.state : ""}`.replace(/\s+/g, " ").trim();
}

// Core words of a school name for matching ("Lebanon High School" -> "lebanon").
export function schoolCore(name) {
  return flat(name)
    .replace(/\b(high|school|hs|senior|junior|academy|the|of|and)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// The note stored on the progress row so the card can say where the coach went.
export const FOLLOW_NOTE = (toId) => `followed:${toId}`;
export const NOT_HIM_NOTE = "trace:not_him";

// ---------------------------------------------------------------------------------------------
// "Already handled" detection
// ---------------------------------------------------------------------------------------------
// A departed-coach / coach-moved card is about ONE problem: a coach's number is on the wrong school.
// Fixes made anywhere in the app (school profile, Quick Fix, Import & Reconcile, Needs Review, this page)
// all land in the change log, so the card can tell by itself when the problem was fixed.
//
//   targets:        the old school(s): { id, cell_on_file, turnover_at }
//   liveElsewhere:  ids of OTHER open schools that have this number as their cell right now
//   logs:           hc_cell change-log rows: { school_id, old_value, new_value, changed_at, source }
//
// Returns null when the number is still on the old school (real work left), otherwise
//   { level: "closed", kind, text, school_id?, at?, source? }   -- clear evidence it was fixed; the card closes itself
//   { level: "looks_handled", kind, text }                     -- the number left the old school but nothing shows
//                                                                 where it went; shown for a quick review
export function classifyHandled({ phone, targets, liveElsewhere, logs }) {
  const p = last10(phone);
  if (p.length !== 10 || !targets || targets.length === 0) return null;
  if (targets.some((t) => last10(t.cell_on_file) === p)) return null;
  const turnStart = Math.min(...targets.map((t) => (t.turnover_at ? new Date(t.turnover_at).getTime() : 0)));
  const targetIds = new Set(targets.map((t) => t.id));
  const live = new Set(liveElsewhere || []);
  const after = (l) => new Date(l.changed_at).getTime() >= turnStart;
  const newer = (a, b) => new Date(b.changed_at) - new Date(a.changed_at);

  const entered = (logs || []).filter((l) => !targetIds.has(l.school_id) && live.has(l.school_id) && last10(l.new_value) === p && after(l)).sort(newer)[0];
  if (entered) return { level: "closed", kind: "entered", school_id: entered.school_id, at: entered.changed_at, source: entered.source || "" };

  const replaced = (logs || []).filter((l) => targetIds.has(l.school_id) && last10(l.old_value) === p && last10(l.new_value).length === 10 && last10(l.new_value) !== p && after(l)).sort(newer)[0];
  if (replaced) return { level: "closed", kind: "replaced", school_id: replaced.school_id, at: replaced.changed_at, source: replaced.source || "" };

  const cleared = (logs || []).filter((l) => targetIds.has(l.school_id) && last10(l.old_value) === p && last10(l.new_value).length !== 10 && after(l)).sort(newer)[0];
  if (live.size > 0) return { level: "looks_handled", kind: "live_elsewhere", text: "His number is live at another school and is no longer on the old one." };
  if (cleared) return { level: "looks_handled", kind: "cleared", at: cleared.changed_at, source: cleared.source || "", text: "His number was removed from the old school." };
  return { level: "looks_handled", kind: "gone", text: "The old school no longer has his number on file." };
}

export const HANDLED_NOTE = (kind) => `handled:${kind}`;
export const KEEP_NOTE = "keep:open";
