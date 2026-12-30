import { NextResponse } from "next/server";
import { getSupabaseRouteClient } from "@/lib/supabase/routeClient";
import { xSearchQueries, pickXCandidates } from "@/lib/prospectLinkLookup";

// One player from an uploaded spreadsheet. Searches the web for the player's public X profile and returns up to four
// candidates rated high / medium / low with the reasons. It reads SEARCH RESULTS ONLY -- nothing here opens x.com -- and it
// never writes anywhere: the page shows the candidates and a person ticks the right one. Costs one or two Serper searches.
const REVIEWER_ROLES = ["verifier", "sysadmin"];
const FETCH_TIMEOUT_MS = 10000;
const RESULT_COUNT = 8; // 8 results is one Serper credit per search
export const maxDuration = 30;

// Tells "the search service is unavailable" (out of credits, bad key) apart from "nothing found", so running out of credits is
// reported as an error and never as a quiet "no profile found".
class SearchServiceError extends Error {
  constructor(message, fatal) {
    super(message);
    this.fatal = fatal;
  }
}

async function serperSearch(query, apiKey) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch("https://google.serper.dev/search", {
      method: "POST",
      headers: { "X-API-KEY": apiKey, "Content-Type": "application/json" },
      body: JSON.stringify({ q: query, num: RESULT_COUNT }),
      signal: controller.signal,
    });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) {
      const detail = String(payload?.message || "").toLowerCase();
      if (detail.includes("credit") || res.status === 402) {
        throw new SearchServiceError("Serper is out of search credits. Add credits at serper.dev, then run the search again.", true);
      }
      if (res.status === 401 || res.status === 403) {
        throw new SearchServiceError("Serper rejected the API key. Check SERPER_API_KEY in Vercel Project Settings.", true);
      }
      throw new SearchServiceError(`The search service had a problem (status ${res.status}). Try this player again.`, false);
    }
    return (payload.organic || [])
      .filter((item) => item.title && item.link)
      .slice(0, RESULT_COUNT)
      .map((item) => ({ title: item.title, link: item.link, snippet: item.snippet || "" }));
  } catch (err) {
    if (err instanceof SearchServiceError) throw err;
    throw new SearchServiceError("The search service did not answer in time. Try this player again.", false);
  } finally {
    clearTimeout(timer);
  }
}

export async function POST(req) {
  try {
    const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
    if (!token) return NextResponse.json({ error: "Not signed in." }, { status: 401 });
    const supabase = getSupabaseRouteClient(token);
    const { data: userData, error: userErr } = await supabase.auth.getUser();
    if (userErr || !userData?.user) return NextResponse.json({ error: "Not signed in." }, { status: 401 });
    const { data: profile } = await supabase.from("profiles").select("role").eq("id", userData.user.id).maybeSingle();
    if (!profile || !REVIEWER_ROLES.includes(profile.role)) {
      return NextResponse.json({ error: "Only verification staff or a system admin can look up prospect links." }, { status: 403 });
    }
    const apiKey = process.env.SERPER_API_KEY;
    if (!apiKey) {
      return NextResponse.json({ error: "Link discovery isn't set up yet -- SERPER_API_KEY needs to be added in Vercel Project Settings -> Environment Variables." }, { status: 500 });
    }

    const body = await req.json().catch(() => ({}));
    const name = String(body.name || "").trim().slice(0, 80);
    if (!name) return NextResponse.json({ error: "Missing the player's name." }, { status: 400 });
    const year = Number(body.year) || null;
    const prospect = { athlete_name: name, grad_year: year, position: String(body.position || "").slice(0, 30) };
    const school = {
      name: String(body.school || "").slice(0, 100),
      city: String(body.city || "").slice(0, 60),
      state: String(body.state || "").slice(0, 30),
    };

    let candidates = [];
    let searches = 0;
    for (const q of xSearchQueries(prospect, school)) {
      searches++;
      const results = await serperSearch(q, apiKey);
      candidates = pickXCandidates(prospect, school, results);
      // A confident match ends the search; otherwise the second query gets a chance.
      if (candidates.some((c) => c.confidence === "high")) break;
    }
    return NextResponse.json({ candidates, searches });
  } catch (err) {
    if (err instanceof SearchServiceError) {
      return NextResponse.json({ error: err.message, fatal: err.fatal }, { status: err.fatal ? 402 : 502 });
    }
    console.error("sheet-x-links search error", err);
    return NextResponse.json({ error: "Could not search for this player. Please try again." }, { status: 500 });
  }
}
