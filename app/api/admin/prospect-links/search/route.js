import { NextResponse } from "next/server";
import { getSupabaseRouteClient } from "@/lib/supabase/routeClient";
import { xSearchQueries, hudlProfileSearchQueries, pickXCandidates, pickHudlProfileCandidates } from "@/lib/prospectLinkLookup";

const REVIEWER_ROLES = ["verifier", "sysadmin"];
const FETCH_TIMEOUT_MS = 10000;
const RESULT_COUNT = 8; // 8 results is one Serper credit per search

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
        throw new SearchServiceError("Serper is out of search credits. Add credits at serper.dev, then click Retry Unfinished.", true);
      }
      if (res.status === 401 || res.status === 403) {
        throw new SearchServiceError("Serper rejected the API key. Check SERPER_API_KEY in Vercel Project Settings.", true);
      }
      throw new SearchServiceError(`The search service had a problem (status ${res.status}). Click Retry on this player, or Retry Unfinished.`, false);
    }
    return (payload.organic || [])
      .filter((item) => item.title && item.link)
      .slice(0, RESULT_COUNT)
      .map((item) => ({ title: item.title, link: item.link, snippet: item.snippet || "" }));
  } catch (err) {
    if (err instanceof SearchServiceError) throw err;
    throw new SearchServiceError("The search service did not answer in time. Click Retry on this player, or Retry Unfinished.", false);
  } finally {
    clearTimeout(timer);
  }
}

async function findCandidates(queries, pick, prospect, school, apiKey) {
  let candidates = [];
  let searches = 0;
  for (const q of queries) {
    searches++;
    const results = await serperSearch(q, apiKey);
    candidates = pick(prospect, school, results);
    // A confident match ends the search; otherwise the second query gets a chance.
    if (candidates.some((c) => c.confidence === "high")) break;
  }
  return { candidates, searches };
}

// One player at a time (the Find Prospect Links page runs a few at once). Searches the web for the player's public X profile
// and/or Hudl profile and returns up to four candidates each, rated high / medium / low with the reasons. It reads SEARCH RESULTS
// ONLY -- nothing here opens x.com or hudl.com -- and it never writes to the database: a person ticks a link on the page and
// the page saves it. Costs one or two Serper searches per link type.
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
      return NextResponse.json({ error: "Only verification staff or a system admin can look up prospect links." }, { status: 403 });
    }

    const apiKey = process.env.SERPER_API_KEY;
    if (!apiKey) {
      return NextResponse.json(
        { error: "Link discovery isn't set up yet -- SERPER_API_KEY needs to be added in Vercel Project Settings -> Environment Variables." },
        { status: 500 }
      );
    }

    const body = await req.json().catch(() => ({}));
    const prospectId = body.prospect_id;
    if (!prospectId) return NextResponse.json({ error: "Missing prospect_id." }, { status: 400 });
    const wantX = body.want_x !== false;
    const wantHudl = body.want_hudl !== false;

    const { data: prospect, error: pErr } = await supabase
      .from("prospects")
      .select("id,athlete_name,grad_year,position,school_id,city,state")
      .eq("id", prospectId)
      .maybeSingle();
    if (pErr || !prospect) return NextResponse.json({ error: "Prospect not found." }, { status: 404 });

    let school = { name: "", city: prospect.city || "", state: prospect.state || "" };
    if (prospect.school_id) {
      const { data: s } = await supabase.from("schools").select("id,name,city,state").eq("id", prospect.school_id).maybeSingle();
      if (s) school = s;
    }

    let x = [];
    let hudl = [];
    let searches = 0;
    if (wantX) {
      const r = await findCandidates(xSearchQueries(prospect, school), pickXCandidates, prospect, school, apiKey);
      x = r.candidates;
      searches += r.searches;
    }
    if (wantHudl) {
      const r = await findCandidates(hudlProfileSearchQueries(prospect, school), pickHudlProfileCandidates, prospect, school, apiKey);
      hudl = r.candidates;
      searches += r.searches;
    }
    return NextResponse.json({ x, hudl, searches });
  } catch (err) {
    if (err instanceof SearchServiceError) {
      return NextResponse.json({ error: err.message, fatal: err.fatal }, { status: err.fatal ? 402 : 502 });
    }
    console.error("prospect-links search error", err);
    return NextResponse.json({ error: "Could not search for this player's links. Please try again." }, { status: 500 });
  }
}
