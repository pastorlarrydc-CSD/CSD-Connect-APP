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

// NCAA Eligibility Center IDs are 10 digits and look like phone numbers. They are never read as a phone: a number written right
// after "NCAA", "NCAA ID", "NCAA #", "Eligibility Center" or "ECID" is skipped, and so is any number listed here (any way it is written).
const NOT_A_PHONE = new Set(["2604888916"]);
const NCAA_LABEL = /(?:\bncaa\b|eligibility\s*center|\becid\b|\belc\b|\bec\s*id\b)[^\d\n]{0,25}$/i;

// A US phone number found in a bio, written as 978-856-9405, or "". Email addresses are removed first so
// digits inside an address are never read as a phone number, and NCAA ID numbers are skipped (see above).
export function findPhone(text) {
  const t = String(text || "").replace(new RegExp(EMAIL.source, "g"), " ");
  for (const m of t.matchAll(new RegExp(PHONE.source, "g"))) {
    const digits = `${m[1]}${m[2]}${m[3]}`;
    if (NOT_A_PHONE.has(digits)) continue;
    if (NCAA_LABEL.test(t.slice(Math.max(0, m.index - 40), m.index))) continue;
    return `${m[1]}-${m[2]}-${m[3]}`;
  }
  return "";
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

// ---- Sheet text: the facts on a recruiting sheet or a message, including the combine-style numbers -------------------
// Numbers are only taken when they sit inside a believable range, so a stray "40" or "225" is never read as a result.
const inRange = (n, lo, hi) => Number.isFinite(n) && n >= lo && n <= hi;

// A lift weight written either after its label ("squat 405") or before it ("405 squat"). A number that is part of a phone number
// ("720-849-9275") is never a weight. When the number after a label is really the next label's number ("305 bench 365 squat"), the
// number written before the label is used instead.
function liftWeight(t, label, lo, hi) {
  const LIFT = "(?:squat|bench|clean|power\\s*clean|dead\\s*lift|deadlift)";
  const notPhone = "(?!\\s*[-.]\\s*\\d)(?!\\s+\\d{3}[-.\\s]\\d{4})";
  const after = t.match(new RegExp(`\\b${label}(?:\\s*max)?\\s*[:=\\-]?\\s*(\\d{3})\\b${notPhone}`, "i"));
  const before = t.match(new RegExp(`(?<![\\d.\\-])(\\d{3})\\b${notPhone}\\s*(?:lbs?\\s*)?${label}\\b`, "i"));
  const okAfter = after && inRange(parseInt(after[1], 10), lo, hi);
  const okBefore = before && inRange(parseInt(before[1], 10), lo, hi);
  if (okAfter && okBefore) {
    const afterEnd = after.index + after[0].length;
    const nextIsLabel = new RegExp(`^\\s*(?:lbs?\\s*)?${LIFT}\\b`, "i").test(t.slice(afterEnd));
    const beforeStart = before.index;
    const prevIsLabel = new RegExp(`${LIFT}\\s*[:=\\-]?\\s*$`, "i").test(t.slice(0, beforeStart));
    if (nextIsLabel && !prevIsLabel) return String(parseInt(before[1], 10));
    return String(parseInt(after[1], 10));
  }
  if (okAfter) return String(parseInt(after[1], 10));
  if (okBefore) return String(parseInt(before[1], 10));
  return "";
}

export function findMeasurables(text) {
  const t = String(text || "");
  const out = { forty_yard_dash: "", vertical_jump: "", broad_jump: "", bench_press_reps: "", bench_max: "", clean_max: "", test_score: "", shuttle_time: "", squat_max: "" };
  const notes = [];

  // 40-yard dash: "40: 4.7", "40 yard dash 4.65", "4.62 40"
  let m = t.match(/\b(?:40|forty)\s*[- ]?(?:yd|yard)?\s*(?:dash|time)?\s*[:=\-]?\s*(\d\.\d{1,2})\s*(?:s|sec|seconds)?(?![\d.])/i) || t.match(/\b(\d\.\d{1,2})\s*(?:s|sec|seconds)?\s*(?:in the |in |for the )?(?:40|forty)\b/i);
  if (m && inRange(parseFloat(m[1]), 3.9, 6.5)) out.forty_yard_dash = String(parseFloat(m[1]));

  // Vertical: "vertical 31.5", "vert: 34"
  m = t.match(/\b(?:vertical|vert|vj)(?:\s*jump)?\s*[:=\-]?\s*(\d{2}(?:\.\d)?)\s*(?:in\b|inches|")?/i);
  if (m && inRange(parseFloat(m[1]), 10, 55)) out.vertical_jump = String(parseFloat(m[1]));

  // Broad jump, kept in inches: "broad 9'10"", "broad jump 118"
  m = t.match(/\b(?:broad(?:\s*jump)?|bj)\s*[:=\-]?\s*(?:(\d{1,2})\s*['\u2019]\s*(\d{1,2})|(\d{2,3}(?:\.\d)?))/i);
  if (m) {
    const inches = m[1] ? parseInt(m[1], 10) * 12 + parseInt(m[2], 10) : parseFloat(m[3]);
    if (inRange(inches, 60, 160)) out.broad_jump = String(inches);
  }

  // Bench: reps at 225 are saved as reps ("bench 225x12", "bench 12 reps", "12 reps @ 225"). A bare weight ("bench 315", "bench max
  // 315 lbs", "315 bench") is the bench max in pounds. Another weight with reps ("bench 185x20") is flagged, not saved.
  m = t.match(/\bbench(?:\s*press)?\s*[:=\-]?\s*(\d{2,3})\s*(?:lbs?\s*)?[x\u00d7]\s*(\d{1,2})\b/i);
  if (m) {
    if (parseInt(m[1], 10) === 225 && inRange(parseInt(m[2], 10), 1, 60)) out.bench_press_reps = m[2];
    else notes.push(`Bench of ${m[1]} for ${m[2]} was not added: the record stores reps at 225 pounds.`);
  } else {
    m = t.match(/\bbench(?:\s*press)?\s*[:=\-]?\s*(\d{1,2})\s*reps?\b/i) || t.match(/\b(\d{1,2})\s*reps?\s*(?:@|at|of)\s*225\b/i);
    if (m && inRange(parseInt(m[1], 10), 1, 60)) out.bench_press_reps = m[1];
    else {
      out.bench_max = liftWeight(t, "bench(?:\\s*press)?", 95, 800);
    }
  }

  // Power clean max in pounds: "clean 225", "power clean max: 245 lbs", "225 clean"
  out.clean_max = liftWeight(t, "(?:power\\s*)?clean", 95, 600);

  // Test score as printed: "SAT 1090", "PSAT 900", "ACT 24", or "test score 1090" (kept without a label)
  m = t.match(/\b(P?SAT|ACT)\s*(?:score)?\s*[:=\-]?\s*(\d{1,4})\b/i);
  if (m) {
    const label = m[1].toUpperCase();
    const n = parseInt(m[2], 10);
    const ok = label === "ACT" ? inRange(n, 1, 36) : label === "PSAT" ? inRange(n, 320, 1520) : inRange(n, 400, 1600);
    if (ok) out.test_score = `${label} ${n}`;
  } else {
    m = t.match(/\btest\s*score\s*[:=\-]?\s*(\d{2,4})\b/i);
    if (m && (inRange(parseInt(m[1], 10), 400, 1600) || inRange(parseInt(m[1], 10), 1, 36))) out.test_score = String(parseInt(m[1], 10));
  }

  // Shuttle: "shuttle 4.3", "pro agility 4.35", "5-10-5 4.4"
  m = t.match(/\b(?:shuttle|pro\s*agility|5\s*-\s*10\s*-\s*5)\s*(?:time)?\s*[:=\-]?\s*(\d\.\d{1,2})/i);
  if (m && inRange(parseFloat(m[1]), 3.5, 6.5)) out.shuttle_time = String(parseFloat(m[1]));

  // Squat max in pounds: "squat 315", "squat max: 405 lbs", "315 squat"
  out.squat_max = liftWeight(t, "squat", 100, 900);

  return { values: out, notes };
}

// A highlight-video link that is NOT a Hudl link (QwikCut, YouTube, Vimeo and the like). Tracking parts that Facebook and
// others add to a shared link (fbclid, utm_*) are removed. A link X shortened with "..." is skipped, never saved cut off.
export function findHighlightLink(text) {
  const urls = String(text || "").match(/https?:\/\/[^\s|<>"']+/gi) || [];
  for (let raw of urls) {
    if (/(\u2026|\.\.\.)$/.test(raw)) continue;
    raw = raw.replace(/[.,;:)\]]+$/, "");
    let u;
    try {
      u = new URL(raw);
    } catch (_) {
      continue;
    }
    if (/(^|\.)(hudl\.com|x\.com|twitter\.com|facebook\.com|instagram\.com|maxpreps\.com)$/i.test(u.hostname)) continue;
    for (const k of [...u.searchParams.keys()]) {
      if (/^(fbclid|igshid|gclid|fb|mc_.*|utm_.*)$/i.test(k)) u.searchParams.delete(k);
    }
    return u.toString().replace(/\?$/, "");
  }
  return "";
}

// Everything the prospect page's paste box can read: the bio facts plus the measurables.
export function parseSheetInfo(text) {
  const bio = parseBio(text);
  const meas = findMeasurables(text);
  const f = bio.fields;
  // A bare "2028" on a sheet line is read as the class year when nothing more specific was found. The person still
  // reviews it in the compare list before anything is saved.
  let gradYear = f.grad_year;
  if (!gradYear) {
    const y = String(text || "").match(/(?<![\d$.\/-])(20(?:2[6-9]|3[0-2]))(?![\d\/-])/);
    if (y) gradYear = y[1];
  }
  return {
    fields: {
      grad_year: gradYear,
      gpa: f.gpa,
      position: f.position,
      height: f.height,
      weight: f.weight,
      athlete_email: f.athlete_email,
      athlete_cell: f.athlete_cell,
      hudl_url: f.hudl_url,
      highlight_url: findHighlightLink(text),
      x_profile: f.x_profile,
      ...meas.values,
    },
    hints: { hudl_truncated: bio.hints.hudl_truncated, notes: meas.notes },
  };
}

// ---- "Label: value" layouts ---------------------------------------------------------------------------------------------
// A player's own listing, an athlete's message or a coach's form often prints one fact per line:
//   Jersey #: 20 / Positions: DE, OLB / Height & Weight: 6'0" 205lbs / 40 Yard Dash: 4.82 / Squat (lbs): 365
// parseSheetInfo reads most of that already. This adds what it misses: the jersey number, every position listed, lifts written as
// "Squat (lbs): 365", and bench reps at a weight other than 225 (reported, never saved, since the record stores reps at 225).
// It also reports the player name it sees at the top of the paste, so the page can warn when the paste is about someone else.
const POS_TOKEN = new RegExp(`^(?:${POS})$`, "i");

function labeledLift(t, label, lo, hi) {
  const re = new RegExp(`^\\s*${label}\\s*(?:\\(\\s*(?:lbs?|pounds|max)\\s*\\))?\\s*(?:max)?\\s*[:=]\\s*(\\d{2,3})\\s*(?:lbs?\\.?)?\\s*$`, "im");
  const m = t.match(re);
  return m && inRange(parseInt(m[1], 10), lo, hi) ? String(parseInt(m[1], 10)) : "";
}

export function parseLabeledInfo(text) {
  const base = parseSheetInfo(text);
  const fields = { ...base.fields, jersey_number: "" };
  const notes = [...(base.hints.notes || [])];
  const t = String(text || "").replace(/\r/g, "");

  const jm = t.match(/^\s*jersey\s*(?:#|no\.?|number)?\s*[:\-]?\s*#?\s*(\d{1,2})\s*$/im);
  if (jm) fields.jersey_number = String(parseInt(jm[1], 10));

  const pm = t.match(/^\s*positions?\s*[:\-]\s*(.+)$/im);
  if (pm) {
    const toks = [];
    for (const raw of pm[1].split(/[,\/&|+]|\band\b/i)) {
      const x = raw.trim().toUpperCase();
      if (POS_TOKEN.test(x) && !toks.includes(x)) toks.push(x);
    }
    if (toks.length) fields.position = toks.join("/");
  }

  if (!fields.squat_max) fields.squat_max = labeledLift(t, "squat", 100, 900);
  if (!fields.bench_max) fields.bench_max = labeledLift(t, "bench(?:\\s*press)?", 95, 800);
  if (!fields.clean_max) fields.clean_max = labeledLift(t, "(?:power\\s*)?clean", 95, 600);

  for (const m of t.matchAll(/(\d{2,3})\s*-?\s*lbs?\.?\s*bench\s*press\s*\(?\s*reps\s*\)?\s*[:=]\s*(\d{1,2})\b/gi)) {
    const w = parseInt(m[1], 10);
    const n = parseInt(m[2], 10);
    if (w === 225 && inRange(n, 1, 60)) {
      if (!fields.bench_press_reps) fields.bench_press_reps = String(n);
    } else {
      notes.push(`Bench reps at ${w} lb (${n}) were not added: the record stores reps at 225 pounds.`);
    }
  }

  // A name on the first line of the paste ("Reyes Encinias"), used only to warn when it does not match the record.
  let nameSeen = "";
  const nm = t.match(/^\s*name\s*[:\-]\s*(.+)$/im);
  const firstLine = t.split("\n").map((l) => l.trim()).find(Boolean) || "";
  const cand = nm ? nm[1].trim() : firstLine;
  const NOT_NAME = /\b(football|varsity|high|school|receiver|running|back|line|lineman|linebacker|safety|quarterback|tight|end|tackle|guard|center|athlete|highlights?|recruiting|sheet|profile|about|timeline|bio|stats?|info|class)\b/i;
  if (/^[A-Za-z][A-Za-z.'\u2019 -]{2,40}$/.test(cand) && cand.split(/\s+/).length >= 2 && cand.split(/\s+/).length <= 4 && !NOT_NAME.test(cand)) nameSeen = cand;

  return { fields, hints: { ...base.hints, notes, nameSeen } };
}
