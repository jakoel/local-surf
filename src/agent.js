// The agent loop and the tool dispatcher. This is the "brain" file: read it first to understand a run.
//
// runAgent(task): repeat { snapshot the page -> ask the model for ONE action -> perform it -> log it }
// until the model calls finish, the user presses Stop, or a limit/failure threshold is hit.

import { api, state, cfg, baseUrl } from "./state.js";
import { MAX_STEPS } from "./config.js";
import { logEvent, clip } from "./logger.js";
import { ui } from "./bus.js";
import { newMem } from "./memory.js";
import { askModel, finalReport, rememberFacts } from "./llm.js";
import { openMany, readSection } from "./reader.js";
import { snapshot, inTab, navigate, goBack, currentUrl, sleep } from "./browser.js";
import { pageText, applyAction } from "./page.js";

// Executes one action. Returns { ok, result? , error? } and never throws for expected problems.
async function perform(a, mem) {
  if (a.tool === "note") {
    if (!a.text) return { ok: false, error: "missing text" };
    mem.notes.push({ text: String(a.text).slice(0, 500), url: String(a.url || (await currentUrl()) || "") });
    return { ok: true, result: "saved note " + mem.notes.length };
  }
  if (a.tool === "navigate") {
    let raw = a.url ?? a.href ?? a.link ?? a.target ?? a.address;
    if (!raw && (a.query || a.q)) raw = "https://duckduckgo.com/html/?q=" + encodeURIComponent(a.query || a.q);
    let u;
    try { u = new URL(String(raw)); } catch { return { ok: false, error: 'navigate needs {"url":"https://..."}; you sent ' + JSON.stringify(a).slice(0, 150) }; }
    if (u.protocol !== "http:" && u.protocol !== "https:") return { ok: false, error: "only http(s) urls allowed" };
    const t = await navigate(u.href);
    return { ok: true, result: "loaded " + t.title + " <" + t.url + ">" };
  }
  if (a.tool === "back") { await goBack(); return { ok: true }; }
  if (a.tool === "read") {
    const r = await inTab(pageText, [Math.max(0, (parseInt(a.offset, 10) || 0) - 250), 6000]);
    // distil it right away: raw text is shown once, the facts stay in notes (a feed scrolls away and is gone)
    if (r.text.length > 200) {
      const url = (await currentUrl()) || "";
      await rememberFacts(mem, { id: "read", title: url, url }, "text " + r.offset + "-" + (r.offset + r.text.length), r.text, 140, r.links);
    }
    const end = r.offset + r.text.length;
    return { ok: true, result: "text[" + r.offset + "/" + r.total + "]: " + r.text + (end < r.total ? " [" + (r.total - end) + " chars unread; read offset " + end + " for more]" : " [end of page]") };
  }
  if (a.tool === "open_many") return openMany(a.urls, mem);
  if (a.tool === "read_section") return readSection(a, mem);
  // click / type / press / scroll run inside the page
  if (a.tool === "scroll" && cfg.watch && state.agentTabId) { try { await api.tabs.update(state.agentTabId, { active: true }); } catch {} }
  const sig = async () => (await inTab(pageText, [0, 400])).text;
  const before = a.tool === "click" ? await sig().catch(() => "") : "";
  const r = await inTab(applyAction, [a]);
  if (a.tool === "click") {
    await sleep(1200);
    if (r.ok) { const after = await sig().catch(() => ""); r.result = after !== before ? "ok, the page content changed" : "ok, but nothing visibly changed (do not repeat this click)"; }
  }
  if (a.tool === "scroll") await sleep(450); // let lazy content load
  return r;
}

// Adaptive reasoning: routine steps run without thinking (~10x faster). Thinking switches on when there is
// material to synthesize, after a failure, or in a long run, where judgement ("am I done?") matters.
function shouldThink(mem, step, lastFailed, looping) {
  if (cfg.reason === "always") return true;
  if (cfg.reason === "never") return false;
  return mem.notes.length >= 3 || lastFailed || looping; // looping = same action, same outcome, repeatedly
}

async function finishForced(mem, why) {
  ui.thinking(true);
  const text = await finalReport(mem);
  ui.thinking(false);
  logEvent("finish", { forced: why, notes: mem.notes.length, report: clip(text, 2000) });
  ui.addMsg("bot", text, true);
}

export async function runAgent(task) {
  const mem = newMem(task);
  let fails = 0, lastFailed = false, looping = false;
  const sigs = [];
  state.runId++;
  logEvent("run_start", { task, model: cfg.model, base: baseUrl() });
  for (let n = 1; n <= MAX_STEPS; n++) {
    if (state.stop) { logEvent("stopped"); ui.addMsg("step", "Stopped."); return; }
    const page = await snapshot();
    const think = shouldThink(mem, n, lastFailed, looping);
    ui.status("step " + n + " · " + (think ? "reasoning · " : "") + (page.title || page.url || "").slice(0, 40));
    ui.thinking(true);
    let a;
    try {
      a = await askModel(task, mem, page, think);
    } catch (e) {
      ui.thinking(false);
      if (!e.parse) throw e;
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
      const report = String(a.report || a.summary || "(no report)");
      logEvent("finish", { steps: n, notes: mem.notes.length, report: clip(report, 2000) });
      ui.addMsg("bot", report, true);
      state.history.push({ role: "user", content: task }, { role: "assistant", content: report.slice(0, 1500) });
      state.history = state.history.slice(-6);
      return;
    }

    const card = ui.step(a) || { done() {} };
    const t1 = performance.now();
    logEvent("tool_call", { step: n, tool: a.tool, args: clip(a, 600) });
    let r;
    try { r = await perform(a, mem); } catch (e) { r = { ok: false, error: e.message || String(e) }; }
    logEvent("tool_result", { step: n, tool: a.tool, ok: !!r.ok, ms: Math.round(performance.now() - t1), result: clip(r.ok ? (r.result || "ok") : r.error, 600) });
    const sig = a.tool + JSON.stringify({ ...a, tool: undefined }) + String(r.ok ? r.result : r.error).slice(0, 60);
    sigs.push(sig);
    looping = sigs.slice(-8).filter((x) => x === sig).length >= 3;
    if (looping && r.ok) r.result = String(r.result || "ok") + " | NOTE: you have repeated this exact action with the same outcome. Do something different, or finish with what you have.";
    mem.log.push({
      act: Array.isArray(a.urls) ? "open_many (" + a.urls.length + " urls)" : JSON.stringify(a).slice(0, 200),
      res: r.ok ? (r.result || "ok") : "FAILED: " + r.error
    });
    card.done(r.ok, r.ok ? r.result : r.error);
    fails = r.ok ? 0 : fails + 1;
    lastFailed = !r.ok;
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
