// The agent loop and the tool dispatcher. This is the "brain" file: read it first to understand a run.
//
// runAgent(task): repeat { snapshot the page -> ask the model for ONE action -> perform it -> log it }
// until the model calls finish, the user presses Stop, or a limit/failure threshold is hit.

import { state, cfg, baseUrl } from "./state.js";
import { MAX_STEPS } from "./config.js";
import { logEvent, clip } from "./logger.js";
import { ui } from "./bus.js";
import { newMem, linkifyReport, glance } from "./memory.js";
import { checkSelection, coverageGate } from "./verify.js";
import { askModel, finalReport, reflectOnSite } from "./llm.js";
import { siteKey, learnMain, isSearchEngine } from "./sites.js";
import { perform } from "./tools.js";
import { snapshot, sleep } from "./browser.js";

// Adaptive reasoning: routine steps run without thinking (~10x faster). Thinking switches on when there is
// material to synthesize, after a failure, or in a long run, where judgement ("am I done?") matters.
function shouldThink(lastFailed, looping) {
  if (cfg.reason === "always") return true;
  if (cfg.reason === "never") return false;
  // Thinking pays off when there is new material to judge ("is this enough?"), after a failure, or when looping.
  // It is wasted during a streak of scrolls or clicks.
  return lastFailed || looping;
}

async function finishForced(mem, why) {
  ui.thinking(true);
  if (!mem.notes.length) { try { await perform({ tool: "read", offset: 0 }, mem); } catch {} } // last chance: distil what is on the page
  let text;
  try { text = await finalReport(mem); } catch (e) { ui.thinking(false); if (e.stopped) { logEvent("stopped"); ui.addMsg("step", "Stopped."); return; } throw e; }
  ui.thinking(false);
  text = linkifyReport(text, mem.notes, mem.pageLinks);
  logEvent("finish", { forced: why, notes: mem.notes.length, report: clip(text, 2000) });
  ui.addMsg("bot", text, true);
}

// Tools whose errors mean "I called you wrongly", not "the page or the browser failed".
const SOFT_TOOLS = new Set(["find", "rank", "outline", "read_section", "note", "site_note", "filters"]);

export async function runAgent(task) {
  const mem = newMem(task);
  let fails = 0, lastFailed = false, looping = false, notesSeen = 0, trouble = 0;
  const sigs = [];
  const visits = {}; // snapshots per site in this run: the most visited one gets a reflection at the end
  state.runId++;
  logEvent("run_start", { task, model: cfg.model, base: baseUrl() });
  for (let n = 1; n <= MAX_STEPS; n++) {
    if (state.stop) { logEvent("stopped"); ui.addMsg("step", "Stopped."); return; }
    state.step = n;
    const page = await snapshot();
    const site = siteKey(page.url);
    if (site) visits[site] = (visits[site] || 0) + 1;
    learnMain(page.url, page.mainSel);
    for (const l of page.links || []) if (!mem.pageLinks.some((x) => x.h === l.h)) mem.pageLinks.push(l);
    delete page.links; // only for the report, not for the prompt
    const fresh = mem.notes.length > notesSeen; // new notes since the previous step
    notesSeen = mem.notes.length;
    mem.idle = fresh ? 0 : mem.idle + 1;
    if (mem.idle >= 12) { // twelve steps without a single new fact: stop burning time, answer from what we have
      logEvent("aborted", { reason: "no new information in 12 steps" });
      ui.addMsg("step err", "✕ no progress for 12 steps, writing the answer from what was gathered");
      await finishForced(mem, "no progress");
      return;
    }
    const think = shouldThink(lastFailed, looping);
    ui.status("step " + n + " · " + (think ? "reasoning · " : "") + (page.title || page.url || "").slice(0, 40));
    ui.thinking(true);
    let a;
    try {
      try {
        a = await askModel(task, mem, page, think);
      } catch (e) {
        if (e.parse || e.stopped) throw e;
        logEvent("error", { message: e.message, retry: true });
        await sleep(3000); // a model server hiccup (e.g. HTTP 500): try once more
        a = await askModel(task, mem, page, think);
      }
    } catch (e) {
      ui.thinking(false);
      if (e.stopped || state.stop) { logEvent("stopped"); ui.addMsg("step", "Stopped."); return; }
      if (!e.parse) {
        if (!mem.notes.length) throw e;
        logEvent("error", { message: e.message, forced: true });
        ui.addMsg("step err", "✕ " + e.message + ", writing the answer from what was gathered");
        await finishForced(mem, "model error");
        return;
      }
      // unusable reply: tell the model what was wrong and let it try again (3 strikes)
      fails++;
      ui.addMsg("step err", "✕ " + e.message);
      if (fails >= 3) {
        logEvent("aborted", { reason: "3 invalid replies in a row" });
        ui.addMsg("bot", "Stopped: the model kept replying in an unusable format. Open the ☰ log to see what it sent.", true);
        return;
      }
      mem.log.push({ act: "(invalid reply)", res: "FAILED: " + e.message + '. Reply with ONE JSON object like {"tool":"finish","report":"your answer"}' });
      continue;
    }
    ui.thinking(false);
    if (state.stop) { logEvent("stopped"); ui.addMsg("step", "Stopped."); return; }

    if (a.tool === "finish") {
      const gate = coverageGate(task, mem, page); // a ranking task finished after seeing only the top of a long page: say so once
      if (gate) {
        logEvent("coverage_gate", { gate: clip(gate, 300) });
        mem.log.push({ act: '{"tool":"finish"}', res: gate });
        ui.addMsg("step", "↻ checking that the whole list was covered");
        continue;
      }
      let report = String(a.report || a.summary || "(no report)");
      if (mem.notes.length && /[ ,;:(\[-]$/.test(report)) { // cut off mid-sentence: write it again from the notes
        logEvent("truncated_report", { report: clip(report, 300) });
        ui.status("report was cut off, rewriting…");
        report = await finalReport(mem);
      }
      report = await checkSelection(task, mem, report);
      report = linkifyReport(report, mem.notes, mem.pageLinks);
      logEvent("finish", { steps: n, notes: mem.notes.length, report: clip(report, 2000) });
      ui.addMsg("bot", report, true);
      state.history.push({ role: "user", content: task }, { role: "assistant", content: report.slice(0, 1500) });
      state.history = state.history.slice(-6);
      for (const p of mem.pages) { const k = siteKey(p.url); if (k) visits[k] = (visits[k] || 0) + 2; } // pages opened with open_many count too
      for (const k of Object.keys(visits)) if (isSearchEngine(k)) delete visits[k]; // a tip about "how to search google" helps nobody
      const top = Object.entries(visits).sort((x, y) => y[1] - x[1])[0];
      if (top && top[1] >= 2 && n >= 3 && trouble > 0) { // only learn from a visit that had a concrete difficulty
        ui.status("saving site tips…");
        try { await reflectOnSite(mem, "https://" + top[0] + "/"); } catch {}
      }
      return;
    }

    if (a.tool === "navigate" || a.tool === "back") glance(mem, page); // do not forget what the page we are leaving showed
    const card = ui.step(a) || { done() {} };
    const t1 = performance.now();
    logEvent("tool_call", { step: n, tool: a.tool, args: clip(a, 600) });
    let r;
    try { r = await perform(a, mem); } catch (e) { r = { ok: false, error: e.message || String(e) }; }
    logEvent("tool_result", { step: n, tool: a.tool, ok: !!r.ok, ms: Math.round(performance.now() - t1), result: clip(r.ok ? (r.result || "ok") : r.error, 600) });
    const sig = a.tool + JSON.stringify({ ...a, tool: undefined }) + String(r.ok ? r.result : r.error).slice(0, 60);
    sigs.push(sig);
    looping = sigs.slice(-8).filter((x) => x === sig).length >= 3;
    if (sigs.slice(-12).filter((x) => x === sig).length >= 6) { // the same action with the same result six times in the last twelve steps: stuck, answer from what we have
      logEvent("aborted", { reason: "same action and result 6 times" });
      ui.addMsg("step err", "✕ stuck repeating one action, writing the answer from what was gathered");
      await finishForced(mem, "stuck");
      return;
    }
    if (!r.ok || looping || mem.idle >= 3) trouble++; // something went wrong or stalled: worth a site tip
    if (looping && r.ok) r.result = String(r.result || "ok") + " | NOTE: you have repeated this exact action with the same outcome. Do something different, or finish with what you have.";
    mem.log.push({
      act: Array.isArray(a.urls) ? "open_many (" + a.urls.length + " urls)" : JSON.stringify(a).slice(0, 200),
      res: r.ok ? (r.result || "ok") : "FAILED: " + r.error
    });
    card.done(r.ok, r.ok ? r.result : r.error);
    fails = r.ok ? 0 : fails + 1;
    lastFailed = !r.ok && !SOFT_TOOLS.has(a.tool); // a wrong argument to a lookup tool (unknown page, no such metric) is not trouble: no reasoning call for it
    if (fails >= 3) {
      logEvent("aborted", { reason: "3 failed actions in a row" });
      ui.addMsg("step err", "✕ 3 failed actions in a row, writing the answer from what was gathered");
      await finishForced(mem, "3 failures");
      return;
    }
    await sleep(400);
  }
  logEvent("step_limit", { steps: MAX_STEPS });
  ui.addMsg("step", "Step limit reached, writing the answer from what was gathered");
  await finishForced(mem, "step limit");
}
