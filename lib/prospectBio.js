// lib/prospectBio.js
//
// Reads the text a person copies from a player's public X (Twitter) profile and pulls out the recruiting facts
// players put in their bios: class year, position, height, weight, GPA, email, cell, Hudl link, and the team/coach
// tags. Nothing here touches the network: the person pastes the text, this file only reads it.
//
// A typical bio: "@WestOrangeFb1 | CO 28 | DB | 6'0 165 lbs | 3.8 GPA | HC: @Coach_GThompson | Email x@gmail.com | cell - 978-856-9405"

const POS = "QB|RB|FB|WR|TE|OL|OT|OG|DL|DE|DT|NT|LB|ILB|OLB|MLB|DB|CB|FS|SS|ATH|EDGE|LS|K|P|S|C";
const POS_WORDS = {
  quarterback: "QB",
  "running back": "RB",
  runningback: "RB",
  "wide receiver": "WR",
  receiver: "WR",
  "tight end": "TE",
  "offensive line": "OL",
  "offensive lineman": "OL",
  "defensive line": "DL",
  "defensive lineman": "DL",
  linebacker: "LB",
  "defensive back": "DB",
  cornerback: "CB",
  safety: "S",
  athlete: "ATH",
  kicker: "K",
  punter: "P",
};
const SEGMENT_POS = new RegExp(`^(?:${POS})(?:\\s*[\\/&+,-]\\s*(?:${POS}))*$`, "i");
const LOOSE_POS = /\b(QB|RB|FB|WR|TE|OL|OT|OG|DL|DE|DT|NT|LB|ILB|OLB|MLB|DB|CB|FS|SS|ATH|EDGE)\b/i;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/;
const PHONE = /(?:\+?1[\s.-]*)?\(?([2-9]\d{2})\)?[\s.-]*(\d{3})[\s.-]*(\d{4})(?!\d)/;

// "murokimark2010@gmail.com" found in a bio, or "".
export function findEmail(text) {
  const m = String(text || "").match(EMAIL);
  return m ? m[0].replace(/[.,;:]+$/, "").toLowerCase() : "";
}

// A US phone number found in a bio, written as 978-856-9405, or "". Email addresses are removed first so
// digits inside an address are never read as a phone number.
export function findPhone(text) {
  const t = String(text || "").replace(new RegExp(EMAIL.source, "g"), " ");
  const m = t.match(PHONE);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : "";
}

export function findGradYear(text) {
  const t = String(text || "");
  let m = t.match(/\b(?:CO|C\/O|Class\s+of)\s*[:'’]?\s*(20\d{2}|\d{2})\b/i);
  if (!m) m = t.match(/\b(20[2-3]\d)\b(?=\s*(?:grad|class|recruit|athlete|\|))/i);
  if (!m) m = t.match(/['’](\d{2})\b/);
  if (!m) return "";
  let y = parseInt(m[1], 10);
  if (y < 100) y += 2000;
  return y >= 2025 && y <= 2035 ? String(y) : "";
}

export function findGpa(text) {
  const t = String(text || "");
  const m = t.match(/\b([0-4](?:\.\d{1,2}))\s*(?:\/\s*4(?:\.0+)?\s*)?(?:unweighted\s*|weighted\s*)?GPA\b/i) || t.match(/\bGPA\s*[:\-]?\s*([0-4](?:\.\d{1,2}))\b/i);
  if (!m) return "";
  const g = parseFloat(m[1]);
  return g > 0 && g <= 5 ? String(g) : "";
}

export function findHeight(text) {
  const t = String(text || "");
  let m = t.match(/\b([4-7])\s*['’′]\s*(\d{1,2})\s*(?:["”″]|in\b)?/);
  if (m && parseInt(m[2], 10) <= 11) return `${m[1]}'${m[2]}"`;
  m = t.match(/\b([4-7])\s*(?:ft|feet)\.?\s*(\d{1,2})?\b/i);
  if (m) return `${m[1]}'${m[2] || "0"}"`;
  return "";
}

export function findWeight(text) {
  const t = String(text || "");
  let m = t.match(/\b(1\d{2}|2\d{2}|3[0-4]\d)\s*(?:lbs?\.?|pounds)\b/i);
  if (m) return m[1];
  // "5'11" 185" with no unit: a 3-digit number right after the height
  m = t.match(/\b[4-7]\s*['\u2019\u2032]\s*\d{1,2}\s*(?:["\u201d\u2033])?\s*[|,\/\-]?\s*(1\d{2}|2\d{2}|3[0-4]\d)\b/);
  return m ? m[1] : "";
}

export function findPosition(text) {
  const t = String(text || "");
  const segs = t.split(/[|•·\n,;]+/).map((x) => x.trim()).filter(Boolean);
  for (const s of segs) {
    if (SEGMENT_POS.test(s)) return s.toUpperCase().replace(/\s*[\/&+,-]\s*/g, "/");
  }
  const lower = t.toLowerCase();
  for (const [word, abbr] of Object.entries(POS_WORDS)) {
    if (new RegExp(`\\b${word}\\b`).test(lower)) return abbr;
  }
  const m = t.match(LOOSE_POS);
  return m ? m[1].toUpperCase() : "";
}

// Returns { url, truncated }. X shortens long links with "…", so a cut-off link is flagged instead of saved.
export function findHudl(text) {
  const t = String(text || "");
  const m = t.match(/(?:https?:\/\/)?(?:www\.|fan\.)?hudl\.com\/[A-Za-z0-9\/_\-.?=&%#~]+(\u2026|\.\.\.)?/i);
  if (!m) return { url: "", truncated: false };
  const raw = m[0];
  const truncated = Boolean(m[1]) || /(\u2026|\.\.\.)$/.test(raw);
  let url = raw.replace(/(\u2026|\.\.\.)$/, "").replace(/[.,;:)]+$/, "");
  if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
  url = url.replace(/^https?:\/\/hudl\.com/i, "https://www.hudl.com");
  return { url, truncated };
}

// Handles mentioned in the bio: the team tag (often first) and the head coach tag after "HC:".
export function findTags(text) {
  const t = String(text || "");
  const hc = t.match(/\bHC\s*[:\-]?\s*@([A-Za-z0-9_]{1,15})/i);
  const all = [...t.matchAll(/(^|[^A-Za-z0-9_.])@([A-Za-z0-9_]{1,15})\b/g)].map((m) => m[2]);
  const coach = hc ? hc[1] : "";
  const others = [...new Set(all.filter((h) => h.toLowerCase() !== coach.toLowerCase()))];
  return { coach, others };
}

// "WestOrangeFb1" -> "West Orange": a starting point for the school search.
export function schoolGuessFromTag(tag) {
  let s = String(tag || "").replace(/\d+$/g, "").replace(/(Football|Fball|FB|Fb|Fbl|Recruits?|Athletics|Sports)$/g, "");
  s = s.replace(/_/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2").trim();
  return s.length >= 3 ? s : "";
}

const NOT_A_NAME = /^(follow|following|followers|posts?|replies|reposts?|media|joined|edit profile|message|more)$/i;

// The name, the handle and the place, from the lines X prints above and below the bio when a profile is copied whole.
export function findProfileLines(text) {
  const lines = String(text || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let handle = "";
  let name = "";
  let location = "";
  const hIdx = lines.findIndex((l) => /^@[A-Za-z0-9_]{1,15}$/.test(l));
  if (hIdx >= 0) {
    handle = lines[hIdx].slice(1);
    const prev = lines[hIdx - 1] || "";
    if (prev && !NOT_A_NAME.test(prev) && !/@/.test(prev)) {
      name = prev.replace(/[^\p{L}\p{M}'’.\- ]+/gu, " ").replace(/\s+/g, " ").trim();
      if (name.split(" ").length > 5) name = "";
    }
  }
  if (!handle) {
    const u = String(text || "").match(/(?:x|twitter)\.com\/([A-Za-z0-9_]{1,15})(?![A-Za-z0-9_])/i);
    if (u && !/^(i|home|intent|search|share|hashtag)$/i.test(u[1])) handle = u[1];
  }
  for (const l of lines) {
    const m = l.match(/^([A-Z][A-Za-z.'’ -]{2,}),\s*([A-Z]{2})$/);
    if (m) {
      location = `${m[1].trim()}, ${m[2]}`;
      break;
    }
  }
  return { name, handle, location };
}

export function parseBio(text) {
  const t = String(text || "");
  const profile = findProfileLines(t);
  const hudl = findHudl(t);
  const tags = findTags(t);
  const loc = profile.location ? profile.location.split(",").map((x) => x.trim()) : ["", ""];
  const teamTag = tags.others.find((h) => h.toLowerCase() !== profile.handle.toLowerCase()) || "";
  return {
    fields: {
      athlete_name: profile.name,
      x_profile: profile.handle ? `@${profile.handle}` : "",
      grad_year: findGradYear(t),
      position: findPosition(t),
      height: findHeight(t),
      weight: findWeight(t),
      gpa: findGpa(t),
      athlete_email: findEmail(t),
      athlete_cell: findPhone(t),
      hudl_url: hudl.truncated ? "" : hudl.url,
      city: loc[0] || "",
      state: (loc[1] || "").toUpperCase(),
    },
    hints: {
      hudl_truncated: hudl.truncated,
      hudl_partial: hudl.truncated ? hudl.url : "",
      team_tag: teamTag,
      coach_tag: tags.coach,
      school_guess: schoolGuessFromTag(teamTag),
      location: profile.location,
    },
  };
}
