// Shared mutable state. Every module imports from here; this file imports nothing.

export const api = globalThis.browser ?? globalThis.chrome;

// Runtime state of the current session.
export const state = {
  ctl: null,            // AbortController of the running task: Stop aborts the in-flight model request through it
  running: false,       // a task is in progress
  step: 0,              // current step number of the running task
  task: "",             // text of the running task
  guides: true,         // false = hide all site guides for this task (used to measure what they contribute)
  gate: false,          // true = completeness gate before a ranking task finishes (src/verify.js). Off: no measured gain
  verify: false,        // true = run the selection check (src/verify.js). Off by default: it showed no benefit in the benchmark
  stop: false,          // set by the Stop button; loops check it between steps
  history: [],          // earlier {role, content} turns of the chat (reports are clipped)
  agentTabId: null,     // the background tab the agent drives
  runId: 0,             // increments per task, stamped on every log event
  ctxPct: 0,            // last measured context usage (percent of NUM_CTX)
  charsPerToken: 3.6    // calibrated from Ollama's real prompt token counts
};

// User settings (mirrored from the settings panel, persisted in storage.local by ui.js).
export const cfg = {
  base: "http://127.0.0.1:11434",
  model: "",
  reason: "adaptive",   // "adaptive" | "always" | "never": see agent.js
  watch: true,          // bring the agent tab to the front while it scrolls, so the scrolling can be watched
  sinkOn: false,        // stream log events to tools/log-sink.js
  sinkUrl: "http://127.0.0.1:8765/log",
  remoteOn: false,      // let tools/bridge.js drive the extension (off by default)
  remoteUrl: "http://127.0.0.1:8765",
  remoteToken: ""       // shared secret from tools/.bridge-token
};

export const baseUrl = () => cfg.base.trim().replace(/\/$/, "");
