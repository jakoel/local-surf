// Audit loop: run each site's guide test WITH its guide and again WITHOUT (control), read the outcome, and flag what to fix.
//   node tools/audit.js aliexpress.com,x.com        (or no argument for every guided site)
// Writes logs/audit/<time>/report.md (a table of metrics + flags + each final report) and one .jsonl log per run.
// The loop it supports: audit -> read the flagged runs and logs -> fix the guide (site-specific) or the code (general)
// -> audit again -> keep a guide only if it is not worse than the control. Needs tools/bridge.js running and the sidebar paired.
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const BRIDGE = process.env.SURF_BRIDGE || "http://127.0.0.1:8765";
const TOKEN = process.env.SURF_TOKEN || fs.readFileSync(path.join(__dirname, ".bridge-token"), "utf8").trim();
const call = async (method, route, body, ms = 30000) => {
  const r = await fetch(BRIDGE + route, { method, headers: { Authorization: "Bearer " + TOKEN, "Content-Type": "application/json" }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(ms) });
  const t = await r.text();
  return [r.status, t ? JSON.parse(t) : null];
};

// What the audit looks for in one run. Each flag names the likely fix.
function analyse(ev, report, seconds) {
  const calls = ev.filter((e) => e.type === "tool_call");
  const model = ev.filter((e) => e.type === "model");
  const urls = (report.match(/https?:[/][/][^\s)\]]+/g) || []).length;
  const flags = [];
  if (seconds > 40) flags.push("slow (" + seconds + "s)");
  if (calls.length > 8) flags.push("many steps (" + calls.length + ")");
  if (model.some((e) => e.think)) flags.push("reasoning used");
  if (/not shown|not displayed|unable to|could not|cannot/i.test(report)) flags.push("answer says something is missing");
  if (!urls) flags.push("no links in the report");
  if (model.some((e) => /BOT CHECK/.test(e.prompt || ""))) flags.push("hit a bot check");
  if (ev.some((e) => e.type === "aborted")) flags.push("stuck guard fired");
  if (ev.some((e) => e.type === "parse_error" || e.type === "think_fallback")) flags.push("model reply problem");
  if (ev.some((e) => e.type === "tool_result" && e.ok === false)) flags.push("a tool failed");
  if (report.length < 60) flags.push("very short report");
  return { steps: calls.length, tools: [...new Set(calls.map((e) => { try { return JSON.parse(e.args).tool; } catch { return e.tool; } }))].join(","), links: urls, flags };
}

async function run(task, control) {
  const t0 = Date.now();
  let res = null, err = null;
  try {
    let st;
    [st, res] = await call("POST", "/api/task", { task, newChat: true, timeout_s: 240, ...(control ? { guides: false } : {}) }, 270000);
    if (st === 202) { await call("POST", "/api/stop", {}); err = "timeout"; }
  } catch (e) { err = String(e.message || e); try { await call("POST", "/api/stop", {}); } catch {} }
  const [, log] = await call("GET", "/api/log?limit=2000").catch(() => [0, { events: [] }]);
  const seconds = Math.round((Date.now() - t0) / 1000);
  const report = (res && res.result && res.result.report) || "";
  return { events: log.events || [], report, seconds, status: res && res.result ? res.result.status : err || "?", ...analyse(log.events || [], report, seconds) };
}

(async () => {
  const guides = JSON.parse(fs.readFileSync(path.join(ROOT, "memory", "sites.json"), "utf8")).sites;
  const only = process.argv[2] ? process.argv[2].split(",") : null;
  const dir = path.join(ROOT, "logs", "audit", new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19));
  fs.mkdirSync(dir, { recursive: true });
  const rows = [];
  let md = "# Audit " + new Date().toISOString() + "\n\n";
  for (const [site, g] of Object.entries(guides)) {
    if ((only && !only.includes(site)) || !g.test) continue;
    console.log("auditing " + site + " ...");
    const withG = await run(g.test.task, false);
    const ctl = await run(g.test.task, true);
    for (const [name, r] of [["guide", withG], ["control", ctl]]) fs.writeFileSync(path.join(dir, site + "." + name + ".jsonl"), r.events.map((e) => JSON.stringify(e)).join("\n"));
    const verdict = withG.seconds > ctl.seconds * 1.5 && withG.seconds > 30 ? "guide slower" : withG.flags.length > ctl.flags.length ? "guide has more problems" : withG.seconds < ctl.seconds * 0.7 ? "guide faster" : "similar";
    rows.push({ site, guide: withG, control: ctl, verdict });
    md += "## " + site + " - " + verdict + "\n\nTask: " + g.test.task + "\n\n| | seconds | steps | links | flags |\n|---|---|---|---|---|\n" +
      "| guide | " + withG.seconds + " | " + withG.steps + " | " + withG.links + " | " + (withG.flags.join("; ") || "none") + " |\n" +
      "| control | " + ctl.seconds + " | " + ctl.steps + " | " + ctl.links + " | " + (ctl.flags.join("; ") || "none") + " |\n\n" +
      "**Guide run report**\n\n" + withG.report + "\n\n**Control run report**\n\n" + ctl.report + "\n\n";
    console.log("  guide " + withG.seconds + "s/" + withG.steps + " steps [" + withG.flags.join("; ") + "]   control " + ctl.seconds + "s/" + ctl.steps + " steps [" + ctl.flags.join("; ") + "]  -> " + verdict);
  }
  fs.writeFileSync(path.join(dir, "report.md"), md);
  console.log("\nreport: " + path.join(dir, "report.md"));
})();
