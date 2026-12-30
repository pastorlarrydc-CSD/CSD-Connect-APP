// Shared pieces for the BULK AI scouting run (app/api/prospects/ai-evaluate-bulk).
// The one-player button on a prospect's page keeps its own copy of the prompt; this file is the bulk copy.
//
// What the AI is allowed to use: only facts already in our database for the player (size, GPA, measurables,
// lifts, offers, coach notes, school). It never opens Hudl or X, never watches film, and is never sent a phone
// number, email address or home address. Hudl is only reported as "a link is on file: yes/no".

export const MODEL = process.env.ANTHROPIC_MODEL || "claude-haiku-4-5-20251001";

// Rough cost of one player with the default small model (about 600 tokens in, 150 out). Shown as an estimate only.
export const EST_COST_PER_PLAYER = 0.002;

export const PROSPECT_COLS =
  "id,athlete_name,grad_year,position,height,weight,gpa,forty_yard_dash,vertical_jump,broad_jump,bench_press_reps,shuttle_time,bench_max,squat_max,clean_max,hudl_url,offers_received,committed_to,coach_evaluation,scout_comments,level_of_play,ai_summary,ai_sleeper_flag,ai_sleeper_reason,ai_evaluated_at,schools(name,city,state,classification)";

export const SYSTEM_PROMPT = `You are a football recruiting analyst helping small-college coaches (D2, D3, NAIA, JUCO) quickly evaluate high-school prospects. You will be given structured facts about one athlete -- measurables, offers, coach notes, whether film is on file, and their current school's classification. Write a short, honest scouting take.

Rules:
- Base your summary ONLY on the facts given. Never invent stats, offers, or accomplishments that were not provided.
- If key information is missing (e.g. no measurables, no film), say so plainly rather than guessing.
- Keep the summary factual and useful to a recruiter deciding whether to spend time on this prospect -- not hype.
- "sleeper" means: this athlete looks like they could be a legitimate contributor at the small-college level but appears to have little recruiting attention yet (few or no offers). Judge this from the facts given, not just the absence of offers alone.
- Respond with ONLY a single JSON object, no other text, in exactly this shape:
{"summary": "2-3 sentence scouting take", "sleeper": true or false, "sleeper_reason": "one sentence explaining the sleeper judgment, or empty string if sleeper is false"}`;

// Coach notes sometimes carry contact details or a parent's name. Strip emails, phone numbers and URLs and cap the
// length before anything is sent to the AI.
export function scrubNotes(text, max = 500) {
  let t = String(text || "");
  t = t.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[email removed]");
  t = t.replace(/https?:\/\/\S+/gi, "[link removed]");
  t = t.replace(/(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}/g, "[phone removed]");
  t = t.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max)}...` : t;
}

const present = (v) => v !== null && v !== undefined && String(v).trim() !== "";

// A player needs a position plus at least two other real facts (size, GPA, a measurable or lift, coach notes,
// offers or level). Without that the AI has nothing honest to say, so we skip the player and spend nothing.
export function assessProspect(p) {
  const facts = [];
  if (present(p.height) || present(p.weight)) facts.push("size");
  if (present(p.gpa)) facts.push("gpa");
  if (
    [p.forty_yard_dash, p.vertical_jump, p.broad_jump, p.bench_press_reps, p.shuttle_time, p.bench_max, p.squat_max, p.clean_max].some(present)
  )
    facts.push("measurables");
  if (scrubNotes(`${p.coach_evaluation || ""} ${p.scout_comments || ""}`, 2000).length >= 20) facts.push("notes");
  if (present(p.offers_received) || present(p.committed_to) || present(p.level_of_play)) facts.push("offers_level");
  const enough = present(p.position) && facts.length >= 2;
  return { enough, facts };
}

export function buildFactSheet(p) {
  const lines = [];
  lines.push(`Name: ${p.athlete_name}`);
  if (p.grad_year) lines.push(`Graduation year: ${p.grad_year}`);
  if (p.position) lines.push(`Position: ${p.position}`);
  if (p.level_of_play) lines.push(`Projected / target level: ${p.level_of_play}`);
  if (p.height || p.weight) lines.push(`Size: ${p.height || "unknown height"}, ${p.weight || "unknown weight"}`);
  if (p.gpa != null) lines.push(`GPA: ${p.gpa}`);
  const m = [];
  if (p.forty_yard_dash != null) m.push(`40-yard dash: ${p.forty_yard_dash}s`);
  if (p.vertical_jump != null) m.push(`Vertical jump: ${p.vertical_jump}in`);
  if (p.broad_jump != null) m.push(`Broad jump: ${p.broad_jump}in`);
  if (p.bench_press_reps != null) m.push(`Bench press: ${p.bench_press_reps} reps at 225lbs`);
  if (p.shuttle_time != null) m.push(`Shuttle: ${p.shuttle_time}s`);
  if (p.bench_max != null) m.push(`Bench max: ${p.bench_max}lbs`);
  if (p.squat_max != null) m.push(`Squat max: ${p.squat_max}lbs`);
  if (p.clean_max != null) m.push(`Clean max: ${p.clean_max}lbs`);
  lines.push(m.length ? `Measurables on file: ${m.join("; ")}` : "Measurables on file: none");
  lines.push(`Film link on file (not reviewed by AI): ${p.hudl_url ? "yes" : "no"}`);
  lines.push(`Offers received (self/coach reported): ${p.offers_received ? p.offers_received : "none on file"}`);
  lines.push(`Committed to: ${p.committed_to || "not committed"}`);
  const notes = scrubNotes(`${p.coach_evaluation || ""} ${p.scout_comments || ""}`);
  lines.push(`Coach notes on file: ${notes ? `"${notes}"` : "none"}`);
  if (p.schools?.name) {
    lines.push(`High school: ${p.schools.name}, ${p.schools.city || "unknown city"}, ${p.schools.state || ""}`.trim());
    if (p.schools.classification) lines.push(`School classification: ${p.schools.classification}`);
  } else {
    lines.push("High school: not linked in our system");
  }
  return lines.join("\n");
}

export function parseModelJson(text) {
  const trimmed = (text || "").trim();
  try {
    return JSON.parse(trimmed);
  } catch (_) {
    const match = trimmed.match(/\{[\s\S]*\}/);
    if (match) {
      try {
        return JSON.parse(match[0]);
      } catch (_) {
        return null;
      }
    }
    return null;
  }
}

// One call to the model. Returns { summary, sleeper, sleeper_reason } or throws an Error with a short message.
export async function scoutOne(apiKey, factSheet) {
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model: MODEL, max_tokens: 400, system: SYSTEM_PROMPT, messages: [{ role: "user", content: factSheet }] }),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    console.error("Anthropic API error", res.status, detail);
    throw new Error(res.status === 429 ? "The AI service is busy (rate limit)." : "The AI service returned an error.");
  }
  const json = await res.json();
  const parsed = parseModelJson(json?.content?.[0]?.text || "");
  if (!parsed || typeof parsed.summary !== "string" || !parsed.summary.trim()) throw new Error("Could not read the AI answer.");
  return {
    summary: parsed.summary.trim(),
    sleeper: !!parsed.sleeper,
    sleeper_reason: parsed.sleeper_reason ? String(parsed.sleeper_reason).trim() : null,
  };
}
