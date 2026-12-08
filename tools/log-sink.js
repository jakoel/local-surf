// Local log sink for the extension. Run: node tools/log-sink.js
// Listens on 127.0.0.1 only and appends every POSTed event to logs/agent.jsonl.
const http = require("http");
const fs = require("fs");
const path = require("path");

const PORT = Number(process.env.PORT) || 8765;
const FILE = path.join(__dirname, "..", "logs", "agent.jsonl");
fs.mkdirSync(path.dirname(FILE), { recursive: true });

http.createServer((req, res) => {
  const origin = req.headers.origin || "";
  // only the extension itself may write (blocks random web pages from posting to this port)
  const allowed = origin.startsWith("moz-extension://") || origin === "";
  const cors = allowed && origin ? { "Access-Control-Allow-Origin": origin, "Access-Control-Allow-Headers": "content-type" } : {};
  if (req.method === "OPTIONS") { res.writeHead(allowed ? 204 : 403, cors); return res.end(); }
  if (req.method !== "POST" || req.url !== "/log" || !allowed) { res.writeHead(403, cors); return res.end(); }
  let body = "";
  req.on("data", (c) => { body += c; if (body.length > 1e6) req.destroy(); });
  req.on("end", () => {
    try {
      const line = JSON.stringify(JSON.parse(body));
      fs.appendFileSync(FILE, line + "\n");
      res.writeHead(204, cors);
    } catch {
      res.writeHead(400, cors);
    }
    res.end();
  });
}).listen(PORT, "127.0.0.1", () => console.log("log sink on http://127.0.0.1:" + PORT + "/log -> " + FILE));
