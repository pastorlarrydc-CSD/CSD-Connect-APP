import { NextResponse } from "next/server";
import Papa from "papaparse";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import { getSupabaseRouteClient } from "@/lib/supabase/routeClient";
import { MODEL } from "@/lib/coachInfoLookup";

const REVIEWER_ROLES = ["verifier", "sysadmin"];
const MAX_BYTES = 4 * 1024 * 1024; // Vercel rejects request bodies much over 4.5 MB
const MAX_TEXT_CHARS = 200000;
const AI_TIMEOUT_MS = 52000;
export const maxDuration = 60;

// Turns an uploaded recruiting sheet into plain text that the "Paste players from a sheet" box already knows how to
// read. Spreadsheets, CSV, Word and PowerPoint files are read directly, with no AI and no cost. PDFs and pictures
// (including scanned sheets) are read by the AI, which only copies out what is printed. Nothing is saved here: the
// text goes back to the page, where every player is reviewed before anything is added.

function decodeEntities(s) {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&amp;/g, "&");
}

function stripTags(xml) {
  return decodeEntities(xml.replace(/<[^>]+>/g, ""));
}

function oneLine(s) {
  return s.replace(/[\t\r\n]+/g, " ").replace(/ {2,}/g, " ").trim();
}

// kind: { tbl, tr, tc, p, t, tab } element names for Word ("w") or PowerPoint ("a")
function xmlToText(xml, ns) {
  const tbl = new RegExp(`<${ns}:tbl>[\\s\\S]*?</${ns}:tbl>`, "g");
  const tr = new RegExp(`<${ns}:tr[ >][\\s\\S]*?</${ns}:tr>`, "g");
  const tc = new RegExp(`<${ns}:tc[ >][\\s\\S]*?</${ns}:tc>`, "g");
  const para = new RegExp(`</${ns}:p>`, "g");
  const withTables = xml.replace(tbl, (t) => {
    const rows = (t.match(tr) || []).map((r) =>
      (r.match(tc) || []).map((c) => oneLine(stripTags(c.replace(para, " ")))).join("\t")
    );
    return `\n${rows.join("\n")}\n`;
  });
  return stripTags(withTables.replace(new RegExp(`<${ns}:tab/>`, "g"), " ").replace(para, "\n").replace(/<w:br\/>/g, "\n"))
    .split("\n")
    .map((l) => l.replace(/[ \u00a0]+$/g, ""))
    .filter((l, i, a) => l.trim() || (a[i - 1] || "").trim())
    .join("\n");
}

function cellText(cell) {
  const v = cell.value;
  if (v === null || v === undefined) return "";
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === "object") {
    if (Array.isArray(v.richText)) return oneLine(v.richText.map((r) => r.text).join(""));
    if (v.result !== undefined && v.result !== null) return oneLine(String(v.result));
    if (v.text !== undefined) return oneLine(String(v.text));
    if (v.hyperlink) return String(v.hyperlink);
    return "";
  }
  return oneLine(String(v));
}

async function readXlsx(buf) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf);
  const parts = [];
  for (const ws of wb.worksheets) {
    const lines = [];
    const cols = ws.actualColumnCount || ws.columnCount || 0;
    ws.eachRow({ includeEmpty: false }, (row) => {
      const cells = [];
      for (let c = 1; c <= cols; c += 1) cells.push(cellText(row.getCell(c)));
      if (cells.some(Boolean)) lines.push(cells.join("\t"));
    });
    if (lines.length) parts.push(lines.join("\n"));
  }
  return parts.join("\n\n");
}

async function readDocx(buf) {
  const zip = await JSZip.loadAsync(buf);
  const f = zip.file("word/document.xml");
  if (!f) throw new Error("That does not look like a Word document.");
  return xmlToText(await f.async("string"), "w");
}

async function readPptx(buf) {
  const zip = await JSZip.loadAsync(buf);
  const names = Object.keys(zip.files)
    .filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
    .sort((a, b) => parseInt(a.match(/(\d+)\.xml$/)[1], 10) - parseInt(b.match(/(\d+)\.xml$/)[1], 10));
  if (!names.length) throw new Error("That does not look like a PowerPoint file.");
  const parts = [];
  for (const n of names) parts.push(xmlToText(await zip.file(n).async("string"), "a"));
  return parts.join("\n\n");
}

const AI_PROMPT = `This is a football recruiting sheet from a high school coach. Copy out every player listed, as a tab-separated table. The first row is the column headings, using only these names for columns that appear on the sheet: Name, Number, Class, Position, Height, Weight, GPA, 40, Vertical, Broad, Bench, Shuttle, Squat, Clean, Test, Phone, Email, Hudl, Highlight, X. Add a column only if the sheet has it. One player per row. Write every name as First Last: when the sheet has separate last-name and first-name columns, put the first name first, and keep Jr, Sr, II or III after the last name. Number is the jersey number. Hudl is the player's hudl.com link exactly as printed (use the hudl.com/profile link when there is one, otherwise the first hudl.com video link). Highlight is any other film link exactly as printed (QwikCut, YouTube or any other). A link that wraps across several lines is one link, copied in full with no spaces. Test is a test score copied as printed, with its label if there is one (for example SAT 1090, ACT 24 or PSAT 900). Copy only what is printed on the sheet: leave a cell empty when the sheet has nothing for it, and never guess or fill in missing facts. Write heights like 6'3". After the table, add one last line that starts with "Sheet info:" and lists, as printed, any head coach name, coach cell, coach email, team X or Twitter, Instagram, Facebook and school address shown on the sheet (leave the line out if the sheet shows none of these). Output only the table and that line, no other commentary, no markdown.`;

// Some coaches write the sheet as plain lines instead of a table: "Name- 6'0" 210lb- Position- a sentence about the player",
// then a line with GPA and cell, then film links, with "CLASS OF 2027" headings above groups of players. Word, PowerPoint and
// text files like that are put into the same table form by the AI. It only copies what is printed.
const TEXT_PROMPT_EXTRA = ` The sheet below is plain text, not a table: each player starts with the player's name, followed by facts about the player (height, weight, position and a short description), and the lines after it (until the next player's name) belong to that same player, such as GPA, cell phone and film links. A heading such as "Class of 2027" applies to every player under it until the next heading, so put that year in the Class column for each of them. Do not copy the descriptive sentences. Lines at the top that give a head coach's name, cell, email or phone are not players: put them in the final "Sheet info:" line.`;

async function structureTextWithAi(apiKey, text) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), AI_TIMEOUT_MS);
  try {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 8000,
        messages: [{ role: "user", content: [{ type: "text", text: `${AI_PROMPT}${TEXT_PROMPT_EXTRA}\n\nSHEET TEXT:\n${text}` }] }],
      }),
      signal: controller.signal,
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      console.error("Anthropic API error (read-player-file text)", res.status, detail);
      throw new Error("The AI reader returned an error. Please try again in a moment.");
    }
    const json = await res.json();
    const out = (json?.content || []).filter((b) => b.type === "text").map((b) => b.text).join("\n");
    return { text: out.replace(/^```[a-z]*\n?/i, "").replace(/```\s*$/, "").trim(), cutOff: json?.stop_reason === "max_tokens" };
  } catch (e) {
    if (e.name === "AbortError") throw new Error("The AI reader took too long. Try a smaller file or fewer pages.");
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

// A table has several lines with tab-separated cells. Anything else is written as plain lines.
function looksTabular(text) {
  return text.split("\n").filter((l) => l.includes("\t")).length >= 3;
}

async function readWithAi(apiKey, buf, mediaType, isPdf) {
  const block = isPdf
    ? { type: "document", source: { type: "base64", media_type: "application/pdf", data: buf.toString("base64") } }
    : { type: "image", source: { type: "base64", media_type: mediaType, data: buf.toString("base64") } };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), AI_TIMEOUT_MS);
  try {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: MODEL, max_tokens: 8000, messages: [{ role: "user", content: [block, { type: "text", text: AI_PROMPT }] }] }),
      signal: controller.signal,
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      console.error("Anthropic API error (read-player-file)", res.status, detail);
      throw new Error("The AI reader returned an error. Please try again in a moment.");
    }
    const json = await res.json();
    const text = (json?.content || []).filter((b) => b.type === "text").map((b) => b.text).join("\n");
    return text.replace(/^```[a-z]*\n?/i, "").replace(/```\s*$/, "").trim();
  } catch (e) {
    if (e.name === "AbortError") throw new Error("The AI reader took too long. Try a smaller file or fewer pages.");
    throw e;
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
      return NextResponse.json({ error: "Only verification staff or a system admin can upload player sheets." }, { status: 403 });
    }

    let form;
    try {
      form = await req.formData();
    } catch (_) {
      return NextResponse.json({ error: "Could not read the upload." }, { status: 400 });
    }
    const file = form.get("file");
    if (!file || typeof file === "string") return NextResponse.json({ error: "Choose a file first." }, { status: 400 });
    if (file.size > MAX_BYTES) {
      return NextResponse.json({ error: `That file is ${(file.size / 1048576).toFixed(1)} MB. The limit is 4 MB: split it or save fewer pages.` }, { status: 413 });
    }
    const name = String(file.name || "").toLowerCase();
    const ext = (name.match(/\.([a-z0-9]+)$/) || [])[1] || "";
    const buf = Buffer.from(await file.arrayBuffer());

    let text = "";
    let note = "";
    if (ext === "xlsx") {
      text = await readXlsx(buf);
    } else if (ext === "csv" || ext === "tsv" || ext === "txt") {
      const raw = buf.toString("utf8");
      if (ext === "csv") {
        const parsed = Papa.parse(raw, { skipEmptyLines: true });
        text = parsed.data.map((r) => r.map((c) => oneLine(String(c ?? ""))).join("\t")).join("\n");
      } else text = raw;
    } else if (ext === "docx") {
      text = await readDocx(buf);
    } else if (ext === "pptx") {
      text = await readPptx(buf);
    } else if (ext === "pdf" || ext === "png" || ext === "jpg" || ext === "jpeg") {
      const apiKey = process.env.ANTHROPIC_API_KEY;
      if (!apiKey) return NextResponse.json({ error: "The AI reader is not set up yet (ANTHROPIC_API_KEY is missing)." }, { status: 500 });
      text = await readWithAi(apiKey, buf, ext === "png" ? "image/png" : "image/jpeg", ext === "pdf");
      note = "This file was read by AI. It only copies what is printed, but check every player before adding.";
    } else if (ext === "doc" || ext === "ppt" || ext === "xls") {
      return NextResponse.json({ error: `Old ${ext.toUpperCase()} files cannot be read. Open it and save it as .${ext}x (or as a PDF), then upload that.` }, { status: 415 });
    } else {
      return NextResponse.json({ error: "That file type is not supported. Use PDF, Excel (.xlsx), Word (.docx), PowerPoint (.pptx), CSV or a picture (.png, .jpg)." }, { status: 415 });
    }

    text = text.trim();
    if (text && (ext === "docx" || ext === "pptx" || ext === "txt") && !looksTabular(text)) {
      const apiKey = process.env.ANTHROPIC_API_KEY;
      if (apiKey) {
        const read = await structureTextWithAi(apiKey, text.slice(0, MAX_TEXT_CHARS));
        if (read.text) {
          text = read.text;
          note = "This sheet was written as plain lines, so the AI put it into a table. It only copies what is printed, but check every player before adding.";
          if (read.cutOff) note += " The sheet was long and the list may be cut off: count the players against the sheet.";
        }
      }
    }
    if (!text) return NextResponse.json({ error: "No text was found in that file. If it is a scan, save it as a PDF or a picture and upload that." }, { status: 422 });
    if (text.length > MAX_TEXT_CHARS) text = text.slice(0, MAX_TEXT_CHARS);
    return NextResponse.json({ text, note });
  } catch (err) {
    console.error("read-player-file error", err);
    return NextResponse.json({ error: err?.message && /AI reader|Word|PowerPoint/.test(err.message) ? err.message : "Could not read that file. Please try again." }, { status: 500 });
  }
}
