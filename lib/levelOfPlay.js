// lib/levelOfPlay.js
//
// "Level of play" is the college level a player projects to. A player can fit more than one level (a range), so the record
// keeps the levels joined with a slash in a fixed order, for example "FCS/D2". Every page reads and writes it through this file,
// and it understands the many ways coach sheets write the same level (DI-AA, D1 (FCS), Division II, JC, Power 4 ...).

// value (what is saved), label (what the list shows), in the order they are saved.
export const LEVEL_OPTIONS = [
  { value: "FBS (P4)", label: "FBS, Power 4" },
  { value: "FBS (G5)", label: "FBS, Group of 5" },
  { value: "FBS", label: "FBS (level not specified)" },
  { value: "FCS", label: "FCS (also called D1-AA)" },
  { value: "D1", label: "D1 (FBS or FCS not specified)" },
  { value: "D2", label: "D2" },
  { value: "D3", label: "D3" },
  { value: "NAIA", label: "NAIA" },
  { value: "JUCO", label: "JUCO / junior college" },
  { value: "Prep", label: "Prep / Post-Grad" },
];
export const LEVEL_VALUES = LEVEL_OPTIONS.map((o) => o.value);

// One piece of text from a sheet ("DI (FCS)", "D-II", "Division III", "Power 4") -> the saved level, or "".
const QUALIFIERS = /\b(trajectory|projected|projection|proj|watchlist|watch|rising|prospect|athlete|prototype|elite|high interest|high academic|academic|early|developmental|dev|blue chip|national recruit|upside|specialist|high|low|upper|lower|top)\b/g;

function tokenFor(raw) {
  let x = String(raw || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  if (!x) return "";
  if (/(^| )(p4|p5|power ?4|power ?5|pwr ?4|pwr ?5|power four|power five)( |$)/.test(x)) return "FBS (P4)";
  if (/(^| )(g5|g6|group of 5|group of five)( |$)/.test(x)) return "FBS (G5)";
  x = x.replace(QUALIFIERS, " ").replace(/\s+/g, " ").trim();
  if (!x) return "";
  if (/^(fbs|d1 fbs|di fbs|d i fbs|d 1 fbs)$/.test(x)) return "FBS";
  if (/^(fcs|d1 fcs|di fcs|d1 aa|di aa|d i aa|d 1 aa|1 aa|i aa|div i aa|division i aa|d1aa|diaa|1aa)$/.test(x)) return "FCS";
  if (/^(d1|di|d i|d 1|div i|div 1|division i|division 1|i|1)$/.test(x)) return "D1";
  if (/^(d2|dii|d ii|d 2|div ii|div 2|division ii|division 2|ii|2)$/.test(x)) return "D2";
  if (/^(d3|diii|d iii|d 3|div iii|div 3|division iii|division 3|iii|3)$/.test(x)) return "D3";
  if (/^naia$/.test(x)) return "NAIA";
  if (/^(juco|jc|junior college|junior colleges|njcaa|cc|community college)$/.test(x)) return "JUCO";
  if (/^(prep|post grad|postgrad|prep post grad|prep postgrad|gap year|prep school)$/.test(x)) return "Prep";
  return "";
}

// "FCS/D2", "DI (FCS) / DII", "D3/NAIA", "Prep/Post-Grad" -> ["FCS", "D2"] ... in saved order, no repeats.
export function levelTokens(value) {
  let t = String(value || "");
  if (!t.trim()) return [];
  t = t.replace(/prep\s*\/\s*post[\s-]*grad/gi, "Prep");
  // "D2-D3" is a range; "DI-AA" is one level and is left alone.
  t = t.replace(/\b(d\s*(?:[123]|i{1,3}))\s*-\s*(?=d\s*(?:[123]|i{1,3})\b)/gi, "$1/");
  // "DI (FCS)" / "D1 (FBS/FCS)" / "DI (G5)": look inside the brackets too.
  const found = new Set();
  const pieces = [];
  for (const m of t.matchAll(/\(([^)]*)\)/g)) pieces.push(...m[1].split(/[\/,&+]|\band\b/i));
  const outside = t.replace(/\([^)]*\)/g, " ");
  pieces.push(...outside.split(/[\/,&+]|\band\b/i));
  const insideFcs = pieces.some((p) => tokenFor(p) === "FCS");
  const insideFbs = pieces.some((p) => ["FBS", "FBS (P4)", "FBS (G5)"].includes(tokenFor(p)));
  for (const p of pieces) {
    const tok = tokenFor(p);
    if (!tok) continue;
    // "DI (FCS)" means FCS, not a separate plain D1; "DI (FBS)" means FBS.
    if (tok === "D1" && (insideFcs || insideFbs)) continue;
    found.add(tok);
  }
  return LEVEL_VALUES.filter((v) => found.has(v));
}

// ["D2", "FCS"] -> "FCS/D2"
export function levelString(tokens) {
  const set = new Set(tokens || []);
  return LEVEL_VALUES.filter((v) => set.has(v)).join("/");
}

// Tidy whatever was typed or pasted into the saved form; leaves it alone when nothing in it is recognized.
export function normalizeLevel(value) {
  const toks = levelTokens(value);
  return toks.length ? levelString(toks) : String(value || "").trim();
}

// Does a saved level include this one? ("FCS/D2" includes "D2".) A filter for "FBS" also finds FBS (P4) and FBS (G5).
export function hasLevel(value, wanted) {
  const toks = levelTokens(value);
  if (wanted === "FBS") return toks.some((t) => t === "FBS" || t === "FBS (P4)" || t === "FBS (G5)");
  return toks.includes(wanted);
}
