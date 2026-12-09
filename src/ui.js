// Sidebar entry point (loaded by sidebar.html as a module): all DOM code lives here.
// Renders the chat, the settings panel and the log viewer, and starts agent runs.

import { api, state, cfg, baseUrl } from "./state.js";
import { bindUi } from "./bus.js";
import { md } from "./markdown.js";
import { logs, logEvent, loadLogs, clearLogs, onLog } from "./logger.js";
import { runAgent } from "./agent.js";
import { createCards } from "./cards.js";
import { loadSites, clearSites, siteCount } from "./sites.js";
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

const step = createCards(chatEl, emptyEl);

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

// A tip proposed by the agent: nothing is stored until you press Save.
function tip(site, text, save) {
  emptyEl.remove();
  const d = document.createElement("div");
  d.className = "msg tipbox";
  const label = document.createElement("span");
  label.textContent = "🧭 Tip for " + site + ": " + text;
  const keep = Object.assign(document.createElement("button"), { type: "button", textContent: "Save" });
  const drop = Object.assign(document.createElement("button"), { type: "button", textContent: "Dismiss" });
  keep.addEventListener("click", () => { save(); showSites(); d.remove(); });
  drop.addEventListener("click", () => d.remove());
  d.append(label, keep, drop);
  chatEl.appendChild(d);
  chatEl.scrollTop = chatEl.scrollHeight;
}

// Hand the agent modules their only way to reach the DOM.
bindUi({ addMsg, step, tip, thinking, status: (t) => { statusEl.textContent = t; }, ctx: showCtx });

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
  state.ctl = new AbortController();
  setBusy(true);
  addMsg("user", task);
  goalEl.value = "";
  goalEl.style.height = "";
  try {
    await saveSettings();
    if (!cfg.model) throw new Error("No Ollama model selected (open ⚙ and check the Ollama URL)");
    await runAgent(task);
    showSites();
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
function stopRun() {
  state.stop = true;
  if (state.ctl) state.ctl.abort(); // cuts the in-flight model request and wakes any wait
}
$("#stop").addEventListener("click", () => { stopRun(); statusEl.textContent = "stopping…"; });
$("#clear").addEventListener("click", async () => {
  stopRun();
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
const sitesInfoEl = $("#sitesinfo");
const showSites = () => { sitesInfoEl.textContent = "Site guides: " + siteCount() + " saved"; };
$("#sitesclear").addEventListener("click", async () => { await clearSites(); showSites(); });

api.storage.local.get({ ...cfg, logs: [] }).then(async (saved) => {
  await loadSites();
  showSites();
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
