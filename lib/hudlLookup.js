// lib/hudlLookup.js
//
// Finds a school's Hudl fan page from SEARCH RESULTS ONLY. Nothing here ever opens hudl.com: the search engine hands
// back links, and this file reads the link text itself. A Hudl fan link spells out the facts we need:
//
//   fan.hudl.com/usa/ga/snellville/organization/945/brookwood-high-school/team/2530/boys-varsity-football
//                    state  city                   org id  school name          team id  team name (level + sport)
//
// so the checks are done by code (state, city, school name, team level) and are explainable, instead of asking an AI to
// guess. A link is rated "high" only when the state, city and school name all match and it is the varsity football team.

// Words that carry no identity in a school name ("Brookwood High School" and "Brookwood Senior High" are the same).
const FILLER = /\b(high school|senior high school|senior high|junior senior high school|jr sr high school|high|school|hs|h s|sr|jr|the|of|academy|charter|public|and)\b/g;

export function coreName(value) {
  let n = String(value || "").toLowerCase();
  n = n.replace(/&/g, " and ");
  n = n.replace(/\bsaint\b/g, "st").replace(/\bmount\b/g, "mt").replace(/\bfort\b/g, "ft");
  n = n.replace(/[^a-z0-9 ]/g, " ");
  n = n.replace(/\bh s\b/g, " ");
  n = n.replace(FILLER, " ");
  return n.replace(/\s+/g, " ").trim();
}

export function coreCity(value) {
  let n = String(value || "").toLowerCase();
  n = n.replace(/\bsaint\b/g, "st").replace(/\bmount\b/g, "mt").replace(/\bfort\b/g, "ft");
  return n.replace(/[^a-z0-9]/g, "");
}

// Dice coefficient on letter pairs: 1 = identical, 0 = nothing in common. Good enough for "same school, spelled a bit differently".
export function similarity(a, b) {
  const x = String(a || "").replace(/\s+/g, "");
  const y = String(b || "").replace(/\s+/g, "");
  if (!x || !y) return 0;
  if (x === y) return 1;
  if (x.length < 2 || y.length < 2) return 0;
  const grams = new Map();
  for (let i = 0; i < x.length - 1; i++) {
    const g = x.slice(i, i + 2);
    grams.set(g, (grams.get(g) || 0) + 1);
  }
  let hits = 0;
  for (let i = 0; i < y.length - 1; i++) {
    const g = y.slice(i, i + 2);
    const c = grams.get(g) || 0;
    if (c > 0) {
      grams.set(g, c - 1);
      hits++;
    }
  }
  return (2 * hits) / (x.length - 1 + (y.length - 1));
}

// Takes any fan.hudl.com link and returns its parts, or null when it is not a state/city/organization link (a vanity link
// like fan.hudl.com/somename has no state in it, so it can't be checked and is ignored).
export function parseFanUrl(raw) {
  try {
    const u = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
    if (u.hostname.toLowerCase() !== "fan.hudl.com") return null;
    const seg = u.pathname.split("/").filter(Boolean);
    if (seg[0] !== "usa" || seg.length < 6 || seg[3] !== "organization") return null;
    const out = { state: seg[1].toUpperCase(), city: seg[2], orgId: seg[4], orgSlug: seg[5], teamId: null, teamSlug: null };
    if (seg[6] === "team" && seg[7] && seg[8]) {
      out.teamId = seg[7];
      out.teamSlug = seg[8];
    }
    return out;
  } catch (_) {
    return null;
  }
}

export function canonicalFanUrl(p) {
  const org = `https://fan.hudl.com/usa/${p.state.toLowerCase()}/${p.city}/organization/${p.orgId}/${p.orgSlug}`;
  return p.teamId ? `${org}/team/${p.teamId}/${p.teamSlug}` : org;
}

const NOT_VARSITY_FOOTBALL = /(junior|jv|freshman|frosh|sophomore|9th|8th|7th|flag|7s|seven|girls|women|soccer|basketball|baseball|softball|volleyball|wrestling|lacrosse|track|cross|golf|tennis|swim|middle|youth|c-team|b-team|sub-?varsity|club|cheer|band|powerlifting)/;

// "varsity" = a boys varsity football team page. "football" = a football team whose level is not stated (worth a look, not
// worth trusting). "other" = some other team (JV, soccer, flag...). "org" = the school's own page, not a team.
export function teamLevel(teamSlug) {
  if (!teamSlug) return "org";
  const s = String(teamSlug).toLowerCase();
  if (!s.includes("football")) return "other";
  if (NOT_VARSITY_FOOTBALL.test(s)) return "other";
  if (/varsity/.test(s)) return "varsity";
  return "football";
}

const RANK = { high: 3, medium: 2 };

// Reads one search-result list for one school and returns up to four candidate links, best first. Only links for the right
// STATE are ever kept.
export function pickHudlCandidates(school, results) {
  const wantName = coreName(school.name);
  const wantCity = coreCity(school.city);
  const wantState = String(school.state || "").toUpperCase();
  const seen = new Map();
  for (const r of results || []) {
    const p = parseFanUrl(r.link || r.url || "");
    if (!p) continue;
    if (p.state !== wantState) continue;
    const level = teamLevel(p.teamSlug);
    if (level === "other") continue;
    const nameSim = similarity(wantName, coreName(p.orgSlug.replace(/-/g, " ")));
    const citySim = similarity(wantCity, coreCity(p.city.replace(/-/g, " ")));
    const cityOk = citySim >= 0.85;
    const nameOk = nameSim >= 0.85;
    const nameClose = nameSim >= 0.7;
    let confidence = null;
    const reasons = [];
    if (nameOk) reasons.push("school name matches");
    else if (nameClose) reasons.push("school name is close");
    if (cityOk) reasons.push("city matches");
    else reasons.push(`city differs (the page says ${p.city.replace(/-/g, " ")})`);
    reasons.push(`state ${p.state} matches`);
    if (level === "varsity") reasons.push("boys varsity football team page");
    else if (level === "football") reasons.push("a football team page (level not stated)");
    else reasons.push("the school's page, not a team page");

    if (level === "varsity" && nameOk && cityOk) confidence = "high";
    else if (level === "varsity" && ((nameOk && !cityOk) || (nameClose && cityOk))) confidence = "medium";
    else if (level === "football" && nameOk && cityOk) confidence = "medium";
    else if (level === "org" && nameOk && cityOk) confidence = "medium";
    if (!confidence) continue;
    const url = canonicalFanUrl(p);
    const prior = seen.get(url);
    const cand = { url, kind: level === "org" ? "school page" : "team page", level, confidence, cityOk, nameScore: Math.round(nameSim * 100) / 100, reasons, title: r.title || "" };
    if (!prior || RANK[cand.confidence] > RANK[prior.confidence]) seen.set(url, cand);
  }
  let list = [...seen.values()];
  // When both a team page and the school page turn up, the team page is the better thing to save.
  const hasTeam = list.some((c) => c.level === "varsity");
  if (hasTeam) list = list.filter((c) => c.level !== "org" || c.confidence === "high");
  // More than one varsity football team under the SAME school page is unusual (two teams, or a duplicate): never call it "high".
  // (Same-named schools in other cities are separate pages and don't count against each other.)
  const byOrg = new Map();
  for (const c of list) {
    if (c.level !== "varsity") continue;
    const org = c.url.split("/team/")[0];
    byOrg.set(org, [...(byOrg.get(org) || []), c]);
  }
  for (const group of byOrg.values()) {
    if (group.length < 2) continue;
    group.forEach((c) => {
      c.confidence = "medium";
      c.reasons.push("more than one varsity football page found: check which is the program's");
    });
  }
  // A right-city, right-name match makes a same-name school in another city just noise.
  if (list.some((c) => c.confidence === "high")) list = list.filter((c) => c.cityOk);
  list.sort((a, b) => RANK[b.confidence] - RANK[a.confidence] || (a.level === "varsity" ? -1 : 0) - (b.level === "varsity" ? -1 : 0) || b.nameScore - a.nameScore);
  return list.slice(0, 4);
}

export function hudlSearchQueries(school) {
  const name = String(school.name || "").replace(/"/g, "").trim();
  const city = String(school.city || "").trim();
  const state = String(school.state || "").trim();
  return [
    `site:fan.hudl.com "${name}" ${city} ${state} boys varsity football`,
    // Second try, only used when the first finds nothing usable: the school's own page, without the football wording.
    `site:fan.hudl.com ${name} ${city} ${state}`,
  ];
}
