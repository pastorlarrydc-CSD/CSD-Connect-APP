// lib/prospectRefresh.js
//
// The matching and comparing behind the "Refresh from spreadsheet" page. Nothing here touches the network or the
// database: it takes the players already on file and the rows read from a spreadsheet, and says who matches whom and
// what is different. The page shows that to the person, who decides what to save.

export const MEASURE_KEYS = ["height", "weight", "forty_yard_dash", "vertical_jump", "broad_jump", "shuttle_time", "bench_press_reps", "bench_max", "squat_max", "clean_max"];

// Fields that are brought up to date when the sheet has a different value.
export const REFRESH_FIELDS = [
  { key: "height", label: "Height", kind: "height" },
  { key: "weight", label: "Weight", kind: "num" },
  { key: "forty_yard_dash", label: "40", kind: "num", lowerIsBetter: true },
  { key: "vertical_jump", label: "Vertical", kind: "num" },
  { key: "broad_jump", label: "Broad", kind: "num" },
  { key: "shuttle_time", label: "Shuttle", kind: "num", lowerIsBetter: true },
  { key: "bench_press_reps", label: "Bench reps", kind: "num" },
  { key: "bench_max", label: "Bench max", kind: "num" },
  { key: "squat_max", label: "Squat", kind: "num" },
  { key: "clean_max", label: "Clean", kind: "num" },
  { key: "gpa", label: "GPA", kind: "num" },
  { key: "position", label: "Position", kind: "text" },
  { key: "test_score", label: "Test", kind: "text" },
];

// Fields that are only ever filled in when the record has nothing there.
export const FILL_FIELDS = [
  { key: "grad_year", label: "Class" },
  { key: "jersey_number", label: "#" },
  { key: "athlete_cell", label: "Cell" },
  { key: "athlete_email", label: "Email" },
  { key: "hudl_url", label: "Hudl" },
  { key: "highlight_url", label: "Highlight" },
  { key: "x_profile", label: "X" },
];

export const INT_FIELDS = ["grad_year", "bench_press_reps"];
export const NUM_FIELDS = ["gpa", "forty_yard_dash", "vertical_jump", "broad_jump", "shuttle_time", "squat_max", "bench_max", "clean_max"];

export function blank(v) {
  return v === null || v === undefined || String(v).trim() === "";
}

export function norm(s) {
  return String(s || "").toLowerCase().replace(/[^a-z]/g, "");
}

// "East Paulding High School", "East Paulding HS" and "East Paulding" all read the same.
export function normSchool(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/\b(high|school|hs|sr|senior|the|of|academy)\b/g, " ")
    .replace(/[^a-z0-9]/g, "");
}

// The part of a school name worth searching for: "East Paulding High School" -> "East Paulding".
export function schoolCore(s) {
  return String(s || "")
    .replace(/\b(high\s*school|hs|sr\.?\s*high|senior\s*high)\b/gi, " ")
    .replace(/[^A-Za-z0-9 '.-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function schoolsMatch(rowSchool, rowState, p) {
  const a = normSchool(rowSchool);
  const sch = p.schools || {};
  const b = normSchool(sch.name);
  if (!a || !b) return false;
  const st = String(rowState || "").trim().toUpperCase();
  if (/^[A-Z]{2}$/.test(st) && sch.state && String(sch.state).toUpperCase() !== st) return false;
  if (a === b) return true;
  const short = a.length < b.length ? a : b;
  const long = a.length < b.length ? b : a;
  return short.length >= 5 && long.includes(short);
}

// "6'1\"", "6-1", "6' 1" -> inches. Returns null when it can't be read.
export function heightInches(h) {
  const bare = String(h || "").match(/^\s*(\d)\s*$/);
  if (bare) return parseInt(bare[1], 10) * 12;
  const m = String(h || "").match(/(\d)\s*['\u2019\-]\s*(\d{1,2})?/);
  if (!m) return null;
  return parseInt(m[1], 10) * 12 + (m[2] ? parseInt(m[2], 10) : 0);
}

export function numOf(v) {
  const n = parseFloat(String(v ?? "").replace(/[^\d.]/g, ""));
  return Number.isFinite(n) ? n : null;
}

export function toValue(key, v) {
  if (INT_FIELDS.includes(key)) return parseInt(v, 10);
  if (NUM_FIELDS.includes(key)) return parseFloat(v);
  if (key === "athlete_email") return String(v).trim().toLowerCase();
  return String(v).trim();
}

// Who on file is this sheet row? Same name (or same last name and first initial), at the same school when the sheet says
// which school, in the same class when both say one. Returns every possible player: none, one, or several.
export function findCandidates(row, prospects) {
  const n = norm(row.name);
  if (!n) return [];
  const parts = String(row.name).trim().split(/\s+/);
  const first = norm(parts[0]);
  const last = norm(parts[parts.length - 1]);
  const year = row.fields?.grad_year;
  const pool = row.school ? prospects.filter((p) => schoolsMatch(row.school, row.state, p)) : prospects;
  const exact = pool.filter((p) => norm(p.athlete_name) === n);
  if (exact.length) {
    const sameYear = exact.filter((p) => !year || !p.grad_year || String(p.grad_year) === String(year));
    return sameYear.length ? sameYear : exact;
  }
  return pool.filter((p) => {
    const q = String(p.athlete_name || "").trim().split(/\s+/);
    const pf = norm(q[0]);
    const pl = norm(q[q.length - 1]);
    const yearsAgree = !year || !p.grad_year || String(p.grad_year) === String(year);
    return last && last === pl && first && pf && first[0] === pf[0] && yearsAgree;
  });
}

function tokens(pos) {
  return String(pos || "")
    .toUpperCase()
    .split(/[^A-Z]+/)
    .filter(Boolean);
}

function fmt(field, v) {
  if (blank(v)) return "";
  if (field.kind === "height") return String(v).trim();
  if (field.kind === "num") {
    const n = numOf(v);
    return n === null ? String(v).trim() : String(Math.round(n * 1000) / 1000);
  }
  return String(v).trim();
}

// What is different between the player on file and the sheet row. Each item is one thing the person can tick or untick.
//   kind "change": the record has a different number and the sheet has a newer one
//   kind "add":    the record had nothing for this and the sheet does
//   kind "fill":   a contact or link field the record had blank (never overwritten)
// flag is set when a change goes the "wrong" way for a growing player (shorter, lighter by a lot, slower, lifts down); those
// start unticked so the person looks at them first. riser is set for a clear jump forward.
export function compareRow(p, fields) {
  const items = [];
  for (const f of REFRESH_FIELDS) {
    const incoming = fields[f.key];
    if (blank(incoming)) continue;
    const oldV = p[f.key];
    const item = { key: f.key, label: f.label, old: blank(oldV) ? "" : fmt(f, oldV), next: fmt(f, incoming), kind: "change", flag: "", riser: false, tick: true };
    if (blank(oldV)) {
      item.kind = "add";
      items.push(item);
      continue;
    }
    if (f.kind === "height") {
      const a = heightInches(oldV);
      const b = heightInches(incoming);
      if (a === null || b === null || a === b) continue;
      if (b < a) item.flag = "shorter than on file: check";
      else if (b - a >= 2) item.riser = true;
    } else if (f.kind === "num") {
      const a = numOf(oldV);
      const b = numOf(incoming);
      if (a === null || b === null || Math.abs(a - b) < 0.0051) continue;
      const d = b - a;
      if (f.key === "weight") {
        if (d < -10) item.flag = "lighter by more than 10 lb: check";
        else if (d >= 15) item.riser = true;
      } else if (f.key === "forty_yard_dash" || f.key === "shuttle_time") {
        if (d > 0.05) item.flag = "slower than on file: check";
        else if (d <= -0.15) item.riser = true;
      } else if (f.key === "vertical_jump" || f.key === "broad_jump" || f.key === "bench_max" || f.key === "squat_max" || f.key === "clean_max" || f.key === "bench_press_reps") {
        if (d < 0) item.flag = "lower than on file: check";
        else if (f.key === "vertical_jump" && d >= 2) item.riser = true;
        else if (f.key === "broad_jump" && d >= 4) item.riser = true;
      }
    } else if (f.key === "position") {
      const a = tokens(oldV).join("/");
      const b = tokens(incoming).join("/");
      if (!b || a === b) continue;
      item.flag = "position differs from what is on file";
    } else if (String(oldV).trim().toLowerCase() === String(incoming).trim().toLowerCase()) {
      continue;
    }
    if (item.flag) item.tick = false;
    items.push(item);
  }
  for (const f of FILL_FIELDS) {
    const incoming = fields[f.key];
    if (blank(incoming)) continue;
    const have = f.key === "x_profile" ? !blank(p.x_profile) || !blank(p.x_url) : !blank(p[f.key]);
    if (have) continue;
    items.push({ key: f.key, label: f.label, old: "", next: f.key === "hudl_url" || f.key === "highlight_url" ? "link" : String(incoming).trim(), kind: "fill", flag: "", riser: false, tick: true });
  }
  return items;
}

export function hasMeasureChange(items) {
  return items.some((i) => i.tick && MEASURE_KEYS.includes(i.key));
}
