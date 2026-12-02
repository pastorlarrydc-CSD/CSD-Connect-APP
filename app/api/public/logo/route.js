// app/api/public/logo/route.js
//
// Serves the Collegiate Sports Data logo used at the top of the check-in email.
// The picture is stored right here (base64) so no separate image upload is needed.
// Public on purpose: email programs fetch it without a login.
const LOGO_BASE64 =
  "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";

const LOGO = Buffer.from(LOGO_BASE64, "base64");

export const dynamic = "force-static";

export async function GET() {
  return new Response(LOGO, {
    status: 200,
    headers: {
      "Content-Type": "image/png",
      "Content-Length": String(LOGO.length),
      "Cache-Control": "public, max-age=86400, s-maxage=86400",
    },
  });
}
