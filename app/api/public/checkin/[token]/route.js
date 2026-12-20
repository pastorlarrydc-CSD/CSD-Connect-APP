// app/api/public/checkin/[token]/route.js
//
// Public, no-login endpoint behind the check-in email's buttons. The random token in the link
// is the only credential: it identifies one send (one school, one address). Writes use the
// service-role client, so every field is validated here. Nothing a coach submits changes a
// school record -- it lands in checkin_responses for a reviewer to Apply or Dismiss.
import { NextResponse } from "next/server";
import { getSupabaseAdminClient } from "@/lib/supabase/admin";
import { validEmail, SHEET_YEARS, isAdAsk } from "@/lib/checkin";
import { normalizeXUrl, normalizeFacebookUrl, normalizeInstagramUrl } from "@/lib/needsReviewEdit";

const MAX = 200;
const MAX_NOTE = 800;
const MAX_RESPONSES_PER_SEND = 5;
const MIN_FILL_TIME_MS = 2500;
const KINDS = ["confirm", "update", "left", "sheets", "nofootball"];
const MAX_LINK = 500;

const s = (v, n = MAX) => (typeof v === "string" ? v.trim().slice(0, n) : "");

async function findSend(admin, token) {
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(String(token || ""))) return null;
  const { data } = await admin
    .from("checkin_sends")
    .select("id,school_id,to_email,to_field,snapshot,status,response_kind,responded_at")
    .eq("token", token)
    .maybeSingle();
  return data || null;
}

export async function GET(_req, { params }) {
  try {
    const admin = getSupabaseAdminClient();
    const send = await findSend(admin, params.token);
    if (!send) return NextResponse.json({ error: "This link is not valid." }, { status: 404 });
    return NextResponse.json({
      snapshot: send.snapshot || {},
      to_field: send.to_field,
      responded: Boolean(send.responded_at),
      response_kind: send.response_kind || null,
      sheet_years: SHEET_YEARS,
    });
  } catch {
    return NextResponse.json({ error: "Something went wrong." }, { status: 500 });
  }
}

export async function POST(req, { params }) {
  try {
    const admin = getSupabaseAdminClient();
    const send = await findSend(admin, params.token);
    if (!send) return NextResponse.json({ error: "This link is not valid." }, { status: 404 });
    const body = await req.json().catch(() => ({}));

    // Honeypot: real people never see this field.
    if (s(body.website)) return NextResponse.json({ ok: true });

    const kind = String(body.kind || "");
    if (!KINDS.includes(kind)) return NextResponse.json({ error: "Pick one of the options." }, { status: 400 });
    if (kind === "update" || kind === "left" || kind === "nofootball") {
      const t = Number(body.t);
      if (Number.isFinite(t) && Date.now() - t < MIN_FILL_TIME_MS) {
        return NextResponse.json({ error: "That was quick -- please take a moment and try again." }, { status: 429 });
      }
    }

    const { count } = await admin.from("checkin_responses").select("id", { count: "exact", head: true }).eq("send_id", send.id);
    if ((count || 0) >= MAX_RESPONSES_PER_SEND) {
      return NextResponse.json({ error: "We already have your replies. Email us if something still needs fixing." }, { status: 429 });
    }

    const p = body.proposed && typeof body.proposed === "object" ? body.proposed : {};
    const proposed = {};
    const textFields = ["hc_first_name", "hc_last_name", "hc_cell", "ad_name", "new_coach_name"];
    const emailFields = ["hc_email", "ad_email", "new_coach_email"];
    for (const f of textFields) if (s(p[f])) proposed[f] = s(p[f]);
    // Who filled in the form (the AD's email can be forwarded to the coach, who answers for themselves).
    if (p.submitted_by === "ad" || p.submitted_by === "coach") proposed.submitted_by = p.submitted_by;
    for (const f of emailFields) {
      const v = s(p[f]);
      if (!v) continue;
      if (!validEmail(v)) return NextResponse.json({ error: "One of the email addresses doesn't look right." }, { status: 400 });
      proposed[f] = v.toLowerCase();
    }
    // The coach's X and Facebook, optional. Kept as clean links so a reviewer can use them as they are.
    if (s(p.hc_twitter)) {
      const x = normalizeXUrl(s(p.hc_twitter));
      if (!x) return NextResponse.json({ error: "That X (Twitter) handle doesn't look right. Try @CoachName, or leave it blank." }, { status: 400 });
      proposed.hc_twitter = x;
    }
    if (s(p.hc_facebook, MAX_LINK)) {
      const fb = normalizeFacebookUrl(s(p.hc_facebook, MAX_LINK));
      if (!fb) {
        const igInstead = /instagram\.com|instagr\.am/i.test(s(p.hc_facebook, MAX_LINK));
        return NextResponse.json({ error: igInstead ? "That looks like an Instagram link. Please put it in the Instagram box instead." : "That Facebook link doesn't look right. Paste the page's web address, or leave it blank." }, { status: 400 });
      }
      proposed.hc_facebook = fb;
    }
    if (s(p.hc_instagram, MAX_LINK)) {
      const ig = normalizeInstagramUrl(s(p.hc_instagram, MAX_LINK));
      if (!ig) return NextResponse.json({ error: "That Instagram handle or link doesn't look right. Try @CoachName, or leave it blank." }, { status: 400 });
      proposed.hc_instagram = ig;
    }
    if (kind === "sheets") {
      let v = s(p.sheet_link, MAX_LINK);
      if (v) {
        // Be forgiving: a coach may paste "docs.google.com/..." without the https://
        if (!/^https?:\/\//i.test(v) && /^[^\s]+\.[^\s]+$/.test(v)) v = `https://${v}`;
        if (!/^https?:\/\/[^\s]+$/i.test(v)) return NextResponse.json({ error: "That doesn't look like a link. Paste the full web address, or choose \"I'll email it instead\"." }, { status: 400 });
        proposed.sheet_link = v;
      }
      if (p.will_email === true) proposed.will_email = true;
      if (Object.keys(proposed).length === 0 && !s(body.note, MAX_NOTE)) {
        return NextResponse.json({ error: "Paste a link, or choose \"I'll email it instead\"." }, { status: 400 });
      }
    }
    if (kind === "update" && Object.keys(proposed).length === 0 && !s(body.note, MAX_NOTE)) {
      return NextResponse.json({ error: "Tell us what to change." }, { status: 400 });
    }
    // The "Ask the AD" version: the one thing we need is a working head-coach email, and it can't be
    // the address that just bounced.
    if (isAdAsk(send.snapshot) && kind === "update") {
      if (!proposed.hc_email) return NextResponse.json({ error: "Please enter the head coach's email address." }, { status: 400 });
      const dead = send.snapshot.vacant ? "" : String(send.snapshot.bounced_email || "").toLowerCase();
      if (dead && proposed.hc_email === dead) {
        return NextResponse.json({ error: "That is the address that didn't work. Is there another email the coach checks?" }, { status: 400 });
      }
    }
    if (kind === "nofootball") {
      for (const k of Object.keys(proposed)) if (k !== "submitted_by") delete proposed[k];
    }

    const { error } = await admin.from("checkin_responses").insert({
      send_id: send.id,
      school_id: send.school_id,
      kind,
      proposed: kind === "confirm" ? {} : proposed,
      note: s(body.note, MAX_NOTE) || null,
      submitter_name: s(body.submitter_name) || null,
      status: "pending",
    });
    if (error) throw error;
    // A coach who pastes a link to their list has sent their sheet: mark the school received and keep it out of
    // future sends. Best-effort only -- it must never stop the coach's answer from being saved.
    if (kind === "sheets" && proposed.sheet_link) {
      try {
        const { data: had } = await admin.from("school_player_data").select("status").eq("school_id", send.school_id).maybeSingle();
        if (!had) {
          await admin.from("school_player_data").insert({
            school_id: send.school_id,
            status: "received",
            received_on: new Date().toISOString().slice(0, 10),
            how: "checkin_link",
            notes: "Coach sent a link on the check-in page",
          });
        }
        await admin.from("checkin_sends").update({ status: "skipped", skip_reason: "sheet_received" }).eq("school_id", send.school_id).eq("status", "queued");
      } catch {
        /* the table may be missing or the school already marked; ignore */
      }
    }
    // A list sent without any other answer still counts as a reply; it never overwrites an earlier answer.
    if (kind !== "sheets" || !send.response_kind) {
      await admin.from("checkin_sends").update({ response_kind: kind, responded_at: new Date().toISOString() }).eq("id", send.id);
    }
    return NextResponse.json({ ok: true });
  } catch {
    return NextResponse.json({ error: "Something went wrong. Please try again." }, { status: 500 });
  }
}
