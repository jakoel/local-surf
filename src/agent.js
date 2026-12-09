// The agent loop and the tool dispatcher. This is the "brain" file: read it first to understand a run.
//
// runAgent(task): repeat { snapshot the page -> ask the model for ONE action -> perform it -> log it }
// until the model calls finish, the user presses Stop, or a limit/failure threshold is hit.

import { state, cfg, baseUrl } from "./state.js";
import { MAX_STEPS } from "./config.js";
import { logEvent, clip } from "./logger.js";
import { ui } from "./bus.js";
import { newMem } from "./memory.js";
import { askModel, finalReport } from "./llm.js";
import { perform } from "./tools.js";
import { snapshot, sleep } from "./browser.js";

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
