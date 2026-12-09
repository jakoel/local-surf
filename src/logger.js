// Structured event log: kept in memory, persisted to storage.local, optionally streamed to tools/log-sink.js.

import { api, state, cfg } from "./state.js";
import { MAX_LOG } from "./config.js";
import { ui } from "./bus.js";

export let logs = [];          // live binding: importers always see the current array
let saveTimer = null;
let listener = null;
let sinkWarned = false;      // show the "sink not reachable" message once per outage

export const clip = (v, n = 800) => {
  if (v == null) return v;
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s.length > n ? s.slice(0, n) + "…[+" + (s.length - n) + " chars]" : s;
};

const persist = () => api.storage.local.set({ logs }).catch(() => {});

export function loadLogs(saved) {
  logs = Array.isArray(saved) ? saved : [];
  state.runId = logs.reduce((m, e) => Math.max(m, e.run || 0), 0);
}

export function clearLogs() {
  logs = [];
  persist();
}

// ui.js registers a callback so the open log viewer updates live.
export function onLog(fn) { listener = fn; }

export function logEvent(type, data = {}) {
  const e = { t: new Date().toISOString(), run: state.runId, type, ...data };
  logs.push(e);
  if (logs.length > MAX_LOG) logs.splice(0, logs.length - MAX_LOG);
  clearTimeout(saveTimer);
  saveTimer = setTimeout(persist, 400);
  const targets = [];
  if (cfg.sinkOn && cfg.sinkUrl.trim()) targets.push({ url: cfg.sinkUrl.trim(), headers: {} });
  if (cfg.remoteOn && cfg.remoteToken.trim()) {
    const url = cfg.remoteUrl.trim().replace(/\/$/, "") + "/log";
    if (!targets.some((t) => t.url === url)) targets.push({ url, headers: { Authorization: "Bearer " + cfg.remoteToken.trim() } });
  }
  for (const t of targets) {
    fetch(t.url, { method: "POST", headers: { "Content-Type": "text/plain", ...t.headers }, body: JSON.stringify(e) }).then(
      () => { sinkWarned = false; },
      () => { if (!sinkWarned) { sinkWarned = true; ui.addMsg("step err", "Log stream not reachable at " + t.url + " (is node tools/bridge.js running?)"); } }
    );
  }
  if (listener) listener(e);
}
