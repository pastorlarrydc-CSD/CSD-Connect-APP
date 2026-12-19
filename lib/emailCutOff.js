// lib/emailCutOff.js
//
// Spots email addresses that were cut off or mistyped before they cost a bounce: "jsmith@district.or" (the "g" of .org
// is missing), "coach@school.ca.u", "name@school.org)" (stray bracket) and the like. A cut-off address is never a real
// one, and every one of them is a wasted send, a bounce on the breaker, and a coach who never hears from us.
//
// Pure functions, no imports, so the save screens, the send guard and the queue builder can all use the same rule.
//
//   cutOffProblem(email) -> null when the address looks fine, otherwise
//                           { kind: "cutoff" | "typo" | "punctuation", message, suggestion }
//   emailProblem(email)  -> a ready-to-show sentence for a save screen, or "" when the address is fine
//   looksCutOff(email)   -> true / false

// Endings that are really the front of .org / .net / .com / .edu / .gov with the end missing.
const CLIPPED = { or: "org", ne: "net", ed: "edu", go: "gov" };
// ".co" is a real ending, so it only counts as cut off on a school-style address (a district never uses Colombia's .co).
const SCHOOLISH = /(?:k12|school|schools|isd|usd|csd|district|academy|prep)/i;
// Common typos of the real endings.
const TYPOS = { con: "com", cmo: "com", ogr: "org", nte: "net", ued: "edu", edi: "edu", ude: "edu", gpv: "gov", ogv: "gov" };

const SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function cutOffProblem(email) {
  const raw = String(email == null ? "" : email);
  const v = raw.trim();
  if (!v) return null;
  // Stray punctuation on the end (a bracket, comma, full stop or quote picked up when it was copied).
  if (/[)\],;:.'"<>]$/.test(v) || /^[(\[<'"]/.test(v)) {
    const fixed = v.replace(/^[(\[<'"]+/, "").replace(/[)\],;:.'"<>]+$/, "");
    const trailing = /[)\],;:.'"<>]$/.test(v);
    return { kind: "punctuation", message: `${trailing ? "ends" : "starts"} with a stray "${trailing ? v.slice(-1) : v.slice(0, 1)}"`, suggestion: SHAPE.test(fixed) ? fixed : "" };
  }
  if (!SHAPE.test(v)) return null; // not an address at all: the ordinary "doesn't look like an email" check handles it
  if (v.includes("..")) return { kind: "typo", message: "has two dots in a row", suggestion: v.replace(/\.{2,}/g, ".") };
  const domain = v.slice(v.lastIndexOf("@") + 1).toLowerCase();
  const labels = domain.split(".");
  const tld = labels[labels.length - 1];
  const head = v.slice(0, v.length - tld.length);
  if (tld.length === 1) {
    // "k12.ca.u" -> ".us" when the label before is a state code, otherwise we cannot know which ending was meant.
    const prev = labels[labels.length - 2] || "";
    const suggestion = /^[a-z]{2}$/.test(prev) ? `${head}us` : "";
    return { kind: "cutoff", message: `ends in ".${tld}", a single letter, so it was cut off`, suggestion };
  }
  if (CLIPPED[tld]) return { kind: "cutoff", message: `ends in ".${tld}", which looks like ".${CLIPPED[tld]}" with the end missing`, suggestion: `${head}${CLIPPED[tld]}` };
  if (tld === "co" && SCHOOLISH.test(domain)) return { kind: "cutoff", message: 'ends in ".co", which on a school address is almost always ".com" cut off', suggestion: `${head}com` };
  if (TYPOS[tld]) return { kind: "typo", message: `ends in ".${tld}", which looks like a typo of ".${TYPOS[tld]}"`, suggestion: `${head}${TYPOS[tld]}` };
  if (!/^[a-z]{2,}$/i.test(tld)) return { kind: "typo", message: `ends in ".${tld}", which is not a real ending`, suggestion: "" };
  return null;
}

export const looksCutOff = (email) => cutOffProblem(email) !== null;

// One sentence for a save screen. "" when there is nothing wrong.
export function emailProblem(email) {
  const p = cutOffProblem(email);
  if (!p) return "";
  const v = String(email || "").trim();
  return `"${v}" ${p.message}.${p.suggestion ? ` Did you mean ${p.suggestion}?` : " Check it against the school's website and type the whole address."}`;
}
