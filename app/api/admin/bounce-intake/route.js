// app/api/admin/bounce-intake/route.js
//
// Bounce Intake: take the list of undeliverable addresses pulled out of a send's bounce
// notices (a PST export, a pasted list) and turn it into work in the database.
//
// POST /api/admin/bounce-intake
//   { action: "preview", text, sent_date }
//       -> reads every address out of the text, finds the school(s) that carry each one
//          (head-coach email, then AD email, then the change log for addresses already replaced),
//          sorts each into a category (cut-off address, bounced before, new, closed ...) and, for
//          each open school, learns the district's address pattern from the other schools on the
//          same domain and offers a "try this one" guess. Read-only.
//   { action: "commit", text, sent_date, label, bounce_type, flag, skip: [addresses] }
//       -> logs one email_bounce_events row per school + address (skipping any already logged for
//          that send date) and, unless flag is false or the bounce is soft, marks each open school
//          whose CURRENT head-coach email is still the bounced one as needs_review with a note, so
//          it shows up in Needs Review, Dead Email Recovery and Batch Coach-Info's "Bounced
//          emails" mode. Never changes an email address.
//
// Reviewer-only (verifier / sysadmin). Admin client for the reads and writes, same bearer-token
// pattern as /api/admin/text-outreach.
import { NextResponse } from "next/server";
import { getSupabaseRouteClient } from "@/lib/supabase/routeClient";
import { getSupabaseAdminClient } from "@/lib/supabase/admin";
import {
  extractBounceEmails,
  emailKey,
  domainOf,
  isMasked,
  isOwnAddress,
  isPersonalDomain,
  checkDomainShape,
  hasFormattingProblem,
  learnDomainPattern,
  suggestAddress,
  addressFit,
  actionText,
  CATEGORY_ORDER,
} from "@/lib/bounceIntake";

export const maxDuration = 60;

const REVIEWER_ROLES = ["verifier", "sysadmin"];
const MAX_EMAILS = 2000;
const OR_CHUNK = 30;
const IN_CHUNK = 150;
const DOMAIN_CAP = 150;
const SCHOOL_COLS =
  "id,name,city,state,is_closed,hc_first_name,hc_last_name,hc_email,hc_cell,hc_office,phone,ad_name,ad_email,verification_status,last_verified_at,needs_review,needs_review_note,website,athletics_url,maxpreps_url";

function chunk(arr, n) {
  const out = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

async function authorize(req) {
  const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) return { error: NextResponse.json({ error: "Not signed in." }, { status: 401 }) };
  const supabase = getSupabaseRouteClient(token);
  const { data: userData, error: userErr } = await supabase.auth.getUser();
  if (userErr || !userData?.user) return { error: NextResponse.json({ error: "Not signed in." }, { status: 401 }) };
  const { data: profile } = await supabase.from("profiles").select("role").eq("id", userData.user.id).maybeSingle();
  if (!profile || !REVIEWER_ROLES.includes(profile.role)) {
    return { error: NextResponse.json({ error: "Only verification staff or a system admin can use Bounce Intake." }, { status: 403 }) };
  }
  return { user: userData.user };
}

function validDate(s) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(s || "")) && !Number.isNaN(new Date(`${s}T12:00:00Z`).getTime());
}
const todayStr = () => new Date().toISOString().slice(0, 10);

// ilike treats "_" and "%" as wildcards. Escaping is not needed because every candidate row is
// re-checked in JS against the exact key; the database read only has to NOT miss anything.
function orFilter(cols, keys) {
  const parts = [];
  for (const k of keys) {
    // "*" is PostgREST's wildcard inside .or(); commas and parentheses would break the filter.
    const safe = k.replace(/[,()]/g, "");
    for (const c of cols) parts.push(`${c}.ilike.*${safe}*`);
  }
  return parts.join(",");
}

const coachName = (s) => [s.hc_first_name, s.hc_last_name].filter(Boolean).join(" ");

// ---------------------------------------------------------------------------------------------
// The analysis shared by preview and commit.
// ---------------------------------------------------------------------------------------------
async function analyze(admin, emails, sentDate) {
  const keys = emails.slice(0, MAX_EMAILS);
  const lookupKeys = keys.filter((k) => !isOwnAddress(k));

  // 1. Schools carrying each address, as head-coach email or AD email.
  const hcMatches = new Map(); // key -> [{ school, exact }]
  const adMatches = new Map();
  for (const part of chunk(lookupKeys, OR_CHUNK)) {
    const { data, error } = await admin.from("schools").select(SCHOOL_COLS).or(orFilter(["hc_email", "ad_email"], part)).limit(1000);
    if (error) throw error;
    for (const s of data || []) {
      const hk = emailKey(s.hc_email);
      const ak = emailKey(s.ad_email);
      for (const k of part) {
        if (hk && hk === k) pushTo(hcMatches, k, { school: s, exact: true });
        else if (hk && hk.length > k.length && hk.includes(k)) pushTo(hcMatches, k, { school: s, exact: false });
        if (ak && ak === k && hk !== k) pushTo(adMatches, k, { school: s, exact: true });
      }
    }
  }

  // 2. Addresses nothing carries now: was it replaced since? (school_change_log keeps the old value.)
  const noMatch = lookupKeys.filter((k) => !hcMatches.has(k) && !adMatches.has(k));
  const replacedVia = new Map(); // key -> school_id
  for (const part of chunk(noMatch, OR_CHUNK)) {
    const { data, error } = await admin
      .from("school_change_log")
      .select("school_id,old_value,changed_at")
      .eq("field_name", "hc_email")
      .or(part.map((k) => `old_value.ilike.${k.replace(/[,()*]/g, "")}`).join(","))
      .order("changed_at", { ascending: false })
      .limit(1000);
    if (error) throw error;
    for (const r of data || []) {
      const k = emailKey(r.old_value);
      if (part.includes(k) && !replacedVia.has(k)) replacedVia.set(k, r.school_id);
    }
  }
  const replacedIds = Array.from(new Set(replacedVia.values()));
  const replacedSchools = new Map();
  for (const part of chunk(replacedIds, IN_CHUNK)) {
    const { data, error } = await admin.from("schools").select(SCHOOL_COLS).in("id", part);
    if (error) throw error;
    for (const s of data || []) replacedSchools.set(s.id, s);
  }

  // 3. Earlier bounces on the schools involved.
  const schoolIds = new Set();
  for (const list of [...hcMatches.values(), ...adMatches.values()]) list.forEach((m) => schoolIds.add(m.school.id));
  replacedIds.forEach((id) => schoolIds.add(id));
  const events = new Map(); // school_id -> [events]
  for (const part of chunk(Array.from(schoolIds), IN_CHUNK)) {
    const { data, error } = await admin
      .from("email_bounce_events")
      .select("id,school_id,email_field,bounced_email,bounce_type,detected_at,manually_confirmed_at")
      .in("school_id", part)
      .order("detected_at", { ascending: false })
      .limit(5000);
    if (error) throw error;
    for (const e of data || []) pushTo(events, e.school_id, e);
  }
  // An event logged for this same send date is this send, not "an earlier bounce".
  const priorFor = (schoolId, key, field) =>
    (events.get(schoolId) || []).filter((e) => e.email_field === field && emailKey(e.bounced_email) === key && String(e.detected_at).slice(0, 10) !== sentDate);

  // 4. District address patterns, learned from the other coaches on each domain.
  const bouncedSet = new Set(keys);
  const domains = new Set();
  const shapeByKey = new Map();
  for (const k of lookupKeys) {
    if (isMasked(k)) continue;
    const list = hcMatches.get(k) || [];
    if (!list.some((m) => !m.school.is_closed)) continue;
    const shape = checkDomainShape(domainOf(k));
    shapeByKey.set(k, shape);
    domains.add(domainOf(k));
    if (shape?.fixed) domains.add(shape.fixed);
  }
  const patternByDomain = new Map();
  await mapLimit(Array.from(domains).slice(0, DOMAIN_CAP), 6, async (domain) => {
    const { data } = await admin
      .from("schools")
      .select("id,hc_first_name,hc_last_name,hc_email")
      .eq("is_closed", false)
      .ilike("hc_email", `%@${domain}`)
      .limit(300);
    const sample = (data || [])
      .filter((s) => !bouncedSet.has(emailKey(s.hc_email)))
      .map((s) => ({ first: s.hc_first_name, last: s.hc_last_name, email: s.hc_email }));
    patternByDomain.set(domain, learnDomainPattern(sample));
  });

  // 5. Domain clusters inside this list.
  const domainCount = new Map();
  for (const k of lookupKeys) domainCount.set(domainOf(k), (domainCount.get(domainOf(k)) || 0) + 1);

  // 6. Build one row per address.
  const rows = keys.map((key) => {
    const domain = domainOf(key);
    const row = { email: key, domain, category: "unmatched", field: "hc_email", tags: [], schools: [], suggestion: null, note: "", fixed_email: "" };

    if (isOwnAddress(key)) {
      row.category = "own";
      row.note = actionText("own");
      return row;
    }

    const hcList = hcMatches.get(key) || [];
    const adList = adMatches.get(key) || [];
    const replacedId = replacedVia.get(key);

    const describe = (m, field, via) => {
      const s = m.school;
      const prior = priorFor(s.id, key, field);
      return {
        id: s.id,
        name: s.name,
        city: s.city,
        state: s.state,
        is_closed: Boolean(s.is_closed),
        coach: coachName(s),
        first: s.hc_first_name || "",
        last: s.hc_last_name || "",
        email_now: s.hc_email || "",
        cell: s.hc_cell || "",
        office: s.hc_office || "",
        phone: s.phone || "",
        ad_name: s.ad_name || "",
        ad_email: s.ad_email || "",
        verification_status: s.verification_status || "",
        last_verified_at: s.last_verified_at || null,
        needs_review: Boolean(s.needs_review),
        needs_review_note: s.needs_review_note || "",
        website: s.website || "",
        athletics_url: s.athletics_url || "",
        maxpreps_url: s.maxpreps_url || "",
        field,
        exact: m.exact,
        replaced: via === "log",
        prior: prior.map((e) => ({ date: String(e.detected_at).slice(0, 10), confirmed: Boolean(e.manually_confirmed_at) })),
        // Only a school whose CURRENT head-coach email is still this address (or a cut-off version
        // of it) and that is open and not already flagged gets a new needs_review flag.
        flaggable: field === "hc_email" && via !== "log" && !s.is_closed && !s.needs_review,
        in_view: field === "hc_email" && via !== "log" && !s.is_closed && m.exact,
      };
    };

    if (hcList.length > 0) {
      row.field = "hc_email";
      row.schools = hcList.map((m) => describe(m, "hc_email", "match"));
      row.exact = hcList.every((m) => m.exact);
    } else if (adList.length > 0) {
      row.field = "ad_email";
      row.schools = adList.map((m) => describe(m, "ad_email", "match"));
    } else if (replacedId && replacedSchools.has(replacedId)) {
      row.field = "hc_email";
      row.schools = [describe({ school: replacedSchools.get(replacedId), exact: true }, "hc_email", "log")];
    }

    const open = row.schools.filter((s) => !s.is_closed);
    const lead = open[0] || row.schools[0];

    if (row.schools.length > 1) row.tags.push(`Shared by ${row.schools.length} schools`);
    if ((domainCount.get(domain) || 0) >= 3) row.tags.push(`${domainCount.get(domain)} bounces on ${domain} in this list`);
    if (isPersonalDomain(domain)) row.tags.push("Personal address");
    if (row.schools.some((s) => s.prior.length > 0)) row.tags.push("Bounced before");

    // A guess for the address, from the district's pattern and the coach on file.
    const shape = shapeByKey.get(key) || checkDomainShape(domain);
    const pattern = patternByDomain.get(domain) || (shape?.fixed ? patternByDomain.get(shape.fixed) : null);
    if (lead && lead.first && lead.last && !isMasked(key)) {
      const useDomain = shape?.fixed && patternByDomain.get(shape.fixed) && !patternByDomain.get(domain) ? shape.fixed : domain;
      const sug = suggestAddress({ first: lead.first, last: lead.last, domain: useDomain, pattern: patternByDomain.get(useDomain) || pattern });
      if (sug && sug.email !== key) row.suggestion = sug;
      else if (sug && sug.email === key) row.tags.push("Address follows the district pattern");
    }

    // Category.
    if (row.schools.length === 0) {
      row.category = "unmatched";
    } else if (row.field === "ad_email") {
      row.category = "ad_email";
    } else if (row.schools.every((s) => s.is_closed)) {
      row.category = "closed";
    } else if (replacedId && hcList.length === 0) {
      row.category = "replaced";
    } else if (isMasked(key)) {
      row.category = "masked";
    } else if (shape || !row.exact || hasFormattingProblem(lead?.email_now)) {
      row.category = "typo";
      if (shape?.fixed) row.fixed_email = `${key.split("@")[0]}@${shape.fixed}`;
      row.why = shape?.why || (!row.exact ? `The database stores this as "${lead?.email_now}", which is a longer or different spelling.` : "The stored address has stray characters in it.");
    } else if (open.some((s) => s.prior.some((p) => p.confirmed))) {
      row.category = "kept_confirmed";
    } else if (open.some((s) => s.prior.length > 0)) {
      row.category = "repeat";
    } else if (lead && ["unknown"].includes(addressFit(key, lead.first, lead.last))) {
      row.category = "mismatch";
    } else {
      row.category = "new";
    }

    const currentEmail = lead?.email_now && emailKey(lead.email_now) !== key ? lead.email_now : "";
    row.note = actionText(row.category, { suggestion: row.suggestion, why: row.why, fixedEmail: row.fixed_email, currentEmail });
    if (row.category === "typo" && !row.exact && lead) row.note += ` Stored as ${lead.email_now}.`;
    return row;
  });

  rows.sort((a, b) => CATEGORY_ORDER.indexOf(a.category) - CATEGORY_ORDER.indexOf(b.category) || (a.schools[0]?.state || "").localeCompare(b.schools[0]?.state || "") || (a.schools[0]?.name || "").localeCompare(b.schools[0]?.name || ""));
  return rows;
}

function pushTo(map, key, val) {
  if (!map.has(key)) map.set(key, []);
  map.get(key).push(val);
}

function summarize(rows) {
  const byCategory = {};
  for (const c of CATEGORY_ORDER) byCategory[c] = 0;
  let schools = 0;
  let loggable = 0;
  let flaggable = 0;
  for (const r of rows) {
    byCategory[r.category] = (byCategory[r.category] || 0) + 1;
    schools += r.schools.length;
    loggable += r.schools.length;
    flaggable += r.schools.filter((s) => s.flaggable).length;
  }
  return { addresses: rows.length, schools, loggable, flaggable, byCategory };
}

// ---------------------------------------------------------------------------------------------

export async function POST(req) {
  try {
    const auth = await authorize(req);
    if (auth.error) return auth.error;
    const admin = getSupabaseAdminClient();
    const body = await req.json().catch(() => ({}));
    const action = body.action;
    const sentDate = validDate(body.sent_date) ? body.sent_date : todayStr();

    const { emails, rawCount } = extractBounceEmails(body.text || "");
    if (emails.length === 0) return NextResponse.json({ error: "No email addresses found in that text." }, { status: 400 });
    if (emails.length > MAX_EMAILS) return NextResponse.json({ error: `That is ${emails.length} addresses. Paste at most ${MAX_EMAILS} at a time.` }, { status: 400 });

    const rows = await analyze(admin, emails, sentDate);

    if (action === "preview") {
      return NextResponse.json({ rows, summary: summarize(rows), raw_count: rawCount, sent_date: sentDate });
    }

    if (action !== "commit") return NextResponse.json({ error: "Unknown action." }, { status: 400 });

    const label = String(body.label || "").trim().slice(0, 120);
    if (!label) return NextResponse.json({ error: "Give this send a short name first (for example: California send 12/1/26)." }, { status: 400 });
    const bounceType = body.bounce_type === "soft" ? "soft" : "hard";
    const wantFlag = body.flag !== false && bounceType === "hard";
    const skip = new Set((Array.isArray(body.skip) ? body.skip : []).map(emailKey));
    const source = `${label} - bounce list pasted by ${auth.user.email || "reviewer"} (Bounce Intake)`;
    const detectedAt = `${sentDate}T12:00:00Z`;

    // What to log: one event per school + address, for every matched row the reviewer left in.
    const wanted = [];
    for (const r of rows) {
      if (skip.has(r.email)) continue;
      for (const s of r.schools) wanted.push({ school_id: s.id, email_field: r.field, bounced_email: r.email, flaggable: s.flaggable });
    }

    // Skip anything already logged for this send date.
    const already = new Set();
    for (const part of chunk(Array.from(new Set(wanted.map((w) => w.school_id))), IN_CHUNK)) {
      const { data, error } = await admin
        .from("email_bounce_events")
        .select("school_id,email_field,bounced_email,detected_at")
        .in("school_id", part)
        .gte("detected_at", `${sentDate}T00:00:00Z`)
        .lt("detected_at", `${sentDate}T23:59:59Z`);
      if (error) throw error;
      for (const e of data || []) already.add(`${e.school_id}|${e.email_field}|${emailKey(e.bounced_email)}`);
    }
    const toInsert = wanted.filter((w) => !already.has(`${w.school_id}|${w.email_field}|${w.bounced_email}`));

    const eventIds = new Map(); // school_id -> [event ids]
    let logged = 0;
    for (const part of chunk(toInsert, 200)) {
      const { data, error } = await admin
        .from("email_bounce_events")
        .insert(
          part.map((w) => ({
            school_id: w.school_id,
            email_field: w.email_field,
            bounced_email: w.bounced_email,
            bounce_type: bounceType,
            source,
            detected_at: detectedAt,
            created_by: auth.user.id,
          }))
        )
        .select("id,school_id");
      if (error) throw error;
      logged += (data || []).length;
      for (const e of data || []) pushTo(eventIds, e.school_id, e.id);
    }

    // Flag the schools that still carry the bounced address.
    let flagged = 0;
    if (wantFlag) {
      const targets = [];
      for (const r of rows) {
        if (skip.has(r.email) || r.field !== "hc_email") continue;
        for (const s of r.schools) if (s.flaggable) targets.push({ id: s.id, email: r.email });
      }
      const seen = new Set();
      const unique = targets.filter((t) => (seen.has(t.id) ? false : seen.add(t.id)));
      const now = new Date().toISOString();
      await mapLimit(unique, 8, async (t) => {
        const { data, error } = await admin
          .from("schools")
          .update({ needs_review: true, needs_review_note: `Head coach email hard-bounced (${label}): ${t.email}`, needs_review_marked_at: now, needs_review_marked_by: auth.user.id })
          .eq("id", t.id)
          .eq("needs_review", false)
          .eq("is_closed", false)
          .select("id");
        if (error) throw error;
        flagged += (data || []).length;
      });
    }

    // The schools worth sending to the AI lookup: open, head-coach address still the bounced one.
    const aiSchools = [];
    const aiSeen = new Set();
    for (const r of rows) {
      if (skip.has(r.email) || r.field !== "hc_email") continue;
      for (const s of r.schools) {
        if (!s.in_view || aiSeen.has(s.id)) continue;
        aiSeen.add(s.id);
        aiSchools.push({ school_id: s.id, event_ids: eventIds.get(s.id) || [] });
      }
    }

    return NextResponse.json({
      logged,
      already_logged: wanted.length - toInsert.length,
      flagged,
      flag_requested: wantFlag,
      ai_schools: aiSchools,
      summary: summarize(rows),
    });
  } catch (err) {
    console.error("bounce-intake", err);
    return NextResponse.json({ error: err?.message || "Bounce Intake failed." }, { status: 500 });
  }
}
