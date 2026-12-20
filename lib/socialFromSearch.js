// lib/socialFromSearch.js
//
// Pure helpers for the Bounce Desk's "Read the school's staff pages" tool: turn web-search results and page text
// into a short list of X (Twitter), Facebook and Instagram links for a head coach.
//
// Nothing here guesses or writes. A link is only ever SUGGESTED, with the search result's own title and snippet so
// a person can judge it, and a flag saying whether the coach's last name and the school's name appear in it.
// The reviewer clicks "Use this" and saves like any other edit.
import { normalizeXUrl, normalizeFacebookUrl, normalizeInstagramUrl } from "./needsReviewEdit";

const X_RESERVED = new Set(["i", "search", "hashtag", "home", "explore", "intent", "share", "login", "signup", "settings", "messages", "notifications", "compose", "tos", "privacy", "about", "download"]);
const FB_RESERVED = new Set(["sharer", "sharer.php", "share", "share.php", "login", "watch", "events", "groups", "hashtag", "photo", "photos", "photo.php", "reel", "reels", "videos", "video", "marketplace", "dialog", "plugins", "l.php", "policies", "help", "public", "tr", "stories", "gaming", "friends"]);

// Reduce any X / Twitter link to the account root, or "" when it isn't an account link.
export function xRoot(link) {
  try {
    const u = new URL(/^https?:\/\//i.test(link) ? link : `https://${link}`);
    const host = u.hostname.replace(/^www\./i, "").replace(/^mobile\./i, "").toLowerCase();
    if (host !== "x.com" && host !== "twitter.com") return "";
    const seg = u.pathname.split("/").filter(Boolean)[0] || "";
    if (!seg || X_RESERVED.has(seg.toLowerCase())) return "";
    return normalizeXUrl(`https://x.com/${seg}`) || "";
  } catch (_) {
    return "";
  }
}

const IG_RESERVED = new Set(["p", "reel", "reels", "tv", "stories", "explore", "accounts", "direct", "about", "legal", "developer", "directory", "web", "privacy", "press", "api", "challenge", "locations", "tags", "popular"]);

// Reduce any Instagram link to the account root, or "" when it isn't an account link (a single post or reel is not one).
export function instagramRoot(link) {
  try {
    const u = new URL(/^https?:\/\//i.test(link) ? link : `https://${link}`);
    const host = u.hostname.replace(/^www\./i, "").replace(/^m\./i, "").toLowerCase();
    if (host !== "instagram.com" && host !== "instagr.am") return "";
    const seg = u.pathname.split("/").filter(Boolean)[0] || "";
    if (!seg || IG_RESERVED.has(seg.toLowerCase())) return "";
    return normalizeInstagramUrl(`https://www.instagram.com/${seg}`) || "";
  } catch (_) {
    return "";
  }
}

// Reduce any Facebook link to the page / profile root, or "" when it isn't one.
export function facebookRoot(link) {
  try {
    const u = new URL(/^https?:\/\//i.test(link) ? link : `https://${link}`);
    const host = u.hostname.replace(/^www\./i, "").replace(/^m\./i, "").replace(/^mbasic\./i, "").toLowerCase();
    if (host !== "facebook.com" && host !== "fb.com") return "";
    const segs = u.pathname.split("/").filter(Boolean);
    const first = (segs[0] || "").toLowerCase();
    if (!first || FB_RESERVED.has(first)) return "";
    let path;
    if (first === "profile.php") {
      const id = u.searchParams.get("id");
      if (!id) return "";
      return normalizeFacebookUrl(`https://www.facebook.com/profile.php?id=${id}`) || "";
    }
    if (first === "people" || first === "pages") path = `/${segs.slice(0, 3).join("/")}`;
    else path = `/${segs[0]}`;
    return normalizeFacebookUrl(`https://www.facebook.com${path}`) || "";
  } catch (_) {
    return "";
  }
}

function schoolTokens(schoolName) {
  return String(schoolName || "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 4 && !["high", "school", "senior", "junior", "academy", "community", "central"].includes(t));
}

function flagsFor(text, { first, last, schoolName }) {
  const t = String(text || "").toLowerCase();
  const l = String(last || "").trim().toLowerCase();
  const f = String(first || "").trim().toLowerCase();
  const toks = schoolTokens(schoolName);
  return {
    name_match: Boolean(l) && l.length >= 3 && t.includes(l) && (!f || t.includes(f) || t.includes(f[0] + l)),
    school_match: toks.length > 0 && toks.some((k) => t.includes(k)),
  };
}

function rank(c) {
  return (c.name_match ? 2 : 0) + (c.school_match ? 1 : 0);
}

// results: [{ title, link, snippet }] from a web search aimed at one platform.
export function socialFromResults(results, platform, ctx) {
  const root = platform === "x" ? xRoot : platform === "instagram" ? instagramRoot : facebookRoot;
  const out = new Map();
  for (const r of results || []) {
    const url = root(r.link || "");
    if (!url) continue;
    const key = url.toLowerCase();
    const flags = flagsFor(`${r.title || ""} ${r.snippet || ""} ${r.link || ""}`, ctx);
    const prev = out.get(key);
    const cand = { platform, url, title: String(r.title || "").slice(0, 120), snippet: String(r.snippet || "").slice(0, 160), source: "search", ...flags };
    if (!prev || rank(cand) > rank(prev)) out.set(key, cand);
  }
  return [...out.values()].sort((a, b) => rank(b) - rank(a)).slice(0, 3);
}

// text: the text of a school page. Finds X / Facebook / Instagram addresses printed on it, and notes if the coach's name is near one.
export function socialFromPageText(text, label, ctx) {
  const t = String(text || "");
  const out = [];
  const re = /(?:https?:\/\/)?(?:www\.|mobile\.|m\.)?(?:twitter\.com|x\.com|facebook\.com|fb\.com|instagram\.com|instagr\.am)\/[A-Za-z0-9_.\-/?=&%@]+/gi;
  let m;
  while ((m = re.exec(t)) && out.length < 12) {
    const raw = m[0].replace(/[).,;]+$/, "");
    const isX = /(?:twitter\.com|x\.com)\//i.test(raw);
    const isIg = /(?:instagram\.com|instagr\.am)\//i.test(raw);
    const url = isX ? xRoot(raw) : isIg ? instagramRoot(raw) : facebookRoot(raw);
    if (!url) continue;
    // Only the same line, and only a short stretch either side: "Follow us" links sit near a coach's name all the time.
    const lineStart = t.lastIndexOf("\n", m.index) + 1;
    const lineEndRaw = t.indexOf("\n", m.index);
    const lineEnd = lineEndRaw === -1 ? t.length : lineEndRaw;
    const near = t.slice(Math.max(lineStart, m.index - 70), Math.min(lineEnd, m.index + raw.length + 70));
    out.push({ platform: isX ? "x" : isIg ? "instagram" : "facebook", url, title: "", snippet: `Printed on the ${label}`, source: "page", ...flagsFor(near, ctx) });
  }
  return out;
}

// Merge candidates from searches and page text, best first, at most `max` per platform.
export function mergeSocial(lists, max = 3) {
  const by = new Map();
  for (const c of lists.flat()) {
    const key = `${c.platform}|${c.url.toLowerCase()}`;
    const prev = by.get(key);
    if (!prev || rank(c) > rank(prev) || (rank(c) === rank(prev) && c.source === "search" && prev.source !== "search")) by.set(key, c);
  }
  const all = [...by.values()].sort((a, b) => rank(b) - rank(a));
  return {
    x: all.filter((c) => c.platform === "x").slice(0, max),
    facebook: all.filter((c) => c.platform === "facebook").slice(0, max),
    instagram: all.filter((c) => c.platform === "instagram").slice(0, max),
  };
}
