import { NextResponse } from "next/server";
import Papa from "papaparse";
import ExcelJS from "exceljs";
import { getSupabaseRouteClient } from "@/lib/supabase/routeClient";

// Reads a coach/prospect spreadsheet so the "Find X Links for a Spreadsheet" page can show its columns, and writes the
// ticked X links back into a COPY of the same spreadsheet. Two modes (form field "mode"):
//   read   -> returns the header row and every data row as plain text.
//   export -> returns the original file with the X column filled in (blank cells only; nothing already there is changed)
//             plus two new columns, "X match confidence" and "X match note". The original formatting is kept.
// Nothing here touches the database.
const REVIEWER_ROLES = ["verifier", "sysadmin"];
const MAX_BYTES = 4 * 1024 * 1024; // Vercel rejects request bodies much over 4.5 MB
const MAX_ROWS = 8000;
const MAX_COLS = 80;
export const maxDuration = 30;

async function authorize(req) {
  const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) return { error: NextResponse.json({ error: "Not signed in." }, { status: 401 }) };
  const supabase = getSupabaseRouteClient(token);
  const { data: userData, error: userErr } = await supabase.auth.getUser();
  if (userErr || !userData?.user) return { error: NextResponse.json({ error: "Not signed in." }, { status: 401 }) };
  const { data: profile } = await supabase.from("profiles").select("role").eq("id", userData.user.id).maybeSingle();
  if (!profile || !REVIEWER_ROLES.includes(profile.role)) {
    return { error: NextResponse.json({ error: "Only verification staff or a system admin can use this tool." }, { status: 403 }) };
  }
  return { user: userData.user };
}

function cellText(v) {
  if (v === null || v === undefined) return "";
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === "object") {
    if (v.hyperlink) return String(v.hyperlink).replace(/^mailto:/i, "");
    if (Array.isArray(v.richText)) return v.richText.map((t) => t.text).join("").trim();
    if (v.result !== undefined && v.result !== null) return cellText(v.result);
    if (v.text !== undefined && v.text !== null) return String(v.text).trim();
    return "";
  }
  return String(v).trim();
}

function isCsvName(name) {
  return /\.(csv|tsv|txt)$/i.test(name || "");
}

// Finds the header row: the first of the top 10 rows with at least 3 filled cells.
function findHeaderRow(grid) {
  for (let i = 0; i < Math.min(10, grid.length); i++) {
    if (grid[i].filter((c) => String(c || "").trim() !== "").length >= 3) return i + 1;
  }
  return 1;
}

async function loadXlsx(buf) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf);
  const ws = wb.worksheets.find((w) => w.rowCount > 1) || wb.worksheets[0];
  if (!ws) throw new Error("The workbook has no sheets.");
  return { wb, ws };
}

function xlsxGrid(ws) {
  const rowCap = Math.min(ws.rowCount, MAX_ROWS + 20);
  const colCap = Math.min(ws.columnCount, MAX_COLS);
  const grid = [];
  for (let r = 1; r <= rowCap; r++) {
    const row = ws.getRow(r);
    const cells = [];
    for (let c = 1; c <= colCap; c++) cells.push(cellText(row.getCell(c).value));
    grid.push(cells);
  }
  while (grid.length && grid[grid.length - 1].every((c) => c === "")) grid.pop();
  return grid;
}

function csvGrid(buf) {
  const text = buf.toString("utf8").replace(/^\uFEFF/, "");
  const parsed = Papa.parse(text, { skipEmptyLines: true });
  return parsed.data.map((r) => r.slice(0, MAX_COLS).map((c) => String(c ?? "").trim()));
}

export async function POST(req) {
  try {
    const auth = await authorize(req);
    if (auth.error) return auth.error;

    const form = await req.formData();
    const mode = String(form.get("mode") || "read");
    const file = form.get("file");
    if (!file || typeof file === "string") return NextResponse.json({ error: "Choose a spreadsheet file first." }, { status: 400 });
    if (file.size > MAX_BYTES) {
      return NextResponse.json({ error: "That file is over 4 MB. Split it into smaller sheets and try again." }, { status: 413 });
    }
    const buf = Buffer.from(await file.arrayBuffer());
    const csv = isCsvName(file.name);

    if (mode === "read") {
      const grid = csv ? csvGrid(buf) : xlsxGrid((await loadXlsx(buf)).ws);
      if (!grid.length) return NextResponse.json({ error: "The spreadsheet looks empty." }, { status: 400 });
      const headerRow = findHeaderRow(grid);
      const columns = grid[headerRow - 1].map((c, i) => (String(c).trim() ? String(c).trim() : `Column ${i + 1}`));
      const rows = [];
      for (let i = headerRow; i < grid.length && rows.length < MAX_ROWS; i++) {
        if (grid[i].every((c) => c === "")) continue;
        const cells = columns.map((_, c) => grid[i][c] ?? "");
        rows.push({ rowNumber: i + 1, cells });
      }
      return NextResponse.json({ kind: csv ? "csv" : "xlsx", fileName: file.name, headerRow, columns, rows });
    }

    // export
    let fills;
    try {
      fills = JSON.parse(String(form.get("fills") || "{}"));
    } catch (_) {
      return NextResponse.json({ error: "Could not read the ticked links." }, { status: 400 });
    }
    const items = Array.isArray(fills.items) ? fills.items : [];
    const headerRow = Number(fills.headerRow) || 1;
    const xCol = Number.isInteger(fills.xCol) ? fills.xCol : -1; // 0-based column index of the X column, or -1 to add one
    const baseName = String(file.name || "spreadsheet").replace(/\.[^.]+$/, "");

    if (csv) {
      const grid = csvGrid(buf);
      const hdr = grid[headerRow - 1] || [];
      let xIdx = xCol;
      if (xIdx < 0) {
        xIdx = hdr.length;
        hdr.push("X profile");
      }
      const confIdx = hdr.length;
      hdr.push("X match confidence");
      const noteIdx = hdr.length;
      hdr.push("X match note");
      grid[headerRow - 1] = hdr;
      let written = 0;
      for (const it of items) {
        const row = grid[it.rowNumber - 1];
        if (!row) continue;
        if (String(row[xIdx] || "").trim()) continue;
        row[xIdx] = it.url;
        row[confIdx] = it.confidence || "";
        row[noteIdx] = it.note || "";
        written++;
      }
      const width = Math.max(...grid.map((r) => r.length));
      const out = Papa.unparse(grid.map((r) => Array.from({ length: width }, (_, i) => r[i] ?? "")));
      return new NextResponse(out, {
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="${baseName}_with_X_links.csv"`,
          "X-Written": String(written),
        },
      });
    }

    const { wb, ws } = await loadXlsx(buf);
    const hdr = ws.getRow(headerRow);
    const lastCol = Math.min(ws.columnCount, MAX_COLS);
    const styleLike = (cell, like) => {
      try {
        cell.style = JSON.parse(JSON.stringify(like.style || {}));
      } catch (_) {
        /* keep default style */
      }
    };
    let xColNum = xCol >= 0 ? xCol + 1 : lastCol + 1;
    let nextCol = Math.max(lastCol, xColNum) + 1;
    if (xCol < 0) {
      const c = hdr.getCell(xColNum);
      c.value = "X profile";
      styleLike(c, hdr.getCell(lastCol));
      ws.getColumn(xColNum).width = 34;
    }
    const confCol = nextCol++;
    const noteCol = nextCol++;
    const hc = hdr.getCell(confCol);
    hc.value = "X match confidence";
    styleLike(hc, hdr.getCell(lastCol));
    const hn = hdr.getCell(noteCol);
    hn.value = "X match note";
    styleLike(hn, hdr.getCell(lastCol));
    ws.getColumn(confCol).width = 14;
    ws.getColumn(noteCol).width = 60;
    let written = 0;
    for (const it of items) {
      const row = ws.getRow(it.rowNumber);
      const cur = cellText(row.getCell(xColNum).value);
      if (cur) continue; // never overwrite an X link that is already there
      const c = row.getCell(xColNum);
      c.value = { text: it.url, hyperlink: it.url };
      c.font = { ...(c.font || {}), color: { argb: "FF0563C1" }, underline: true };
      row.getCell(confCol).value = it.confidence || "";
      row.getCell(noteCol).value = it.note || "";
      row.commit?.();
      written++;
    }
    const out = await wb.xlsx.writeBuffer();
    return new NextResponse(Buffer.from(out), {
      headers: {
        "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename="${baseName}_with_X_links.xlsx"`,
        "X-Written": String(written),
      },
    });
  } catch (err) {
    console.error("sheet-x-links file error", err);
    return NextResponse.json({ error: "Could not read or write that spreadsheet. Check that it is a normal .xlsx or .csv file." }, { status: 500 });
  }
}
