// Local bridge: lets scripts, curl, an MCP client (tools/mcp.js) or Claude Code drive the extension.
//   node tools/bridge.js            (listens on 127.0.0.1:8765, PORT=... to change)
//
// The browser can't host a server, so the sidebar connects OUT to this process:
//   extension -> GET /ext/poll (long poll) -> receives a command -> runs it -> POST /ext/report with the outcome
//   extension -> POST /log                  -> every structured log event (kept in memory + logs/agent.jsonl)
//   client    -> /api/...                   -> queued as commands for the extension (Bearer token required)
//
// Security: 127.0.0.1 only, Host header must be loopback (blocks DNS rebinding), and /api and /ext need the token in
// tools/.bridge-token (created on first start). Browsers' web pages never know the token. /log also accepts the
// extension's own origin without a token, for the plain log stream.
// No dependencies (Node 18+).

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = Number(process.env.PORT) || 8765;
const ROOT = path.join(__dirname, "..");
const LOG_DIR = process.env.SURF_LOG_DIR || path.join(ROOT, "logs");
const LOG_FILE = path.join(LOG_DIR, "agent.jsonl");
const TOKEN_FILE = path.join(__dirname, ".bridge-token");
const RING_MAX = 5000;       // events kept in memory for /api/log
const POLL_HOLD_MS = 20000;  // how long an idle /ext/poll waits for a command
const CONNECTED_MS = 35000;  // the extension counts as connected if it polled within this time
const CMD_TIMEOUT_MS = 15000; // quick commands (stop, settings, ...) must be answered within this

fs.mkdirSync(LOG_DIR, { recursive: true });
let TOKEN = process.env.SURF_TOKEN || "";
if (!TOKEN) {
  try { TOKEN = fs.readFileSync(TOKEN_FILE, "utf8").trim(); } catch {}
  if (!TOKEN) { TOKEN = crypto.randomBytes(24).toString("hex"); fs.writeFileSync(TOKEN_FILE, TOKEN + "\n", { mode: 0o600 }); }
}

// ---------- state ----------
let seq = 0;
let ring = [];                 // [{seq, ...event}]
let lastPoll = 0, lastState = null;
let waitingPoll = null;        // the held /ext/poll response, if any
let nextId = 1;
const queue = [];              // commands not yet handed to the extension
const cmds = new Map();        // id -> { id, type, payload, status, created, result, error, waiters:[] }

const now = () => Date.now();
const connected = () => now() - lastPoll < CONNECTED_MS;
const loopbackHost = (h) => /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(h || "");

function send(res, code, body, headers = {}) {
  const data = body === undefined ? "" : JSON.stringify(body);
  res.writeHead(code, { "Content-Type": "application/json", ...headers });
  res.end(data);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (c) => { body += c; if (body.length > 2e6) { req.destroy(); reject(new Error("body too large")); } });
    req.on("end", () => { if (!body) return resolve({}); try { resolve(JSON.parse(body)); } catch { reject(new Error("invalid JSON")); } });
    req.on("error", reject);
  });
}

// ---------- commands ----------
function enqueue(type, payload = {}) {
  const c = { id: "c" + nextId++, type, payload, status: "queued", created: now(), result: null, error: null, waiters: [] };
  cmds.set(c.id, c);
  queue.push(c);
  flushPoll();
  // forget old finished commands
  for (const [id, x] of cmds) if (x.status !== "queued" && x.status !== "running" && now() - x.created > 3600000) cmds.delete(id);
  return c;
}

function flushPoll() {
  if (waitingPoll && queue.length) {
    const c = queue.shift();
    c.status = "running";
    const { res, timer, cors } = waitingPoll;
    waitingPoll = null;
    clearTimeout(timer);
    send(res, 200, { id: c.id, type: c.type, payload: c.payload }, cors);
  }
}

function finish(c, ok, data, error) {
  c.status = ok ? "done" : "error";
  c.result = data === undefined ? null : data;
  c.error = ok ? null : String(error || "failed");
  c.finished = now();
  for (const w of c.waiters.splice(0)) w();
}

// Resolves when the command finishes or the timeout passes (whichever first).
const waitFor = (c, ms) => new Promise((resolve) => {
  if (c.status === "done" || c.status === "error") return resolve();
  const t = setTimeout(resolve, ms);
  c.waiters.push(() => { clearTimeout(t); resolve(); });
});

const view = (c) => ({ id: c.id, type: c.type, status: c.status, result: c.result, error: c.error, ms: (c.finished || now()) - c.created });

async function ask(res, type, payload, ms = CMD_TIMEOUT_MS) {
  if (!connected()) return send(res, 503, { error: "extension not connected (open the sidebar, enable Remote control in settings)" });
  const c = enqueue(type, payload);
  await waitFor(c, ms);
  if (c.status === "done") return send(res, 200, c.result === null ? { ok: true } : c.result);
  if (c.status === "error") return send(res, 422, { error: c.error });
  send(res, 504, { error: "extension did not answer in time", id: c.id });
}

// ---------- log stream ----------
function archiveLog() {
  try {
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > 0) {
      const dir = path.join(LOG_DIR, "archive");
      fs.mkdirSync(dir, { recursive: true });
      fs.renameSync(LOG_FILE, path.join(dir, "agent-" + new Date().toISOString().replace(/[:.]/g, "-") + ".jsonl"));
    }
  } catch {}
}

function recordEvent(e) {
  if (e && e.type === "logs_cleared") { archiveLog(); ring = []; }
  e.seq = ++seq;
  ring.push(e);
  if (ring.length > RING_MAX) ring.splice(0, ring.length - RING_MAX);
  try { fs.appendFileSync(LOG_FILE, JSON.stringify(e) + "\n"); } catch {}
}

// ---------- http ----------
const authed = (req) => {
  const h = req.headers.authorization || "";
  const given = h.startsWith("Bearer ") ? h.slice(7) : "";
  const a = Buffer.from(given), b = Buffer.from(TOKEN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

http.createServer(async (req, res) => {
  const origin = req.headers.origin || "";
  const fromExt = origin.startsWith("moz-extension://");
  const cors = fromExt ? {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Headers": "content-type, authorization, x-surf-state",
    "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS"
  } : {};
  const url = new URL(req.url, "http://127.0.0.1");
  const p = url.pathname;

  if (!loopbackHost(req.headers.host)) return send(res, 403, { error: "bad host" }, cors);
  if (origin && !fromExt) return send(res, 403, { error: "origin not allowed" }, cors); // a web page, not a script
  if (req.method === "OPTIONS") { res.writeHead(fromExt ? 204 : 403, cors); return res.end(); }

  try {
    // --- plain log stream from the extension (origin check, or token) ---
    if (p === "/log" && req.method === "POST") {
      if (!fromExt && !authed(req)) return send(res, 401, { error: "unauthorized" }, cors);
      const e = await readBody(req);
      recordEvent(e);
      res.writeHead(204, cors);
      return res.end();
    }

    // --- extension side ---
    if (p.startsWith("/ext/")) {
      if (!authed(req)) return send(res, 401, { error: "bad token" }, cors);
      if (p === "/ext/poll" && req.method === "GET") {
        lastPoll = now();
        try { lastState = JSON.parse(decodeURIComponent(req.headers["x-surf-state"] || "null")); } catch {}
        if (waitingPoll) { clearTimeout(waitingPoll.timer); send(waitingPoll.res, 204, undefined, waitingPoll.cors); waitingPoll = null; } // a newer poll replaces the old one
        if (queue.length) {
          const c = queue.shift();
          c.status = "running";
          return send(res, 200, { id: c.id, type: c.type, payload: c.payload }, cors);
        }
        const timer = setTimeout(() => { if (waitingPoll && waitingPoll.res === res) { waitingPoll = null; lastPoll = now(); send(res, 204, undefined, cors); } }, POLL_HOLD_MS);
        waitingPoll = { res, timer, cors };
        res.on("close", () => { if (waitingPoll && waitingPoll.res === res) { clearTimeout(timer); waitingPoll = null; } });
        return;
      }
      if (p === "/ext/state" && req.method === "POST") { // the sidebar pushes its state whenever it changes
        try { lastState = await readBody(req); } catch {}
        return send(res, 200, { ok: true }, cors);
      }
      if (p === "/ext/report" && req.method === "POST") {
        const b = await readBody(req);
        const c = cmds.get(b.id);
        if (c) finish(c, b.ok !== false, b.data, b.error);
        return send(res, 200, { ok: true }, cors);
      }
      return send(res, 404, { error: "not found" }, cors);
    }

    // --- client side ---
    if (p.startsWith("/api/")) {
      if (!authed(req)) return send(res, 401, { error: "unauthorized: send 'Authorization: Bearer <token from tools/.bridge-token>'" });
      const body = req.method === "POST" || req.method === "PUT" || req.method === "DELETE" ? await readBody(req).catch(() => ({})) : {};

      if (p === "/api/status" && req.method === "GET") {
        return send(res, 200, { extension: { connected: connected(), lastPollMsAgo: lastPoll ? now() - lastPoll : null, state: lastState }, queued: queue.length, lastSeq: seq });
      }
      if (p === "/api/task" && req.method === "POST") {
        if (!body.task || typeof body.task !== "string") return send(res, 400, { error: 'body needs {"task":"..."}' });
        if (!connected()) return send(res, 503, { error: "extension not connected (open the sidebar, enable Remote control in settings)" });
        const c = enqueue("task", { task: body.task, newChat: body.newChat !== false, keepLogs: !!body.keepLogs, model: body.model, reasoning: body.reasoning, interrupt: !!body.interrupt, guides: body.guides, verify: body.verify });
        if (body.wait === false) return send(res, 202, { id: c.id, status: "queued" });
        const secs = Math.min(Math.max(Number(body.timeout_s) || 600, 5), 3600);
        await waitFor(c, secs * 1000);
        if (c.status === "done") return send(res, 200, view(c));
        if (c.status === "error") return send(res, 422, view(c));
        return send(res, 202, { ...view(c), note: "still running; poll GET /api/result/" + c.id });
      }
      const m = p.match(/^\/api\/result\/(c\d+)$/);
      if (m && req.method === "GET") {
        const c = cmds.get(m[1]);
        if (!c) return send(res, 404, { error: "unknown id" });
        const secs = Math.min(Number(url.searchParams.get("wait")) || 0, 120);
        if (secs) await waitFor(c, secs * 1000);
        return send(res, 200, view(c));
      }
      if (p === "/api/stop" && req.method === "POST") return ask(res, "stop", {});
      if (p === "/api/new-chat" && req.method === "POST") return ask(res, "new_chat", { keepLogs: !!body.keepLogs });
      if (p === "/api/logs/clear" && req.method === "POST") return ask(res, "clear_logs", {});
      if (p === "/api/settings" && req.method === "GET") return ask(res, "get_settings", {});
      if (p === "/api/settings" && req.method === "PUT") return ask(res, "put_settings", body);
      if (p === "/api/models" && req.method === "GET") return ask(res, "get_models", {});
      if (p === "/api/sites" && req.method === "GET") return ask(res, "get_sites", {});
      if (p === "/api/sites" && req.method === "PUT") return ask(res, "add_site_note", body);       // {site, text}
      if (p === "/api/sites" && req.method === "DELETE") return ask(res, "clear_sites", body);      // {} = all, {site} = one
      if (p === "/api/log" && req.method === "GET") {
        const since = Number(url.searchParams.get("since")) || 0;
        const limit = Math.min(Number(url.searchParams.get("limit")) || 200, 2000);
        const types = (url.searchParams.get("types") || "").split(",").filter(Boolean);
        let ev = ring.filter((e) => e.seq > since && (!types.length || types.includes(e.type)));
        const total = ev.length;
        if (since === 0 || ev.length > limit) ev = ev.slice(-limit); // newest first window when catching up
        return send(res, 200, { events: ev, last: seq, total });
      }
      return send(res, 404, { error: "not found" });
    }
    return send(res, 404, { error: "not found" }, cors);
  } catch (e) {
    return send(res, 400, { error: e.message || "bad request" }, cors);
  }
}).listen(PORT, "127.0.0.1", () => {
  console.log("bridge on http://127.0.0.1:" + PORT);
  console.log("token file: " + TOKEN_FILE);
  console.log("token: " + TOKEN);
  console.log("In the sidebar: Settings -> Remote control -> paste the token.");
});
