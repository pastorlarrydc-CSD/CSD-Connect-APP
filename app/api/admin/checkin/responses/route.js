// app/api/admin/checkin/responses/route.js
//
// Review what coaches sent back from the check-in email. A reply never touches a school record
// by itself; a reviewer clicks Apply (writes the change + a school_change_log row, source
// "Coach check-in") or Dismiss.
//
// POST /api/admin/checkin/responses
//   { action: "list", status: "pending" | "applied" | "dismissed" }
//   { action: "apply", id, fields: ["hc_email", ...] }   (fields: which proposed changes to apply)
//   { action: "dismiss", id }
import { NextResponse } from "next/server";
import { getSupabaseRouteClient } from "@/lib/supabase/routeClient";
import { getSupabaseAdminClient } from "@/lib/supabase/admin";
import { REVIEWER_ROLES } from "@/lib/checkin";

export const maxDuration = 30;

const APPLY_FIELDS = ["hc_first_name", "hc_last_name", "hc_email", "hc_cell", "ad_name", "ad_email"];
const SCHOOL_COLS =
  "id,name,city,state,is_closed,hc_first_name,hc_last_name,hc_email,hc_cell,ad_name,ad_email,needs_review,needs_review_note";
const SOURCE = "Coach check-in";

async function authorize(req) {
  const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) return { error: NextResponse.json({ error: "Not signed in." }, { status: 401 }) };
  const supabase = getSupabaseRouteClient(token);
  const { data: userData, error: userErr } = await supabase.auth.getUser();
  if (userErr || !userData?.user) return { error: NextResponse.json({ error: "Not signed in." }, { status: 401 }) };
  const { data: profile } = await supabase.from("profiles").select("role").eq("id", userData.user.id).maybeSingle();
  if (!profile || !REVIEWER_ROLES.includes(profile.role)) {
    return { error: NextResponse.json({ error: "Only verification staff or a system admin can review check-in replies." }, { status: 403 }) };
  }
  return { user: userData.user };
}

export async function POST(req) {
  try {
    const auth = await authorize(req);
    if (auth.error) return auth.error;
    const admin = getSupabaseAdminClient();
    const body = await req.json().catch(() => ({}));
    const action = body.action;

    if (action === "list") {
      const status = ["pending", "applied", "dismissed"].includes(body.status) ? body.status : "pending";
      const { data: resp, error } = await admin
        .from("checkin_responses")
        .select("id,send_id,school_id,kind,proposed,note,submitter_name,status,created_at,reviewed_at")
        .eq("status", status)
        .order("id", { ascending: false })
        .limit(200);
      if (error) throw error;
      const schoolIds = [...new Set((resp || []).map((r) => r.school_id))];
      const sendIds = [...new Set((resp || []).map((r) => r.send_id))];
      const schools = new Map();
      if (schoolIds.length) {
        const { data } = await admin.from("schools").select(SCHOOL_COLS).in("id", schoolIds);
        for (const s of data || []) schools.set(s.id, s);
      }
      const sends = new Map();
      if (sendIds.length) {
        const { data } = await admin.from("checkin_sends").select("id,snapshot,to_email").in("id", sendIds);
        for (const s of data || []) sends.set(s.id, s);
      }
      return NextResponse.json({
        responses: (resp || []).map((r) => ({
          ...r,
          school: schools.get(r.school_id) || null,
          emailed: sends.get(r.send_id)?.snapshot || null,
          sent_to: sends.get(r.send_id)?.to_email || "",
        })),
      });
    }

    const id = Number(body.id);
    if (!id) return NextResponse.json({ error: "Missing reply." }, { status: 400 });
    const { data: r, error: rErr } = await admin.from("checkin_responses").select("*").eq("id", id).maybeSingle();
    if (rErr) throw rErr;
    if (!r) return NextResponse.json({ error: "Reply not found." }, { status: 404 });
    if (r.status !== "pending") return NextResponse.json({ error: `That reply was already ${r.status}.` }, { status: 409 });
    const now = new Date().toISOString();

    if (action === "dismiss") {
      const { error } = await admin.from("checkin_responses").update({ status: "dismissed", reviewed_by: auth.user.id, reviewed_at: now }).eq("id", id);
      if (error) throw error;
      return NextResponse.json({ ok: true });
    }

    if (action === "apply") {
      const { data: school, error: sErr } = await admin.from("schools").select(SCHOOL_COLS).eq("id", r.school_id).maybeSingle();
      if (sErr) throw sErr;
      if (!school) return NextResponse.json({ error: "School not found." }, { status: 404 });
      const logs = [];
      let changed = [];

      if (r.kind === "update") {
        const wanted = Array.isArray(body.fields) ? body.fields : APPLY_FIELDS;
        const patch = {};
        for (const f of APPLY_FIELDS) {
          if (!wanted.includes(f)) continue;
          const nv = r.proposed?.[f];
          if (!nv || String(nv) === String(school[f] || "")) continue;
          patch[f] = nv;
          logs.push({ school_id: school.id, field_name: f, old_value: school[f] ?? null, new_value: nv, source: SOURCE, changed_by: auth.user.id });
        }
        if (Object.keys(patch).length === 0) return NextResponse.json({ error: "Nothing selected would change the record." }, { status: 400 });
        const { error } = await admin.from("schools").update(patch).eq("id", school.id);
        if (error) throw error;
        changed = Object.keys(patch);
      } else if (r.kind === "left" || r.kind === "nofootball") {
        const bits = [r.proposed?.new_coach_name, r.proposed?.new_coach_email].filter(Boolean).join(" ");
        const note = (
          r.kind === "nofootball"
            ? `Says there is no football program this season (reply to the Ask-the-AD email)${r.note ? `; note: ${r.note}` : ""}`
            : `Coach says they are no longer the head coach (check-in reply)${bits ? `; new coach: ${bits}` : ""}${r.note ? `; note: ${r.note}` : ""}`
        ).slice(0, 500);
        const { error } = await admin
          .from("schools")
          .update({ needs_review: true, needs_review_note: note, needs_review_marked_at: now, needs_review_marked_by: auth.user.id })
          .eq("id", school.id);
        if (error) throw error;
        logs.push({ school_id: school.id, field_name: "needs_review_note", old_value: school.needs_review_note ?? null, new_value: note, source: SOURCE, changed_by: auth.user.id });
        changed = ["needs_review"];
      } else if (r.kind === "sheets") {
        // Nothing on the school record changes: this just marks the coach's sheet links as handled.
      } else {
        // The coach confirmed what we sent. Record it; the school's fields are already what they said.
        logs.push({ school_id: school.id, field_name: "coach_checkin_confirmed", old_value: null, new_value: now.slice(0, 10), source: SOURCE, changed_by: auth.user.id });
      }

      if (logs.length) {
        const { error } = await admin.from("school_change_log").insert(logs);
        if (error) throw error;
      }
      const { error } = await admin.from("checkin_responses").update({ status: "applied", reviewed_by: auth.user.id, reviewed_at: now }).eq("id", id);
      if (error) throw error;
      return NextResponse.json({ ok: true, changed });
    }

    return NextResponse.json({ error: "Unknown action." }, { status: 400 });
  } catch (e) {
    return NextResponse.json({ error: e.message || "Something went wrong." }, { status: 500 });
  }
}
