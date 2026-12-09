// Re-tests the built-in site guides (memory/sites.json) against the live sites, through the bridge.
//   node tools/verify-guides.js              all sites
//   node tools/verify-guides.js reddit.com,amazon.com
// For each site it runs the guide's test task in a fresh conversation and checks: the task finished, the report matches
// `expect`, the guide was in the prompt, and (if given) a url matching `expectUrl` was visited, i.e. the tip was actually used.
// Per-site logs and a summary go to logs/verify/. Needs tools/bridge.js running and the sidebar paired (Remote control on).
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const BRIDGE = process.env.SURF_BRIDGE || "http://127.0.0.1:8765";
const TOKEN = process.env.SURF_TOKEN || fs.readFileSync(path.join(__dirname, ".bridge-token"), "utf8").trim();
const CONTROL = process.env.SURF_NO_GUIDES === "1"; // control run: guides hidden, so the difference to a normal run is what the guides contribute
const OUT = path.join(ROOT, "logs", CONTROL ? "verify-control" : "verify");
fs.mkdirSync(OUT, { recursive: true });

const call = async (method, route, body, ms = 30000) => {
  const r = await fetch(BRIDGE + route, { method, headers: { Authorization: "Bearer " + TOKEN, "Content-Type": "application/json" }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(ms) });
  const t = await r.text();
  return [r.status, t ? JSON.parse(t) : null];
};

(async () => {
  const guides = JSON.parse(fs.readFileSync(path.join(ROOT, "memory", "sites.json"), "utf8")).sites;
  const only = process.argv[2] ? process.argv[2].split(",") : null;
  const rows = [];
  for (const [site, g] of Object.entries(guides)) {
    if (only && !only.includes(site)) continue;
    if (!g.test) continue;
    const t0 = Date.now();
    let res = null, err = null;
    try {
      let status;
      [status, res] = await call("POST", "/api/task", { task: g.test.task, newChat: true, timeout_s: 240, ...(CONTROL ? { guides: false } : {}) }, 270000);
      if (status === 202) { await call("POST", "/api/stop", {}); err = "timeout"; }
    } catch (e) { err = String(e.message || e); try { await call("POST", "/api/stop", {}); } catch {} }
    const [, log] = await call("GET", "/api/log?limit=2000").catch(() => [0, { events: [] }]);
    const ev = log.events || [];
    fs.writeFileSync(path.join(OUT, site + ".jsonl"), ev.map((e) => JSON.stringify(e)).join("\n"));
    const report = (res && res.result && res.result.report) || "";
    const urls = ev.filter((e) => e.type === "tool_call").map((e) => e.args || "").join(" ");
    const checks = {
      finished: !!(res && res.result && res.result.status === "done"),
      expect: g.test.expect ? new RegExp(g.test.expect, "i").test(report) : true,
      guideSeen: ev.some((e) => e.type === "model" && (e.guides || []).includes(site)),
      urlUsed: g.test.expectUrl ? new RegExp(g.test.expectUrl, "i").test(urls) : true
    };
    const ok = CONTROL ? checks.finished && checks.expect : Object.values(checks).every(Boolean); // control: only "did it work"; urlUsed and guideSeen are just reported
    rows.push({ site, ok, seconds: Math.round((Date.now() - t0) / 1000), steps: ev.filter((e) => e.type === "tool_call").length, ...checks, err });
    console.log((ok ? "PASS " : "FAIL ") + site.padEnd(22) + String(rows[rows.length - 1].seconds).padStart(4) + "s  " + JSON.stringify(checks) + (err ? " " + err : ""));
  }
  fs.writeFileSync(path.join(OUT, "summary.json"), JSON.stringify(rows, null, 2));
  console.log(rows.filter((r) => r.ok).length + "/" + rows.length + " passed");
  // compare with the control run (SURF_NO_GUIDES=1): a guide only counts if it is not slower or longer than no guide at all
  const ctlFile = path.join(ROOT, "logs", "verify-control", "summary.json");
  if (!CONTROL && fs.existsSync(ctlFile)) {
    const ctl = Object.fromEntries(JSON.parse(fs.readFileSync(ctlFile, "utf8")).map((r) => [r.site, r]));
    console.log("\nwith guide vs control (seconds / steps):");
    for (const r of rows) { const c = ctl[r.site]; if (c) console.log("  " + r.site.padEnd(22) + String(r.seconds).padStart(4) + "s " + String(r.steps).padStart(2) + "  vs  " + String(c.seconds).padStart(4) + "s " + String(c.steps || "?").padStart(2) + (r.seconds > c.seconds * 1.5 && r.seconds > 30 ? "   <-- slower with the guide" : "")); }
  }
})();
