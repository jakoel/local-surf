// Sidebar entry point (loaded by sidebar.html as a module): all DOM code lives here.
// Renders the chat, the settings panel and the log viewer, and starts agent runs.

import { api, state, cfg, baseUrl } from "./state.js";
import { bindUi } from "./bus.js";
import { md } from "./markdown.js";
import { logs, logEvent, loadLogs, clearLogs, onLog } from "./logger.js";
import { runAgent } from "./agent.js";
import { NUM_CTX } from "./config.js";
import { closeAgentTab } from "./browser.js";

const $ = (s) => document.querySelector(s);
const chatEl = $("#chat"), emptyEl = $("#empty"), boxEl = $("#box"), statusEl = $("#status"), ctxEl = $("#ctx");
const goalEl = $("#goal"), baseEl = $("#base"), modelEl = $("#model"), reasonEl = $("#reason");
const watchEl = $("#watch"), sinkOnEl = $("#sinkon"), sinkUrlEl = $("#sinkurl");
const logViewEl = $("#logview"), logBodyEl = $("#logbody");

// ---------- chat rendering ----------
function addMsg(cls, text, html) {
  emptyEl.remove();
  const d = document.createElement("div");
  d.className = "msg " + cls;
  if (html) d.innerHTML = md(text); else d.textContent = text;
  chatEl.appendChild(d);
  chatEl.scrollTop = chatEl.scrollHeight;
  return d;
}

const ICONS = { read_section: "🔎", open_many: "🗂", navigate: "🌐", read: "📖", note: "📝", click: "👆", type: "⌨️", press: "⏎", scroll: "↕", back: "↩" };
const host = (u) => String(u).replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, "");

// Human wording for a tool call: [running title, done title, detail line].
function describe(a) {
  const nSec = Array.isArray(a.reads) ? a.reads.reduce((n, r) => n + (r.sections || [r.section]).length, 0) : (a.sections || [a.section]).filter(Boolean).length;
  switch (a.tool) {
    case "navigate": {
      let q = null;
      try { const u = new URL(a.url || a.query); q = u.searchParams.get("q") || u.searchParams.get("query"); } catch {}
      return q ? ["Searching the web", "Searched the web", "“" + q + "”"] : ["Opening page", "Opened page", host(a.url || a.query || "")];
    }
    case "open_many": { const n = (a.urls || []).length; return ["Opening " + n + " page" + (n === 1 ? "" : "s"), "Opened " + n + " page" + (n === 1 ? "" : "s"), (a.urls || []).map(host).join(" · ")]; }
    case "read_section": return ["Reading " + nSec + " section" + (nSec === 1 ? "" : "s"), "Read " + nSec + " section" + (nSec === 1 ? "" : "s"), Array.isArray(a.reads) ? a.reads.map((r) => r.page + " " + (r.sections || [r.section]).join(",")).join("; ") : [a.page, ...(a.sections || [a.section])].join(" ")];
    case "read": return ["Reading the page", "Read the page", ""];
    case "note": return ["Taking a note", "Noted", a.text || ""];
    case "click": return ["Clicking", "Clicked", a.ref || ""];
    case "type": return ["Typing", "Typed", a.text || ""];
    case "press": return ["Pressing key", "Pressed key", a.key || ""];
    case "scroll": return ["Scrolling", "Scrolled", a.direction || ""];
    case "back": return ["Going back", "Went back", ""];
    default: return [a.tool, a.tool, ""];
  }
}

// Activity card for one tool call. Returns a handle the agent uses to mark it finished.
// Routine page actions (scroll, click, ...) are merged into ONE card per streak, so the chat stays quiet.
const QUIET = { scroll: "scroll", click: "click", type: "typing", press: "key press", back: "back" };
let group = null;

function quietStep(a) {
  emptyEl.remove();
  if (!group || chatEl.lastElementChild !== group.el) {
    const el = document.createElement("div");
    el.className = "msg card running";
    el.innerHTML = '<div class="chead"><span class="chip-ic">🖱</span><span class="ct">Browsing the page</span><span class="cs"></span></div><div class="cd"></div><div class="cx"></div>';
    el.addEventListener("click", () => el.classList.toggle("open"));
    chatEl.appendChild(el);
    group = { el, counts: {}, pending: 0, failed: 0, lines: [], lastErr: "" };
  }
  const g = group, NL = String.fromCharCode(10);
  g.pending++;
  g.counts[a.tool] = (g.counts[a.tool] || 0) + 1;
  g.el.classList.add("running");
  g.el.classList.remove("ok", "bad");
  const render = () => {
    g.el.querySelector(".cd").textContent = Object.entries(g.counts).map(([t, n]) => n + " " + QUIET[t] + (n > 1 && t !== "typing" && t !== "back" ? "s" : "")).join(" · ") + (g.failed ? " · " + g.failed + " failed" : "");
    g.el.querySelector(".cx").textContent = g.lines.join(NL);
  };
  const line = { tool: a.tool, text: JSON.stringify(a) };
  g.lines.push(line.text);
  render();
  chatEl.scrollTop = chatEl.scrollHeight;
  return {
    done(ok, text) {
      g.pending--;
      if (!ok) g.failed++;
      g.lines[g.lines.indexOf(line.text)] = line.text + " → " + (ok ? "" : "FAILED: ") + String(text || "ok").slice(0, 160);
      if (g.pending <= 0) {
        g.el.classList.remove("running");
        g.el.classList.add(g.failed ? "bad" : "ok");
        g.el.querySelector(".ct").textContent = g.failed ? "Browsing the page (some actions failed)" : "Browsed the page";
      }
      render();
    }
  };
}

function step(a) {
  if (QUIET[a.tool]) return quietStep(a);
  emptyEl.remove();
  const [running, done, detail] = describe(a);
  const d = document.createElement("div");
  d.className = "msg card running";
  d.innerHTML = '<div class="chead"><span class="chip-ic"></span><span class="ct"></span><span class="cs"></span></div><div class="cd"></div><div class="cx"></div>';
  d.querySelector(".chip-ic").textContent = ICONS[a.tool] || "•";
  d.querySelector(".ct").textContent = running;
  d.querySelector(".cd").textContent = String(detail).slice(0, 160);
  if (!detail) d.querySelector(".cd").remove();
  const cx = d.querySelector(".cx");
  cx.textContent = JSON.stringify(a, null, 1).slice(0, 600);
  d.addEventListener("click", () => d.classList.toggle("open"));
  chatEl.appendChild(d);
  chatEl.scrollTop = chatEl.scrollHeight;
  return {
    done(ok, text) {
      d.classList.remove("running");
      d.classList.add(ok ? "ok" : "bad");
      d.querySelector(".ct").textContent = ok ? done : "Failed: " + running.toLowerCase();
      if (!ok) { const e = document.createElement("div"); e.className = "cd err"; e.textContent = String(text).slice(0, 200); d.querySelector(".chead").after(e); }
      cx.textContent += String.fromCharCode(10) + "→ " + String(text || "ok").slice(0, 700);
    }
  };
}

let thinkEl = null;
function thinking(on) {
  if (thinkEl) { thinkEl.remove(); thinkEl = null; }
  if (!on) return;
  thinkEl = document.createElement("div");
  thinkEl.className = "msg thinking";
  thinkEl.innerHTML = "<i></i><i></i><i></i>";
  chatEl.appendChild(thinkEl);
  chatEl.scrollTop = chatEl.scrollHeight;
}

function setBusy(on) {
  boxEl.classList.toggle("running", on);
  statusEl.textContent = on ? "working…" : "";
  if (!on) thinking(false);
}

function showCtx(pct) {
  ctxEl.textContent = "ctx " + pct + "%";
  ctxEl.style.color = pct >= 80 ? "var(--danger)" : "";
}

// Hand the agent modules their only way to reach the DOM.
bindUi({ addMsg, step, thinking, status: (t) => { statusEl.textContent = t; }, ctx: showCtx });

// ---------- settings ----------
function syncCfg() {
  cfg.base = baseEl.value.trim();
  cfg.model = modelEl.value.trim();
  cfg.reason = reasonEl.value;
  cfg.watch = watchEl.checked;
  cfg.sinkOn = sinkOnEl.checked;
  cfg.sinkUrl = sinkUrlEl.value.trim();
}

async function saveSettings() {
  syncCfg();
  await api.storage.local.set({ base: cfg.base, model: cfg.model, reason: cfg.reason, watch: cfg.watch, sinkOn: cfg.sinkOn, sinkUrl: cfg.sinkUrl });
}

// Load the model into memory now (an empty request), so the first step of a task does not wait ~15 s for it.
function warmUp() {
  if (!cfg.model) return;
  fetch(baseUrl() + "/api/generate", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: cfg.model, keep_alive: "30m", options: { num_ctx: NUM_CTX } }) }).catch(() => {});
}

async function loadModels() {
  syncCfg();
  try {
    const res = await fetch(baseUrl() + "/api/tags");
    if (!res.ok) throw new Error(String(res.status));
    const names = ((await res.json()).models || []).map((m) => m.name).filter(Boolean);
    const chatModels = names.filter((n) => !/embed/i.test(n));
    const keep = modelEl.value;
    modelEl.replaceChildren(...chatModels.map((n) => Object.assign(document.createElement("option"), { value: n, textContent: n })));
    if (!chatModels.length) modelEl.append(Object.assign(document.createElement("option"), { value: "", textContent: "no models found" }));
    modelEl.value = chatModels.includes(keep) ? keep : (chatModels.find((n) => n.includes("gemma4")) || chatModels[0] || "");
    saveSettings();
    warmUp();
  } catch (e) {
    addMsg("step err", "Ollama not reachable at " + baseUrl() + " (" + e.message + "). If it is 403, start Ollama with OLLAMA_ORIGINS=moz-extension://*");
  }
}

// ---------- log viewer ----------
let logOpen = false;

function logLine(e) {
  const { t, run, type, ...rest } = e;
  const body = Object.entries(rest).map(([k, v]) => k + "=" + (typeof v === "string" ? v : JSON.stringify(v))).join("  ");
  return t.slice(11, 19) + " #" + run + " " + type + (body ? "  " + body : "");
}

function appendLogLine(e) {
  const d = document.createElement("div");
  d.className = "ll " + (e.type === "error" || e.type === "parse_error" || e.type === "aborted" || (e.type === "tool_result" && !e.ok) ? "bad" : e.type);
  d.textContent = logLine(e);
  logBodyEl.appendChild(d);
  logBodyEl.scrollTop = logBodyEl.scrollHeight;
}

function renderLogs() {
  logBodyEl.replaceChildren();
  if (!logs.length) { logBodyEl.textContent = "No log entries yet."; return; }
  logs.slice(-400).forEach(appendLogLine);
}

onLog((e) => { if (logOpen) appendLogLine(e); });

$("#logbtn").addEventListener("click", () => {
  logOpen = !logOpen;
  logViewEl.classList.toggle("open", logOpen);
  if (logOpen) renderLogs();
});
$("#logclose").addEventListener("click", () => { logOpen = false; logViewEl.classList.remove("open"); });
$("#logclear").addEventListener("click", () => { clearLogs(); renderLogs(); });
$("#logcopy").addEventListener("click", () => navigator.clipboard.writeText(logs.map(logLine).join("\n")).catch(() => {}));
$("#logsave").addEventListener("click", () => {
  const blob = new Blob([logs.map((e) => JSON.stringify(e)).join("\n")], { type: "application/x-ndjson" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "agent-log-" + new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-") + ".jsonl";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
});

// ---------- events ----------
$("#task").addEventListener("submit", async (event) => {
  event.preventDefault();
  const task = goalEl.value.trim();
  if (!task) return;
  state.stop = false;
  setBusy(true);
  addMsg("user", task);
  goalEl.value = "";
  goalEl.style.height = "";
  try {
    await saveSettings();
    if (!cfg.model) throw new Error("No Ollama model selected (open ⚙ and check the Ollama URL)");
    await runAgent(task);
  } catch (e) {
    logEvent("error", { message: e.message || String(e) });
    addMsg("step err", e.message || String(e));
  } finally {
    setBusy(false);
  }
});

goalEl.addEventListener("input", () => {
  goalEl.style.height = "auto";
  goalEl.style.height = Math.min(goalEl.scrollHeight, 140) + "px";
});
goalEl.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); $("#task").requestSubmit(); }
});
document.querySelectorAll(".chip").forEach((c) => c.addEventListener("click", () => {
  goalEl.value = c.textContent;
  $("#task").requestSubmit();
}));

$("#gear").addEventListener("click", () => $("#settings").classList.toggle("open"));
$("#stop").addEventListener("click", () => { state.stop = true; });
$("#clear").addEventListener("click", async () => {
  state.stop = true;
  state.history = [];
  ctxEl.textContent = "";
  chatEl.replaceChildren(emptyEl);
  setBusy(false);
  await closeAgentTab();
});

baseEl.addEventListener("change", () => { saveSettings(); loadModels(); });
$("#refresh").addEventListener("click", loadModels);
modelEl.addEventListener("change", () => { syncCfg(); warmUp(); });
for (const el of [modelEl, reasonEl, watchEl, sinkOnEl, sinkUrlEl]) el.addEventListener("change", saveSettings);

// ---------- startup ----------
api.storage.local.get({ ...cfg, logs: [] }).then((saved) => {
  loadLogs(saved.logs);
  baseEl.value = saved.base;
  reasonEl.value = saved.reason;
  watchEl.checked = saved.watch;
  sinkOnEl.checked = saved.sinkOn;
  sinkUrlEl.value = saved.sinkUrl;
  if (saved.model) {
    modelEl.append(Object.assign(document.createElement("option"), { value: saved.model, textContent: saved.model }));
    modelEl.value = saved.model;
  }
  syncCfg();
  loadModels();
});
