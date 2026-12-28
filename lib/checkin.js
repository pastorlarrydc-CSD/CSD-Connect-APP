// lib/checkin.js
//
// Shared helpers for the Coach Check-in email: the message itself, the skip rules, the Resend
// send call, and the Resend webhook signature check. Server-side only (uses node:crypto).
import crypto from "node:crypto";
import { looksCutOff } from "./emailCutOff";

export const REVIEWER_ROLES = ["verifier", "sysadmin"];

// Graduating classes the check-in asks coaches to send a prospect sheet for. Edit this one line
// to add a class later (the email, the coach page and the replies page all follow it).
export const SHEET_YEARS = [2027, 2028, 2029];
export const sheetYearsText = () =>
  SHEET_YEARS.length > 1 ? `${SHEET_YEARS.slice(0, -1).join(", ")} and ${SHEET_YEARS[SHEET_YEARS.length - 1]}` : String(SHEET_YEARS[0] || "");

export const SKIP_LABEL = {
  closed: "School is closed",
  no_email: "No email on file",
  bad_email: "Email address doesn't look valid",
  bounced: "Address hard-bounced before",
  unsubscribed: "Coach asked not to be emailed",
  needs_review: "School is flagged Needs Review",
  duplicate: "Same address already getting one for another school",
  already_sent: "Already sent in an earlier campaign",
  sheet_received: "Coach already sent player data (or declined)",
  held: "Held until the address is checked (ZeroBounce)",
  changed: "The address changed after this was queued",
  vacant: "The head coach job is shown as vacant",
  cutoff: "The address looks cut off (for example ending in .or), so it was held",
};

export function normEmail(e) {
  return String(e || "").trim().toLowerCase();
}

// A usable address: the right shape AND not cut off (".or" for ".org") or mistyped. See lib/emailCutOff.js.
export function validEmail(e) {
  return /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(String(e || "").trim()) && !looksCutOff(e);
}

export function esc(v) {
  return String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function makeToken() {
  return crypto.randomBytes(18).toString("base64url");
}

export function trimBase(url) {
  return String(url || "").trim().replace(/\/+$/, "");
}

// What the email shows about a school, frozen at the moment the campaign is created so the
// coach is confirming exactly what we sent, even if the record changes afterward.
export function snapshotOf(s) {
  return {
    school_name: s.name || "",
    city: s.city || "",
    state: s.state || "",
    hc_first_name: s.hc_first_name || "",
    hc_last_name: s.hc_last_name || "",
    hc_email: s.hc_email || "",
    hc_cell: s.hc_cell || "",
    hc_office: s.hc_office || "",
    ad_name: s.ad_name || "",
    ad_email: s.ad_email || "",
  };
}

// The "Ask the AD" email (Bounce Desk). Same send plumbing as the coach check-in; the snapshot
// carries mode "ad_ask" so the email builder and the answer page know which version to show.
export const AD_ASK_CAMPAIGN = "AD handoff - Bounce Desk";
// The subject is the question itself, so it is easy to answer. It is fixed on purpose: the campaign row's own subject text is ignored here.
export const AD_ASK_SUBJECT = "Who coaches football at {school}?";
export const AD_REMIND_DAYS = 4; // wait this long for an answer before a reminder is allowed
export const AD_ASK_REPEAT_DAYS = 30; // after this long a school can be asked afresh

// "Head Coach Unassigned" (in any of the spellings in the data) means the school has no head football coach on file.
export function isVacantCoach(s) {
  const name = `${(s && s.hc_first_name) || ""} ${(s && s.hc_last_name) || ""}`;
  return /unassigned/i.test(name);
}

// A school with a real head coach on file and NO email address for that coach. Nothing bounced; the AD is asked which
// email the coach checks.
export function isNoEmailCoach(s) {
  if (!s || isVacantCoach(s)) return false;
  return !String(s.hc_email || "").trim() && Boolean(String(s.hc_last_name || "").trim());
}

export function adAskSnapshot(school, { bounced = "", reminder = false, byPhone = false } = {}) {
  return { ...snapshotOf(school), mode: "ad_ask", bounced_email: normEmail(bounced), reminder: Boolean(reminder), vacant: isVacantCoach(school), no_email: isNoEmailCoach(school), by_phone: Boolean(byPhone) };
}
export const isAdAsk = (snapshot) => Boolean(snapshot && snapshot.mode === "ad_ask");

// "Hello Mike," / "Hello Dr. Jones," / "Hello," -- from the AD's full name as we have it on file.
export function adGreeting(name) {
  const parts = String(name || "").replace(/[,]+/g, " ").replace(/\s+/g, " ").trim().split(" ").filter(Boolean);
  if (!parts.length) return "Hello,";
  if (/^(mr|mrs|ms|miss|dr|coach)\.?$/i.test(parts[0]) && parts.length > 1) {
    const t = parts[0].replace(/\.$/, "");
    return `Hello ${/^(mr|mrs|ms|dr)$/i.test(t) ? t + "." : t} ${parts[parts.length - 1]},`;
  }
  return `Hello ${parts[0]},`;
}

// Decide who a school's email goes to. The head coach's address only. A school with no usable coach
// address is skipped here and handled by the "Ask the AD" email (Bounce Desk), which asks the AD one clear
// question and has its own daily limit, bounce stop and one-email-per-AD rule. The coach check-in no longer
// falls back to the AD's address with a "please pass this to your coach" note.
export function pickRecipient(s) {
  const hc = String(s.hc_email || "").trim();
  if (hc && validEmail(hc)) return { to: hc, field: "hc_email" };
  return { to: "", field: "hc_email", reason: hc ? "bad_email" : "no_email" };
}

// The words of the email when a campaign has no opening text of its own. Written like a note from
// Larry to one coach (the plain style that has always drawn answers), not like a marketing email.
export const DEFAULT_BODY =
  "We are preparing our data reports on the 2027 (and 28/29) prospects for the college coaches.  If you have a prospect sheet you can send over, I will make sure it is included for the college coaches.  This can help you particularly with the lower division prospects as we do a lot of work with the smaller schools! Also, if you have an updated cell phone you'd like to include for the recruiters, let me know!";
// The one subject line used on every check-in and reminder email (the wording of the plain note that has always drawn answers).
// It is fixed on purpose: a campaign's own subject text is ignored. The "Ask the AD" handoff email keeps its own subject.
export const CHECKIN_SUBJECT = "Question your you 2027 class - For Lower Division CSD reports!!";

const paras = (text) =>
  String(text || "")
    .split(/\n\s*\n/)
    .map((x) => x.trim())
    .filter(Boolean);

// The check-in email: plain, short and personal. One ask (send your prospect sheet, any file type, any way they like: just reply), a small line of what we have on file, and the legally required footer. The CSD logo sits right under the signature; no banner, no big button, no table.
export function buildEmail({ campaign, snapshot, token, toField, testPrefix = "" }) {
  if (isAdAsk(snapshot)) return buildAdAskEmail({ campaign, snapshot, token, testPrefix });
  const base = trimBase(campaign.base_url);
  const unsub = `${base}/u/${token}`;
  const oneClick = `${base}/api/public/unsubscribe/${token}`;
  const last = snapshot.hc_last_name;
  const isAd = toField === "ad_email";
  const greetName = isAd ? "" : last ? `Coach ${last}` : "Coach";
  const school = snapshot.school_name;
  const state = snapshot.state || "";

  // A campaign may carry its own subject (all current ones are blank, so they keep the standard one).
  const subject = testPrefix + ((campaign.subject && campaign.subject.trim()) || CHECKIN_SUBJECT);

  // The greeting is added above, so a custom opening that starts with its own "Hi Coach," loses that line.
  const custom = String((campaign.intro && campaign.intro.trim()) || "").replace(/^\s*(hi|hello|dear)\s+coach[^\n]*?,[ \t]*\n?/i, "").trim();
  const bodyText = custom || DEFAULT_BODY;
  const body = paras(bodyText);
  if (isAd) body.unshift("If you can, please pass this to your head football coach.");
  const signsItself = /larry/i.test(bodyText);

  const coachName = [snapshot.hc_first_name, snapshot.hc_last_name].filter(Boolean).join(" ");
  const phone = snapshot.hc_cell || snapshot.hc_office || "";
  const onFile = [coachName, snapshot.hc_email, phone].filter(Boolean).join(" | ");
  const logoUrl = `${base}/api/public/logo`;

  const text = [
    greetName ? `${greetName},` : "Hello,",
    "",
    ...body.flatMap((x) => [x.replace(/\*\*/g, ""), ""]),
    ...(signsItself ? [] : ["Thanks in Advance,", "Larry", "Collegiate Sports Data", ""]),
    ...(onFile ? [`What I have on file for ${school}: ${onFile}. Anything wrong? Just tell me.`, ""] : []),
    "--",
    `Collegiate Sports Data${campaign.footer_address ? " | " + campaign.footer_address : ""}`,
    `Don't want these emails? Unsubscribe: ${unsub}`,
  ].join("\n");

  // **double asterisks** in the opening text print bold.
  const p = (t, extra = "", bold = false) => `<p style="margin:0 0 14px;font-size:15px;line-height:1.5${extra}">${(bold ? esc(t).replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>") : esc(t)).replace(/\n/g, "<br>")}</p>`;
  const html = `<!doctype html><html><body style="margin:0;padding:0;background:#ffffff">
<div style="padding:4px;font-family:Arial,Helvetica,sans-serif;color:#1c2330">
${p(greetName ? greetName + "," : "Hello,")}
${body.map((x, i) => p(x, signsItself && i === body.length - 1 ? ";margin-bottom:6px" : "", true)).join("\n")}
${signsItself ? "" : p("Thanks in Advance,\nLarry", ";margin-bottom:6px")}
<div style="margin:0 0 18px"><a href="https://collegiatesportsdata.com"><img src="${esc(logoUrl)}" width="200" height="41" alt="Collegiate Sports Data" style="display:block;border:0;outline:none;width:200px;height:auto"></a></div>
${onFile ? p(`What I have on file for ${school}: ${onFile}. Anything wrong? Just tell me.`, ";font-size:13px;color:#666") : ""}
<p style="margin:18px 0 0;font-size:12px;color:#8a8f98;border-top:1px solid #eceef2;padding-top:10px">
  Collegiate Sports Data${campaign.footer_address ? " | " + esc(campaign.footer_address) : ""}<br>
  <a href="${esc(unsub)}" style="color:#8a8f98">Unsubscribe</a>
</p>
</div></body></html>`;

  const headers = {
    "List-Unsubscribe": `<${oneClick}>, <${unsub}>`,
    "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
  };
  return { subject, html, text, headers };
}

// The email that goes to an athletic director when the head coach's address bounced. One question,
// one button, no login. The answer page also works if the AD forwards the email to the coach.
export function buildAdAskEmail({ campaign, snapshot, token, testPrefix = "" }) {
  const base = trimBase(campaign.base_url);
  const link = `${base}/c/${token}`;
  const unsub = `${base}/u/${token}`;
  const oneClick = `${base}/api/public/unsubscribe/${token}`;
  const logoUrl = `${base}/api/public/logo`;
  const school = snapshot.school_name || "your school";
  const reminder = Boolean(snapshot.reminder);
  // A vacant school ("Head Coach Unassigned") has no coach to name and nothing that bounced: just ask who the coach is.
  const vacant = Boolean(snapshot.vacant);
  // A coach is on file but we have no email address for them: nothing bounced, so ask which email the coach checks.
  const noEmail = Boolean(snapshot.no_email) && !vacant;
  // Text Outreach: the coach never answered our text, so nothing bounced. Ask the AD who the coach is.
  const byPhone = Boolean(snapshot.by_phone) && !vacant && !noEmail;
  const coachName = vacant ? "" : [snapshot.hc_first_name, snapshot.hc_last_name].filter(Boolean).join(" ");
  const bounced = vacant || byPhone ? "" : snapshot.bounced_email || snapshot.hc_email || "";
  const greet = adGreeting(snapshot.ad_name);

  const subject =
    testPrefix +
    (reminder
      ? `Following up: who coaches football at ${school}?`
      : AD_ASK_SUBJECT.replaceAll("{school}", school));

  // Who we are, and what is in it for the school. Kept short: the question comes first.
  const intro = reminder
    ? "I wrote a few days ago about your head football coach and wanted to follow up. I'm Larry DeVooght with Collegiate Sports Data. We give small college programs a directory of high school football coaches so your players get found."
    : "I'm Larry DeVooght with Collegiate Sports Data. We give small college programs a directory of high school football coaches so your players get found.";
  const problem = vacant
    ? `Our directory shows the head football coaching job at ${school} as open right now, and I'd rather ask you than guess.`
    : noEmail && coachName
    ? `Our directory lists ${coachName} as the head football coach at ${school}, but we don't have an email address for them, and I'd rather ask you than guess.`
    : byPhone
    ? `I've tried to reach ${coachName || "your head football coach"} by phone and haven't been able to confirm who is leading the football program at ${school}, so I'd rather ask you than guess.`
    : bounced
    ? `I tried to reach ${coachName || "your head football coach"} at ${bounced} and the message didn't come through, so I'd rather ask you than guess.`
    : `I'm trying to reach the head football coach at ${school} and I'd rather ask you than guess.`;
  // The question comes first in the email. A plain reply is the main way to answer; the form button is the second.
  const ask = vacant
    ? `Who is the head football coach at ${school} this season, and what email do they check? If the job is still open, just tell me that.`
    : noEmail && coachName
    ? `What email does ${coachName} check for football at ${school}? If someone else is the head coach this season, just tell me who and the email they use.`
    : `Who is the head football coach at ${school} this season, and what email do they check?`;
  const replyLine = "A one-line reply is perfect, and a personal email is completely fine. If the coach would rather answer, feel free to forward this email.";
  const formLine = "Prefer a form? It takes about a minute and there is nothing to log in to.";
  const where = [school, [snapshot.city, snapshot.state].filter(Boolean).join(", ")].filter(Boolean).join(" -- ");
  const rows = [
    coachName ? { label: noEmail || byPhone ? "Coach on file" : "Coach we had", value: coachName } : null,
    bounced ? { label: "Address that bounced", value: bounced } : null,
  ].filter(Boolean);

  const text = [
    greet,
    "",
    ask,
    replyLine,
    "",
    `${formLine}  ${link}?a=handoff`,
    "",
    intro,
    problem,
    "",
    ...(rows.length ? [`What we had for ${where}:`, ...rows.map((r) => `  ${r.label}: ${r.value}`), ""] : []),
    "Thank you,",
    "Larry DeVooght",
    `Collegiate Sports Data${campaign.footer_address ? " | " + campaign.footer_address : ""}`,
    `Don't want these emails? Unsubscribe: ${unsub}`,
  ].join("\n");

  const btn = (href, label) =>
    `<a href="${esc(href)}" style="display:inline-block;padding:14px 26px;margin:4px 0;border-radius:8px;background:#1f7a3d;color:#ffffff;text-decoration:none;font-weight:700;font-size:16px;border:1px solid #1f7a3d">${esc(label)}</a>`;
  const html = `<!doctype html><html><body style="margin:0;padding:0;background:#f4f5f7">
<div style="max-width:560px;margin:0 auto;padding:24px 16px;font-family:Arial,Helvetica,sans-serif;color:#1c2330;line-height:1.5">
  <div style="background:#ffffff;border-radius:12px;padding:24px;border:1px solid #e3e6eb">
    <div style="margin:0 0 18px"><a href="https://collegiatesportsdata.com"><img src="${esc(logoUrl)}" width="216" height="44" alt="Collegiate Sports Data" style="display:block;border:0;outline:none;height:auto;max-width:216px"></a></div>
    <p style="margin:0 0 12px;font-size:16px">${esc(greet)}</p>
    <p style="margin:0 0 10px;font-size:15px"><strong>${esc(ask)}</strong></p>
    <p style="margin:0 0 18px;font-size:15px">${esc(replyLine)}</p>
    <p style="margin:0 0 8px;font-size:14px;color:#444">${esc(formLine)}</p>
    <div style="margin:0 0 18px">${btn(link + "?a=handoff", "Tell us the coach's email")}</div>
    <p style="margin:0 0 12px;font-size:14px;color:#444">${esc(intro)}</p>
    <p style="margin:0 0 4px;font-size:14px;color:#444">${esc(problem)}</p>
    ${
      rows.length
        ? `<div style="margin:20px 0 0;border-top:1px solid #eceef2;padding-top:12px"><p style="margin:0 0 6px;font-size:13px;color:#666">What we had for <strong>${esc(where)}</strong>:</p><table style="width:100%;border-collapse:collapse;font-size:13px">${rows
            .map((r) => `<tr><td style="padding:3px 10px 3px 0;color:#777;white-space:nowrap;vertical-align:top">${esc(r.label)}</td><td style="padding:3px 0;color:#333">${esc(r.value)}</td></tr>`)
            .join("")}</table></div>`
        : ""
    }
    <p style="margin:18px 0 0;font-size:14px">Thank you,<br>Larry DeVooght</p>
  </div>
  <p style="margin:16px 4px 0;font-size:12px;color:#8a8f98;text-align:center">
    Collegiate Sports Data${campaign.footer_address ? "<br>" + esc(campaign.footer_address) : ""}<br>
    <a href="${esc(unsub)}" style="color:#8a8f98">Unsubscribe</a>
  </p>
</div></body></html>`;
  const headers = {
    "List-Unsubscribe": `<${oneClick}>, <${unsub}>`,
    "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
  };
  return { subject, html, text, headers };
}

// Send one message through Resend. Returns { ok, id, status, error, hard }:
// hard = true when retrying can't help (bad sender/domain, bad key), so the caller stops the batch.
export async function sendViaResend({ apiKey, from, to, replyTo, subject, html, text, headers }) {
  let res;
  try {
    res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from,
        to: [to],
        subject,
        html,
        text,
        headers,
        ...(replyTo ? { reply_to: replyTo } : {}),
      }),
    });
  } catch (e) {
    return { ok: false, status: 0, error: `Network error: ${e.message}`, hard: false };
  }
  let body = null;
  try {
    body = await res.json();
  } catch {
    /* non-JSON */
  }
  if (res.ok && body && body.id) return { ok: true, id: body.id, status: res.status };
  const msg = (body && (body.message || body.error || body.name)) || `HTTP ${res.status}`;
  // 401/403 (bad key / unverified sender domain) and 422 validation on "from" will not fix themselves.
  const hard = res.status === 401 || res.status === 403 || (res.status === 422 && /from|domain|sender/i.test(String(msg)));
  return { ok: false, status: res.status, error: String(msg).slice(0, 300), hard };
}

// Resend webhooks are signed with Svix: HMAC-SHA256 over `${id}.${timestamp}.${body}` using the
// base64 part of the "whsec_..." secret. Header svix-signature holds "v1,<sig> v1,<sig2> ...".
export function verifyResendWebhook({ id, timestamp, signature, body, secret }) {
  if (!id || !timestamp || !signature || !secret) return false;
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > 5 * 60) return false;
  const key = Buffer.from(String(secret).replace(/^whsec_/, ""), "base64");
  const expected = crypto.createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64");
  const exp = Buffer.from(expected);
  return String(signature)
    .split(" ")
    .map((p) => p.split(",")[1])
    .filter(Boolean)
    .some((sig) => {
      const got = Buffer.from(sig);
      return got.length === exp.length && crypto.timingSafeEqual(got, exp);
    });
}
