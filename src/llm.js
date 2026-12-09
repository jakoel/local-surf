// Everything that talks to Ollama: chat call, prompt building, context accounting and compaction,
// fact extraction, and the forced final report. Parsing of the model's reply lives here too.

import { state, cfg, baseUrl } from "./state.js";
import { NUM_CTX, SYSTEM } from "./config.js";
import { logEvent, clip } from "./logger.js";
import { ui } from "./bus.js";
import { pageLine, logText, notesText, pageBlock } from "./memory.js";
import { guideKeys, guideBlock, siteKey, notesFor, addNote, isConcreteTip } from "./sites.js";

// ---------- raw chat call ----------
// json: ask for format=json. extra: Ollama `options`. top: top-level fields such as { think }.
export async function chat(messages, json, extra = {}, top = {}) {
  let res;
  try {
    res = await fetch(baseUrl() + "/api/chat", {
    signal: state.ctl ? state.ctl.signal : undefined,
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
  } catch (e) {
    if (e.name === "AbortError") throw Object.assign(new Error("stopped"), { stopped: true });
    throw e;
  }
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
  const guides = guideBlock(guideKeys(task, page.url));
  const body =
    "Task: " + task +
    "\nToday: " + new Date().toISOString().slice(0, 10) +
    (guides ? "\n" + guides : "") +
    (mem.summary ? "\nProgress summary: " + mem.summary : "") +
    "\nNotes:\n" + (notesText(mem.notes) || "none") +
    "\nPages (never reopen; use read_section for unread sections):\n" + (mem.pages.map(pageLine).join("\n") || "none") +
    "\nRecent actions:\n" + logText(mem.log.slice(-6), lastCap) +
    "\nPage: " + pageBlock(page) +
    (mem.idle >= 4 && mem.notes.length ? "\nNo new information in the last " + mem.idle + " steps: if the Notes already answer the task, finish now." : "") +
    (mem.idle >= 6 && !mem.notes.length ? "\nNothing gathered in the last " + mem.idle + " steps: call read to take in the page text, or finish and say what is blocking you." : "") +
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
  // Generation is capped: a thinking call once ran 13,500 tokens (212 s) and returned nothing. If that happens, ask again without thinking.
  let data = await chat(msgs, true, { num_predict: think ? 4096 : 3000 }, { think: !!think });
  if (think && !(data.message?.content || "").trim()) {
    logEvent("think_fallback", { ms: Math.round(performance.now() - t0), gen_tokens: data.eval_count });
    think = false;
    data = await chat(msgs, true, { num_predict: 3000 }, { think: false });
  }
  const real = data.prompt_eval_count || 0;
  if (real > 200) { // learn the true chars-per-token ratio so the context meter and auto-summary stay accurate
    state.charsPerToken = Math.min(6, Math.max(2.5, state.charsPerToken * 0.5 + (msgChars(msgs) / real) * 0.5));
  }
  showCtx(Math.min(100, real ? Math.round(real / NUM_CTX * 100) : pct));
  const content = data.message?.content || "";
  logEvent("model", {
    ms: Math.round(performance.now() - t0), think: !!think, prompt_tokens: data.prompt_eval_count, cached_tokens: data.prompt_eval_cached_count,
    guides: guideKeys(task, page.url), gen_tokens: data.eval_count, ctx_pct: state.ctxPct, chars_per_token: +state.charsPerToken.toFixed(2),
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
  if (text.trim().length < 120) return ""; // too little text to be worth a model call
  let facts = "";
  const known = mem.notes.slice(-2).map((n) => n.text.slice(0, 250)).join(" | ");
  try {
    const data = await chat([{
      role: "user",
      content: "Task: " + mem.task + "\nSource: " + page.title + " (" + label + ")\nText:\n" + text.slice(0, 6000) +
        (links.length ? "\nLinks on the page (title -> url): " + links.map((l) => l.t + " -> " + l.h).join("; ") : "") +
        (known ? "\nAlready noted (do not repeat): " + known : "") +
        "\n\nList only the facts that help with the task, one short line each, in at most " + words + " words, plain text. " +
        "For posts, products or other list items write one line per item: [time or date if shown] author or title: key content and numbers. Keep timestamps, they show which items are newest. " +
        "A price, rating or stat belongs to the item title BEFORE it in the text, never the one after; the text may start in the middle of an item, so ignore a leading fragment without a title. " +
        "Add the item's url from the links when one matches. Use only numbers and facts that appear in the text and never guess. If a requested value is not in the text, leave it out: do not write that it is missing. If nothing new helps, write: nothing relevant."
    }], false, { num_predict: Math.round(words * 4), temperature: 0.1 }, { think: false });
    facts = (data.message?.content || "").trim();
  } catch (e) { if (e.stopped) throw e; }
  if (!facts) facts = text.slice(0, 300).replace(/\s+/g, " ");
  // keep only lines not already in the notes (reads overlap, and feeds repeat items)
  const norm = (l) => l.toLowerCase().replace(/https?:[^ ]+/g, "").replace(/[^\p{L}\p{N}$%]+/gu, " ").trim().slice(0, 80);
  // "star count not shown" says the SECTION lacks a fact, not that the page does; stored as a note it misleads every later step
  // (the agent keeps re-opening pages to find something its own notes claim is absent). Drop those clauses, and lines left empty.
  const ABSENT = /[,;]?[ ]*[a-z][a-z ]{0,30}[ ](not shown|not displayed|not available|not mentioned|not provided)[ .]*/gi;
  const clean = (l) => l.replace(ABSENT, " ").replace(/[ ]+/g, " ").replace(/[ ,;:]+$/, "").trim();
  const fresh = /^nothing (relevant|new)/i.test(facts) ? [] : facts.split("\n").map((l) => clean(l.replace(/^[-*• ]+/, "").replace(/^[0-9]+[.)] /, "").trim())).filter((l) => l.length > 12 && (/[0-9]/.test(l) || l.split(" ").length >= 6) && !mem.seen.has(norm(l))); // a line with no number and almost no words carries nothing
  if (!fresh.length) { logEvent("extract", { page: page.id, label, facts: "(nothing new)" }); return ""; }
  fresh.forEach((l) => mem.seen.add(norm(l)));
  let kept = [], size = 0;
  for (const l of fresh) { if (size + l.length > words * 8 && kept.length) break; kept.push(l); size += l.length + 1; } // cut at a line boundary, never mid-item
  facts = kept.join(String.fromCharCode(10));
  mem.notes.push({ text: page.id + " " + label + ": " + facts, lines: fresh, url: page.url });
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
  } catch (e) { if (e.stopped) throw e; }
  return "Notes so far:\n" + mem.notes.map((x) => "- " + x.text + " ([source](" + x.url + "))").join("\n");
}

// After a successful visit: ask for 0-2 reusable tips about the site and store them (sites.js).
export async function reflectOnSite(mem, url) {
  const key = siteKey(url);
  if (!key || mem.log.length < 2) return;
  const acts = mem.log.slice(-10).map((e) => e.act.slice(0, 100) + " -> " + e.res.slice(0, 120)).join("\n");
  const known = notesFor(url).join(" | ");
  let text = "";
  try {
    const data = await chat([{
      role: "user",
      content: "You just finished browsing " + key + " for a task.\nActions and results:\n" + acts + (known ? "\nTips you already have: " + known : "") +
        "\n\nWrite 0 to 2 NEW short tips (under 150 characters each, one per line) for a future visit to this site. " +
        "A tip must come from something concrete in the actions above: a difficulty you hit (a read that needed a scroll first, a click that did nothing, content that starts at some offset, an action that failed) and the trick that worked. " +
        "Never write generic advice, guesses, or anything about this task's topic, and no personal data. If there is no concrete lesson, write: none"
    }], false, { num_predict: 120, temperature: 0.1 }, { think: false });
    text = (data.message?.content || "").trim();
  } catch { return; }
  for (const line of text.split("\n")) {
    const tip = line.replace(/^[-*0-9.) ]+/, "").trim();
    if (!tip || /^none\b/i.test(tip)) continue;
    if (!isConcreteTip(tip)) continue; // keep only tips with a url part, parameter, offset or selector; generic advice changes nothing
    if (addNote(url, tip)) ui.addMsg("step", "🧭 saved a tip for " + key + ": " + tip.slice(0, 140));
  }
}
