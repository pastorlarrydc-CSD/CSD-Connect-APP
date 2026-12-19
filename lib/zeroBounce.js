// lib/zeroBounce.js
//
// The thinking behind the ZeroBounce Results page (no database calls here, so it can be tested on its own).
// Paste the addresses ZeroBounce marked VALID and this works out, from what is queued and held right now:
//   RELEASE    a held email whose school's address is on the list -> goes back in the queue (details refreshed)
//   CLEAR      an open Bounce Desk row for an address that is on the list -> marked confirmed valid
//   NOT LISTED a held email, or a queued Ask-the-AD email, whose address is NOT on the list (the page can send
//              these to the Bounce Desk when you tick the box)
// Nothing here writes anything; the API route does the writing from this plan.
import { normEmail, isVacantCoach, isAdAsk } from "./checkin";
import { guardSend } from "./sendGuard";

export const MAX_LIST = 3000;
export const HELD_REASONS = ["held", "changed", "cutoff"];

// Any text in, the unique lower-case addresses out (one per line, comma separated, copied from a sheet: all fine).
export function parseEmails(text) {
  const found = String(text || "").match(/[A-Za-z0-9._%+'\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}/g) || [];
  return Array.from(new Set(found.map(normEmail))).slice(0, MAX_LIST);
}

const fieldOf = (send) => (send.to_field === "ad_email" ? "ad_email" : "hc_email");
const addressOn = (school, field) => String((school && school[field]) || "").trim();

// data: { valid:Set, held:[send], queuedAsks:[send], openEvents:[event], schoolById:Map, unsub:Set, gotSheet:Set }
export function buildPlan(data) {
  const { valid, held, queuedAsks, openEvents, schoolById, unsub, gotSheet } = data;
  const seen = new Set();
  const mark = (a) => a && seen.add(normEmail(a));
  const label = (school, send, extra = {}) => ({
    send_id: send ? send.id : null,
    campaign_id: send ? send.campaign_id : null,
    school_id: school ? school.id : send ? send.school_id : null,
    school: school ? school.name : "",
    city: school ? school.city : "",
    state: school ? school.state : "",
    coach: school ? `${school.hc_first_name || ""} ${school.hc_last_name || ""}`.trim() : "",
    ...extra,
  });
  const eventsFor = (schoolId, field, addr) =>
    openEvents.filter((e) => e.school_id === schoolId && (e.email_field || "hc_email") === field && normEmail(e.bounced_email) === addr).map((e) => e.id);

  const plan = { release: [], blocked: [], notListedHeld: [], adListed: 0, adNotListed: [], clearOnly: [], unmatched: [] };
  const releasedSchools = new Set();

  for (const send of held) {
    const school = schoolById.get(send.school_id);
    const field = fieldOf(send);
    const raw = addressOn(school, field);
    const cur = normEmail(raw);
    mark(send.to_email);
    mark(cur);
    if (!school || !cur) {
      plan.blocked.push(label(school, send, { address: normEmail(send.to_email), field, why: "The school has no address on file now." }));
      continue;
    }
    if (!valid.has(cur)) {
      plan.notListedHeld.push(label(school, send, { address: cur, field }));
      continue;
    }
    let why = "";
    if (school.is_closed) why = "The school is closed.";
    else if (field === "hc_email" && isVacantCoach(school)) why = "The coach's job is shown as vacant.";
    else if (unsub.has(cur)) why = "This address asked not to be emailed.";
    else if (field === "hc_email" && gotSheet.has(school.id)) why = "The coach already sent player data (or declined).";
    else {
      // The same last look the sender makes: an Ask-the-AD email whose reason no longer holds stays held.
      const g = guardSend({ ...send, to_email: raw }, school);
      if (g.action === "hold") why = g.why;
    }
    if (why) {
      plan.blocked.push(label(school, send, { address: cur, field, why }));
      continue;
    }
    plan.release.push(label(school, send, { address: raw, field, event_ids: eventsFor(school.id, field, cur) }));
    releasedSchools.add(`${school.id}|${field}`);
  }

  for (const send of queuedAsks) {
    if (!isAdAsk(send.snapshot)) continue;
    const school = schoolById.get(send.school_id);
    const to = normEmail(send.to_email);
    mark(to);
    if (valid.has(to)) {
      plan.adListed += 1;
    } else {
      plan.adNotListed.push(label(school, send, { address: to, field: "ad_email", bounce_address: addressOn(school, "ad_email") || send.to_email }));
    }
  }

  // Open Bounce Desk rows for an address that is on the list and still is the school's address, with no held email to release.
  const seenClear = new Set();
  for (const e of openEvents) {
    const addr = normEmail(e.bounced_email);
    const field = e.email_field === "ad_email" ? "ad_email" : "hc_email";
    const school = schoolById.get(e.school_id);
    if (!valid.has(addr) || !school || normEmail(school[field]) !== addr) continue;
    mark(addr);
    if (releasedSchools.has(`${school.id}|${field}`)) continue;
    const key = `${school.id}|${field}|${addr}`;
    if (seenClear.has(key)) continue;
    seenClear.add(key);
    plan.clearOnly.push(label(school, null, { address: addressOn(school, field), field, event_ids: eventsFor(school.id, field, addr) }));
  }

  plan.unmatched = Array.from(valid).filter((a) => !seen.has(a));
  return plan;
}

// The numbers shown at the top of the preview.
export function summarize(plan, options = {}, listed = 0) {
  return {
    listed,
    release: plan.release.length,
    clear_only: plan.clearOnly.length,
    blocked: plan.blocked.length,
    held_not_listed: plan.notListedHeld.length,
    ad_listed: plan.adListed,
    ad_not_listed: plan.adNotListed.length,
    unmatched: plan.unmatched.length,
    will_move_held: options.moveHeldNotListed ? plan.notListedHeld.length : 0,
    will_pull_ads: options.pullAdNotListed ? plan.adNotListed.length : 0,
  };
}
