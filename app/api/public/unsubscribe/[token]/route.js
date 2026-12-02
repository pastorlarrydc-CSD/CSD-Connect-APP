// app/api/public/unsubscribe/[token]/route.js
//
// Unsubscribe for the check-in email. POST handles both the page's button and the mail
// program's one-click List-Unsubscribe-Post. GET only tells the page which address it is.
import { NextResponse } from "next/server";
import { getSupabaseAdminClient } from "@/lib/supabase/admin";
import { normEmail } from "@/lib/checkin";

async function findSend(admin, token) {
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(String(token || ""))) return null;
  const { data } = await admin.from("checkin_sends").select("id,school_id,to_email").eq("token", token).maybeSingle();
  return data || null;
}

function mask(email) {
  const [u, d] = String(email || "").split("@");
  if (!d) return "";
  return `${u.slice(0, 1)}${"*".repeat(Math.max(u.length - 1, 1))}@${d}`;
}

export async function GET(_req, { params }) {
  try {
    const admin = getSupabaseAdminClient();
    const send = await findSend(admin, params.token);
    if (!send) return NextResponse.json({ error: "This link is not valid." }, { status: 404 });
    const { data } = await admin.from("email_unsubscribes").select("email").eq("email", normEmail(send.to_email)).maybeSingle();
    return NextResponse.json({ email: mask(send.to_email), done: Boolean(data) });
  } catch {
    return NextResponse.json({ error: "Something went wrong." }, { status: 500 });
  }
}

export async function POST(_req, { params }) {
  try {
    const admin = getSupabaseAdminClient();
    const send = await findSend(admin, params.token);
    if (!send) return NextResponse.json({ error: "This link is not valid." }, { status: 404 });
    const { error } = await admin
      .from("email_unsubscribes")
      .upsert({ email: normEmail(send.to_email), school_id: send.school_id, source: "link" }, { onConflict: "email" });
    if (error) throw error;
    return NextResponse.json({ ok: true });
  } catch {
    return NextResponse.json({ error: "Something went wrong. Please try again." }, { status: 500 });
  }
}
