// lib/bounceIntake.js
//
// Pure helpers for the Bounce Intake tool (/admin/bounce-intake and
// /api/admin/bounce-intake). No imports and no database access, so the page and
// the route can share them and they can be tested on their own.
//
// What they do:
//   - pull every email address out of whatever Larry pastes (a plain list, text copied
//     out of a PST export, markdown "[a@b.com](mailto:a@b.com)" links, masked addresses),
//   - spot addresses that were cut off or mistyped (egusd.ne, ceres.k12.ca),
//   - learn how a district builds its addresses (flast@, first.last@ ...) from the other
//     schools on the same domain and apply that to the coach on file, so a bounced
//     address comes with a "try this one" guess.
//
// A guess is only ever a suggestion to test. Nothing here writes to the database.

// ---------------------------------------------------------------- reading a pasted list

const EMAIL_RE = /[A-Za-z0-9._%+*'-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;

export const OWN_DOMAINS = ["collegiatesportsdata.com"];

// The form of an address used for comparing: lower case, no spaces, no quotes or brackets
// around it. Two spellings of the same address have the same key.
export function emailKey(email) {
  return String(email || "")
    .trim()
    .toLowerCase()
    .replace(/^[\s"'<(\[]+|[\s"'>)\].,;:]+$/g, "");
}

export function domainOf(key) {
  const at = String(key || "").lastIndexOf("@");
  return at >= 0 ? String(key).slice(at + 1) : "";
}

// Every distinct address in the text, in the order first seen. A "[a@b.com](mailto:a@b.com)"
// link counts once. Trailing dots and dashes from sentences are trimmed.
export function extractBounceEmails(text) {
  const found = String(text || "").match(EMAIL_RE) || [];
  const seen = new Set();
  const out = [];
  for (const raw of found) {
    const key = emailKey(raw.replace(/^[.'-]+|[.'-]+$/g, ""));
    if (!key || !key.includes("@") || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return { emails: out, rawCount: found.length };
}

export function isMasked(key) {
  return String(key || "").includes("*");
}

export function isOwnAddress(key) {
  return OWN_DOMAINS.includes(domainOf(key));
}

const PERSONAL_DOMAINS = /^(gmail|yahoo|ymail|hotmail|outlook|live|msn|aol|icloud|me|mac|comcast|att|sbcglobal|bellsouth|verizon|cox|charter|mindspring|earthlink|protonmail|roadrunner|juno|netzero)\./;
export function isPersonalDomain(domain) {
  return PERSONAL_DOMAINS.test(String(domain || ""));
}

// ---------------------------------------------------------------- cut-off / mistyped domains

// Endings that are almost always a real ending with letters missing or doubled.
const CUT_ENDINGS = {
  ne: "net",
  or: "org",
  ogr: "org",
  orgg: "org",
  con: "com",
  cm: "com",
  comm: "com",
  nett: "net",
  uss: "us",
  u: "us",
  ed: "edu",
  edi: "edu",
};

// Returns null when the domain looks fine, otherwise { fixed, why } where `fixed` is the
// domain with the likely correct ending (it is a guess, not a fact).
export function checkDomainShape(domain) {
  const d = String(domain || "").toLowerCase();
  if (!d || !d.includes(".")) return { fixed: d, why: "The domain has no ending." };
  // California-style school domains end in .k12.ca.us; ".k12.ca" alone is cut off.
  const k12 = d.match(/^(.*\.k12\.[a-z]{2})$/);
  if (k12) return { fixed: `${d}.us`, why: `Ends in "${d.split(".").slice(-3).join(".")}" -- school domains like this normally end in .us.` };
  const labels = d.split(".");
  const tld = labels[labels.length - 1];
  if (Object.prototype.hasOwnProperty.call(CUT_ENDINGS, tld)) {
    let fixedTld = CUT_ENDINGS[tld];
    // ".k12.xx.u" -> ".k12.xx.us" (handled by the table); a bare ".u" under a plain name -> .us
    const fixed = [...labels.slice(0, -1), fixedTld].join(".");
    return { fixed, why: `Ends in ".${tld}", which looks cut off or mistyped (normally ".${fixedTld}").` };
  }
  if (tld.length === 1) return { fixed: `${d}s`, why: `Ends in a single letter (".${tld}"), which looks cut off.` };
  return null;
}

// Odd characters that sneak in from copy and paste ("'abc@x.com", spaces).
export function hasFormattingProblem(rawStored) {
  const s = String(rawStored || "");
  return /^[\s"'<(\[]/.test(s) || /[\s"'>)\]]$/.test(s) || /\s/.test(s.trim());
}

// ---------------------------------------------------------------- district address patterns

const SUFFIXES = new Set(["jr", "sr", "ii", "iii", "iv", "v"]);

function letters(s) {
  return String(s || "").toLowerCase().replace(/[^a-z]/g, "");
}

// First name and last name reduced to the letters that appear in an address. A generational
// suffix on the last name is dropped ("Mireles III" -> "mireles"). Only the first word of
// the first name is used ("Mary Beth" -> "mary").
export function nameParts(first, last) {
  const f = letters(String(first || "").trim().split(/\s+/)[0]);
  const tokens = String(last || "")
    .toLowerCase()
    .split(/[\s,]+/)
    .map((t) => t.replace(/[^a-z]/g, ""))
    .filter(Boolean);
  while (tokens.length > 1 && SUFFIXES.has(tokens[tokens.length - 1])) tokens.pop();
  return { f, l: tokens.join("") };
}

export const PATTERNS = [
  { id: "first.last", label: "first.last", build: (f, l) => `${f}.${l}` },
  { id: "flast", label: "first initial + last (flast)", build: (f, l) => `${f[0]}${l}` },
  { id: "firstlast", label: "firstlast", build: (f, l) => `${f}${l}` },
  { id: "firstl", label: "first + last initial (firstl)", build: (f, l) => `${f}${l[0]}` },
  { id: "f.last", label: "f.last", build: (f, l) => `${f[0]}.${l}` },
  { id: "last", label: "last name only", build: (f, l) => l },
  { id: "lastf", label: "last + first initial (lastf)", build: (f, l) => `${l}${f[0]}` },
  { id: "last.first", label: "last.first", build: (f, l) => `${l}.${f}` },
  { id: "first_last", label: "first_last", build: (f, l) => `${f}_${l}` },
  { id: "f_last", label: "f_last", build: (f, l) => `${f[0]}_${l}` },
  { id: "last_first", label: "last_first", build: (f, l) => `${l}_${f}` },
  { id: "first", label: "first name only", build: (f, l) => f },
];

// Which pattern (if any) turns this coach's name into this address?
export function detectPattern(email, first, last) {
  const { f, l } = nameParts(first, last);
  if (f.length < 2 || l.length < 2) return null;
  const local = emailKey(email).split("@")[0].replace(/\d+$/, "");
  if (!local) return null;
  for (const p of PATTERNS) {
    if (p.build(f, l) === local) return p.id;
  }
  return null;
}

export function applyPattern(patternId, first, last) {
  const p = PATTERNS.find((x) => x.id === patternId);
  const { f, l } = nameParts(first, last);
  if (!p || f.length < 2 || l.length < 2) return "";
  return p.build(f, l);
}

// Reads the other coaches on one domain and returns the pattern most of them follow:
//   sample = [{ first, last, email }, ...]  (the bounced addresses themselves must NOT be in it)
// -> { id, label, support, matched, size, example } or null
export function learnDomainPattern(sample) {
  const counts = new Map();
  const examples = new Map();
  let matched = 0;
  for (const s of sample || []) {
    const id = detectPattern(s.email, s.first, s.last);
    if (!id) continue;
    matched += 1;
    counts.set(id, (counts.get(id) || 0) + 1);
    if (!examples.has(id)) examples.set(id, emailKey(s.email).split("@")[0]);
  }
  if (matched === 0) return null;
  let best = null;
  for (const [id, c] of counts) {
    if (!best || c > best.support) best = { id, support: c };
  }
  const p = PATTERNS.find((x) => x.id === best.id);
  return { id: best.id, label: p.label, support: best.support, matched, size: (sample || []).length, example: examples.get(best.id) };
}

// A "try this address" guess for a coach on a domain, or null. `confidence` is "good" when at
// least two other coaches on the domain follow the pattern and they are most of those that
// follow any pattern, otherwise "low".
export function suggestAddress({ first, last, domain, pattern }) {
  if (!pattern) return null;
  const local = applyPattern(pattern.id, first, last);
  if (!local || !domain) return null;
  const confidence = pattern.support >= 2 && pattern.support / pattern.matched >= 0.6 ? "good" : "low";
  return { email: `${local}@${domain}`, pattern: pattern.label, support: pattern.support, matched: pattern.matched, confidence };
}

// ---------------------------------------------------------------- does the address fit the coach?

// "fits" when the part before the @ contains the coach's last name (3+ letters) or first name
// (4+ letters); "generic" for role addresses (athletics@, info@); "none" when there is no coach
// name to compare; otherwise "unknown" -- the address does not look like it belongs to this coach.
const GENERIC_LOCAL = /^(info|athletics?|athleticdirector|football|fb|coach|coaches|admin|office|contact|ad|sports?|hs|school|principal|registrar|attendance|webmaster|frontoffice|mail|help|support|team|varsity)/;
export function addressFit(email, first, last) {
  const { f, l } = nameParts(first, last);
  if (!f && !l) return "none";
  const local = letters(emailKey(email).split("@")[0]);
  if (!local) return "unknown";
  if (l.length >= 3 && local.includes(l)) return "fits";
  if (f.length >= 4 && local.includes(f)) return "fits";
  if (GENERIC_LOCAL.test(local)) return "generic";
  return "unknown";
}

// ---------------------------------------------------------------- categories

// Order = the order tabs and the CSV are sorted in (most actionable first).
export const CATEGORIES = [
  { key: "typo", label: "Cut-off or mistyped address", color: "#b3261e" },
  { key: "masked", label: "Hidden (masked) address", color: "#b3261e" },
  { key: "kept_confirmed", label: "Bounced before, kept as confirmed", color: "#b3261e" },
  { key: "repeat", label: "Bounced before", color: "#c2540a" },
  { key: "mismatch", label: "Address doesn't fit the coach", color: "#8a6100" },
  { key: "new", label: "New bounce", color: "#2f5fa8" },
  { key: "ad_email", label: "AD's address bounced", color: "#2f5fa8" },
  { key: "replaced", label: "Already changed since", color: "#1e7145" },
  { key: "closed", label: "Closed school", color: "#697386" },
  { key: "own", label: "Our own address", color: "#697386" },
  { key: "unmatched", label: "Not in the database", color: "#697386" },
];
export const CATEGORY_LABEL = Object.fromEntries(CATEGORIES.map((c) => [c.key, c.label]));
export const CATEGORY_COLOR = Object.fromEntries(CATEGORIES.map((c) => [c.key, c.color]));
export const CATEGORY_ORDER = CATEGORIES.map((c) => c.key);

// Plain-language "what to do" for a category. `ctx` carries the pieces a sentence needs.
export function actionText(category, ctx = {}) {
  const tryLine = ctx.suggestion
    ? ` Try ${ctx.suggestion.email} (${ctx.suggestion.pattern}, seen at ${ctx.suggestion.support} of ${ctx.suggestion.matched} schools on this domain${ctx.suggestion.confidence === "low" ? " -- thin evidence" : ""}).`
    : "";
  switch (category) {
    case "typo":
      return `${ctx.why || "The address looks cut off or mistyped."}${ctx.fixedEmail ? ` Likely ${ctx.fixedEmail}.` : ""} Confirm it before using.`;
    case "masked":
      return "The database holds a hidden address, not a real one. Needs the real email.";
    case "kept_confirmed":
      return `Bounced in an earlier send and was kept after a manual confirm. It failed again, so the confirm did not hold. Needs a new address.${tryLine}`;
    case "repeat":
      return `Bounced in an earlier send too. Needs a new address.${tryLine}`;
    case "mismatch":
      return `The address does not look like it belongs to the coach on file, so the coach or the address may be out of date. Check both together.${tryLine}`;
    case "new":
      return `First bounce. The address looks well formed and fits the coach, so the coach may have left or the mailbox closed. Find the current address.${tryLine}`;
    case "ad_email":
      return "This is the athletic director's address, not the head coach's. Check the AD contact.";
    case "replaced":
      return ctx.currentEmail ? `The school's address was changed after this send; it now shows ${ctx.currentEmail}. Send a test to the new one.` : "The school's address was changed after this send. Send a test to the new one.";
    case "closed":
      return "The school is marked closed. Leave it out of sends; no new email needed.";
    case "own":
      return "This is your own address, not a coach. Check that the mailbox exists and what sent mail to it (reply-to, BCC or a test send).";
    default:
      return "No school carries this address. It may have been changed already, or it came from a field this tool does not search.";
  }
}

// Spreadsheet safety: a cell that starts with = + - or @ is read as a formula.
export function csvSafe(v) {
  const s = String(v ?? "");
  return /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
}
