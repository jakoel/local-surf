// Selection check: for "top N / best / cheapest / latest" tasks, ask once whether the draft answer really lists the right
// items from the notes, and rewrite it from the right ones when it does not. A small local model often picks the wrong
// items from a long list (Reddit's top 5 once skipped the 360-point post); the data was in the notes, the choice was wrong.
// It costs one short model call (about 4 s) and only runs when there were more candidate lines than a typical answer needs.

import { state } from "./state.js";
import { chat } from "./llm.js";
import { notesText } from "./memory.js";
import { logEvent, clip } from "./logger.js";
import { ui } from "./bus.js";

const RANKING = /\b(top|best|cheapest|lowest|highest|most|largest|biggest|smallest|latest|newest|oldest|recent|rated|popular|first|worst)\b/i;
const MISSING = /not shown|not displayed|impossible|unable to|could not|cannot determine/i;

const countLines = (notes) => notes.reduce((n, x) => n + (x.lines ? x.lines.length : 1), 0);

export async function checkSelection(task, mem, report) {
  if (state.verify !== true || state.stop) return report;
  if (!RANKING.test(task) || countLines(mem.notes) < 4 || MISSING.test(report)) return report;
  const lines = notesText(mem.notes).split("\n").filter(Boolean); // "12. text (url)" - the number is the line number
  const prompt =
    "Task: " + task + "\nCandidate items (numbered lines taken from the pages):\n" + lines.join("\n") + "\n\nDraft answer:\n" + report.slice(0, 2500) +
    "\n\nDoes the draft list the items that best satisfy the task's ranking? Use the metric the task names (score, price, rating, ...). " +
    "If the task names no metric, the page's own order is the ranking, which is the numbering above. " +
    'Reply with JSON only: {"ok":true} if the draft is right, otherwise {"ok":false,"order":[line numbers of the correct items, best first],"why":"short reason"}.';
  let verdict;
  try {
    const data = await chat([{ role: "user", content: prompt }], true, { num_predict: 300, temperature: 0 }, { think: false });
    verdict = JSON.parse((data.message?.content || "").trim());
  } catch (e) {
    if (e.stopped) throw e;
    logEvent("selection_check", { ok: null, error: String(e.message || e).slice(0, 120) });
    return report;
  }
  if (verdict.ok !== false) { logEvent("selection_check", { ok: true }); return report; }
  const order = (Array.isArray(verdict.order) ? verdict.order : []).map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= lines.length);
  if (!order.length) { logEvent("selection_check", { ok: false, changed: false, why: clip(verdict.why, 200) }); return report; }
  ui.addMsg("step", "↻ rechecking the selection: " + String(verdict.why || "").slice(0, 120));
  const chosen = order.map((n) => lines[n - 1]).join("\n");
  try {
    const data = await chat([{ role: "user", content:
      "Task: " + task + "\nToday: " + new Date().toISOString().slice(0, 10) + "\nUse ONLY these items, in this order:\n" + chosen +
      "\n\nWrite the final answer: a numbered Markdown list of exactly these items, each with its key numbers and its link. Never guess a number; if a value is not in the item, write 'not shown'." }],
      false, { temperature: 0.1, num_predict: 1500 }, { think: false });
    const fixed = (data.message?.content || "").trim();
    if (fixed.length > 40) { logEvent("selection_check", { ok: false, changed: true, order, why: clip(verdict.why, 200) }); return fixed; }
  } catch (e) { if (e.stopped) throw e; }
  logEvent("selection_check", { ok: false, changed: false, why: clip(verdict.why, 200) });
  return report;
}
