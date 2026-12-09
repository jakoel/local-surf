// Remote control: connects OUT to the local bridge (tools/bridge.js) and runs the commands it hands over, so scripts,
// curl, an MCP client or Claude Code can drive the extension. Off unless "Remote control" is ticked in the settings.
// Protocol: long-poll GET /ext/poll (carries a state snapshot in X-Surf-State) -> {id,type,payload} -> run the
// handler -> POST /ext/report {id, ok, data|error}. Commands run without blocking the poll loop, so "stop" still gets through.

import { cfg } from "./state.js";
import { ui } from "./bus.js";

let handlers = null;   // { snapshot(), commands: { type: async (payload) => data } }
let gen = 0;           // bumped on every restart so an old loop notices it was replaced
let ctl = null;

const base = () => cfg.remoteUrl.trim().replace(/\/$/, "");
const authHeaders = (extra = {}) => ({ Authorization: "Bearer " + cfg.remoteToken.trim(), ...extra });
const nap = (ms) => new Promise((r) => setTimeout(r, ms));

// Push the current state right away (the poll only carries it at the start of each long poll, so it can be ~20 s old).
let lastPush = 0, pushTimer = null;
export function pushState() {
  if (!handlers || !cfg.remoteOn || !cfg.remoteToken.trim()) return;
  const wait = 400 - (Date.now() - lastPush);
  if (wait > 0) { if (!pushTimer) pushTimer = setTimeout(() => { pushTimer = null; pushState(); }, wait); return; }
  lastPush = Date.now();
  fetch(base() + "/ext/state", { method: "POST", headers: authHeaders({ "Content-Type": "application/json" }), body: JSON.stringify(handlers.snapshot()) }).catch(() => {});
}

export function setupRemote(h) {
  handlers = h;
  applyRemote();
}

// Call after the remote settings change.
export function applyRemote() {
  gen++;
  if (ctl) ctl.abort();
  ctl = null;
  ui.remote("");
  if (handlers && cfg.remoteOn && cfg.remoteToken.trim()) loop(gen);
}

async function loop(mine) {
  let wait = 1000;
  while (mine === gen) {
    ctl = new AbortController();
    try {
      const res = await fetch(base() + "/ext/poll", {
        headers: authHeaders({ "X-Surf-State": encodeURIComponent(JSON.stringify(handlers.snapshot())) }),
        signal: ctl.signal
      });
      if (mine !== gen) return;
      if (res.status === 401) { ui.remote("bad token"); await nap(5000); continue; }
      if (!res.ok) throw new Error("HTTP " + res.status);
      ui.remote("connected");
      wait = 1000;
      if (res.status === 200) dispatch(await res.json());
    } catch {
      if (mine !== gen) return;
      ui.remote("offline");
      await nap(wait);
      wait = Math.min(wait * 2, 10000);
    }
  }
}

function dispatch(cmd) {
  const report = (body) => fetch(base() + "/ext/report", {
    method: "POST", headers: authHeaders({ "Content-Type": "application/json" }), body: JSON.stringify({ id: cmd.id, ...body })
  }).catch(() => {});
  const run = handlers.commands[cmd.type];
  if (!run) return report({ ok: false, error: "unknown command " + cmd.type });
  Promise.resolve().then(() => run(cmd.payload || {})).then(
    (data) => report({ ok: true, data }),
    (e) => report({ ok: false, error: (e && e.message) || String(e) })
  );
}
