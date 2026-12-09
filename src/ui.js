// Sidebar entry point (loaded by sidebar.html as a module): all DOM code lives here.
// Renders the chat, the settings panel and the log viewer, and starts agent runs.

import { api, state, cfg, baseUrl } from "./state.js";
import { bindUi } from "./bus.js";
import { md } from "./markdown.js";
import { logs, logEvent, loadLogs, clearLogs, onLog } from "./logger.js";
import { runAgent } from "./agent.js";
import { createCards } from "./cards.js";
import { loadSites, loadSeeds, seedCount, clearSites, siteCount, allSites, addTipFor, removeSite } from "./sites.js";
import { setupRemote, applyRemote, pushState } from "./remote.js";
import { NUM_CTX } from "./config.js";
import { closeAgentTab } from "./browser.js";

const $ = (s) => document.querySelector(s);
const chatEl = $("#chat"), emptyEl = $("#empty"), boxEl = $("#box"), statusEl = $("#status"), ctxEl = $("#ctx");
const goalEl = $("#goal"), baseEl = $("#base"), modelEl = $("#model"), reasonEl = $("#reason");
const watchEl = $("#watch"), sinkOnEl = $("#sinkon"), sinkUrlEl = $("#sinkurl");
const remoteOnEl = $("#remoteon"), remoteUrlEl = $("#remoteurl"), remoteTokenEl = $("#remotetoken"), remoteBadgeEl = $("#remotebadge");
let lastBot = ""; // the most recent report shown in the chat
const logViewEl = $("#logview"), logBodyEl = $("#logbody");

// ---------- chat rendering ----------
function addMsg(cls, text, html) {
  if (cls === "step" && String(text).startsWith("📝") && step.note(text)) return null; // fact lines go inside the reading card
  emptyEl.remove();
  const d = document.createElement("div");
  d.className = "msg " + cls;
  if (html) d.innerHTML = md(text); else d.textContent = text;
  if (cls === "bot") lastBot = text;
  chatEl.appendChild(d);
  chatEl.scrollTop = chatEl.scrollHeight;
  return d;
}

const step = createCards(chatEl, emptyEl);

// Header badge showing the remote-control connection.
function remote(status) {
  remoteBadgeEl.hidden = !status;
  remoteBadgeEl.textContent = status === "connected" ? "● remote" : status === "offline" ? "○ remote offline" : status ? "! remote: " + status : "";
  remoteBadgeEl.className = "badge " + (status === "connected" ? "on" : "off");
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
bindUi({ addMsg, step, remote, thinking, status: (t) => { statusEl.textContent = t; pushState(); }, ctx: showCtx });

// ---------- settings ----------
function syncCfg() {
  cfg.base = baseEl.value.trim();
  cfg.model = modelEl.value.trim();
  cfg.reason = reasonEl.value;
  cfg.watch = watchEl.checked;
  cfg.sinkOn = sinkOnEl.checked;
  cfg.sinkUrl = sinkUrlEl.value.trim();
  cfg.remoteOn = remoteOnEl.checked;
  cfg.remoteUrl = remoteUrlEl.value.trim() || "http://127.0.0.1:8765";
  cfg.remoteToken = remoteTokenEl.value.trim();
}

async function saveSettings() {
  syncCfg();
  await api.storage.local.set({ base: cfg.base, model: cfg.model, reason: cfg.reason, watch: cfg.watch, sinkOn: cfg.sinkOn, sinkUrl: cfg.sinkUrl, remoteOn: cfg.remoteOn, remoteUrl: cfg.remoteUrl, remoteToken: cfg.remoteToken });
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
// ---------- running tasks (typed in the box, or sent through the remote bridge) ----------
const waitIdle = async (ms) => { for (let t = 0; state.running && t < ms; t += 100) await new Promise((r) => setTimeout(r, 100)); };

// Runs one task to the end and returns { status, report, error, run, steps, notes }.
async function startTask(task, opts = {}) {
  if (state.running) throw new Error("busy: a task is running (stop it first, or send interrupt)");
  state.running = true;
  state.stop = false;
  state.ctl = new AbortController();
  state.task = task;
  state.step = 0;
  lastBot = "";
  setBusy(true);
  pushState();
  addMsg("user", (opts.remote ? "🛰 " : "") + task);
  let status = "done", error = null;
  try {
    await saveSettings();
    if (!cfg.model) throw new Error("No Ollama model selected (open ⚙ and check the Ollama URL)");
    await runAgent(task);
    showSites();
  } catch (e) {
    status = "error";
    error = e.message || String(e);
    logEvent("error", { message: error });
    addMsg("step err", error);
  } finally {
    state.running = false;
    setBusy(false);
    pushState();
  }
  const events = logs.filter((e) => e.run === state.runId);
  const fin = events.find((e) => e.type === "finish");
  if (status === "done" && state.stop) status = "stopped";
  else if (status === "done" && fin && fin.forced) status = "partial";
  return { status, report: lastBot, error, run: state.runId, steps: fin && fin.steps ? fin.steps : events.filter((e) => e.type === "tool_call").length, notes: fin ? fin.notes : 0 };
}

function stopRun() {
  state.stop = true;
  if (state.ctl) state.ctl.abort(); // cuts the in-flight model request and wakes any wait
}

function clearAllLogs() {
  logEvent("logs_cleared"); // tells the bridge to archive its file too
  clearLogs();
  renderLogs();
}

// New conversation: cancels a running task, forgets the chat, and (unless keepLogs) clears the logs.
async function newChat({ keepLogs = false } = {}) {
  const wasRunning = state.running;
  stopRun();
  if (wasRunning) await waitIdle(8000);
  state.history = [];
  ctxEl.textContent = "";
  chatEl.replaceChildren(emptyEl);
  setBusy(false);
  if (!keepLogs) clearAllLogs();
  await closeAgentTab();
}

const currentSettings = () => ({ base: cfg.base, model: cfg.model, reasoning: cfg.reason, watch: cfg.watch, logStream: cfg.sinkOn, remote: { on: cfg.remoteOn, url: cfg.remoteUrl } });

async function applySettings(p) {
  if (typeof p.base === "string" && p.base.trim()) baseEl.value = p.base.trim();
  const reasoning = p.reasoning ?? p.reason;
  if (["adaptive", "always", "never"].includes(reasoning)) reasonEl.value = reasoning;
  if (typeof p.watch === "boolean") watchEl.checked = p.watch;
  if (typeof p.model === "string" && p.model.trim()) {
    if (![...modelEl.options].some((o) => o.value === p.model)) modelEl.append(Object.assign(document.createElement("option"), { value: p.model, textContent: p.model }));
    modelEl.value = p.model;
  }
  await saveSettings();
  if (p.base) await loadModels();
  warmUp();
  return currentSettings();
}

async function listModels() {
  const res = await fetch(baseUrl() + "/api/tags");
  if (!res.ok) throw new Error("Ollama HTTP " + res.status);
  return { models: ((await res.json()).models || []).map((m) => m.name).filter(Boolean), current: cfg.model };
}

// What the bridge may ask the extension to do (see tools/bridge.js).
setupRemote({
  snapshot: () => ({ busy: state.running, runId: state.runId, step: state.step, task: state.running ? state.task : "", ctxPct: state.ctxPct, model: cfg.model, turns: Math.floor(state.history.length / 2), logs: logs.length }),
  commands: {
    async task(p) {
      if (state.running) {
        if (!p.interrupt) throw new Error("busy: a task is running (send interrupt:true to replace it)");
        stopRun();
        await waitIdle(8000);
      }
      if (p.newChat) await newChat({ keepLogs: p.keepLogs });
      if (p.model || p.reasoning) await applySettings({ model: p.model, reasoning: p.reasoning });
      state.guides = p.guides !== false;
      state.verify = p.verify === true;
      try { return await startTask(String(p.task), { remote: true }); } finally { state.guides = true; state.verify = false; }
    },
    async stop() { const was = state.running; stopRun(); return { ok: true, wasRunning: was }; },
    async new_chat(p) { await newChat({ keepLogs: !!p.keepLogs }); return { ok: true }; },
    async clear_logs() { clearAllLogs(); return { ok: true }; },
    async get_settings() { return currentSettings(); },
    async put_settings(p) { return applySettings(p); },
    async get_models() { return listModels(); },
    async get_sites() { return { count: siteCount(), builtIn: seedCount(), sites: allSites() }; },
    async add_site_note(p) { const site = addTipFor(String(p.site || ""), p.text); if (!site) throw new Error('need {"site":"reddit.com","text":"tip of 8+ characters"}'); showSites(); return { ok: true, site }; },
    async clear_sites(p) { if (p.site) { const ok = removeSite(String(p.site)); showSites(); return { ok }; } await clearSites(); showSites(); return { ok: true }; }
  }
});

$("#task").addEventListener("submit", async (event) => {
  event.preventDefault();
  const task = goalEl.value.trim();
  if (!task || state.running) return;
  goalEl.value = "";
  goalEl.style.height = "";
  await startTask(task);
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
$("#stop").addEventListener("click", () => { stopRun(); statusEl.textContent = "stopping…"; });
$("#clear").addEventListener("click", () => newChat());

baseEl.addEventListener("change", () => { saveSettings(); loadModels(); });
$("#refresh").addEventListener("click", loadModels);
modelEl.addEventListener("change", () => { syncCfg(); warmUp(); });
for (const el of [modelEl, reasonEl, watchEl, sinkOnEl, sinkUrlEl]) el.addEventListener("change", saveSettings);
for (const el of [remoteOnEl, remoteUrlEl, remoteTokenEl]) el.addEventListener("change", async () => { await saveSettings(); applyRemote(); });

// ---------- startup ----------
const sitesInfoEl = $("#sitesinfo");
const showSites = () => { sitesInfoEl.textContent = "Site guides: " + seedCount() + " built in, " + siteCount() + " learned"; };
$("#sitesclear").addEventListener("click", async () => { await clearSites(); showSites(); });

api.storage.local.get({ ...cfg, logs: [] }).then(async (saved) => {
  await loadSeeds();
  await loadSites();
  showSites();
  loadLogs(saved.logs);
  baseEl.value = saved.base;
  reasonEl.value = saved.reason;
  watchEl.checked = saved.watch;
  sinkOnEl.checked = saved.sinkOn;
  sinkUrlEl.value = saved.sinkUrl;
  remoteOnEl.checked = saved.remoteOn;
  remoteUrlEl.value = saved.remoteUrl;
  remoteTokenEl.value = saved.remoteToken;
  if (saved.model) {
    modelEl.append(Object.assign(document.createElement("option"), { value: saved.model, textContent: saved.model }));
    modelEl.value = saved.model;
  }
  syncCfg();
  applyRemote();
  loadModels();
});
