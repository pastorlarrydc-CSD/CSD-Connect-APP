import { NextResponse } from "next/server";
import { getSupabaseRouteClient } from "@/lib/supabase/routeClient";
import { withProtocol } from "@/lib/schoolRecheck";
import {
  fetchPageText,
  searchWebWithGraph,
  findDirectoryPage,
  findRecentGameEvidence,
  findDuplicateNameSchools,
  serperLocationForState,
  buildSourceBlocks,
  buildSearchQuery,
} from "@/lib/coachInfoLookup";

const REVIEWER_ROLES = ["verifier", "sysadmin"];
// findDirectoryPage and findRecentGameEvidence (lib/coachInfoLookup) below
// each run their own search THEN their own fetch, one after the other --
// each up to double FETCH_TIMEOUT_MS (~16s) even though both run alongside
// the other fetches in the same Promise.all. Promise.all's total time is
// set by its slowest branch, not the sum, so having two ~16s branches
// instead of one doesn't double this stage's total -- still bounded at
// roughly 16s. maxDuration kept at 30 for the same headroom reasoning as
// before findRecentGameEvidence was added.
export const maxDuration = 30;

// Prep stage of the overnight Coach-Info Batch API job (see the spec doc in
// the project docs). Anthropic's Batch API can't fetch web pages itself --
// it only accepts already-assembled text -- so before a batch run's items
// can be submitted, each one needs its source text (athletics/website page
// text + a web search, same sources the single-school "Suggest Coach Info
// (AI)" button uses) fetched and saved ahead of time. This route does that
// for ONE item at a time; the review page (/admin/batch-coach-info) drives
// it across a whole run's items with a few requests in flight at once,
// same pattern as Bulk MaxPreps/Athletics/Social Media Discovery.
//
// Deliberately reuses fetchPageText/searchWeb/buildSourceBlocks from
// lib/coachInfoLookup -- the exact same fetch-and-assemble logic the
// single-school route uses -- so a batch item's saved source text is
// built the same way a live click would have built it.
export async function POST(req) {
  try {
    const authHeader = req.headers.get("authorization") || "";
    const token = authHeader.replace(/^Bearer\s+/i, "");
    if (!token) {
      return NextResponse.json({ error: "Not signed in." }, { status: 401 });
    }

    const supabase = getSupabaseRouteClient(token);
    const { data: userData, error: userErr } = await supabase.auth.getUser();
    if (userErr || !userData?.user) {
      return NextResponse.json({ error: "Not signed in." }, { status: 401 });
    }

    const { data: profile } = await supabase.from("profiles").select("role").eq("id", userData.user.id).maybeSingle();
    if (!profile || !REVIEWER_ROLES.includes(profile.role)) {
      return NextResponse.json({ error: "Only verification staff or a system admin can run batch coach-info discovery." }, { status: 403 });
    }

    const serperKey = process.env.SERPER_API_KEY;
    if (!serperKey) {
      return NextResponse.json(
        { error: "Batch coach-info discovery isn't fully configured yet -- SERPER_API_KEY needs to be added in Vercel Project Settings -> Environment Variables." },
        { status: 500 }
      );
    }

    const body = await req.json().catch(() => ({}));
    const itemId = Number(body.itemId);
    if (!itemId) {
      return NextResponse.json({ error: "Missing itemId." }, { status: 400 });
    }

    const { data: item, error: itemErr } = await supabase.from("coach_info_batch_items").select("id,batch_run_id,school_id").eq("id", itemId).maybeSingle();
    if (itemErr || !item) {
      return NextResponse.json({ error: "Batch item not found." }, { status: 404 });
    }

    // Only the "missing_email"/"missing_cell" candidate modes have an
    // independent reason to already trust the on-file name (see
    // buildSearchQuery's own comment in lib/coachInfoLookup.js) -- every
    // other mode gets the safe, open identity-confirming query by default.
    const { data: run } = await supabase.from("coach_info_batch_runs").select("candidate_mode").eq("id", item.batch_run_id).maybeSingle();
    const contactOnly = run?.candidate_mode === "missing_email" || run?.candidate_mode === "missing_cell";

    // bounce_recovery runs need to tell buildSourceBlocks which on-file
    // email is confirmed dead (see that function's bouncedEmail param) --
    // pulled from email_bounce_events rather than carried on the item row
    // itself, since that table is the one shared record of a bounce event
    // (today seeded from Larry's newsletter bounce report, later also
    // written to by the automated Resend-webhook flagging feature -- see
    // claude/bounce-tracking-auto-flag-spec.md). Most recent event wins if
    // a school somehow has more than one on file.
    let bouncedEmail = null;
    if (run?.candidate_mode === "bounce_recovery") {
      const { data: bounceRow } = await supabase
        .from("email_bounce_events")
        .select("bounced_email")
        .eq("school_id", item.school_id)
        .order("detected_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      bouncedEmail = bounceRow?.bounced_email || null;
    }

    const { data: school, error: schoolErr } = await supabase
      .from("schools")
      .select("id,name,city,state,athletics_url,website,hc_first_name,hc_last_name,hc_email,hc_cell,hc_office,hc_twitter,hc_facebook,hc_instagram,ad_name,ad_email")
      .eq("id", item.school_id)
      .maybeSingle();
    if (schoolErr || !school) {
      await supabase.from("coach_info_batch_items").update({ fetch_status: "error" }).eq("id", itemId);
      return NextResponse.json({ error: "School for this item no longer exists." }, { status: 404 });
    }

    const athleticsUrl = withProtocol(school.athletics_url);
    const websiteUrl = withProtocol(school.website);
    // Name-targeted search only for "missing_email"/"missing_cell" runs
    // (see contactOnly above and buildSearchQuery's own comment) -- every
    // other mode gets the open, identity-confirming query.
    const searchQuery = buildSearchQuery(school, { contactOnly });
    // See the matching comment in app/api/schools/[id]/discover-coach-info's
    // own route -- biases the primary Serper search itself toward this
    // school's state, on top of the state already sitting in searchQuery.
    const location = serperLocationForState(school.state);

    const [athleticsFetch, websiteFetch, primarySearch, directoryResult, recencyResult, duplicateSchools] = await Promise.all([
      athleticsUrl ? fetchPageText(athleticsUrl) : Promise.resolve(null),
      websiteUrl ? fetchPageText(websiteUrl) : Promise.resolve(null),
      // searchWebWithGraph makes the exact same Serper call searchWeb always
      // did -- it just also keeps the knowledgeGraph/answerBox fields
      // Serper already returns alongside the organic results, instead of
      // throwing them away. See that function's own comment in
      // lib/coachInfoLookup.js.
      searchWebWithGraph(searchQuery, serperKey, location),
      // Second, more targeted search for the school's own staff/faculty
      // directory page -- see findDirectoryPage's own comment for why
      // this exists alongside the primary search above.
      findDirectoryPage({ school, serperKey }),
      // Third, recency-focused search for the program's current-season
      // schedule/scores -- see findRecentGameEvidence's own comment. Kept
      // in the batch prep path too so a batch-collected suggestion carries
      // the same recency evidence a live button click would have found --
      // the whole point of sharing lib/coachInfoLookup is that these never
      // drift apart.
      findRecentGameEvidence({ school, serperKey }),
      // Any other school in the database sharing this exact name -- see
      // findDuplicateNameSchools's own comment. Kept in the batch prep path
      // too, same reasoning as the recency search above.
      findDuplicateNameSchools({ supabase, school }),
    ]);

    const { hasUsableContent, userMessage, defaultSource } = buildSourceBlocks({
      school,
      athleticsFetch,
      websiteFetch,
      searchResults: primarySearch.organic,
      searchQuery,
      directoryPage: directoryResult.page,
      directorySearchResults: directoryResult.results,
      recencyPage: recencyResult.page,
      recencySearchResults: recencyResult.results,
      knowledgeGraph: primarySearch.knowledgeGraph,
      answerBox: primarySearch.answerBox,
      duplicateSchools,
      bouncedEmail,
    });

    if (!hasUsableContent) {
      await supabase.from("coach_info_batch_items").update({ fetch_status: "no_content" }).eq("id", itemId);
      return NextResponse.json({ fetch_status: "no_content" });
    }

    const { error: updateErr } = await supabase
      .from("coach_info_batch_items")
      .update({ fetch_status: "ready", source_text: userMessage, source_label: defaultSource })
      .eq("id", itemId);
    if (updateErr) {
      return NextResponse.json({ error: updateErr.message || "Could not save fetched text." }, { status: 500 });
    }

    return NextResponse.json({ fetch_status: "ready", source_label: defaultSource });
  } catch (err) {
    console.error("batch-coach-info fetch-item error", err);
    return NextResponse.json({ error: "Could not fetch this school's source text. Please try again." }, { status: 500 });
  }
}
