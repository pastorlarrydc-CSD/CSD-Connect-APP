// lib/parseTextReply.js
//
// Text Outreach: pulls a coach's name and cell number out of the text he sent back, so Larry can paste the reply
// and press Save instead of typing it. It only ever FILLS THE FORM -- nothing is saved until Larry presses Save,
// and the server still checks the number (10 digits, not the school's own line).
//
// parseTextReply(text, { phone }) -> { first, last, cell, cells, confirm }
//   first / last  the name he gave, or "" when none was found
//   cell          the number he gave other than the one he texted from, or ""
//   cells         every 10-digit number in the reply (formatted as digits only)
//   confirm       true when it reads like a plain "yes, that's right" with no new name or number

const STOP = new Set(
  "the a an at in on of to is are was were be been it its this that these those he she they his her their my our your you i me we us and or but not no yes yep yeah yup ok okay sure thanks thank thx hi hello hey coach head football new now still current currently former previous last first school high team program cell phone number text call email best reach him sorry unfortunately".split(" ")
);
// Phrases that introduce the NEW head coach come first: if the reply names two people ("this is Mike ... the new coach
// is Josh Taylor") the form wants the head coach, who is the second one.
const NAME = "(?:coach\\s+|mr\\.?\\s+|mrs\\.?\\s+|ms\\.?\\s+)?([a-z][a-z'’.-]*(?:\\s+[a-z][a-z'’.-]*){0,3})";
const TRIGGERS = [
  new RegExp(`\\b(?:new head coach is|new coach is|new head football coach is|head coach is|head football coach is|coach is|the guy is|that would be|you can reach|reach out to|contact)\\s+${NAME}`, "i"),
  new RegExp(`\\b(?:this is|it['’]?s|its|i am|i['’]?m|im|my name is|name is|it is)\\s+${NAME}`, "i"),
];

function digitsOf(m) {
  return `${m[1]}${m[2]}${m[3]}`;
}

function titleCase(w) {
  return w
    .toLowerCase()
    .replace(/(^|[\s'’-])([a-z])/g, (m, a, b) => a + b.toUpperCase())
    .replace(/\bMc([a-z])/g, (m, c) => `Mc${c.toUpperCase()}`);
}

// Keep leading words that look like a name; stop at the first filler word.
function nameWords(raw) {
  const out = [];
  for (const w of String(raw || "").split(/\s+/)) {
    const clean = w.replace(/[^a-zA-Z'’.-]/g, "").replace(/^[.'’-]+|[.'’-]+$/g, "");
    if (!clean) break;
    if (STOP.has(clean.toLowerCase())) break;
    if (/^(jr|sr|ii|iii|iv)$/i.test(clean)) {
      if (out.length) out.push(clean.toUpperCase() === "JR" || clean.toUpperCase() === "SR" ? `${clean[0].toUpperCase()}${clean.slice(1).toLowerCase()}.` : clean.toUpperCase());
      break;
    }
    out.push(clean);
    if (out.length === 3) break;
  }
  return out;
}

export function parseTextReply(text, { phone = "" } = {}) {
  const raw = String(text || "").replace(/\r/g, "");
  const self = String(phone || "").replace(/\D/g, "").slice(-10);

  // Numbers: (479) 305-8830, 479-305-8830, 479.305.8830, +1 479 305 8830, 4793058830
  const cells = [];
  const re = /(?:\+?1[\s.-]?)?\(?(\d{3})\)?[\s.-]?(\d{3})[\s.-]?(\d{4})/g;
  let m;
  while ((m = re.exec(raw))) {
    const d = digitsOf(m);
    if (!cells.includes(d)) cells.push(d);
  }
  const cell = cells.find((c) => c !== self) || "";

  // Name: after a phrase like "this is" / "the new coach is", else "Coach First Last", else words before a number.
  let words = [];
  for (const t of TRIGGERS) {
    const hit = raw.match(t);
    if (hit) {
      words = nameWords(hit[1]);
      if (words.length >= 1) break;
    }
  }
  if (words.length < 2) {
    const c = raw.match(/\bcoach\s+([A-Z][a-zA-Z'’-]+)\s+([A-Z][a-zA-Z'’-]+)/);
    if (c) words = nameWords(`${c[1]} ${c[2]}`);
  }
  if (words.length < 2) {
    // "Mike Smith 479-305-8830" or "Mike Smith, 479-305-8830"
    const lines = raw.split(/\n|[;]/);
    for (const line of lines) {
      const k = line.search(/\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}/);
      if (k > 0) {
        const w = nameWords(line.slice(0, k).replace(/[,:-]+\s*$/, "").trim().split(/\s+/).slice(-3).join(" "));
        if (w.length >= 2) {
          words = w;
          break;
        }
      }
    }
  }
  if (words.length < 2) {
    // Last resort: two capitalised words in a row ("I am the head coach. Chris Smith").
    const re2 = /\b([A-Z][a-zA-Z'’-]+)\s+([A-Z][a-zA-Z'’-]+)\b/g;
    let h;
    while ((h = re2.exec(raw))) {
      if (!STOP.has(h[1].toLowerCase()) && !STOP.has(h[2].toLowerCase())) {
        words = [h[1], h[2]];
        break;
      }
    }
  }
  let lastOnly = false;
  if (words.length === 0) {
    // "Coach Davis took over" / "Davis is the new coach": only a last name was given.
    const one = raw.match(/\bcoach\s+([A-Z][a-zA-Z'’-]+)/) || raw.match(/\b([A-Z][a-zA-Z'’-]+)\s+(?:took over|is the new|is our new|is now the)/);
    if (one && !STOP.has(one[1].toLowerCase())) {
      words = [one[1]];
      lastOnly = true;
    }
  }
  words = words.slice(0, 4);
  let full = words.map(titleCase);
  // "Ray McDonald Jr" -> last name "McDonald Jr."
  if (full.length >= 3 && /^(Jr\.?|Sr\.?|Ii|Iii|Iv)$/.test(full[full.length - 1])) {
    const suf = full.pop();
    full[full.length - 1] = `${full[full.length - 1]} ${/^(Ii|Iii|Iv)$/.test(suf) ? suf.toUpperCase() : suf.replace(/\.?$/, ".")}`;
  }
  const last = lastOnly ? full[0] : full.length >= 2 ? full[full.length - 1] : "";
  const first = lastOnly ? "" : full.length >= 2 ? full.slice(0, -1).join(" ") : full.length === 1 ? full[0] : "";

  const yes = /\b(yes|yep|yeah|yup|correct|that['’]?s (?:right|me|my|correct)|still (?:me|my|the|coaching)|this is (?:my|still my)|right number)\b/i.test(raw);
  const sameNumber = Boolean(self) && cells.includes(self);
  return { first, last, cell, cells, confirm: (yes || sameNumber) && !first && !last && !cell };
}
