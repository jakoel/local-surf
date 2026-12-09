// MCP server (stdio) that wraps the local bridge, so Claude Code or any MCP client can drive the extension.
//   claude mcp add local-surf -- node D:/extension/tools/mcp.js
// Needs tools/bridge.js running and the sidebar's "Remote control" switched on. No dependencies (Node 18+).
// Env: SURF_BRIDGE (default http://127.0.0.1:8765), SURF_TOKEN (default: read from tools/.bridge-token).

const fs = require("fs");
const path = require("path");

const BRIDGE = (process.env.SURF_BRIDGE || "http://127.0.0.1:8765").replace(/\/$/, "");
function token() {
  if (process.env.SURF_TOKEN) return process.env.SURF_TOKEN;
  try { return fs.readFileSync(path.join(__dirname, ".bridge-token"), "utf8").trim(); } catch { return ""; }
}

async function call(method, route, body) {
  const res = await fetch(BRIDGE + route, {
    method,
    headers: { Authorization: "Bearer " + token(), "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await res.text();
  let data; try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  if (!res.ok && res.status !== 202) throw new Error((data && data.error) || ("HTTP " + res.status));
  return data;
}

const TOOLS = [
  { name: "surf_run", description: "Give the browser agent a task and (by default) wait for its Markdown report. Set new_chat to start from a clean conversation.",
    schema: { type: "object", properties: { task: { type: "string" }, new_chat: { type: "boolean", description: "default true: every task starts a fresh conversation (and clears the logs); false continues the current one" }, keep_logs: { type: "boolean", description: "with new_chat: keep the logs" }, wait: { type: "boolean", description: "default true; false returns an id at once" }, timeout_s: { type: "number", description: "max seconds to wait (default 600)" }, interrupt: { type: "boolean", description: "stop a running task first" }, guides: { type: "boolean", description: "false = hide all site guides for this task (control run)" }, verify: { type: "boolean", description: "false = skip the selection check (control run)" }, model: { type: "string" }, reasoning: { type: "string", enum: ["adaptive", "always", "never"] } }, required: ["task"] },
    run: (a) => call("POST", "/api/task", { task: a.task, newChat: a.new_chat !== false, keepLogs: a.keep_logs, wait: a.wait, timeout_s: a.timeout_s, interrupt: a.interrupt, guides: a.guides, verify: a.verify, model: a.model, reasoning: a.reasoning }) },
  { name: "surf_result", description: "Get the result of an earlier surf_run id (optionally wait up to wait_s seconds).",
    schema: { type: "object", properties: { id: { type: "string" }, wait_s: { type: "number" } }, required: ["id"] },
    run: (a) => call("GET", "/api/result/" + encodeURIComponent(a.id) + (a.wait_s ? "?wait=" + a.wait_s : "")) },
  { name: "surf_status", description: "Is the extension connected, is a task running, which step, context usage.",
    schema: { type: "object", properties: {} }, run: () => call("GET", "/api/status") },
  { name: "surf_stop", description: "Stop the running task immediately.", schema: { type: "object", properties: {} }, run: () => call("POST", "/api/stop", {}) },
  { name: "surf_new_chat", description: "Start a new conversation. Clears the chat and the logs unless keep_logs is true.",
    schema: { type: "object", properties: { keep_logs: { type: "boolean" } } }, run: (a) => call("POST", "/api/new-chat", { keepLogs: a.keep_logs }) },
  { name: "surf_log", description: "Read the agent's structured log events. Use since=<last seq> to read only new ones; types filters, e.g. 'model,tool_call,tool_result,finish,error'.",
    schema: { type: "object", properties: { since: { type: "number" }, limit: { type: "number" }, types: { type: "string" } } },
    run: (a) => call("GET", "/api/log?since=" + (a.since || 0) + "&limit=" + (a.limit || 100) + (a.types ? "&types=" + encodeURIComponent(a.types) : "")) },
  { name: "surf_clear_logs", description: "Clear the logs (the old file is archived under logs/archive).", schema: { type: "object", properties: {} }, run: () => call("POST", "/api/logs/clear", {}) },
  { name: "surf_settings", description: "Read the settings, or change them by passing fields: model, reasoning (adaptive|always|never), watch (bool), base (Ollama URL).",
    schema: { type: "object", properties: { model: { type: "string" }, reasoning: { type: "string" }, watch: { type: "boolean" }, base: { type: "string" } } },
    run: (a) => (Object.keys(a).length ? call("PUT", "/api/settings", a) : call("GET", "/api/settings")) },
  { name: "surf_models", description: "List the local Ollama models.", schema: { type: "object", properties: {} }, run: () => call("GET", "/api/models") },
  { name: "surf_sites", description: "Manage the remembered per-site tips: list them, add a tip (site + text), remove one site, or clear all.",
    schema: { type: "object", properties: { action: { type: "string", enum: ["list", "add", "remove", "clear"] }, site: { type: "string" }, text: { type: "string" } } },
    run: (a) => (a.action === "add" ? call("PUT", "/api/sites", { site: a.site, text: a.text }) : a.action === "remove" ? call("DELETE", "/api/sites", { site: a.site }) : a.action === "clear" ? call("DELETE", "/api/sites", {}) : call("GET", "/api/sites")) }
];

// ---------- minimal MCP over stdio (newline-delimited JSON-RPC 2.0) ----------
const out = (m) => process.stdout.write(JSON.stringify(m) + "\n");

async function handle(msg) {
  const { id, method, params } = msg;
  if (method === "initialize") {
    return out({ jsonrpc: "2.0", id, result: { protocolVersion: (params && params.protocolVersion) || "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "local-surf", version: "1.0.0" } } });
  }
  if (method === "ping") return out({ jsonrpc: "2.0", id, result: {} });
  if (method === "tools/list") {
    return out({ jsonrpc: "2.0", id, result: { tools: TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.schema })) } });
  }
  if (method === "tools/call") {
    const t = TOOLS.find((x) => x.name === params.name);
    if (!t) return out({ jsonrpc: "2.0", id, error: { code: -32602, message: "unknown tool " + params.name } });
    try {
      const data = await t.run(params.arguments || {});
      return out({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] } });
    } catch (e) {
      return out({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: String(e.message || e) + " (is tools/bridge.js running, and is Remote control on in the sidebar?)" }] } });
    }
  }
  if (id !== undefined) out({ jsonrpc: "2.0", id, error: { code: -32601, message: "method not found: " + method } });
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (line) { try { handle(JSON.parse(line)); } catch {} }
  }
});
