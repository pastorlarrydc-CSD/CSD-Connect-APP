// lib/sendGuard.js
//
// The LAST LOOK before a queued Check-in or Ask-the-AD email goes out: compare what was queued with the school's
// record as it is right now.
//   - The address on the school changed since the email was queued: HOLD the email (the new address has not been
//     checked yet, and the greeting would name the old coach). It shows up on the ZeroBounce Results page.
//   - The address is cut off or mistyped (see lib/emailCutOff.js): HOLD it, it cannot be delivered.
//   - Same address, but a name, phone or school detail changed: REFRESH the saved details so the email is right.
//   - Ask-the-AD emails are also held when the reason for asking no longer holds (a coach was added, the coach's
//     address was already fixed).
// Used by the daily scheduler, the manual Send button and the "scan the queue" tool on the ZeroBounce Results page.
import { normEmail, snapshotOf, isAdAsk, isVacantCoach } from "./checkin";
import { cutOffProblem } from "./emailCutOff";

export const GUARD_COLS = "id,name,city,state,is_closed,hc_first_name,hc_last_name,hc_email,hc_cell,hc_office,ad_name,ad_email";
export const HOLD_CHANGED = "changed";
export const HOLD_VACANT = "vacant";
export const HOLD_CUTOFF = "cutoff";

const SNAP_KEYS = ["school_name", "city", "state", "hc_first_name", "hc_last_name", "hc_email", "hc_cell", "hc_office", "ad_name", "ad_email"];
const same = (a, b) => String(a || "").trim().toLowerCase() === String(b || "").trim().toLowerCase();

// -> { action: "ok" } | { action: "refresh", snapshot } | { action: "hold", reason, why }
export function guardSend(send, school) {
  if (!school) return { action: "ok" };
  const snap = send.snapshot || {};
  const toAd = send.to_field === "ad_email";
  const now = normEmail(toAd ? school.ad_email : school.hc_email);
  if (!now || now !== normEmail(send.to_email)) {
    return {
      action: "hold",
      reason: HOLD_CHANGED,
      why: toAd ? "The AD's address on the school changed after this was queued." : "The coach's address on the school changed after this was queued.",
    };
  }
  // A cut-off address (".or" for ".org") can never be delivered, so it is held, not sent.
  const cut = cutOffProblem(now);
  if (cut) return { action: "hold", reason: HOLD_CUTOFF, why: `The ${toAd ? "AD's" : "coach's"} address ${cut.message}.${cut.suggestion ? ` Did you mean ${cut.suggestion}?` : ""}` };
  if (isAdAsk(snap)) {
    if (snap.vacant && !isVacantCoach(school)) return { action: "hold", reason: HOLD_CHANGED, why: "A head coach has been added since this was queued." };
    if (snap.no_email && String(school.hc_email || "").trim()) return { action: "hold", reason: HOLD_CHANGED, why: "The coach now has an email on file." };
    const was = normEmail(snap.bounced_email);
    if (was && String(school.hc_email || "").trim() && normEmail(school.hc_email) !== was) {
      return { action: "hold", reason: HOLD_CHANGED, why: "The coach's address that bounced was already fixed." };
    }
  } else if (!toAd && isVacantCoach(school)) {
    return { action: "hold", reason: HOLD_VACANT, why: "The coach's job is now shown as vacant." };
  }
  const fresh = snapshotOf(school);
  if (SNAP_KEYS.some((k) => !same(snap[k], fresh[k]))) return { action: "refresh", snapshot: { ...snap, ...fresh } };
  return { action: "ok" };
}
