import { NextResponse } from "next/server";
import { getSupabaseRouteClient } from "@/lib/supabase/routeClient";
import { hudlSearchQueries, pickHudlCandidates } from "@/lib/hudlLookup";

const REVIEWER_ROLES = ["verifier", "sysadmin"];
const FETCH_TIMEOUT_MS = 10000;
const RESULT_COUNT = 8; // 8 results is one Serper credit per search

// The shared search helper turns every failure (no credits left, bad key, rate limit) into "no results", which here would look
// exactly like "this school has no Hudl page". This one tells the two apart, so running out of credits is reported as an error and
// never as a quiet "nothing found".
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
        throw new SearchServiceError("Serper is out of search credits. Add credits at serper.dev, then click Retry Unfinished.", true);
      }
      if (res.status === 401 || res.status === 403) {
        throw new SearchServiceError("Serper rejected the API key. Check SERPER_API_KEY in Vercel Project Settings.", true);
      }
      throw new SearchServiceError(`The search service had a problem (status ${res.status}). Click Retry on this school, or Retry Unfinished.`, false);
    }
    return (payload.organic || [])
      .filter((item) => item.title && item.link)
      .slice(0, RESULT_COUNT)
      .map((item) => ({ title: item.title, link: item.link, snippet: item.snippet || "" }));
  } catch (err) {
    if (err instanceof SearchServiceError) throw err;
    throw new SearchServiceError("The search service did not answer in time. Click Retry on this school, or Retry Unfinished.", false);
  } finally {
    clearTimeout(timer);
  }
}

// One school at a time (the Bulk Hudl Discovery page runs a few at once). Searches the web for the school's Hudl fan page and
// returns up to four candidate links, each rated high or medium with the reasons. It reads SEARCH RESULTS ONLY -- nothing here
// ever opens hudl.com -- and it never writes to the database: a person picks a link on the page and the page saves it.
// Costs one Serper search per school, or two when the first finds nothing usable.
export async function POST(req) {
  try {
    const authHeader = req.headers.get("authorization") || "";
    const token = authHeader.replace(/^Bearer\s+/i, "");
    if (!token) return NextResponse.json({ error: "Not signed in." }, { status: 401 });

    const supabase = getSupabaseRouteClient(token);
    const { data: userData, error: userErr } = await supabase.auth.getUser();
    if (userErr || !userData?.user) return NextResponse.json({ error: "Not signed in." }, { status: 401 });

    const { data: profile } = await supabase.from("profiles").select("role").eq("id", userData.user.id).maybeSingle();
    if (!profile || !REVIEWER_ROLES.includes(profile.role)) {
      return NextResponse.json({ error: "Only verification staff or a system admin can look up Hudl pages." }, { status: 403 });
    }

    const apiKey = process.env.SERPER_API_KEY;
    if (!apiKey) {
      return NextResponse.json(
        { error: "Hudl discovery isn't set up yet -- SERPER_API_KEY needs to be added in Vercel Project Settings -> Environment Variables." },
        { status: 500 }
      );
    }

    const body = await req.json().catch(() => ({}));
    const schoolId = Number(body.school_id);
    if (!schoolId) return NextResponse.json({ error: "Missing school_id." }, { status: 400 });

    const { data: school, error: schoolErr } = await supabase.from("schools").select("id,name,city,state").eq("id", schoolId).maybeSingle();
    if (schoolErr || !school) return NextResponse.json({ error: "School not found." }, { status: 404 });

    const queries = hudlSearchQueries(school);
    let candidates = [];
    let searches = 0;
    for (const q of queries) {
      searches++;
      const results = await serperSearch(q, apiKey);
      candidates = pickHudlCandidates(school, results);
      if (candidates.length) break;
    }
    return NextResponse.json({ candidates, searches });
  } catch (err) {
    if (err instanceof SearchServiceError) {
      return NextResponse.json({ error: err.message, fatal: err.fatal }, { status: err.fatal ? 402 : 502 });
    }
    console.error("bulk-hudl search error", err);
    return NextResponse.json({ error: "Could not search for this school's Hudl page. Please try again." }, { status: 500 });
  }
}
