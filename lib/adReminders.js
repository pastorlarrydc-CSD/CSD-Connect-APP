// lib/adReminders.js
//
// Which Ask-the-AD emails are due their ONE reminder. No database calls in here (so it can be tested on its own); the
// scheduler (app/api/cron/send-scheduled-checkins/route.js) reads the rows, calls this, and queues what comes back.
//
// An ask is due a reminder when ALL of these hold:
//   - its latest email to that school's AD was SENT (not queued, bounced or skipped) at least `remindDays` ago, but
//     less than `repeatDays` ago (after that a school may be asked afresh by hand),
//   - the AD has not answered (no response saved, responded_at empty),
//   - no reminder was ever queued for that school before (a reminder that got skipped still counts, so it can never repeat),
//   - the school is open, the AD address on file is still the one asked, and the reason for asking still holds
//     (the same last-look the sender makes: a coach added since, or a bounced address already fixed, means no reminder),
//   - the AD's address is not unsubscribed.
import { normEmail, isAdAsk, adAskSnapshot, validEmail } from "./checkin";
import { guardSend } from "./sendGuard";

const DAY = 24 * 3600 * 1000;

// asks: every ad_email send of the Ask-the-AD campaign ({ id, school_id, to_email, status, sent_at, created_at, responded_at, snapshot }).
// answeredSendIds: Set of send ids that have a saved answer. schoolById: Map. unsub: Set of lower-case addresses.
// Returns [{ school_id, to_email, snapshot, from_send_id }].
export function dueReminders({ asks, answeredSendIds = new Set(), schoolById, unsub = new Set(), now = Date.now(), remindDays = 4, repeatDays = 30, limit = 1000 }) {
  const bySchool = new Map();
  for (const a of (asks || []).slice().sort((x, y) => x.id - y.id)) {
    if (!isAdAsk(a.snapshot)) continue;
    if (!bySchool.has(a.school_id)) bySchool.set(a.school_id, []);
    bySchool.get(a.school_id).push(a);
  }
  const out = [];
  for (const [schoolId, list] of bySchool) {
    if (out.length >= limit) break;
    const latest = list[list.length - 1];
    if (list.some((x) => x.snapshot && x.snapshot.reminder)) continue; // a reminder was already queued, sent or skipped
    if (latest.status !== "sent") continue;
    if (list.some((x) => x.responded_at || answeredSendIds.has(x.id))) continue;
    const at = Date.parse(latest.sent_at || latest.created_at || "");
    if (!Number.isFinite(at)) continue;
    const age = (now - at) / DAY;
    if (age < remindDays || age >= repeatDays) continue;
    const school = schoolById.get(schoolId);
    if (!school || school.is_closed) continue;
    const to = normEmail(school.ad_email);
    if (!to || to !== normEmail(latest.to_email) || !validEmail(to) || unsub.has(to)) continue;
    const snap = latest.snapshot || {};
    const g = guardSend({ to_field: "ad_email", to_email: school.ad_email, snapshot: snap }, school);
    if (g.action === "hold") continue;
    out.push({
      school_id: schoolId,
      to_email: school.ad_email.trim(),
      snapshot: adAskSnapshot(school, { bounced: snap.bounced_email || "", reminder: true, byPhone: Boolean(snap.by_phone) }),
      from_send_id: latest.id,
    });
  }
  return out;
}
