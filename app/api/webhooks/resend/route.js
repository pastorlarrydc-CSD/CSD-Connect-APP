// app/api/webhooks/resend/route.js
//
// Resend calls this when a check-in email bounces or is marked as spam.
//   bounced    -> mark the send, log an email_bounce_events row (hard bounces only), and flag the
//                 school Needs Review if it still carries that address (same as Bounce Intake)
//   complained -> add the address to email_unsubscribes
// Verified with the Svix signature (RESEND_WEBHOOK_SECRET). Anything unsigned is rejected.
import { NextResponse } from "next/server";
import { getSupabaseAdminClient } from "@/lib/supabase/admin";
import { verifyResendWebhook, normEmail } from "@/lib/checkin";

export const maxDuration = 30;

export async function POST(req) {
  const raw = await req.text();
  const secret = process.env.RESEND_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "Webhook secret not set." }, { status: 500 });
  const ok = verifyResendWebhook({
    id: req.headers.get("svix-id"),
    timestamp: req.headers.get("svix-timestamp"),
    signature: req.headers.get("svix-signature"),
    body: raw,
    secret,
  });
  if (!ok) return NextResponse.json({ error: "Bad signature." }, { status: 401 });

  let evt;
  try {
    evt = JSON.parse(raw);
  } catch {
    return NextResponse.json({ error: "Bad body." }, { status: 400 });
  }
  const type = String(evt.type || "");
  const data = evt.data || {};
  const messageId = data.email_id || data.id;
  if (!messageId) return NextResponse.json({ ok: true, ignored: true });

  try {
    const admin = getSupabaseAdminClient();
    const { data: send } = await admin
      .from("checkin_sends")
      .select("id,school_id,to_email,to_field")
      .eq("resend_message_id", messageId)
      .maybeSingle();
    if (!send) return NextResponse.json({ ok: true, ignored: true }); // not one of ours

    if (type === "email.bounced") {
      const bounceType = String(data.bounce?.type || "").toLowerCase();
      const hard = bounceType !== "transient" && bounceType !== "soft";
      await admin.from("checkin_sends").update({ status: "bounced", bounced_at: new Date().toISOString(), error: String(data.bounce?.message || "").slice(0, 300) || null }).eq("id", send.id);
      if (hard) {
        const addr = normEmail(send.to_email);
        const { data: existing } = await admin
          .from("email_bounce_events")
          .select("id")
          .eq("school_id", send.school_id)
          .eq("bounced_email", addr)
          .limit(1);
        if (!existing || existing.length === 0) {
          await admin.from("email_bounce_events").insert({
            school_id: send.school_id,
            email_field: send.to_field,
            bounced_email: addr,
            bounce_type: "hard",
            source: "Coach check-in",
            detected_at: new Date().toISOString(),
          });
        }
        if (send.to_field === "hc_email") {
          await admin
            .from("schools")
            .update({ needs_review: true, needs_review_note: `Head coach email hard-bounced (Coach check-in): ${addr}`, needs_review_marked_at: new Date().toISOString() })
            .eq("id", send.school_id)
            .eq("needs_review", false)
            .eq("is_closed", false)
            .ilike("hc_email", addr);
        }
      }
    } else if (type === "email.complained") {
      await admin
        .from("email_unsubscribes")
        .upsert({ email: normEmail(send.to_email), school_id: send.school_id, source: "spam complaint" }, { onConflict: "email" });
    }
    return NextResponse.json({ ok: true });
  } catch (e) {
    return NextResponse.json({ error: e.message || "Failed." }, { status: 500 });
  }
}
