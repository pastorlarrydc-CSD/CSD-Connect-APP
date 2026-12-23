// lib/emailChecks.js
//
// The thinking behind the Email Checks page (no database calls here, so it can be tested on its own).
// A ZeroBounce results file (or a pasted list of addresses you checked and found good) comes in; this works out:
//   - which status each address gets (valid / invalid / catch_all / unknown),
//   - which schools carry that address right now (as the coach email or the AD email),
//   - which INVALID addresses should go to the Bounce Desk (unless that school already has an open row for it).
// A check belongs to the ADDRESS, not the school: if a school's address is changed later it no longer matches any
// check, so it shows as "not checked" again with no cleanup. A check also expires after FRESH_DAYS.
// (Kept free of imports on purpose: the Email Checks page reads this file in the browser, and lib/checkin pulls in server-only code.)
const normEmail = (e) => String(e || "").trim().toLowerCase();

export const FRESH_DAYS = 90;
export const MAX_ROWS = 20000;

const EMAIL_RE = /^[a-z0-9._%+'\-]+@[a-z0-9.\-]+\.[a-z]{2,}$/;
export const looksLikeEmail = (e) => EMAIL_RE.test(normEmail(e));

// ZeroBounce's own words in, our four words out. null = a word we do not recognise (the row is skipped).
export function normalizeStatus(raw) {
  const s = String(raw || "").trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (s === "valid") return { status: "valid", zb: "valid" };
  if (s === "catch_all" || s === "catchall") return { status: "catch_all", zb: "catch-all" };
  if (s === "unknown") return { status: "unknown", zb: "unknown" };
  if (s === "invalid") return { status: "invalid", zb: "invalid" };
  if (s === "spamtrap" || s === "spam_trap") return { status: "invalid", zb: "spamtrap" };
  if (s === "abuse") return { status: "invalid", zb: "abuse" };
  if (s === "do_not_mail" || s === "donotmail") return { status: "invalid", zb: "do_not_mail" };
  return null;
}

// Column names ZeroBounce uses in its exports, plus a few plain ones.
const EMAIL_COLS = ["email address", "email_address", "emailaddress", "email", "e-mail"];
const STATUS_COLS = ["zb status", "zb_status", "zbstatus", "status"];
const SUB_COLS = ["zb sub status", "zb_sub_status", "zbsubstatus", "sub status", "sub_status", "substatus"];

// Rows read from a CSV (an array of objects keyed by header) -> [{email, status, zb, sub}].
// If the file has no status column at all, the caller decides what to do (see hasStatus).
export function rowsFromCsv(records) {
  const out = { rows: [], skipped: 0, hasStatus: false, hasEmail: false };
  if (!Array.isArray(records) || records.length === 0) return out;
  const keys = Object.keys(records[0]);
  const find = (names) => keys.find((k) => names.includes(String(k).trim().toLowerCase()));
  const emailKey = find(EMAIL_COLS);
  const statusKey = find(STATUS_COLS);
  const subKey = find(SUB_COLS);
  out.hasEmail = Boolean(emailKey);
  out.hasStatus = Boolean(statusKey);
  if (!emailKey) return out;
  for (const r of records) {
    const email = normEmail(r[emailKey]);
    if (!looksLikeEmail(email)) {
      out.skipped += 1;
      continue;
    }
    if (!statusKey) continue;
    const st = normalizeStatus(r[statusKey]);
    if (!st) {
      out.skipped += 1;
      continue;
    }
    out.rows.push({ email, status: st.status, zb: st.zb, sub: String((subKey && r[subKey]) || "").trim().toLowerCase() });
  }
  return out;
}

// Any text (one per line, comma separated, pasted from a sheet) -> unique addresses.
export function emailsFromText(text) {
  const found = String(text || "").match(/[A-Za-z0-9._%+'\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}/g) || [];
  return Array.from(new Set(found.map(normEmail)));
}

// Addresses you checked yourself and found good -> rows marked valid.
export function rowsFromValidList(emails, label = "checked by hand") {
  return emails.map((email) => ({ email, status: "valid", zb: "valid", sub: label }));
}

// Is a saved check still recent enough to trust?
export function isFresh(checkedAt, now = Date.now()) {
  const t = new Date(checkedAt).getTime();
  return Number.isFinite(t) && now - t <= FRESH_DAYS * 86400000;
}

// What state is one address in, given the saved check for it (or none)?
export function stateOf(check, now = Date.now()) {
  if (!check) return "unchecked";
  if (check.status === "valid") return isFresh(check.checked_at, now) ? "valid" : "expired";
  return check.status; // invalid / catch_all / unknown
}

const FIELDS = ["hc_email", "ad_email"];

// rows: [{email,status,zb,sub}]  schools: [{id,name,city,state,hc_email,ad_email,hc_first_name,hc_last_name}]
// openEvents: [{school_id,email_field,bounced_email}] (Bounce Desk rows nobody has reviewed yet)
export function buildPlan({ rows, schools, openEvents }) {
  // One answer per address (the last row for an address wins).
  const byEmail = new Map();
  for (const r of rows) byEmail.set(normEmail(r.email), r);
  const unique = Array.from(byEmail.values());

  const onRecord = new Map(); // address -> [{school, field}]
  for (const s of schools) {
    for (const f of FIELDS) {
      const a = normEmail(s[f]);
      if (!a) continue;
      if (!onRecord.has(a)) onRecord.set(a, []);
      onRecord.get(a).push({ school: s, field: f });
    }
  }
  const openKey = new Set((openEvents || []).map((e) => `${e.school_id}|${e.email_field || "hc_email"}|${normEmail(e.bounced_email)}`));

  const counts = { listed: rows.length, unique: unique.length, valid: 0, invalid: 0, catch_all: 0, unknown: 0, not_on_any_school: 0 };
  const toBounce = [];
  let alreadyOnBounceDesk = 0;
  let validWithOpenBounce = 0;
  const matchedSchools = new Set();
  const dupes = []; // an address that sits on more than one school record

  for (const r of unique) {
    counts[r.status] += 1;
    const hits = onRecord.get(r.email) || [];
    if (hits.length === 0) {
      counts.not_on_any_school += 1;
      continue;
    }
    if (hits.length > 1) dupes.push(r.email);
    for (const h of hits) {
      matchedSchools.add(h.school.id);
      const key = `${h.school.id}|${h.field}|${r.email}`;
      if (r.status === "invalid") {
        if (openKey.has(key)) {
          alreadyOnBounceDesk += 1;
          continue;
        }
        toBounce.push({
          school_id: h.school.id,
          school: h.school.name,
          city: h.school.city,
          state: h.school.state,
          coach: `${h.school.hc_first_name || ""} ${h.school.hc_last_name || ""}`.trim(),
          field: h.field,
          address: r.email,
          zb: r.zb,
          sub: r.sub,
        });
      } else if (r.status === "valid" && openKey.has(key)) {
        validWithOpenBounce += 1;
      }
    }
  }

  return {
    unique,
    toBounce,
    summary: {
      ...counts,
      schools_matched: matchedSchools.size,
      to_bounce_desk: toBounce.length,
      already_on_bounce_desk: alreadyOnBounceDesk,
      valid_with_open_bounce_row: validWithOpenBounce,
      shared_addresses: dupes.length,
    },
  };
}

// Counts of the schools' CURRENT addresses by check state, for the page's overview.
// checks: Map(address -> {status, checked_at}). Returns { hc_email:{...}, ad_email:{...}, by_state:[...] }
export function overview({ schools, checks, now = Date.now() }) {
  const blank = () => ({ total: 0, valid: 0, expired: 0, invalid: 0, catch_all: 0, unknown: 0, unchecked: 0 });
  const out = { hc_email: blank(), ad_email: blank() };
  const states = new Map();
  for (const s of schools) {
    for (const f of FIELDS) {
      const a = normEmail(s[f]);
      if (!a) continue;
      const st = stateOf(checks.get(a), now);
      out[f].total += 1;
      out[f][st] += 1;
      if (f === "hc_email") {
        const code = s.state || "—";
        if (!states.has(code)) states.set(code, blank());
        const row = states.get(code);
        row.total += 1;
        row[st] += 1;
      }
    }
  }
  const by_state = Array.from(states.entries())
    .map(([state, v]) => ({ state, ...v }))
    .sort((a, b) => a.state.localeCompare(b.state));
  return { ...out, by_state };
}
