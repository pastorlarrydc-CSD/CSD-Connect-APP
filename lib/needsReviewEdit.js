// lib/needsReviewEdit.js
//
// Shared by the Needs Review page and its save endpoint
// (app/api/admin/needs-review/save/route.js): which fields Quick Fix on that
// page can edit, how to spot an email that still belongs to the PREVIOUS coach,
// and how to turn a stored athletics/website value into a safe link.
//
// Pure functions, no imports beyond lib/coachEmailFit.js.
import { emailFit } from "./coachEmailFit";
import { looksCutOff } from "./emailCutOff";

export const EDIT_FIELDS = ["hc_first_name", "hc_last_name", "hc_email", "hc_office", "hc_cell"];
export const EDIT_LABELS = {
  hc_first_name: "First name",
  hc_last_name: "Last name",
  hc_email: "Email",
  hc_office: "Office phone",
  hc_cell: "Cell",
};

export function isValidEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || "").trim()) && !looksCutOff(value);
}

// The coach-change flags written on Oct 7, 2026 say "...from last name Brose
// to Ryan Patterson, but the email on file (...) still contains the previous
// coach's surname...". Pull that previous surname back out of the note.
export function priorLastFromNote(note) {
  const m = /from last name (.+?) to /i.exec(String(note || ""));
  return m ? m[1].trim() : "";
}

// Non-null when the school's email on file still looks like the previous
// coach's (it contains their surname and not the current coach's).
export function staleEmailInfo(school) {
  const priorLast = priorLastFromNote(school && school.needs_review_note);
  if (!priorLast) return null;
  const fit = emailFit(school.hc_email, { last: school.hc_last_name }, { last: priorLast });
  return fit === "stale" ? { priorLast } : null;
}

// A school's athletics/website value as a safe, clickable http(s) URL. Stored
// values are sometimes bare ("hemetusd.org/athletics"); anything that can't be
// parsed as a web address is refused rather than linked.
export function linkableUrl(value) {
  const v = String(value || "").trim();
  if (!v) return null;
  const withProto = /^https?:\/\//i.test(v) ? v : `https://${v}`;
  try {
    const u = new URL(withProto);
    return u.protocol === "http:" || u.protocol === "https:" ? u.href : null;
  } catch (_) {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Backup contacts: the athletic director and the coach's social links.
//
// Some head coaches' email can't be confirmed, so the Needs Review queue shows
// a "backup route" strip on each school -- the AD's email, the coach's X
// (Twitter) and Facebook -- and lets a reviewer add or fix them in place.
// These are plain edits: they never clear a school's needs_review flag or
// mark it verified (only Confirmed accurate / Quick Fix save does that).
// ---------------------------------------------------------------------------

export const BACKUP_FIELDS = ["ad_name", "ad_email", "hc_twitter", "hc_facebook", "hc_instagram"];
export const BACKUP_LABELS = {
  ad_name: "AD name",
  ad_email: "AD email",
  hc_twitter: "Coach on X",
  hc_facebook: "Facebook",
  hc_instagram: "Instagram",
};

// "@CoachSmith", "x.com/CoachSmith" or "https://twitter.com/CoachSmith?s=20"
// all become https://x.com/CoachSmith. Returns "" for blank and null when the
// value can't be read as an X/Twitter handle or link.
export function normalizeXUrl(value) {
  let v = String(value || "").trim();
  if (!v) return "";
  v = v.replace(/^@/, "");
  if (/^[A-Za-z0-9_]{1,15}$/.test(v)) return `https://x.com/${v}`;
  const withProto = /^https?:\/\//i.test(v) ? v : `https://${v}`;
  try {
    const u = new URL(withProto);
    const host = u.hostname.replace(/^www\./i, "").replace(/^mobile\./i, "").toLowerCase();
    if (host !== "x.com" && host !== "twitter.com") return null;
    const handle = u.pathname.split("/").filter(Boolean)[0];
    if (!handle || !/^[A-Za-z0-9_]{1,15}$/.test(handle)) return null;
    return `https://x.com/${handle}`;
  } catch (_) {
    return null;
  }
}

// Any facebook.com / fb.com link, saved as https://www.facebook.com/... .
// Instagram links have their own field (hc_instagram, see normalizeInstagramUrl below), so an instagram.com link is
// refused here. Returns "" for blank and null for anything that isn't a Facebook link.
export function normalizeFacebookUrl(value) {
  const v = String(value || "").trim();
  if (!v) return "";
  const withProto = /^https?:\/\//i.test(v) ? v : `https://${v}`;
  try {
    const u = new URL(withProto);
    const host = u.hostname.replace(/^www\./i, "").replace(/^m\./i, "").toLowerCase();
    const path = u.pathname.replace(/\/+$/, "");
    if (host !== "facebook.com" && host !== "fb.com") return null;
    if (!path || path === "") return null;
    const keep = path.toLowerCase() === "/profile.php" ? u.search : "";
    return `https://www.facebook.com${path}${keep}`;
  } catch (_) {
    return null;
  }
}

// "@CoachSmith", "instagram.com/CoachSmith" or "https://www.instagram.com/CoachSmith/?igsh=abc" all become
// https://www.instagram.com/CoachSmith . Returns "" for blank and null when the value can't be read as an Instagram
// handle or link. The tracking part of the link (?igsh=...) is dropped.
export function normalizeInstagramUrl(value) {
  let v = String(value || "").trim();
  if (!v) return "";
  const hadAt = v.startsWith("@");
  v = v.replace(/^@/, "");
  // A bare handle: "@john.smith" may hold dots; without the @ it must be plain letters, digits and underscores
  // (so "school.org" is never mistaken for a handle).
  if (hadAt ? /^[A-Za-z0-9._]{1,30}$/.test(v) : /^[A-Za-z0-9_]{1,30}$/.test(v)) return `https://www.instagram.com/${v}`;
  const withProto = /^https?:\/\//i.test(v) ? v : `https://${v}`;
  try {
    const u = new URL(withProto);
    const host = u.hostname.replace(/^www\./i, "").replace(/^m\./i, "").toLowerCase();
    if (host !== "instagram.com" && host !== "instagr.am") return null;
    const path = u.pathname.replace(/\/+$/, "");
    if (!path) return null;
    return `https://www.instagram.com${path}`;
  } catch (_) {
    return null;
  }
}

// What to tell the reviewer when a social box refuses a value. A link that belongs in the OTHER box says so.
export function facebookLinkProblem(raw) {
  return /instagram\.com|instagr\.am/i.test(String(raw || ""))
    ? `"${raw}" is an Instagram link. Put it in the Instagram box.`
    : `"${raw}" doesn't look like a Facebook link.`;
}
export function instagramLinkProblem(raw) {
  return /facebook\.com|fb\.com/i.test(String(raw || ""))
    ? `"${raw}" is a Facebook link. Put it in the Facebook box.`
    : `"${raw}" doesn't look like an Instagram link or @handle.`;
}

// A school team's Hudl page ("hudl.com/team/12345/Central-High-Football", "fan.hudl.com/...", with or without https://).
// Saved as a clean https link with the tracking part dropped. Returns "" for blank and null for anything that is not a
// Hudl link or is only the bare Hudl home page.
export function normalizeHudlUrl(value) {
  const v = String(value || "").trim();
  if (!v) return "";
  const withProto = /^https?:\/\//i.test(v) ? v : `https://${v}`;
  try {
    const u = new URL(withProto);
    const host = u.hostname.toLowerCase();
    if (host !== "hudl.com" && !host.endsWith(".hudl.com")) return null;
    const path = u.pathname.replace(/\/+$/, "");
    if (!path) return null;
    const cleanHost = host === "hudl.com" || host === "www.hudl.com" || host === "m.hudl.com" ? "www.hudl.com" : host;
    return `https://${cleanHost}${path}`;
  } catch (_) {
    return null;
  }
}
export function hudlLinkProblem(raw) {
  return `"${raw}" doesn't look like a Hudl team link (it should start with hudl.com or fan.hudl.com).`;
}

// The school's AD email, but only when it is a usable backup: a real address
// that is not just the head coach's own address again.
export function usableAdEmail(school) {
  const ad = String((school && school.ad_email) || "").trim();
  if (!ad || !isValidEmail(ad)) return "";
  if (ad.toLowerCase() === String((school && school.hc_email) || "").trim().toLowerCase()) return "";
  return ad;
}

// Every other way to reach this school if the coach's email fails: the AD's
// email, the coach's cell, an X link, a Facebook link. count 0 = the coach's
// email is the only thing we have.
export function backupRoute(school) {
  const s = school || {};
  const adEmail = usableAdEmail(s);
  const cell = String(s.hc_cell || "").trim();
  const x = normalizeXUrl(s.hc_twitter) || normalizeXUrl(s.x_twitter) || null;
  const fb = linkableUrl(s.hc_facebook);
  const ig = normalizeInstagramUrl(s.hc_instagram) || null;
  const has = { ad: !!adEmail, cell: !!cell, x: !!x, fb: !!fb, ig: !!ig };
  return { adEmail, x, fb, ig, has, count: Object.values(has).filter(Boolean).length };
}
