// lib/playerSheetParse.js
//
// Reads a pasted recruiting sheet into one row per player. Nothing here touches the network: the person pastes the
// text, this file only reads it. Two shapes are understood:
//
//   1. Rows copied from a spreadsheet (columns separated by tabs, first row is the headings): each column is matched
//      to a field by its heading.
//   2. Plain lines or short blocks of text, one player per line (or per blank-line-separated block):
//      "Deandre Adams WR 2028 6'3 185 GPA 2.3 40: 4.62 squat 315 407-555-1234"
//
// The facts inside each row are read by lib/prospectBio.js, the same reader the prospect page's paste box uses.

import { parseSheetInfo } from "./prospectBio.js";

const POSITIONS = new Set("QB RB FB WR TE OL OT OG DL DE DT NT LB ILB OLB MLB DB CB FS SS ATH EDGE LS K P S C".split(" "));
const STOP_WORDS = new Set(["gpa", "class", "co", "cell", "email", "phone", "hudl", "ht", "wt", "height", "weight", "pos", "position", "name", "of", "bench", "squat", "clean", "sat", "act", "psat", "test", "score", "vertical", "vert", "broad", "shuttle", "forty", "twitter", "x"]);
const SUFFIX = /^(jr|sr|ii|iii|iv)\.?$/i;

function titleCaseIfShouting(name) {
  if (name !== name.toUpperCase()) return name;
  return name.toLowerCase().replace(/(^|[\s'’-])([a-z])/g, (_, a, b) => a + b.toUpperCase());
}

// The player's name from the start of a line of free text.
export function nameFromLine(line) {
  let t = String(line || "").trim().replace(/^[-*•\d.)\s]+(?=[A-Za-z])/, "");
  t = t.replace(/^(?:player\s*)?name\s*[:\-]\s*/i, "");
  // First segment before a divider, when it is short and has no digits: "Deandre Adams | WR | 2028"
  const seg = t.split(/\s*[|•\t;]\s*/)[0];
  if (seg !== t && seg && !/\d/.test(seg) && seg.split(/\s+/).length <= 4 && !POSITIONS.has(seg.toUpperCase())) {
    return cleanName(seg);
  }
  const tokens = t.split(/\s+/);
  const out = [];
  for (const tok of tokens) {
    const bare = tok.replace(/[,]+$/, "");
    if (!/^[A-Za-z][A-Za-z'’.\-]*$/.test(bare)) break;
    if (POSITIONS.has(bare.toUpperCase()) && out.length >= 2) break;
    if (POSITIONS.has(bare.toUpperCase()) && bare === bare.toUpperCase() && out.length >= 1 && bare.length <= 3) break;
    if (STOP_WORDS.has(bare.toLowerCase())) break;
    out.push(tok);
    if (/,$/.test(tok) && out.length === 1) continue; // "Adams, Deandre": keep going for the first name
    if (out.length >= 4) break;
  }
  return cleanName(out.join(" "));
}

function cleanName(raw) {
  let n = String(raw || "").replace(/\s+/g, " ").trim().replace(/[,;:|]+$/, "");
  const m = n.match(/^([A-Za-z'’.\-]+),\s*([A-Za-z'’.\- ]+)$/);
  if (m && !SUFFIX.test(m[2].trim())) n = `${m[2].trim()} ${m[1]}`;
  return titleCaseIfShouting(n);
}

// Heading -> how to word the cell so the fact reader understands it.
const COLUMN_RULES = [
  { id: "name", test: /^(player\s*name|name|player|athlete|prospect)$/i },
  { id: "first", test: /^(first(\s*name)?|given\s*name)$/i },
  { id: "last", test: /^(last(\s*name)?|surname|family\s*name)$/i },
  { id: "jersey", test: /^(#|no\.?|num(ber)?|jersey(\s*(#|no\.?|number))?)$/i },
  { id: "class", test: /^(class(\s*(of|year|yr))?|grad(uation)?(\s*(year|yr))?|gr(ad)?|co|year)$/i, say: (v) => `Class of ${v.replace(/^'/, "20")}` },
  { id: "position", test: /^(pos|position|positions)$/i, say: (v) => v },
  { id: "height", test: /^(ht|height)$/i, say: (v) => v.replace(/^(\d)\s*[-\s]\s*(\d{1,2})$/, `$1'$2"`) },
  { id: "weight", test: /^(wt|weight)$/i, say: (v) => (/[a-z]/i.test(v) ? v : `${v} lbs`) },
  { id: "gpa", test: /^(gpa|g\.p\.a\.?)$/i, say: (v) => `GPA ${v}` },
  { id: "forty", test: /^(40|40\s*yd(\s*dash)?|40\s*yard(\s*dash)?|40\s*time|forty)$/i, say: (v) => `40: ${v}` },
  { id: "vertical", test: /^(vert(ical)?(\s*jump)?|vj)$/i, say: (v) => `vertical ${v}` },
  { id: "broad", test: /^(broad(\s*jump)?|bj)$/i, say: (v) => `broad ${v}` },
  { id: "bench", test: /^bench(\s*press)?(\s*reps?)?$/i, say: (v, h) => (/^\d{1,2}$/.test(v) || /rep/i.test(h) ? `bench ${v.replace(/\D+$/, "")} reps` : `bench ${v}`) },
  { id: "shuttle", test: /^(shuttle|pro\s*agility|5-10-5)$/i, say: (v) => `shuttle ${v}` },
  { id: "squat", test: /^squat(\s*max)?$/i, say: (v) => `squat ${v}` },
  { id: "clean", test: /^(power\s*)?clean(\s*max)?$/i, say: (v) => `clean ${v}` },
  { id: "test", test: /^(test(\s*scores?)?|sat\/act|act\/sat|sat|act|psat|sat\/psat|psat\/sat)$/i, say: (v, h) => (/^(p?sat|act)\b/i.test(v) ? v : /^act$/i.test(h) ? `ACT ${v}` : /^psat$/i.test(h) ? `PSAT ${v}` : /^sat$/i.test(h) ? `SAT ${v}` : `test score ${v}`) },
  { id: "email", test: /e-?mail/i, say: (v) => v },
  { id: "phone", test: /^(phone|cell|mobile|number|cell\s*phone|phone\s*number|player\s*phone|athlete\s*phone)$/i, say: (v) => v },
  { id: "hudl", test: /hudl|film|highlight/i, say: (v) => v },
  { id: "x", test: /^(x|twitter|x\s*handle|twitter\s*handle|x\s*profile|twitter\s*profile)$/i },
  // School and state columns (used when one spreadsheet covers many schools). They are kept on the row, not read as facts.
  { id: "school", test: /^(school|school\s*name|high\s*school|hs|team)$/i },
  { id: "state", test: /^(state|st|school\s*state)$/i },
];

function ruleFor(heading) {
  const h = String(heading || "").trim().replace(/:+$/, "");
  return COLUMN_RULES.find((r) => r.test.test(h)) || null;
}

function looksLikeHeaderRow(cells) {
  const hits = cells.filter((c) => ruleFor(c)).length;
  return hits >= 2 && cells.some((c) => ["name", "first", "last"].includes(ruleFor(c)?.id) || /name|player|athlete/i.test(c));
}

function rowFrom(text, nameHint, rawLine) {
  const info = parseSheetInfo(text);
  const f = info.fields;
  const name = nameHint || nameFromLine(text);
  const dataCount = Object.entries(f).filter(([k, v]) => v && k !== "athlete_name").length;
  const warnings = [];
  if (!name) warnings.push("No name found");
  else if (name.split(/\s+/).length < 2) warnings.push("Only one word in the name: check it");
  if (!dataCount) warnings.push("No details found beyond the name");
  const suspect = !name || !dataCount || /\b(sheet|roster|recruiting|prospects?|list|football|team|camp|combine|school|high)\b/i.test(name);
  if (/\b(sheet|roster|recruiting|prospects?|list|football|team|camp|combine|school|high)\b/i.test(name)) warnings.push("Looks like a heading, not a player");
  for (const n of info.hints.notes || []) warnings.push(n);
  if (info.hints.hudl_truncated) warnings.push("Hudl link looks cut off and was skipped");
  return { name, fields: { ...f }, warnings, suspect, raw: rawLine };
}

export function parsePlayerPaste(text) {
  const src = String(text || "").replace(/\r/g, "");
  const lines = src.split("\n").map((l) => l.replace(/\s+$/, ""));
  const nonEmpty = lines.filter((l) => l.trim());
  if (!nonEmpty.length) return { rows: [], notes: [], sheetInfo: [] };

  const notes = [];
  // 1. Spreadsheet rows
  if (nonEmpty.some((l) => l.includes("\t"))) {
    const grid = nonEmpty.map((l) => l.split("\t").map((c) => c.trim()));
    const headerAt = grid.findIndex((cells) => cells.length >= 2 && looksLikeHeaderRow(cells));
    if (headerAt >= 0) {
      const heads = grid[headerAt];
      // Lines above the headings (coach and team details) and "Sheet info:" lines are shown for the person to compare with the
      // school record. They are never saved automatically.
      const sheetInfo = [];
      for (let i = 0; i < headerAt; i += 1) {
        const line = grid[i].filter(Boolean).join(" · ");
        if (line.trim()) sheetInfo.push(line.slice(0, 220));
      }
      for (let i = headerAt + 1; i < grid.length; i += 1) {
        if (grid[i].length < 2 && /^sheet info\s*:/i.test(grid[i][0] || "")) sheetInfo.push((grid[i][0] || "").replace(/^sheet info\s*:\s*/i, "").slice(0, 400));
      }
      const rules = heads.map(ruleFor);
      const unused = heads.filter((h, i) => h && !rules[i]);
      if (unused.length) notes.push(`Columns not used: ${unused.join(", ")}.`);
      const rows = [];
      // Lines above the headings (a title) and below the table (a footer) have no tabs and are skipped.
      for (const cells of grid.slice(headerAt + 1)) {
        if (cells.length < 2 || !cells.some(Boolean)) continue;
        let name = "";
        let first = "";
        let last = "";
        let jersey = "";
        let xHandle = "";
        let school = "";
        let state = "";
        const said = [];
        cells.forEach((v, i) => {
          const r = rules[i];
          if (!r || !v) return;
          if (r.id === "name") name = cleanName(v);
          else if (r.id === "first") first = v;
          else if (r.id === "last") last = v;
          else if (r.id === "jersey") jersey = v.replace(/^#/, "").trim();
          else if (r.id === "x") xHandle = v;
          else if (r.id === "school") school = v;
          else if (r.id === "state") state = v;
          else if (r.say) said.push(r.say(v, heads[i]));
        });
        if (!name && (first || last)) name = cleanName(`${first} ${last}`.trim());
        const row = rowFrom(said.join(" | "), name, cells.join("\t"));
        if (school) row.school = school;
        if (state) row.state = state;
        if (/^\d{1,3}$/.test(jersey)) row.fields.jersey_number = jersey;
        if (xHandle) {
          const h = xHandle.replace(/^.*(?:x|twitter)\.com\//i, "").replace(/^@/, "").split(/[/?]/)[0];
          if (/^[A-Za-z0-9_]{1,15}$/.test(h)) row.fields.x_profile = `@${h}`;
        }
        rows.push(row);
      }
      return { rows, notes, sheetInfo };
    }
  }

  // 2. Free text: blocks separated by blank lines when most blocks have several lines, otherwise one player per line
  const blocks = src.split(/\n\s*\n/).map((b) => b.split("\n").map((l) => l.trim()).filter(Boolean)).filter((b) => b.length);
  const multi = blocks.length >= 2 && blocks.filter((b) => b.length > 1).length >= Math.ceil(blocks.length / 2) && blocks.length < nonEmpty.length;
  const units = multi ? blocks.map((b) => b.join(" | ")) : nonEmpty.map((l) => l.replace(/\t+/g, " | ").trim());
  const rows = units.filter((u) => u.length >= 3).map((u) => rowFrom(u, "", u));
  return { rows, notes, sheetInfo: [] };
}
