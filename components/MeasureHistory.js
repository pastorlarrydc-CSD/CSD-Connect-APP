"use client";
import { useEffect, useState } from "react";
import { getSupabaseBrowserClient } from "@/lib/supabase/client";

// "Measurement history" card for a prospect's page: when the height and weight were last brought up to date, and how each
// number has changed since (kept by the Refresh from spreadsheet page). Read-only.

const LABEL = {
  height: "Height",
  weight: "Weight",
  forty_yard_dash: "40",
  vertical_jump: "Vertical",
  broad_jump: "Broad",
  shuttle_time: "Shuttle",
  bench_press_reps: "Bench reps",
  bench_max: "Bench max",
  squat_max: "Squat",
  clean_max: "Clean",
  gpa: "GPA",
  position: "Position",
  test_score: "Test",
};

function day(v) {
  const dt = new Date(v);
  return Number.isNaN(dt.getTime()) ? "" : dt.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

function heightInches(h) {
  const m = String(h || "").match(/(\d)\s*['\u2019\-]\s*(\d{1,2})?/);
  return m ? parseInt(m[1], 10) * 12 + (m[2] ? parseInt(m[2], 10) : 0) : null;
}

function change(row) {
  const a = row.field === "height" ? heightInches(row.old_value) : parseFloat(row.old_value);
  const b = row.field === "height" ? heightInches(row.new_value) : parseFloat(row.new_value);
  if (!Number.isFinite(a) || !Number.isFinite(b) || a === b) return "";
  const d = Math.round((b - a) * 100) / 100;
  const unit = row.field === "height" ? " in" : row.field === "weight" || /_max$/.test(row.field) ? " lb" : "";
  return ` (${d > 0 ? "+" : ""}${d}${unit})`;
}

export default function MeasureHistory({ prospectId, measuresUpdatedAt }) {
  const supabase = getSupabaseBrowserClient();
  const [rows, setRows] = useState(null);

  useEffect(() => {
    let live = true;
    (async () => {
      const { data } = await supabase
        .from("prospect_measure_history")
        .select("id,field,old_value,new_value,source,changed_at")
        .eq("prospect_id", prospectId)
        .order("changed_at", { ascending: false })
        .order("id", { ascending: true });
      if (live) setRows(data || []);
    })();
    return () => {
      live = false;
    };
  }, [supabase, prospectId]);

  if (!rows) return null;
  if (!rows.length && !measuresUpdatedAt) return null;

  const groups = [];
  for (const r of rows) {
    const k = `${day(r.changed_at)}|${r.source || ""}`;
    let g = groups.find((x) => x.k === k);
    if (!g) {
      g = { k, date: day(r.changed_at), source: r.source || "", items: [] };
      groups.push(g);
    }
    g.items.push(r);
  }

  return (
    <div className="card" style={{ marginBottom: 14 }}>
      <h3 style={{ marginTop: 0 }}>Measurement history</h3>
      {measuresUpdatedAt && (
        <div style={{ fontSize: 13, marginBottom: 8 }}>
          Height, weight and testing numbers last updated: <strong>{day(`${measuresUpdatedAt}T12:00:00`)}</strong>
        </div>
      )}
      {groups.length === 0 && <div className="empty-state">No earlier numbers kept yet.</div>}
      {groups.map((g) => (
        <div key={g.k} style={{ borderTop: "1px solid #eef0f3", padding: "6px 0", fontSize: 13 }}>
          <div style={{ color: "#697386", fontSize: 12 }}>
            {g.date}
            {g.source ? ` · ${g.source}` : ""}
          </div>
          {g.items.map((r) => (
            <div key={r.id}>
              <strong>{LABEL[r.field] || r.field}</strong>: {r.old_value || "not on file"} → {r.new_value}
              {change(r)}
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}
