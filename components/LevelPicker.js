"use client";
import { LEVEL_OPTIONS, levelTokens, levelString } from "@/lib/levelOfPlay";

// Tick every level that fits the player. Saved as text such as "FCS/D2" (see lib/levelOfPlay.js).
export default function LevelPicker({ value, onChange }) {
  const picked = new Set(levelTokens(value));
  const legacy = String(value || "").trim() && picked.size === 0; // an old value nothing here recognizes
  function toggle(v) {
    const next = new Set(picked);
    if (next.has(v)) next.delete(v);
    else next.add(v);
    onChange(levelString([...next]));
  }
  return (
    <div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: "6px 14px" }}>
        {LEVEL_OPTIONS.map((o) => (
          <label key={o.value} style={{ display: "flex", alignItems: "center", gap: 5, fontSize: 13.5, cursor: "pointer" }}>
            <input type="checkbox" checked={picked.has(o.value)} onChange={() => toggle(o.value)} />
            {o.label}
          </label>
        ))}
      </div>
      {legacy && <div className="sub" style={{ marginTop: 4 }}>Saved as "{value}". Tick a level to replace it.</div>}
    </div>
  );
}
