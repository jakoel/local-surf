// Everything that talks to Ollama: chat call, prompt building, context accounting and compaction,
// fact extraction, and the forced final report. Parsing of the model's reply lives here too.

import { state, cfg, baseUrl } from "./state.js";
import { NUM_CTX, SYSTEM } from "./config.js";
import { logEvent, clip } from "./logger.js";
import { ui } from "./bus.js";
import { pageLine, logText, notesText, pageBlock } from "./memory.js";

// ---------- raw chat call ----------
// json: ask for format=json. extra: Ollama `options`. top: top-level fields such as { think }.
export async function chat(messages, json, extra = {}, top = {}) {
  const res = await fetch(baseUrl() + "/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: cfg.model.trim(),
      stream: false,
      keep_alive: "30m", // keep the model loaded between steps and runs
      ...top,
      ...(json ? { format: "json" } : {}),
      options: { num_ctx: NUM_CTX, temperature: 0.3, ...extra },
      messages
    })
  });
  if (!res.ok) throw new Error("Ollama HTTP " + res.status + (res.status === 403 ? " (start Ollama with OLLAMA_ORIGINS=moz-extension://*)" : ""));
  return res.json();
}

// ---------- parsing the model's reply ----------
export function parseAction(text) {
  const s = text.indexOf("{"), e = text.lastIndexOf("}");
  if (s < 0 || e < s) {
    if (text.trim()) return { tool: "finish", report: text.trim() }; // plain-text reply: treat it as the answer
    throw new Error("model did not return JSON");
  }
  const action = JSON.parse(text.slice(s, e + 1));
  if (!action.tool) {
    // chat-style JSON such as {"thought":..., "answer":...}: show the answer instead of failing
    const ans = [action.answer, action.report, action.response, action.reply, action.message, action.summary, action.text].find((v) => typeof v === "string" && v.trim());
    if (ans) return { tool: "finish", report: ans };
    throw new Error("JSON has no tool");
  }
  action.tool = String(action.tool).toLowerCase();
  return action;
}

// ---------- context accounting ----------
const msgChars = (msgs) => msgs.reduce((n, m) => n + m.content.length, 0);
const estTokens = (msgs) => Math.ceil(msgChars(msgs) / state.charsPerToken);

function showCtx(pct) {
  state.ctxPct = pct;
  ui.ctx(pct);
}

// ---------- prompt ----------
function buildMessages(task, mem, page, lastCap, pct) {
  const body =
    "Task: " + task +
    "\nToday: " + new Date().toISOString().slice(0, 10) +
    (mem.summary ? "\nProgress summary: " + mem.summary : "") +
    "\nNotes:\n" + (notesText(mem.notes) || "none") +
    "\nPages (never reopen; use read_section for unread sections):\n" + (mem.pages.map(pageLine).join("\n") || "none") +
    "\nRecent actions:\n" + logText(mem.log.slice(-6), lastCap) +
    "\nPage: " + pageBlock(page) +
    "\nContext used: " + pct + "%" + (pct >= 75 ? " - nearly full, write the final report from your notes now" : "");
  return [{ role: "system", content: SYSTEM }, ...state.history, { role: "user", content: body }];
}

// Replace the action log with a short model-written summary (notes and page list are kept).
async function compact(task, mem) {
  const before = state.ctxPct;
  const prompt =
    "Task: " + task +
    "\nOlder summary: " + (mem.summary || "none") +
    "\nActions and results:\n" + mem.log.map((e) => e.act + " -> " + e.res.slice(0, 500)).join("\n") +
    "\nNotes: " + (mem.notes.map((n) => n.text).join(" | ") || "none") +
    "\n\nWrite a compact progress summary in at most 120 words: what was searched, which pages were read, key facts found, what is still missing. Plain text only.";
  const data = await chat([{ role: "user", content: prompt }], false, { num_predict: 400 });
  const text = (data.message?.content || "").trim();
  if (text) { mem.summary = text.slice(0, 1200); mem.log = []; }
  logEvent("compact", { before_pct: before, summary: clip(mem.summary, 1200) });
  ui.addMsg("step", "🧹 context compacted (" + before + "% → summary)");
}

// ---------- one agent decision ----------
// Returns the parsed action. Throws an Error with .parse = true when the reply is unusable.
export async function askModel(task, mem, page, think) {
  let cap = 9000;
  let msgs = buildMessages(task, mem, page, cap, state.ctxPct);
  let pct = Math.round(estTokens(msgs) / NUM_CTX * 100);
  if (pct >= 65 && mem.log.length) {
    showCtx(pct);
    await compact(task, mem);
    msgs = buildMessages(task, mem, page, cap, pct);
    pct = Math.round(estTokens(msgs) / NUM_CTX * 100);
  }
  while (pct >= 88 && cap > 1000) { // hard fallback: shrink the newest result
    cap = Math.floor(cap / 2);
    msgs = buildMessages(task, mem, page, cap, pct);
    pct = Math.round(estTokens(msgs) / NUM_CTX * 100);
  }
  const t0 = performance.now();
  const data = await chat(msgs, true, {}, { think: !!think });
  const real = data.prompt_eval_count || 0;
  if (real > 200) { // learn the true chars-per-token ratio so the context meter and auto-summary stay accurate
    state.charsPerToken = Math.min(6, Math.max(2.5, state.charsPerToken * 0.5 + (msgChars(msgs) / real) * 0.5));
  }
  showCtx(Math.min(100, real ? Math.round(real / NUM_CTX * 100) : pct));
  const content = data.message?.content || "";
  logEvent("model", {
    ms: Math.round(performance.now() - t0), think: !!think, prompt_tokens: data.prompt_eval_count, cached_tokens: data.prompt_eval_cached_count,
    gen_tokens: data.eval_count, ctx_pct: state.ctxPct, chars_per_token: +state.charsPerToken.toFixed(2),
    thinking: clip(data.message?.thinking, 6000), output: clip(content, 3000), prompt: clip(msgs[msgs.length - 1].content, 4000)
  });
  try {
    return parseAction(content);
  } catch (e) {
    logEvent("parse_error", { message: e.message, output: clip(content, 3000) });
    e.parse = true;
    throw e;
  }
}

// ---------- helper model calls (no thinking, small outputs) ----------
// Keep only the task-relevant facts of a text, so the raw text never has to stay in the prompt.
export async function rememberFacts(mem, page, label, text, words = 60, links = []) {
  if (!text.trim()) return "";
  let facts = "";
  const known = mem.notes.slice(-2).map((n) => n.text.slice(0, 250)).join(" | ");
  try {
    const data = await chat([{
      role: "user",
      content: "Task: " + mem.task + "\nSource: " + page.title + " (" + label + ")\nText:\n" + text.slice(0, 6000) +
        (links.length ? "\nLinks on the page (title -> url): " + links.map((l) => l.t + " -> " + l.h).join("; ") : "") +
        (known ? "\nAlready noted (do not repeat): " + known : "") +
        "\n\nList only the facts in this text that help with the task, in at most " + words + " words, plain text. For products, posts or other list items give one short line each with the key numbers, A price, rating or stat belongs to the item title that comes BEFORE it in the text, never the one after; the text may start in the middle of an item, so ignore a leading fragment without a title. Add the item's url from the links when one matches. If nothing new helps, write: nothing relevant."
    }], false, { num_predict: Math.round(words * 4), temperature: 0.1 }, { think: false });
    facts = (data.message?.content || "").trim();
  } catch {}
  if (!facts) facts = text.slice(0, 300).replace(/\s+/g, " ");
  mem.notes.push({ text: page.id + " " + label + ": " + facts.slice(0, words * 8), url: page.url });
  logEvent("extract", { page: page.id, label, facts: clip(facts, 500) });
  ui.addMsg("step", "📝 " + page.id + " " + label + " → " + facts.slice(0, 160));
  return facts;
}

// Used when the step limit is hit or the model keeps failing: write the answer from what was learned.
export async function finalReport(mem) {
  const notes = notesText(mem.notes);
  if (!notes && !mem.summary) return "I could not gather enough information. Try rephrasing the task, or open the ☰ log to see what happened.";
  try {
    const data = await chat([{
      role: "user",
      content: "Task: " + mem.task + "\nToday: " + new Date().toISOString().slice(0, 10) + (mem.summary ? "\nProgress: " + mem.summary : "") + "\nNotes:\n" + notes +
        "\n\nWrite the final answer for the task using only these notes. Markdown, concise, ending with a Sources list of [title](url). Say clearly what is missing."
    }], false, { temperature: 0.2 }, { think: false });
    const text = (data.message?.content || "").trim();
    if (text) return text;
  } catch {}
  return "Notes so far:\n" + mem.notes.map((x) => "- " + x.text + " ([source](" + x.url + "))").join("\n");
}
