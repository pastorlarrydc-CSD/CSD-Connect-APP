// lib/checkin.js
//
// Shared helpers for the Coach Check-in email: the message itself, the skip rules, the Resend
// send call, and the Resend webhook signature check. Server-side only (uses node:crypto).
import crypto from "node:crypto";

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
};

export function normEmail(e) {
  return String(e || "").trim().toLowerCase();
}

export function validEmail(e) {
  return /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(String(e || "").trim());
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

// Decide who a school's email goes to. Head coach address first; the AD's address only when
// the school has no usable coach address.
export function pickRecipient(s) {
  const hc = String(s.hc_email || "").trim();
  if (hc && validEmail(hc)) return { to: hc, field: "hc_email" };
  const ad = String(s.ad_email || "").trim();
  if (!hc && ad && validEmail(ad)) return { to: ad, field: "ad_email" };
  return { to: "", field: "hc_email", reason: hc ? "bad_email" : "no_email" };
}

function line(label, value) {
  return value ? { label, value } : null;
}

export function buildEmail({ campaign, snapshot, token, toField, testPrefix = "" }) {
  const base = trimBase(campaign.base_url);
  const link = `${base}/c/${token}`;
  const unsub = `${base}/u/${token}`;
  const oneClick = `${base}/api/public/unsubscribe/${token}`;
  const logoUrl = `${base}/api/public/logo`;
  const last = snapshot.hc_last_name;
  const isAd = toField === "ad_email";
  const greetName = isAd ? "" : last ? `Coach ${last}` : "Coach";
  const school = snapshot.school_name;

  const subject =
    testPrefix +
    (campaign.subject && campaign.subject.trim()
      ? campaign.subject.replaceAll("{school}", school).replaceAll("{last}", last || "").replaceAll("{coach}", greetName || "Coach")
      : isAd
        ? `Quick question about football at ${school}`
        : `${greetName}: your 2027 seniors and 2028 juniors`);

  const coachName = [snapshot.hc_first_name, snapshot.hc_last_name].filter(Boolean).join(" ");
  const rows = [
    line("Head football coach", coachName),
    line("Coach email", snapshot.hc_email),
    line("Coach cell", snapshot.hc_cell),
    line("Office phone", snapshot.hc_office),
    line("Athletic director", snapshot.ad_name),
    line("AD email", snapshot.ad_email),
  ].filter(Boolean);

  const intro =
    (campaign.intro && campaign.intro.trim()) ||
    "I'm Larry DeVooght with Collegiate Sports Data. Small college programs use our high school football list to find players and reach head coaches directly.";

  // The main ask. Your seniors first, juniors right behind; one list covers both.
  const ask = isAd
    ? "If you can, please pass this to your head football coach. We'd love a list of your 2027 seniors, plus your 2028 juniors. College coaches are building their 2028 boards right now and are still looking for 2027 players. One list is perfect."
    : "Your seniors come first, Coach. Send us your list of 2027 seniors, and add your 2028 juniors while you're at it. College coaches are building their 2028 boards right now and are still looking for 2027 players. One list is perfect.";
  const replyNote = "Prefer email? Just reply to this email with your file attached. Your contact info on the sheet is all we need.";

  const where = [school, [snapshot.city, snapshot.state].filter(Boolean).join(", ")].filter(Boolean).join(" -- ");

  const text = [
    greetName ? `${greetName},` : "Hello,",
    "",
    intro,
    "",
    ask,
    "",
    `Send my list:  ${link}?a=sheet`,
    "",
    replyNote,
    "",
    `What we have on file for ${where}:`,
    ...rows.map((r) => `  ${r.label}: ${r.value}`),
    "",
    `Still right:  ${link}?a=yes`,
    `Something changed:  ${link}?a=update`,
    `I'm no longer the coach:  ${link}?a=left`,
    "",
    "Reply to this email if you have any questions.",
    "",
    `Collegiate Sports Data${campaign.footer_address ? " | " + campaign.footer_address : ""}`,
    `Don't want these emails? Unsubscribe: ${unsub}`,
  ].join("\n");

  const btn = (href, label, bg, fg) =>
    `<a href="${esc(href)}" style="display:inline-block;padding:14px 26px;margin:4px 0;border-radius:8px;background:${bg};color:${fg};text-decoration:none;font-weight:700;font-size:16px;border:1px solid ${bg}">${esc(label)}</a>`;
  const small = (href, label) => `<a href="${esc(href)}" style="color:#1c3d6e;text-decoration:underline">${esc(label)}</a>`;

  const html = `<!doctype html><html><body style="margin:0;padding:0;background:#f4f5f7">
<div style="max-width:560px;margin:0 auto;padding:24px 16px;font-family:Arial,Helvetica,sans-serif;color:#1c2330;line-height:1.5">
  <div style="background:#ffffff;border-radius:12px;padding:24px;border:1px solid #e3e6eb">
    <div style="margin:0 0 18px"><a href="https://collegiatesportsdata.com"><img src="${esc(logoUrl)}" width="216" height="44" alt="Collegiate Sports Data" style="display:block;border:0;outline:none;height:auto;max-width:216px"></a></div>
    <p style="margin:0 0 12px;font-size:16px">${esc(greetName ? greetName + "," : "Hello,")}</p>
    <p style="margin:0 0 14px;font-size:15px">${esc(intro)}</p>
    <p style="margin:0 0 18px;font-size:15px">${esc(ask)}</p>
    <div style="margin:0 0 10px">${btn(link + "?a=sheet", "Send my list", "#1f7a3d", "#ffffff")}</div>
    <p style="margin:0 0 4px;font-size:14px;color:#444">${esc(replyNote)}</p>
    <div style="margin:22px 0 0;border-top:1px solid #eceef2;padding-top:14px">
      <p style="margin:0 0 6px;font-size:13px;color:#666">What we have on file for <strong>${esc(where)}</strong>:</p>
      <table style="width:100%;border-collapse:collapse;margin:0 0 10px;font-size:13px">
        ${rows
          .map(
            (r) =>
              `<tr><td style="padding:3px 10px 3px 0;color:#777;white-space:nowrap;vertical-align:top">${esc(r.label)}</td><td style="padding:3px 0;color:#333">${esc(r.value)}</td></tr>`
          )
          .join("")}
      </table>
      <p style="margin:0;font-size:13px;color:#666">Still right? ${small(link + "?a=yes", "Yes")} &nbsp;|&nbsp; ${small(link + "?a=update", "Something changed")} &nbsp;|&nbsp; ${small(link + "?a=left", "I'm no longer the coach")}</p>
    </div>
    <p style="margin:16px 0 0;font-size:13px;color:#666">Questions? Just reply to this email.</p>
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
