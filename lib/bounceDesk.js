// lib/bounceDesk.js
//
// Pure helpers for the Bounce Desk (/admin/bounce-desk and /api/admin/bounce-desk).
// No database or network access in here, so the route and the page can share it and it can be
// tested on its own.
//
//   decodeReason()    turns what Resend says about a bounce into plain English plus "what to do"
//   rankCandidates()  builds a ranked list of replacement addresses for one bounced school
//   searchLinks()     ready-made Google searches for the coach's real address
import { looksCutOff } from "./emailCutOff";
import { emailKey, domainOf, isPersonalDomain, checkDomainShape, hasFormattingProblem, isMasked, learnDomainPattern, suggestAddress, detectPattern, applyPattern, PATTERNS, nameParts, addressFit } from "./bounceIntake";

const VALID = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
export const validAddress = (e) => VALID.test(String(e || "").trim()) && !looksCutOff(e);

// ---------------------------------------------------------------- reading Resend's reason

// `raw` is what the webhook or the sync saved in checkin_sends.error (Resend's own message).
// Returns { kind, headline, meaning, todo, retry }  -- retry true means "try the same address again later".
export function decodeReason(raw) {
  const t = String(raw || "").toLowerCase();
  if (!t) return { kind: "unknown", headline: "No reason recorded", meaning: "Resend reported a bounce but we have no message for it.", todo: "Treat the address as dead and look for the coach's current one.", retry: false };
  if (/mailbox (is )?full|over quota|quota exceeded|storage/.test(t))
    return { kind: "full", headline: "Mailbox full", meaning: "The address exists but the inbox is full. This is usually temporary.", todo: "Try again in a week. If it keeps bouncing, find another address.", retry: true };
  if (/suppress/.test(t))
    return { kind: "suppressed", headline: "Resend already knew this address was dead", meaning: "Resend refused to send because this address hard-bounced for us (or another Resend customer) before.", todo: "Do not retry. Find the coach's current address.", retry: false };
  if (/domain.*(not|does not|doesn't).*(exist|found|resolve)|no such domain|host not found|nxdomain|name or service not known|unable to resolve/.test(t))
    return { kind: "domain", headline: "The domain does not exist", meaning: "Nothing is listening at the part after the @. The address is mistyped or the school changed its email domain.", todo: "Check the spelling of the domain on the school's own website.", retry: false };
  if (/user unknown|no such user|unknown user|does not exist|doesn't exist|mailbox (not found|unavailable)|recipient (not found|rejected)|invalid (recipient|mailbox)|no mailbox|address rejected|550 5\.1\.1/.test(t))
    return { kind: "nomailbox", headline: "No such mailbox", meaning: "The school's mail server is real, but nobody has that address. Most often the coach left, or the spelling is off.", todo: "Look for the current coach or the school's real address pattern.", retry: false };
  if (/block|spam|reputation|policy|denied|not authorized|rejected/.test(t))
    return { kind: "blocked", headline: "The school's mail server blocked it", meaning: "The address may be real, but the server refused our message (spam filter or policy).", todo: "Ask the school's IT to allow updates.collegiatesportsdata.com, or reach this coach by phone or text.", retry: false };
  if (/didn't specify|did not specify|hard bounce/.test(t))
    return { kind: "hard", headline: "Hard bounce, no reason given", meaning: "The school's provider rejected the address and would not say why. In practice that means the mailbox is gone or the spelling is wrong.", todo: "Treat it as dead. Find the coach's current address.", retry: false };
  if (/recorded by hand/.test(t))
    return { kind: "hard", headline: "Bounced (recorded by hand)", meaning: "Resend showed Bounced in its dashboard. No detail was saved.", todo: "Treat it as dead. Find the coach's current address.", retry: false };
  return { kind: "other", headline: "Bounced", meaning: String(raw).slice(0, 200), todo: "Treat it as dead unless it says the problem is temporary.", retry: false };
}

// ---------------------------------------------------------------- candidates

function splitName(full) {
  const parts = String(full || "").trim().split(/\s+/).filter(Boolean);
  if (parts.length < 2) return { first: "", last: parts[0] || "" };
  return { first: parts[0], last: parts[parts.length - 1] };
}

// inputs:
//   school        { hc_first_name, hc_last_name, hc_email, ad_name, ad_email }
//   field         "hc_email" | "ad_email"
//   bounced       the address that bounced
//   domainCoaches [{ first, last, email }]  other schools whose coach address is on the bounced domain
//   history       [string]  earlier addresses recorded for this school in the change log
//   avoid         Set of addresses (lower case) that already bounced or opted out
// returns [{ email, why, source, confidence: "high"|"medium"|"low", score }]  best first
export function rankCandidates({ school, field, bounced, domainCoaches = [], history = [], avoid = new Set() }) {
  const out = new Map();
  const bKey = emailKey(bounced);
  const add = (email, why, source, score) => {
    const k = emailKey(email);
    if (!k || !validAddress(k) || isMasked(k) || k === bKey || avoid.has(k)) return;
    const prev = out.get(k);
    if (prev && prev.score >= score) return;
    out.set(k, { email: k, why, source, score, confidence: score >= 70 ? "high" : score >= 40 ? "medium" : "low" });
  };

  const first = field === "ad_email" ? splitName(school.ad_name).first : school.hc_first_name;
  const last = field === "ad_email" ? splitName(school.ad_name).last : school.hc_last_name;
  const bDomain = domainOf(bKey);

  // 1) A cut-off or mistyped domain: the simplest, most likely fix.
  const shape = checkDomainShape(bDomain);
  if (shape && bKey.includes("@")) {
    add(`${bKey.split("@")[0]}@${shape.fixed}`, `Same name, domain fixed: ${shape.why}`, "domain-fix", 90);
  }

  // 2) The email the other staff at this school use (the AD for a coach bounce, the coach for an AD bounce).
  const other = field === "ad_email" ? school.hc_email : school.ad_email;
  if (other && validAddress(emailKey(other))) {
    const fit = addressFit(other, first, last);
    add(other, field === "ad_email" ? "The head coach's address at this same school" : "The athletic director's address at this same school. A good place to send, and the AD can forward it.", "same-school", fit === "fits" ? 80 : 45);
  }

  // 3) The way this district builds its addresses, learned from the other coaches on the domain.
  const sample = [...domainCoaches];
  if (field !== "ad_email" && school.ad_email && school.ad_name && domainOf(emailKey(school.ad_email)) === bDomain) {
    const n = splitName(school.ad_name);
    sample.push({ first: n.first, last: n.last, email: school.ad_email });
  }
  const pattern = learnDomainPattern(sample.filter((s) => emailKey(s.email) !== bKey));
  if (pattern && first && last) {
    const sg = suggestAddress({ first, last, domain: bDomain, pattern });
    if (sg) {
      add(sg.email, `${sg.support} of ${sg.matched} other staff on ${bDomain} use ${sg.pattern} (for example ${pattern.example}@). Test it before trusting it.`, "district-pattern", sg.confidence === "good" ? 70 : 42);
    }
    // 4) The other common patterns on that domain, as long shots.
    const seenIds = new Set(pattern ? [pattern.id] : []);
    const nm = nameParts(first, last);
    if (nm.f.length >= 2 && nm.l.length >= 2) {
      for (const p of PATTERNS.slice(0, 4)) {
        if (seenIds.has(p.id)) continue;
        add(`${p.build(nm.f, nm.l)}@${bDomain}`, `Long shot: ${p.label} on ${bDomain}`, "pattern-longshot", 18);
      }
    }
  } else if (first && last && bDomain && !isPersonalDomain(bDomain)) {
    // No district pattern known: offer the two most common, a coin flip at best.
    const nm = nameParts(first, last);
    if (nm.f.length >= 2 && nm.l.length >= 2) {
      add(`${applyPattern("first.last", first, last)}@${bDomain}`, `Long shot: first.last on ${bDomain} (no other staff on this domain to learn from)`, "pattern-longshot", 20);
      add(`${applyPattern("flast", first, last)}@${bDomain}`, `Long shot: first initial + last on ${bDomain} (no other staff on this domain to learn from)`, "pattern-longshot", 18);
    }
  }

  // 5) Anything the school used before.
  for (const h of history) add(h, "An earlier address recorded for this school", "history", 50);

  // A candidate that matches the coach's name beats one that does not.
  for (const c of out.values()) {
    const fit = addressFit(c.email, first, last);
    if (fit === "fits" && c.source !== "domain-fix") c.score += 6;
    c.fit = fit;
    c.confidence = c.score >= 70 ? "high" : c.score >= 40 ? "medium" : "low";
  }
  return [...out.values()].sort((a, b) => b.score - a.score).slice(0, 8);
}

// When the bounced address already follows the way the district builds addresses, the spelling is
// not the problem: the mailbox was most likely closed because the coach left. Say so.
export function patternInsight({ bounced, first, last, domainCoaches = [] }) {
  const bKey = emailKey(bounced);
  if (!first || !last || !bKey) return null;
  const mine = detectPattern(bKey, first, last);
  if (!mine) return null;
  const pattern = learnDomainPattern(domainCoaches.filter((s) => emailKey(s.email) !== bKey));
  const label = PATTERNS.find((p) => p.id === mine)?.label || mine;
  if (pattern && pattern.id === mine && pattern.support >= 2) {
    return `This address is spelled the way ${domainOf(bKey)} builds its addresses (${label}). The spelling is probably right, so the mailbox was most likely closed. The coach may have left. Check who coaches there now.`;
  }
  return `This address matches the coach's name (${label}), so a typo is unlikely.`;
}

// ---------------------------------------------------------------- what is wrong with the bounced address itself

export function diagnoseAddress(bounced) {
  const key = emailKey(bounced);
  const problems = [];
  if (!key) return problems;
  if (hasFormattingProblem(bounced)) problems.push("Has stray spaces or quote marks.");
  const shape = checkDomainShape(domainOf(key));
  if (shape) problems.push(shape.why);
  if (isPersonalDomain(domainOf(key))) problems.push("Personal address (gmail, yahoo and so on), not a school address.");
  return problems;
}

// ---------------------------------------------------------------- search links

const enc = encodeURIComponent;
export function searchLinks({ school, field, bounced }) {
  const name = field === "ad_email" ? String(school.ad_name || "").trim() : `${school.hc_first_name || ""} ${school.hc_last_name || ""}`.trim();
  const where = `${school.name || ""} ${school.city || ""} ${school.state || ""}`.trim();
  const role = field === "ad_email" ? "athletic director" : "head football coach";
  const dom = domainOf(emailKey(bounced));
  const g = (q) => `https://www.google.com/search?q=${enc(q)}`;
  const links = [];
  if (name) links.push({ label: "Coach + school", url: g(`"${name}" ${school.name || ""} ${school.state || ""} ${role} email`) });
  links.push({ label: "Staff directory", url: g(`${where} ${role} staff directory email`) });
  if (dom && !isPersonalDomain(dom) && school.hc_last_name) links.push({ label: `Pages on ${dom}`, url: g(`site:${dom} "${field === "ad_email" ? splitName(school.ad_name).last : school.hc_last_name}"`) });
  // The coach's X (Twitter) and Facebook -- a social page is sometimes the only other way to reach a coach. With no coach
  // name on file (vacant job) the search is for the football program, whose posts often name the new coach.
  if (field !== "ad_email") {
    const who = name ? `"${name}" ${school.name || ""} ${school.state || ""} football coach` : `${school.name || ""} ${school.city || ""} ${school.state || ""} football`;
    links.push({ label: name ? "Coach on X" : "Football on X", url: g(`${who} (site:x.com OR site:twitter.com)`) });
    links.push({ label: name ? "Coach on Facebook" : "Football on Facebook", url: g(`${who} site:facebook.com`) });
    links.push({ label: name ? "Coach on Instagram" : "Football on Instagram", url: g(`${who} site:instagram.com`) });
    links.push({ label: "Team on Hudl", url: g(`${school.name || ""} ${school.city || ""} ${school.state || ""} football site:hudl.com`) });
  }
  links.push({ label: "Football coaching staff", url: g(`${school.name || ""} ${school.state || ""} football coaching staff 2026`) });
  links.push({ label: "New coach news", url: g(`${school.name || ""} ${school.state || ""} new head football coach named`) });
  if (school.athletics_url) links.push({ label: "Athletics site", url: /^https?:/i.test(school.athletics_url) ? school.athletics_url : `https://${school.athletics_url}` });
  if (school.website) links.push({ label: "School site", url: /^https?:/i.test(school.website) ? school.website : `https://${school.website}` });
  return links;
}

// ---------------------------------------------------------------- Resend dates

// Resend sends "2026-04-03 22:13:42.674981+00" in its list endpoint. Safe parse to ms.
export function parseResendTime(s) {
  if (!s) return 0;
  const iso = String(s).replace(" ", "T").replace(/(\+\d\d)$/, "$1:00");
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : 0;
}

export { detectPattern };
