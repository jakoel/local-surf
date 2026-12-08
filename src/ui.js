// Sidebar entry point (loaded by sidebar.html as a module): all DOM code lives here.
// Renders the chat, the settings panel and the log viewer, and starts agent runs.

import { api, state, cfg, baseUrl } from "./state.js";
import { bindUi } from "./bus.js";
import { md } from "./markdown.js";
import { logs, logEvent, loadLogs, clearLogs, onLog } from "./logger.js";
import { runAgent } from "./agent.js";
import { closeAgentTab } from "./browser.js";

const $ = (s) => document.querySelector(s);
const chatEl = $("#chat"), emptyEl = $("#empty"), boxEl = $("#box"), statusEl = $("#status"), ctxEl = $("#ctx");
const goalEl = $("#goal"), baseEl = $("#base"), modelEl = $("#model"), reasonEl = $("#reason");
const sinkOnEl = $("#sinkon"), sinkUrlEl = $("#sinkurl");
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

function step(a) {
  const d = addMsg("step", "");
  const detail = (a.tool === "read_section" ? (Array.isArray(a.reads) ? a.reads.map((r) => r.page + " " + (r.sections || [r.section]).join(",")).join("; ") : [a.page, ...(a.sections || [a.section])].join(" ")) : "") || (Array.isArray(a.urls) ? a.urls.length + " tabs: " + a.urls.map((u) => String(u).replace(/^https?:\/\/(www\.)?/, "")).join(", ") : "") || a.url || a.text || a.ref || a.key || a.direction || (a.tool === "read" ? "offset " + (a.offset || 0) : "") || ((o) => { delete o.tool; return Object.keys(o).length ? JSON.stringify(o) : "(no arguments)"; })({ ...a });
  d.innerHTML = '<span class="ic">' + (ICONS[a.tool] || "•") + "</span>";
  const tx = document.createElement("span");
  tx.className = "tx";
  const b = document.createElement("b");
  b.textContent = a.tool;
  tx.append(b, String(detail).slice(0, 140));
  d.appendChild(tx);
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
  cfg.sinkOn = sinkOnEl.checked;
  cfg.sinkUrl = sinkUrlEl.value.trim();
}

async function saveSettings() {
  syncCfg();
  await api.storage.local.set({ base: cfg.base, model: cfg.model, reason: cfg.reason, sinkOn: cfg.sinkOn, sinkUrl: cfg.sinkUrl });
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
for (const el of [modelEl, reasonEl, sinkOnEl, sinkUrlEl]) el.addEventListener("change", saveSettings);

// ---------- startup ----------
api.storage.local.get({ ...cfg, logs: [] }).then((saved) => {
  loadLogs(saved.logs);
  baseEl.value = saved.base;
  reasonEl.value = saved.reason;
  sinkOnEl.checked = saved.sinkOn;
  sinkUrlEl.value = saved.sinkUrl;
  if (saved.model) {
    modelEl.append(Object.assign(document.createElement("option"), { value: saved.model, textContent: saved.model }));
    modelEl.value = saved.model;
  }
  syncCfg();
  loadModels();
});
