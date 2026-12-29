// lib/prospectLinkLookup.js
//
// Finds a prospect's public X profile and Hudl profile from SEARCH RESULTS ONLY. Nothing here opens x.com or hudl.com: the
// search engine hands back links with a title and a short snippet, and this file reads those. A link is never rated "high"
// on the player's name alone. High needs the name AND the right school AND the class year or position, because many players
// share a name and these are high-school students.

import { coreName, coreCity } from "./hudlLookup.js";

const SUFFIX = new Set(["jr", "sr", "ii", "iii", "iv", "v"]);
const RESERVED = new Set(["i", "home", "search", "explore", "hashtag", "intent", "share", "settings", "messages", "notifications", "compose", "login", "signup", "tos", "privacy", "about", "download", "jobs", "who_to_follow"]);

function norm(s) {
  return String(s || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function letters(s) {
  return norm(s).replace(/ /g, "");
}

export function nameParts(name) {
  const tokens = norm(name)
    .split(" ")
    .filter((t) => t && !SUFFIX.has(t));
  if (tokens.length < 2) return null;
  return { first: tokens[0], last: tokens[tokens.length - 1], all: tokens };
}

function hasWord(textNorm, word) {
  return word ? ` ${textNorm} `.includes(` ${word} `) : false;
}

function hasPhrase(textNorm, phrase) {
  return phrase ? ` ${textNorm} `.includes(` ${phrase} `) : false;
}

// What the snippet says about the player, compared with what we have on file.
function readEvidence(prospect, school, rawText) {
  const t = norm(rawText);
  const core = coreName(school?.name || "");
  const city = String(school?.city || "").toLowerCase().replace(/[^a-z0-9 ]/g, "").trim();
  const schoolMatch = core.length >= 4 && hasPhrase(t, core);
  const cityMatch = city.length >= 4 && hasPhrase(t, city);
  const year = Number(prospect.grad_year) || 0;
  const yy = year ? String(year).slice(2) : "";
  const low = String(rawText || "").toLowerCase();
  let yearMatch = false;
  if (year) {
    yearMatch = new RegExp(`(^|[^0-9])(?:${year}|'${yy}|\\u2019${yy}|co\\s*${yy}|c/o\\s*${yy}|class of ${year})(?![0-9])`).test(low);
  }
  // A class year in the bio that is not the one on file
  let yearConflict = false;
  if (year && !yearMatch) {
    const others = [...low.matchAll(/(?:class of|class|co|c\/o)\s*['\u2019]?\s*(20\d{2}|\d{2})(?![0-9])/g)].map((m) => (m[1].length === 2 ? 2000 + Number(m[1]) : Number(m[1])));
    yearConflict = others.some((y) => y >= 2024 && y <= 2034 && y !== year);
  }
  const posTokens = String(prospect.position || "")
    .toUpperCase()
    .split(/[\/,&\s-]+/)
    .filter((p) => p.length >= 1 && p.length <= 5);
  const upper = String(rawText || "").toUpperCase();
  const positionMatch = posTokens.some((p) => new RegExp(`(^|[^A-Z0-9])${p}([^A-Z0-9]|$)`).test(upper));
  const football = /football|recruit|varsity|\bhs\b|high school/i.test(rawText || "");
  return { schoolMatch, cityMatch, yearMatch, yearConflict, positionMatch, football, core };
}

function rate({ nameOk, ev, hudl }) {
  if (!nameOk) return null;
  if (ev.yearConflict) return ev.schoolMatch ? "low" : null;
  if (ev.schoolMatch && (ev.yearMatch || ev.positionMatch || ev.cityMatch)) return "high";
  if (ev.schoolMatch || (ev.yearMatch && ev.positionMatch)) return "medium";
  if (hudl) return "low";
  if (ev.yearMatch || ev.positionMatch || ev.cityMatch || ev.football) return "low";
  return null;
}

function reasonsFor(ev, extra) {
  const r = [...extra];
  r.push(ev.schoolMatch ? "school name appears in the result" : "school name not shown in the result");
  if (ev.cityMatch) r.push("city appears");
  r.push(ev.yearMatch ? "class year matches" : ev.yearConflict ? "result shows a DIFFERENT class year" : "class year not shown");
  r.push(ev.positionMatch ? "position matches" : "position not shown");
  return r;
}

const RANK = { high: 3, medium: 2, low: 1 };

function finish(list) {
  const highs = list.filter((c) => c.confidence === "high");
  if (highs.length > 1) {
    highs.forEach((c) => {
      c.confidence = "medium";
      c.reasons.push("more than one profile fits: check which is the right player");
    });
  }
  list.sort((a, b) => RANK[b.confidence] - RANK[a.confidence]);
  return list.slice(0, 4);
}

// X (Twitter) profiles from one search-result list.
export function pickXCandidates(prospect, school, results) {
  const parts = nameParts(prospect.athlete_name);
  if (!parts) return [];
  const seen = new Map();
  for (const r of results || []) {
    let u;
    try {
      u = new URL(r.link || r.url || "");
    } catch (_) {
      continue;
    }
    if (!/^(www\.|mobile\.)?(x|twitter)\.com$/i.test(u.hostname)) continue;
    const seg = u.pathname.split("/").filter(Boolean);
    if (seg.length !== 1) continue;
    const handle = seg[0];
    if (!/^[A-Za-z0-9_]{1,15}$/.test(handle) || RESERVED.has(handle.toLowerCase())) continue;
    const text = `${r.title || ""} ${r.snippet || ""}`;
    const t = norm(text);
    // The profile's own display name is the start of the result title ("Name (@handle) / X"). A team or fan account that only
    // mentions the player in its bio or a post is not the player's profile, so a name in the snippet alone does not count.
    const titleNorm = norm(String(r.title || "").split("(@")[0]);
    const nameInText = hasWord(titleNorm, parts.first) && hasWord(titleNorm, parts.last);
    const handleHasLast = letters(handle).includes(parts.last) && letters(handle).includes(parts.first.slice(0, 1));
    if (!nameInText && !handleHasLast) continue;
    const ev = readEvidence(prospect, school, text);
    const nameOk = nameInText || (handleHasLast && (ev.schoolMatch || ev.yearMatch));
    const confidence = rate({ nameOk, ev, hudl: false });
    if (!confidence) continue;
    const key = handle.toLowerCase();
    const cand = {
      kind: "x",
      handle: `@${handle}`,
      url: `https://x.com/${handle}`,
      confidence,
      title: r.title || "",
      snippet: (r.snippet || "").slice(0, 220),
      reasons: reasonsFor(ev, [nameInText ? "player's name is the profile name" : "handle looks like the player's name"]),
    };
    const prior = seen.get(key);
    if (!prior || RANK[cand.confidence] > RANK[prior.confidence]) seen.set(key, cand);
  }
  return finish([...seen.values()]);
}

// Hudl profiles from one search-result list.
export function pickHudlProfileCandidates(prospect, school, results) {
  const parts = nameParts(prospect.athlete_name);
  if (!parts) return [];
  const want = parts.first + parts.last;
  const seen = new Map();
  for (const r of results || []) {
    let u;
    try {
      u = new URL(r.link || r.url || "");
    } catch (_) {
      continue;
    }
    if (!/(^|\.)hudl\.com$/i.test(u.hostname)) continue;
    const m = u.pathname.match(/^\/profile\/(\d+)(?:\/([^/]+))?/i);
    if (!m) continue;
    const slug = m[2] || "";
    const text = `${r.title || ""} ${r.snippet || ""} ${slug.replace(/-/g, " ")}`;
    const t = norm(text);
    const slugOk = slug && letters(slug).includes(want);
    const textOk = hasWord(t, parts.first) && hasWord(t, parts.last);
    if (!slugOk && !textOk) continue;
    const ev = readEvidence(prospect, school, text);
    const confidence = rate({ nameOk: true, ev, hudl: Boolean(slugOk) });
    if (!confidence) continue;
    const url = `https://www.hudl.com/profile/${m[1]}${slug ? `/${slug}` : ""}`;
    const cand = {
      kind: "hudl",
      url,
      confidence,
      title: r.title || "",
      snippet: (r.snippet || "").slice(0, 220),
      reasons: reasonsFor(ev, [slugOk ? "profile name matches" : "player's name appears"]),
    };
    const prior = seen.get(url);
    if (!prior || RANK[cand.confidence] > RANK[prior.confidence]) seen.set(url, cand);
  }
  return finish([...seen.values()]);
}

function clean(s) {
  return String(s || "").replace(/"/g, "").trim();
}

export function xSearchQueries(prospect, school) {
  const name = clean(prospect.athlete_name);
  const year = prospect.grad_year ? String(prospect.grad_year) : "";
  return [
    `(site:x.com OR site:twitter.com) "${name}" ${clean(school?.name)} ${clean(school?.state)} football ${year}`.trim(),
    `(site:x.com OR site:twitter.com) "${name}" ${clean(prospect.position)} football ${year} ${clean(school?.city)}`.replace(/\s+/g, " ").trim(),
  ];
}

export function hudlProfileSearchQueries(prospect, school) {
  const name = clean(prospect.athlete_name);
  return [
    `site:hudl.com/profile "${name}" ${clean(school?.name)} ${clean(school?.state)} football`.trim(),
    `site:hudl.com/profile "${name}" football ${clean(school?.city)} ${clean(school?.state)}`.replace(/\s+/g, " ").trim(),
  ];
}
