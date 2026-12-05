"use client";

// Text Outreach -- one organized worklist of every coach phone number worth texting to learn
// who the NEW head coach is and what their cell number is.
//
// Priority order: (1) numbers listed as the head coach's cell at 2+ schools, (2) numbers of a
// coach who left one school and is live at another, (3) departed coaches whose old cell is still
// on record. Each card has the number, why it is on the list, a ready-to-send message, and a
// place to type the reply straight into the school's record.
//
// Texts are sent by hand from Larry's own phone or computer (no texting service): "Text it" opens
// the messaging app with the number and message filled in, and Copy buttons are the fallback.
// FOLLOW THE COACH: on a departed coach's card, "Where is he now?" looks through the database for the
// same man at another school (and can run a web check), then one click moves his cell to that school
// and clears it from the old one. The "Found where he went" tab lists every match worth acting on.
// Data comes from /api/admin/text-outreach. The page remembers its tab, filters and scroll spot
// (lib/rememberPlace.js) so leaving and coming back lands on the same card.
import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import Link from "next/link";
import { getSupabaseBrowserClient } from "@/lib/supabase/client";
import { useAuth } from "@/lib/auth-context";
import { readPlace, writePlace, clearPlace, captureScrollAnchor, restoreScrollAnchor } from "@/lib/rememberPlace";

const PLACE_KEY = "text-outreach";
const PAGE_SIZE = 25;
const TABS = [
  { key: "found", label: "Found where he went" },
  { key: "to_text", label: "To text" },
  { key: "waiting", label: "Waiting for reply" },
  { key: "replied", label: "Replied: save details" },
  { key: "parked", label: "No answer / skipped" },
  { key: "handled", label: "Looks handled" },
  { key: "done", label: "Done" },
];
const TYPES = [
  { key: "all", label: "All" },
  { key: "duplicate", label: "Same number at 2+ schools" },
  { key: "moved", label: "Coach moved" },
  { key: "departed", label: "Old coach's number" },
];
const TYPE_LABEL = { duplicate: "Same number at 2+ schools", moved: "Coach moved", departed: "Old coach's number" };
const TYPE_COLOR = { duplicate: "#b3261e", moved: "#1e7145", departed: "#8a6100" };

const dayOf = (ts) => (ts ? String(ts).slice(0, 10) : "");
const fmtPhone = (p) => (p && p.length === 10 ? `(${p.slice(0, 3)}) ${p.slice(3, 6)}-${p.slice(6)}` : p || "");
const fmtCell = (v) => {
  const d = String(v || "").replace(/\D/g, "").slice(-10);
  return d.length === 10 ? fmtPhone(d) : String(v || "");
};
const n = (x) => Number(x || 0).toLocaleString("en-US");

function daysAgo(ts) {
  if (!ts) return "";
  const d = Math.floor((Date.now() - new Date(ts).getTime()) / 86400000);
  return d <= 0 ? "today" : d === 1 ? "yesterday" : `${d} days ago`;
}

function stageOf(item) {
  if (item.all_saved || item.auto_closed) return "done";
  if (item.status === "texted") return "waiting";
  if (item.status === "replied") return "replied";
  if (item.status === "no_answer" || item.status === "wrong_number" || item.status === "skip") return "parked";
  if (item.looks_handled) return "handled";
  return "to_text";
}

const schoolLabel = (s) => `${s.name} (${s.city}, ${s.state})`;
function joinList(list) {
  if (list.length <= 1) return list[0] || "";
  if (list.length === 2) return `${list[0]} and ${list[1]}`;
  return `${list.slice(0, -1).join(", ")}, and ${list[list.length - 1]}`;
}

// The message Larry sends. Short, one question, with an easy way out.
function buildMessage(item, trace) {
  const lasts =
    item.type === "duplicate"
      ? Array.from(new Set(item.targets.map((t) => t.last).filter(Boolean)))
      : [item.targets[0]?.departed_last].filter(Boolean);
  const hi = lasts.length === 1 ? `Hi Coach ${lasts[0]}` : "Hi Coach";
  const intro = `${hi}, this is Larry DeVooght with Collegiate Sports Data.`;
  const stop = " Reply STOP and I won't text again.";
  if (item.type === "duplicate") {
    return `${intro} This number is on file for the head coach at ${joinList(item.targets.map(schoolLabel))}. Which of those are you at now? And who is the head coach at the other school, with their best cell number? Thank you!${stop}`;
  }
  if (item.type === "moved") {
    const now = joinList(item.context.map(schoolLabel));
    const was = joinList(item.targets.map(schoolLabel));
    return `${intro} I have this number for you at ${now}, and earlier at ${was}. Are you at ${now} now? Who is the head football coach at ${was} now, and what is their best cell number? Thank you!${stop}`;
  }
  // A departed coach: this number is HIS, so ask about him first, then about his old job.
  const old = joinList(item.targets.map(schoolLabel));
  const best = trace && trace.candidates && trace.candidates.find((c) => c.level === "strong" || c.level === "likely");
  if (best) {
    return `${intro} I have this number for you from when you coached at ${old}. I see a coach with your name at ${schoolLabel(best)}. Are you the head football coach there now, and is this still your best cell number? Also, who is the head coach at ${item.targets[0].name} now, with their best cell? Thank you!${stop}`;
  }
  return `${intro} I have this number for you from when you were head football coach at ${old}. Are you coaching now, and at which school? Is this still your best cell number? Also, who is the head coach at ${item.targets[0].name} now, and what is the best cell for them? Thank you!${stop}`;
}

function whyLine(item) {
  if (item.type === "duplicate") {
    const lasts = Array.from(new Set(item.targets.map((t) => String(t.last || "").trim().toLowerCase()).filter(Boolean)));
    const same = lasts.length === 1 && item.targets.length > 1;
    return `Listed as the head coach's cell at ${item.targets.length} schools. ${same ? "The coach on file has the same last name at each, so he may really coach both (a co-op); if so use \"Number is right\"." : "One coach can't be head coach at all of them, so at least one record is out of date."}`;
  }
  if (item.type === "moved") {
    const who = item.targets[0]?.departed_name || "The old coach";
    return `${who} was head coach at ${item.targets.map((t) => t.name).join(", ")}. The same number is now live at ${item.context.map((c) => c.name).join(", ")}, so they probably moved there.`;
  }
  const t = item.targets[0];
  return `${t?.departed_name || "The old coach"} was the head coach here, and this was their cell.${t?.cell_never_changed ? " It is still the cell on file for the current coach, so it is probably out of date." : ""}`;
}


const LEVEL_STYLE = {
  strong: { label: "Strong match", color: "#1e7145" },
  likely: { label: "Likely", color: "#2f5fa8" },
  possible: { label: "Possible", color: "#8a6100" },
};
const isGood = (c) => c && (c.level === "strong" || c.level === "likely");
const topGood = (trace) => (trace && trace.candidates ? trace.candidates.find(isGood) || null : null);
const bulkEligible = (item, trace) => {
  const c = topGood(trace);
  return Boolean(c && c.level === "strong" && c.unique && c.same_state && !c.has_other_cell && item.type === "departed" && !item.all_saved);
};

// "Where is he now?" -- the Follow-the-coach panel on a card.
function TracePanel({ item, trace, traceBusy, web, webBusy, busy, onTrace, onWeb, onFollow, onNotHim, onClearStale, onSearch }) {
  const [clearOld, setClearOld] = useState(true);
  const [q, setQ] = useState("");
  const [found, setFound] = useState(null);
  const [searching, setSearching] = useState(false);
  if (item.followed_to) {
    return (
      <div style={{ marginTop: 8, fontSize: 12.5, color: "#1e7145", fontWeight: 600 }}>
        ✓ Cell moved with the coach to {item.followed_to.name} ({item.followed_to.city}, {item.followed_to.state}).
      </div>
    );
  }
  if (item.all_saved || item.auto_closed) return null;
  const dep = trace && trace.departed;
  const stillOnOld = dep ? dep.cell_still_on_old : true;
  const moveButton = (c, key) => {
    const bKey = `follow-${item.phone}|${c.id}`;
    const replacing = c.cell_on_file && String(c.cell_on_file).replace(/\D/g, "").slice(-10) !== item.phone && String(c.cell_on_file).replace(/\D/g, "").length >= 10;
    return (
      <button
        key={key}
        type="button"
        className={`btn btn-sm ${replacing ? "" : "btn-primary"}`}
        style={replacing ? { background: "#fff4e0", borderColor: "#e0a33a", color: "#8a6100" } : undefined}
        disabled={Boolean(busy[bKey])}
        onClick={() => onFollow(item, c, { clear_old: clearOld && stillOnOld, overwrite: Boolean(replacing) })}
      >
        {busy[bKey] ? "Moving…" : replacing ? `Replace their cell (${fmtCell(c.cell_on_file)}) and move` : "Move his cell to this school"}
      </button>
    );
  };
  const oldName = dep ? dep.school : item.targets[0]?.name;
  return (
    <div style={{ marginTop: 10, padding: "8px 10px", background: "#f2f7f4", border: "1px solid #cfe3d6", borderRadius: 8 }}>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        <strong style={{ fontSize: 13 }}>Follow the coach</strong>
        {item.type === "moved" && (
          <span style={{ fontSize: 12.5, color: "#697386" }}>
            This number is already live at {joinList(item.context.map((c) => c.name))}. The old school just needs the number cleared.
          </span>
        )}
        {item.type !== "moved" && (
          <>
            <button type="button" className="btn btn-sm btn-primary" disabled={traceBusy} onClick={() => onTrace(item)}>
              {traceBusy ? "Looking…" : trace ? "Look again" : "Where is he now?"}
            </button>
            <button type="button" className="btn btn-sm" disabled={webBusy} onClick={() => onWeb(item)} title="Searches the web and reads the results. Takes about 15 seconds.">
              {webBusy ? "Checking the web…" : "Check the web"}
            </button>
          </>
        )}
      </div>

      {item.type === "moved" &&
        item.targets.map((t) => {
          const bKey = `stale-${item.phone}|${t.id}`;
          return (
            <div key={t.id} style={{ marginTop: 6, fontSize: 12.5 }}>
              <button type="button" className="btn btn-sm btn-primary" disabled={Boolean(busy[bKey])} onClick={() => onClearStale(item, t)}>
                {busy[bKey] ? "Clearing…" : `Clear this cell from ${t.name}`}
              </button>{" "}
              <span style={{ color: "#697386" }}>He is at {item.context[0]?.name} now, so {t.name} loses his number and goes back to needing its own coach's cell.</span>
            </div>
          );
        })}

      {trace && !dep && <div style={{ fontSize: 12.5, color: "#697386", marginTop: 6 }}>No departed-coach record was found for this number.</div>}
      {trace && dep && (
        <div style={{ marginTop: 6 }}>
          <div style={{ fontSize: 12.5, color: "#697386" }}>
            Looking for <strong>{[dep.first, dep.last].filter(Boolean).join(" ")}</strong>, head coach at {dep.school} until {dep.turnover_at ? String(dep.turnover_at).slice(0, 10) : "recently"}. {dep.school} now has {[dep.current_first, dep.current_last].filter(Boolean).join(" ") || "no coach"} on file
            {stillOnOld ? ", with HIS number still on that record." : "."}
          </div>
          {trace.candidates.length === 0 && (
            <div style={{ fontSize: 12.5, marginTop: 4 }}>Nobody with that name is head coach at any other school in the database. Try "Check the web", or text him.</div>
          )}
          {trace.candidates.map((c) => {
            const st = LEVEL_STYLE[c.level] || LEVEL_STYLE.possible;
            return (
              <div key={c.id} style={{ marginTop: 6, padding: "6px 8px", background: "#fff", border: "1px solid #dde1e7", borderRadius: 7 }}>
                <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                  <strong style={{ fontSize: 13 }}>
                    {c.first} {c.last}
                  </strong>
                  <span style={{ fontSize: 13 }}>
                    at {c.name} ({c.city}, {c.state})
                  </span>
                  <Link href={`/schools/${c.id}`} target="_blank" rel="noopener noreferrer" style={{ fontSize: 12 }}>
                    Open profile
                  </Link>
                  <span className="badge" style={{ color: st.color, background: `${st.color}1a`, fontWeight: 600 }}>
                    {st.label}
                  </span>
                </div>
                <div style={{ fontSize: 12, color: "#697386" }}>Cell on file there: {c.cell_on_file ? fmtCell(c.cell_on_file) : "(none)"}</div>
                <ul style={{ margin: "4px 0 4px 18px", padding: 0, fontSize: 12, color: "#444" }}>
                  {c.reasons.map((r) => (
                    <li key={r}>{r}</li>
                  ))}
                  {c.warnings.map((w) => (
                    <li key={w} style={{ color: "#8a6100" }}>
                      {w}
                    </li>
                  ))}
                </ul>
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                  {moveButton(c, `m-${c.id}`)}
                  <button type="button" className="btn btn-sm" disabled={Boolean(busy[`nothim-${item.phone}|${c.id}`])} onClick={() => onNotHim(item, c)}>
                    Not him
                  </button>
                </div>
              </div>
            );
          })}
          {trace.candidates.length > 0 && stillOnOld && (
            <label style={{ display: "flex", gap: 6, alignItems: "center", fontSize: 12.5, marginTop: 6 }}>
              <input type="checkbox" checked={clearOld} onChange={(e) => setClearOld(e.target.checked)} />
              Also clear his number from {oldName} (it is the wrong coach's cell there now)
            </label>
          )}
        </div>
      )}

      {web && (
        <div style={{ marginTop: 8, padding: "6px 8px", background: "#fff", border: "1px solid #dde1e7", borderRadius: 7, fontSize: 12.5 }}>
          <strong>Web check:</strong>{" "}
          {!web.found ? (
            <span>{web.evidence || "Nothing clear found."} Nothing was changed.</span>
          ) : (
            <>
              <span>
                {web.school_name} ({web.city}, {web.state}) · confidence {web.confidence}.
              </span>{" "}
              <span style={{ color: "#444" }}>{web.evidence}</span>{" "}
              {web.source_url && (
                <a href={web.source_url} target="_blank" rel="noopener noreferrer">
                  Source
                </a>
              )}
              {web.matches && web.matches.length > 0 ? (
                web.matches.map((m) => (
                  <div key={m.id} style={{ marginTop: 4 }}>
                    In your database: <strong>{m.name}</strong> ({m.city}, {m.state}) · coach on file {[m.first, m.last].filter(Boolean).join(" ") || "(none)"} · cell {m.cell_on_file ? fmtCell(m.cell_on_file) : "(none)"}{" "}
                    {moveButton(m, `w-${m.id}`)}
                  </div>
                ))
              ) : (
                <div style={{ marginTop: 4, color: "#697386" }}>That school was not found in your database by name. Use the search below.</div>
              )}
            </>
          )}
          <div style={{ color: "#697386", marginTop: 4 }}>The web check is a lead, not proof. Confirm it with the source or a text before you move the cell.</div>
        </div>
      )}

      {item.type !== "moved" && (
        <div style={{ marginTop: 8 }}>
          <div style={{ fontSize: 12, color: "#697386", marginBottom: 4 }}>He told you a school? Search for it and move his cell there:</div>
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
            <input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="School name"
              aria-label="Search for the school he coaches at now"
              style={{ border: "1px solid #dde1e7", borderRadius: 7, padding: "5px 8px", width: 200 }}
            />
            <button
              type="button"
              className="btn btn-sm"
              disabled={searching || q.trim().length < 3}
              onClick={async () => {
                setSearching(true);
                try {
                  setFound(await onSearch(q.trim(), dep ? dep.state : item.targets[0]?.state));
                } finally {
                  setSearching(false);
                }
              }}
            >
              {searching ? "Searching…" : "Search"}
            </button>
          </div>
          {found &&
            (found.length === 0 ? (
              <div style={{ fontSize: 12.5, color: "#697386", marginTop: 4 }}>No open school found with that name in that state. Try fewer words.</div>
            ) : (
              found.map((m) => (
                <div key={m.id} style={{ marginTop: 4, fontSize: 12.5 }}>
                  <strong>{m.name}</strong> ({m.city}, {m.state}) · coach on file {[m.first, m.last].filter(Boolean).join(" ") || "(none)"} · cell {m.cell_on_file ? fmtCell(m.cell_on_file) : "(none)"} {moveButton(m, `s-${m.id}`)}
                </div>
              ))
            ))}
        </div>
      )}
    </div>
  );
}

function PhoneCard({ item, stage, onMarkHandled, onKeepOpen, trace, traceBusy, web, webBusy, onTrace, onWeb, onFollow, onNotHim, onClearStale, onSearch, draft, forms, busy, errorMap, copied, onDraft, onCopy, onStatus, onForm, onSave, formOpen, onToggleForm }) {
  const msg = draft ?? buildMessage(item, trace);
  const smsHref = `sms:+1${item.phone}?body=${encodeURIComponent(msg)}`;
  const isBusy = Boolean(busy[item.key]);
  const statusLabel = { texted: "Texted", replied: "Replied", no_answer: "No answer", wrong_number: "Wrong number", skip: "Skipped" }[item.status] || "";
  const showForm = formOpen || stage === "replied";
  return (
    <div data-place-row={item.key} className="card" style={{ marginBottom: 10, padding: "12px 14px" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          <strong style={{ fontSize: 18 }}>{fmtPhone(item.phone)}</strong>
          <button type="button" className="btn btn-sm" onClick={() => onCopy(`num-${item.key}`, fmtPhone(item.phone))}>
            {copied === `num-${item.key}` ? "Copied!" : "Copy number"}
          </button>
          <span className="badge" style={{ color: TYPE_COLOR[item.type], background: `${TYPE_COLOR[item.type]}1a`, fontWeight: 600 }}>
            {TYPE_LABEL[item.type]}
          </span>
        </div>
        {statusLabel && (
          <span className="badge" style={{ color: "#2f5fa8", background: "#2f5fa81a", fontWeight: 600 }}>
            {statusLabel}
            {item.status === "texted" && item.texted_at ? ` ${daysAgo(item.texted_at)}` : ""}
          </span>
        )}
      </div>

      <div style={{ fontSize: 12.5, color: "#697386", margin: "6px 0 8px" }}>{whyLine(item)}</div>

      {item.auto_closed && (
        <div style={{ fontSize: 12.5, color: "#1e7145", fontWeight: 600, margin: "0 0 8px" }}>
          ✓ Handled automatically: {item.auto_closed.text} {item.auto_closed.at ? `(${dayOf(item.auto_closed.at)})` : ""}
          {item.auto_closed.source ? <span style={{ fontWeight: 400, color: "#697386" }}> · {item.auto_closed.source}</span> : null}
        </div>
      )}
      {item.looks_handled && !item.auto_closed && !item.all_saved && (
        <div style={{ margin: "0 0 8px", padding: "6px 9px", background: "#fff8e8", border: "1px solid #ecd9a6", borderRadius: 8, fontSize: 12.5 }}>
          <strong style={{ color: "#8a6100" }}>Looks handled.</strong> {item.looks_handled.text}
          {item.looks_handled.at ? ` (${dayOf(item.looks_handled.at)})` : ""}
          {item.looks_handled.source ? <span style={{ color: "#697386" }}> · {item.looks_handled.source}</span> : null}
          <div style={{ display: "flex", gap: 8, marginTop: 6, flexWrap: "wrap" }}>
            <button type="button" className="btn btn-sm btn-primary" disabled={isBusy} onClick={() => onMarkHandled(item)}>
              Mark handled
            </button>
            <button type="button" className="btn btn-sm" disabled={isBusy} onClick={() => onKeepOpen(item)}>
              Keep it on my list
            </button>
          </div>
        </div>
      )}

      {item.targets.map((t) => (
        <div key={t.id} style={{ fontSize: 13, padding: "4px 0", borderTop: "1px solid #eef0f3" }}>
          <strong>{t.name}</strong> <span style={{ color: "#697386" }}>· {t.city}, {t.state}</span>{" "}
          <Link href={`/schools/${t.id}`} target="_blank" rel="noopener noreferrer" style={{ fontSize: 12 }}>
            Open profile
          </Link>
          <div style={{ fontSize: 12.5, color: "#697386" }}>
            Coach on file: {[t.first, t.last].filter(Boolean).join(" ") || "(none)"} · Cell on file: {t.cell_on_file ? fmtCell(t.cell_on_file) : "(none)"}
            {t.saved_at ? <span style={{ color: "#1e7145", fontWeight: 600 }}> · ✓ saved {daysAgo(t.saved_at)}</span> : null}
          </div>
        </div>
      ))}
      {item.context.map((c) => (
        <div key={c.id} style={{ fontSize: 12.5, color: "#1e7145", padding: "2px 0" }}>
          Now live at: <strong>{c.name}</strong> ({c.city}, {c.state}) · coach on file {[c.first, c.last].filter(Boolean).join(" ") || "(none)"}
        </div>
      ))}

      {(item.type === "departed" || item.type === "moved") && (
        <TracePanel
          item={item}
          trace={trace}
          traceBusy={traceBusy}
          web={web}
          webBusy={webBusy}
          busy={busy}
          onTrace={onTrace}
          onWeb={onWeb}
          onFollow={onFollow}
          onNotHim={onNotHim}
          onClearStale={onClearStale}
          onSearch={onSearch}
        />
      )}

      <div style={{ marginTop: 8 }}>
        <textarea
          value={msg}
          onChange={(e) => onDraft(item.key, e.target.value)}
          rows={4}
          style={{ width: "100%", border: "1px solid #dde1e7", borderRadius: 8, padding: "8px 10px", fontSize: 13, fontFamily: "inherit", resize: "vertical" }}
          aria-label={`Message to ${fmtPhone(item.phone)}`}
        />
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 6, alignItems: "center" }}>
          <a href={smsHref} className="btn btn-sm btn-gold" style={{ textDecoration: "none" }}>
            Text it
          </a>
          <button type="button" className="btn btn-sm" onClick={() => onCopy(`msg-${item.key}`, msg)}>
            {copied === `msg-${item.key}` ? "Copied!" : "Copy message"}
          </button>
          <span style={{ color: "#c5cad3" }}>|</span>
          {stage === "to_text" && (
            <button type="button" className="btn btn-sm btn-primary" disabled={isBusy} onClick={() => onStatus(item, "texted")}>
              I texted this
            </button>
          )}
          {stage !== "to_text" && stage !== "done" && (
            <button type="button" className="btn btn-sm" disabled={isBusy} onClick={() => onStatus(item, "reset")}>
              Back to "To text"
            </button>
          )}
          {(stage === "to_text" || stage === "waiting") && (
            <>
              <button type="button" className="btn btn-sm" disabled={isBusy} onClick={() => onStatus(item, "no_answer")}>
                No answer
              </button>
              <button type="button" className="btn btn-sm" disabled={isBusy} onClick={() => onStatus(item, "wrong_number")}>
                Wrong number
              </button>
              <button type="button" className="btn btn-sm" disabled={isBusy} onClick={() => onStatus(item, "skip")}>
                Skip
              </button>
            </>
          )}
          {stage !== "done" && stage !== "replied" && (
            <button type="button" className="btn btn-sm" onClick={() => onToggleForm(item.key)}>
              {formOpen ? "Hide reply form" : "They replied: enter it"}
            </button>
          )}
        </div>
      </div>

      {errorMap[item.key] && (
        <div className="notice danger" style={{ marginTop: 8, fontSize: 12.5 }}>
          {errorMap[item.key]}
        </div>
      )}

      {showForm && stage !== "done" && (
        <div style={{ marginTop: 10, padding: "8px 10px", background: "#f7f8fa", border: "1px solid #dde1e7", borderRadius: 8 }}>
          <div style={{ fontSize: 12, color: "#697386", marginBottom: 6 }}>
            Type what they told you. The first and last name start as the coach on file; change them only if the coach is different. Changing the name flags that school for an email check, because the email on file may belong to the old coach.
          </div>
          {item.targets
            .filter((t) => !t.saved_at)
            .map((t) => {
              const fk = `${item.phone}|${t.id}`;
              const f = forms[fk] || { first: t.first, last: t.last, cell: "" };
              const bKey = `save-${fk}`;
              return (
                <div key={t.id} style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", marginBottom: 6 }}>
                  <span style={{ fontSize: 12.5, minWidth: 160 }}>
                    <strong>{t.name}</strong>
                  </span>
                  <input
                    value={f.first}
                    onChange={(e) => onForm(fk, { ...f, first: e.target.value })}
                    placeholder="Coach first name"
                    aria-label={`Head coach first name at ${t.name}`}
                    style={{ border: "1px solid #dde1e7", borderRadius: 7, padding: "5px 8px", width: 130 }}
                  />
                  <input
                    value={f.last}
                    onChange={(e) => onForm(fk, { ...f, last: e.target.value })}
                    placeholder="Coach last name"
                    aria-label={`Head coach last name at ${t.name}`}
                    style={{ border: "1px solid #dde1e7", borderRadius: 7, padding: "5px 8px", width: 130 }}
                  />
                  <input
                    value={f.cell}
                    onChange={(e) => onForm(fk, { ...f, cell: e.target.value })}
                    placeholder="New coach's cell"
                    aria-label={`New head coach cell at ${t.name}`}
                    style={{ border: "1px solid #dde1e7", borderRadius: 7, padding: "5px 8px", width: 150 }}
                  />
                  <button type="button" className="btn btn-sm btn-primary" disabled={Boolean(busy[bKey])} onClick={() => onSave(item, t, f, false)}>
                    {busy[bKey] ? "Saving…" : "Save to school"}
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={Boolean(busy[bKey])}
                    title="Use when they confirm the cell on file is right for the current coach"
                    onClick={() => onSave(item, t, f, true)}
                  >
                    Number is right
                  </button>
                </div>
              );
            })}
        </div>
      )}
    </div>
  );
}

export default function TextOutreachPage() {
  const supabase = getSupabaseBrowserClient();
  const { profile } = useAuth();
  const canReview = profile?.role === "verifier" || profile?.role === "sysadmin";

  const [savedPlace] = useState(() => readPlace(PLACE_KEY));
  const restoreRef = useRef(savedPlace ? { anchorId: savedPlace.anchorId ?? null, anchorTop: savedPlace.anchorTop || 0, scrollY: savedPlace.scrollY || 0 } : null);
  const scrollRef = useRef({ scrollY: 0, anchorId: null, anchorTop: 0 });

  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [tab, setTab] = useState(TABS.some((t) => t.key === savedPlace?.tab) ? savedPlace.tab : "to_text");
  const [typeFilter, setTypeFilter] = useState(TYPES.some((t) => t.key === savedPlace?.typeFilter) ? savedPlace.typeFilter : "all");
  const [stateFilter, setStateFilter] = useState(typeof savedPlace?.stateFilter === "string" ? savedPlace.stateFilter : "all");
  const [search, setSearch] = useState(typeof savedPlace?.search === "string" ? savedPlace.search : "");
  const [shown, setShown] = useState(Number(savedPlace?.shown) > 0 ? Number(savedPlace.shown) : PAGE_SIZE);
  const [drafts, setDrafts] = useState({});
  const [forms, setForms] = useState({});
  const [busy, setBusy] = useState({});
  const [errorMap, setErrorMap] = useState({});
  const [copied, setCopied] = useState("");
  const [openForms, setOpenForms] = useState({});
  const [resumedNote, setResumedNote] = useState(false);
  const [traces, setTraces] = useState({}); // phone -> { departed, candidates }
  const [traceBusy, setTraceBusy] = useState({});
  const [webRes, setWebRes] = useState({});
  const [webBusy, setWebBusy] = useState({});
  const [scan, setScan] = useState({ running: false, done: 0, total: 0, note: "" });
  const [bulk, setBulk] = useState({ phase: "idle", data: null, error: "" });
  const [bulkHandled, setBulkHandled] = useState({ running: false, note: "" });
  const scanStop = useRef(false);
  const copyTimer = useRef(null);
  useEffect(() => () => clearTimeout(copyTimer.current), []);

  const authedFetch = useCallback(
    async (url, init = {}) => {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      return fetch(url, { ...init, headers: { ...(init.headers || {}), Authorization: `Bearer ${session?.access_token}`, "Content-Type": "application/json" } });
    },
    [supabase]
  );

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const res = await authedFetch("/api/admin/text-outreach");
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Could not load the list.");
      setItems(json.items || []);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, [authedFetch]);

  useEffect(() => {
    if (canReview) load();
  }, [canReview, load]);

  // ---- filters ----
  const stateOptions = useMemo(() => Array.from(new Set(items.flatMap((i) => i.targets.map((t) => t.state)))).sort(), [items]);
  const base = useMemo(() => {
    const q = search.trim().toLowerCase();
    return items.filter((i) => {
      if (typeFilter !== "all" && i.type !== typeFilter) return false;
      if (stateFilter !== "all" && !i.targets.some((t) => t.state === stateFilter)) return false;
      if (q) {
        const hay = [i.phone, fmtPhone(i.phone), ...i.targets.flatMap((t) => [t.name, t.city, t.first, t.last, t.departed_name]), ...i.context.map((c) => c.name)].filter(Boolean).join(" ").toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [items, typeFilter, stateFilter, search]);
  const foundItems = useMemo(() => base.filter((i) => i.type === "departed" && stageOf(i) !== "done" && topGood(traces[i.phone])), [base, traces]);
  const counts = useMemo(() => {
    const c = { found: foundItems.length, to_text: 0, waiting: 0, replied: 0, parked: 0, handled: 0, done: 0 };
    base.forEach((i) => {
      c[stageOf(i)] += 1;
    });
    return c;
  }, [base, foundItems]);
  const rows = useMemo(() => (tab === "found" ? foundItems : base.filter((i) => stageOf(i) === tab)), [base, tab, foundItems]);
  const bulkMoves = useMemo(
    () =>
      foundItems
        .filter((i) => bulkEligible(i, traces[i.phone]))
        .map((i) => ({ phone: i.phone, from_school_id: traces[i.phone].departed.school_id, to_school_id: topGood(traces[i.phone]).id })),
    [foundItems, traces]
  );

  const totals = useMemo(() => {
    const t = { all: items.length, texted: 0, done: 0 };
    items.forEach((i) => {
      const s = stageOf(i);
      if (s === "done") t.done += 1;
      if (s !== "to_text") t.texted += 1;
    });
    return t;
  }, [items]);

  // ---- remember where I am (see lib/rememberPlace.js) ----
  const placeRef = useRef({});
  placeRef.current = { tab, typeFilter, stateFilter, search, shown };
  const saveSoon = useCallback(() => {
    if (restoreRef.current) return;
    scrollRef.current = captureScrollAnchor();
    writePlace(PLACE_KEY, { ...placeRef.current, ...scrollRef.current });
  }, []);
  useEffect(() => {
    const t = setTimeout(saveSoon, 250);
    return () => clearTimeout(t);
  }, [tab, typeFilter, stateFilter, search, shown, saveSoon]);
  useEffect(() => {
    let t = null;
    function onScroll() {
      clearTimeout(t);
      t = setTimeout(saveSoon, 200);
    }
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      window.removeEventListener("scroll", onScroll);
      clearTimeout(t);
    };
  }, [saveSoon]);
  useEffect(() => {
    if (!restoreRef.current) return undefined;
    const t = setTimeout(() => {
      restoreRef.current = null;
    }, 15000);
    return () => clearTimeout(t);
  }, []);
  useEffect(() => {
    const r = restoreRef.current;
    if (!r || loading) return;
    restoreRef.current = null;
    // Show the "picked up where you left off" note when anything beyond the default view came back.
    if (r.anchorId !== null || r.scrollY > 0 || tab !== "to_text" || typeFilter !== "all" || stateFilter !== "all" || search) setResumedNote(true);
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        restoreScrollAnchor(r);
        saveSoon();
      })
    );
  }, [loading, saveSoon, tab, typeFilter, stateFilter, search]);

  function startFresh() {
    setTab("to_text");
    setTypeFilter("all");
    setStateFilter("all");
    setSearch("");
    setShown(PAGE_SIZE);
    setResumedNote(false);
    clearPlace(PLACE_KEY);
    window.scrollTo(0, 0);
  }
  function changeFilter(setter) {
    return (v) => {
      setter(v);
      setShown(PAGE_SIZE);
    };
  }

  // ---- actions ----
  function copyText(key, text) {
    const done = () => {
      setCopied(key);
      clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setCopied(""), 1500);
    };
    try {
      navigator.clipboard.writeText(text).then(done, done);
    } catch (_) {
      done();
    }
  }
  const setBusyFlag = (k, v) => setBusy((p) => ({ ...p, [k]: v }));
  const setErr = (k, msg) => setErrorMap((p) => ({ ...p, [k]: msg }));

  async function setStatus(item, status) {
    setBusyFlag(item.key, true);
    setErr(item.key, "");
    try {
      const res = await authedFetch("/api/admin/text-outreach", { method: "POST", body: JSON.stringify({ action: "status", phone: item.phone, school_ids: item.targets.map((t) => t.id), status }) });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Could not save.");
      setItems((prev) => prev.map((i) => (i.key === item.key ? { ...i, status: json.status, texted_at: json.texted_at || (status === "texted" ? new Date().toISOString() : i.texted_at) } : i)));
    } catch (err) {
      setErr(item.key, err.message);
    } finally {
      setBusyFlag(item.key, false);
    }
  }

  async function saveSchool(item, target, form, confirmOnly) {
    const bKey = `save-${item.phone}|${target.id}`;
    setBusyFlag(bKey, true);
    setErr(item.key, "");
    try {
      const res = await authedFetch("/api/admin/text-outreach", {
        method: "POST",
        body: JSON.stringify({ action: "save", phone: item.phone, school_id: target.id, first_name: form.first, last_name: form.last, cell: form.cell, confirm_only: confirmOnly }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Could not save.");
      setItems((prev) =>
        prev.map((i) => {
          if (i.key !== item.key) return i;
          const targets = i.targets.map((t) =>
            t.id === target.id
              ? {
                  ...t,
                  saved_at: json.saved_at,
                  first: confirmOnly ? t.first : form.first || t.first,
                  last: confirmOnly ? t.last : form.last || t.last,
                  cell_on_file: confirmOnly ? t.cell_on_file : form.cell || t.cell_on_file,
                }
              : t
          );
          return { ...i, targets, status: i.status || "replied", all_saved: targets.every((t) => t.saved_at) };
        })
      );
    } catch (err) {
      setErr(item.key, err.message);
    } finally {
      setBusyFlag(bKey, false);
    }
  }


  // ---- follow the coach ----
  async function postJson(body) {
    const res = await authedFetch("/api/admin/text-outreach", { method: "POST", body: JSON.stringify(body) });
    const json = await res.json().catch(() => ({}));
    return { res, json };
  }

  async function traceItems(phones) {
    const { res, json } = await postJson({ action: "trace", phones });
    if (!res.ok) throw new Error(json.error || "Could not look that up.");
    setTraces((p) => ({ ...p, ...(json.traces || {}) }));
  }

  async function traceOne(item) {
    setTraceBusy((p) => ({ ...p, [item.phone]: true }));
    setErr(item.key, "");
    try {
      await traceItems([item.phone]);
    } catch (err) {
      setErr(item.key, err.message);
    } finally {
      setTraceBusy((p) => ({ ...p, [item.phone]: false }));
    }
  }

  async function webOne(item) {
    setWebBusy((p) => ({ ...p, [item.phone]: true }));
    setErr(item.key, "");
    try {
      const { res, json } = await postJson({ action: "trace_web", phone: item.phone });
      if (!res.ok) throw new Error(json.error || "The web check did not work.");
      setWebRes((p) => ({ ...p, [item.phone]: json }));
    } catch (err) {
      setErr(item.key, err.message);
    } finally {
      setWebBusy((p) => ({ ...p, [item.phone]: false }));
    }
  }

  function markFollowed(item, toSchool, savedAt) {
    setItems((prev) =>
      prev.map((i) =>
        i.key !== item.key
          ? i
          : { ...i, status: "replied", all_saved: true, followed_to: { id: toSchool.id, name: toSchool.name, city: toSchool.city, state: toSchool.state }, targets: i.targets.map((t) => ({ ...t, saved_at: savedAt })) }
      )
    );
  }

  async function followCoach(item, cand, opts) {
    const bKey = `follow-${item.phone}|${cand.id}`;
    setBusyFlag(bKey, true);
    setErr(item.key, "");
    try {
      const tr = traces[item.phone];
      const fromId = tr && tr.departed ? tr.departed.school_id : item.targets[0].id;
      const { res, json } = await postJson({ action: "follow", phone: item.phone, from_school_id: fromId, to_school_id: cand.id, clear_old: Boolean(opts.clear_old), overwrite: Boolean(opts.overwrite) });
      if (!res.ok) throw new Error(json.error || "Could not move the cell.");
      markFollowed(item, cand, json.saved_at || new Date().toISOString());
    } catch (err) {
      setErr(item.key, err.message);
    } finally {
      setBusyFlag(bKey, false);
    }
  }

  async function clearStale(item, target) {
    const bKey = `stale-${item.phone}|${target.id}`;
    setBusyFlag(bKey, true);
    setErr(item.key, "");
    try {
      const { res, json } = await postJson({ action: "clear_stale", phone: item.phone, school_id: target.id });
      if (!res.ok) throw new Error(json.error || "Could not clear it.");
      const now = json.saved_at || new Date().toISOString();
      setItems((prev) =>
        prev.map((i) => {
          if (i.key !== item.key) return i;
          const targets = i.targets.map((t) => (t.id === target.id ? { ...t, saved_at: now, cell_on_file: "" } : t));
          const ctx = i.context[0];
          return { ...i, targets, status: i.status || "replied", all_saved: targets.every((t) => t.saved_at), followed_to: ctx ? { id: ctx.id, name: ctx.name, city: ctx.city, state: ctx.state } : i.followed_to };
        })
      );
    } catch (err) {
      setErr(item.key, err.message);
    } finally {
      setBusyFlag(bKey, false);
    }
  }

  async function notHim(item, cand) {
    const bKey = `nothim-${item.phone}|${cand.id}`;
    setBusyFlag(bKey, true);
    try {
      const { res, json } = await postJson({ action: "not_him", phone: item.phone, school_id: cand.id });
      if (!res.ok) throw new Error(json.error || "Could not save that.");
      setTraces((p) => {
        const t = p[item.phone];
        if (!t) return p;
        return { ...p, [item.phone]: { ...t, candidates: t.candidates.filter((c) => c.id !== cand.id) } };
      });
    } catch (err) {
      setErr(item.key, err.message);
    } finally {
      setBusyFlag(bKey, false);
    }
  }

  async function searchSchools(q, state) {
    const { res, json } = await postJson({ action: "school_search", q, state });
    if (!res.ok) return [];
    return json.schools || [];
  }

  // ---- already-handled cleanup ----
  function applyHandled(keys, savedAt) {
    const set = new Set(keys);
    setItems((prev) => prev.map((i) => (set.has(i.key) ? { ...i, status: i.status || "replied", all_saved: true, looks_handled: null, targets: i.targets.map((t) => ({ ...t, saved_at: savedAt })) } : i)));
  }

  async function markHandled(item) {
    setBusyFlag(item.key, true);
    setErr(item.key, "");
    try {
      const { res, json } = await postJson({ action: "mark_handled", items: [{ phone: item.phone, school_ids: item.targets.map((t) => t.id), kind: item.looks_handled?.kind }] });
      if (!res.ok) throw new Error(json.error || "Could not save that.");
      applyHandled([item.key], json.saved_at || new Date().toISOString());
    } catch (err) {
      setErr(item.key, err.message);
    } finally {
      setBusyFlag(item.key, false);
    }
  }

  async function keepOpen(item) {
    setBusyFlag(item.key, true);
    setErr(item.key, "");
    try {
      const { res, json } = await postJson({ action: "keep_open", phone: item.phone, school_ids: item.targets.map((t) => t.id) });
      if (!res.ok) throw new Error(json.error || "Could not save that.");
      setItems((prev) => prev.map((i) => (i.key === item.key ? { ...i, looks_handled: null, keep: true } : i)));
    } catch (err) {
      setErr(item.key, err.message);
    } finally {
      setBusyFlag(item.key, false);
    }
  }

  async function markAllHandled() {
    const list = rows.filter((i) => i.looks_handled);
    if (list.length === 0) return;
    setBulkHandled({ running: true, note: "" });
    let done = 0;
    try {
      for (let i = 0; i < list.length; i += 200) {
        const part = list.slice(i, i + 200);
        const { res, json } = await postJson({ action: "mark_handled", items: part.map((it) => ({ phone: it.phone, school_ids: it.targets.map((t) => t.id), kind: it.looks_handled?.kind })) });
        if (!res.ok) throw new Error(json.error || "Could not save those.");
        applyHandled(part.map((it) => it.key), json.saved_at || new Date().toISOString());
        done += part.length;
      }
      setBulkHandled({ running: false, note: `Marked ${n(done)} handled.` });
    } catch (err) {
      setBulkHandled({ running: false, note: `Stopped after ${n(done)}: ${err.message}` });
    }
  }

  // Look up every departed coach that has not been looked up yet, 25 numbers at a time.
  async function scanAll() {
    const todo = base.filter((i) => i.type === "departed" && stageOf(i) !== "done" && !traces[i.phone]).map((i) => i.phone);
    if (todo.length === 0) {
      setScan({ running: false, done: 0, total: 0, note: "Everything on this list has already been looked up." });
      return;
    }
    scanStop.current = false;
    setScan({ running: true, done: 0, total: todo.length, note: "" });
    let done = 0;
    try {
      for (let i = 0; i < todo.length; i += 25) {
        if (scanStop.current) break;
        await traceItems(todo.slice(i, i + 25));
        done += Math.min(25, todo.length - i);
        setScan({ running: true, done, total: todo.length, note: "" });
      }
      setScan({ running: false, done, total: todo.length, note: scanStop.current ? "Stopped. You can start it again any time." : "Done looking everyone up." });
    } catch (err) {
      setScan({ running: false, done, total: todo.length, note: `Stopped: ${err.message}` });
    }
  }

  async function bulkPreview() {
    setBulk({ phase: "working", data: null, error: "" });
    try {
      const { res, json } = await postJson({ action: "follow_bulk", moves: bulkMoves.slice(0, 60), dry_run: true });
      if (!res.ok) throw new Error(json.error || "Could not check these.");
      setBulk({ phase: "preview", data: json, error: "" });
    } catch (err) {
      setBulk({ phase: "idle", data: null, error: err.message });
    }
  }

  async function bulkApply() {
    const okMoves = (bulk.data?.results || []).filter((r) => r.ok).map((r) => ({ phone: r.phone, from_school_id: r.from_school_id, to_school_id: r.to_school_id }));
    if (okMoves.length === 0) return;
    setBulk((b) => ({ ...b, phase: "working" }));
    try {
      const { res, json } = await postJson({ action: "follow_bulk", moves: okMoves, dry_run: false });
      if (!res.ok) throw new Error(json.error || "Could not apply these.");
      setBulk({ phase: "done", data: json, error: "" });
      await load();
    } catch (err) {
      setBulk({ phase: "idle", data: null, error: err.message });
    }
  }

  if (!canReview) {
    return (
      <div className="view">
        <div className="notice danger">Only verification staff or a system admin can open Text Outreach.</div>
      </div>
    );
  }

  const pctDone = totals.all > 0 ? Math.round((totals.done / totals.all) * 100) : 0;

  return (
    <div className="view">
      <Link href="/admin" className="btn btn-sm" style={{ marginBottom: 12, display: "inline-flex" }}>
        ← Back to Admin
      </Link>
      <div className="view-header">
        <div>
          <h1>Text Outreach</h1>
          <p>
            Every coach number worth a text, in the order that gets answers fastest: the same number at two schools first, then coaches who moved, then departed coaches. Send the message, type the reply into the
            card, and it saves to the school.
          </p>
        </div>
      </div>

      {error && (
        <div className="notice danger" style={{ marginBottom: 14 }}>
          {error}{" "}
          <button type="button" className="btn btn-sm" onClick={load}>
            Try again
          </button>
        </div>
      )}

      {loading ? (
        <div className="empty-state">Loading the list…</div>
      ) : (
        <>
          <div className="card" style={{ marginBottom: 12, padding: "10px 14px" }}>
            <div style={{ fontSize: 14 }}>
              <strong>{n(totals.all)}</strong> numbers on the list · <strong>{n(totals.texted)}</strong> texted · <strong>{n(totals.done)}</strong> finished ({pctDone}%)
            </div>
            <div style={{ height: 8, background: "#e8ebf0", borderRadius: 6, marginTop: 6, overflow: "hidden" }}>
              <div style={{ width: `${pctDone}%`, height: "100%", background: "#1e7145" }} />
            </div>
          </div>

          {resumedNote && (
            <div style={{ fontSize: 12, color: "#697386", marginBottom: 8, display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
              <span>↩ Picked up where you left off.</span>
              <button type="button" className="btn btn-sm" onClick={startFresh}>
                Start fresh
              </button>
              <button type="button" className="btn btn-sm" onClick={() => setResumedNote(false)}>
                Hide
              </button>
            </div>
          )}

          <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 10 }}>
            {TABS.map((t) => (
              <button
                key={t.key}
                type="button"
                className="btn btn-sm"
                onClick={() => changeFilter(setTab)(t.key)}
                style={tab === t.key ? { background: "#0b5fff", borderColor: "#0b5fff", color: "#fff" } : undefined}
              >
                {t.label} ({n(counts[t.key])})
              </button>
            ))}
          </div>
          <div className="card" style={{ marginBottom: 12, padding: "10px 14px", background: "#f2f7f4", border: "1px solid #cfe3d6" }}>
            <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center" }}>
              <strong style={{ fontSize: 13.5 }}>Follow the coach</strong>
              <span style={{ fontSize: 12.5, color: "#697386" }}>
                Finds where each departed coach is coaching now, so his cell can go with him instead of staying on the wrong school.
              </span>
            </div>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", marginTop: 8 }}>
              {!scan.running ? (
                <button type="button" className="btn btn-sm btn-primary" onClick={scanAll}>
                  Look up every departed coach
                </button>
              ) : (
                <button type="button" className="btn btn-sm" onClick={() => (scanStop.current = true)}>
                  Stop
                </button>
              )}
              {scan.total > 0 && (
                <span style={{ fontSize: 12.5 }}>
                  {n(scan.done)} of {n(scan.total)} looked up
                </span>
              )}
              {scan.note && <span style={{ fontSize: 12.5, color: "#697386" }}>{scan.note}</span>}
              <span style={{ fontSize: 12.5 }}>
                {n(foundItems.length)} found where he went · {n(bulkMoves.length)} strong matches ready to move
              </span>
              {bulkMoves.length > 0 && bulk.phase === "idle" && (
                <button type="button" className="btn btn-sm" onClick={bulkPreview}>
                  Preview the {n(Math.min(bulkMoves.length, 60))} strong matches
                </button>
              )}
              {bulk.phase === "working" && <span style={{ fontSize: 12.5 }}>Working…</span>}
            </div>
            {bulk.error && (
              <div className="notice danger" style={{ marginTop: 8, fontSize: 12.5 }}>
                {bulk.error}
              </div>
            )}
            {bulk.phase === "preview" && bulk.data && (
              <div style={{ marginTop: 8, fontSize: 12.5 }}>
                <div style={{ marginBottom: 4 }}>
                  <strong>Preview only. Nothing has changed yet.</strong> {bulk.data.results.filter((r) => r.ok).length} can move, {bulk.data.blocked} are blocked by a safety rule.
                </div>
                {bulk.data.results.map((r) => (
                  <div key={`${r.phone}-${r.to_school_id}`} style={{ padding: "2px 0", color: r.ok ? "#1e7145" : "#b3261e" }}>
                    {fmtPhone(r.phone)}: {r.plan?.from?.name} → {r.plan?.to?.name} ({r.plan?.to?.state})
                    {r.ok ? (r.plan.clear_on_old ? " · also clears the old school" : ` · ${r.plan.clear_old_reason || "old school left alone"}`) : ` · blocked: ${(r.errors || []).join(" ")}`}
                  </div>
                ))}
                <div style={{ display: "flex", gap: 8, marginTop: 6 }}>
                  <button type="button" className="btn btn-sm btn-primary" disabled={bulk.data.results.every((r) => !r.ok)} onClick={bulkApply}>
                    Apply the {bulk.data.results.filter((r) => r.ok).length} that can move
                  </button>
                  <button type="button" className="btn btn-sm" onClick={() => setBulk({ phase: "idle", data: null, error: "" })}>
                    Cancel
                  </button>
                </div>
              </div>
            )}
            {bulk.phase === "done" && bulk.data && (
              <div style={{ marginTop: 8, fontSize: 12.5, color: "#1e7145" }}>
                Moved {bulk.data.applied} cell{bulk.data.applied === 1 ? "" : "s"}.{bulk.data.blocked > 0 ? ` ${bulk.data.blocked} were blocked and left alone.` : ""}{" "}
                <button type="button" className="btn btn-sm" onClick={() => setBulk({ phase: "idle", data: null, error: "" })}>
                  OK
                </button>
              </div>
            )}
          </div>

          <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center", marginBottom: 12 }}>
            <label style={{ fontSize: 12.5 }}>
              Type:{" "}
              <select value={typeFilter} onChange={(e) => changeFilter(setTypeFilter)(e.target.value)} style={{ border: "1px solid #dde1e7", borderRadius: 7, padding: "5px 8px" }}>
                {TYPES.map((t) => (
                  <option key={t.key} value={t.key}>
                    {t.label}
                  </option>
                ))}
              </select>
            </label>
            <label style={{ fontSize: 12.5 }}>
              State:{" "}
              <select value={stateFilter} onChange={(e) => changeFilter(setStateFilter)(e.target.value)} style={{ border: "1px solid #dde1e7", borderRadius: 7, padding: "5px 8px" }}>
                <option value="all">All states</option>
                {stateOptions.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>
            </label>
            <input
              type="search"
              value={search}
              onChange={(e) => changeFilter(setSearch)(e.target.value)}
              placeholder="Search school, coach or number"
              style={{ border: "1px solid #dde1e7", borderRadius: 7, padding: "6px 9px", minWidth: 220 }}
            />
            <button type="button" className="btn btn-sm" onClick={load}>
              Refresh
            </button>
          </div>

          {tab === "handled" && rows.length > 0 && (
            <div className="card" style={{ marginBottom: 10, padding: "10px 14px", background: "#fff8e8", border: "1px solid #ecd9a6" }}>
              <div style={{ fontSize: 12.5, marginBottom: 6 }}>
                These numbers are no longer on the old school, so the problem the text was meant to solve looks fixed. Review a few, then close them all at once, or use "Keep it on my list" on any you still want to text.
              </div>
              <button type="button" className="btn btn-sm btn-primary" disabled={bulkHandled.running} onClick={markAllHandled}>
                {bulkHandled.running ? "Marking…" : `Mark all ${n(rows.length)} handled`}
              </button>{" "}
              {bulkHandled.note && <span style={{ fontSize: 12.5 }}>{bulkHandled.note}</span>}
            </div>
          )}
          {rows.length === 0 ? (
            <div className="empty-state">{tab === "to_text" ? "Nothing left to text with these filters." : tab === "found" ? "Nothing yet. Press \"Look up every departed coach\" above and the matches will show here." : "Nothing here yet."}</div>
          ) : (
            <>
              {rows.slice(0, shown).map((item) => (
                <PhoneCard
                  key={item.key}
                  item={item}
                  stage={stageOf(item)}
                  onMarkHandled={markHandled}
                  onKeepOpen={keepOpen}
                  trace={traces[item.phone]}
                  traceBusy={Boolean(traceBusy[item.phone])}
                  web={webRes[item.phone]}
                  webBusy={Boolean(webBusy[item.phone])}
                  onTrace={traceOne}
                  onWeb={webOne}
                  onFollow={followCoach}
                  onNotHim={notHim}
                  onClearStale={clearStale}
                  onSearch={searchSchools}
                  draft={drafts[item.key]}
                  forms={forms}
                  busy={busy}
                  errorMap={errorMap}
                  copied={copied}
                  formOpen={Boolean(openForms[item.key])}
                  onDraft={(k, v) => setDrafts((p) => ({ ...p, [k]: v }))}
                  onCopy={copyText}
                  onStatus={setStatus}
                  onForm={(k, v) => setForms((p) => ({ ...p, [k]: v }))}
                  onSave={saveSchool}
                  onToggleForm={(k) => setOpenForms((p) => ({ ...p, [k]: !p[k] }))}
                />
              ))}
              {rows.length > shown && (
                <button type="button" className="btn btn-sm" onClick={() => setShown((x) => x + PAGE_SIZE)}>
                  Show {Math.min(PAGE_SIZE, rows.length - shown)} more ({n(rows.length - shown)} left in this view)
                </button>
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}
