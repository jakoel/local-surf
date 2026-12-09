// Failure classes per 100 tool calls for each benchmark round, to see whether a fix worked. Run: node tools/failure-trend.js
process.chdir(require("path").join(__dirname, "..", "logs"));
const fs = require("fs"), path = require("path");
const order = ["baseline", "new-verify-off", "new-verify-on", "round3", "round4", "round5-dev", "round5-holdout", "round6-all", "round7", "round8-find"];
const classes = [
  ["loop: already read / SKIPPED", (e) => /already read; its facts|SKIPPED \(already opened/.test(e.result || "")],
  ["bug: open_many crashed", (e) => /can't access property "sections"/.test(e.result || "")],
  ["usage: unknown page id (find/read_section)", (e) => /unknown page/.test(e.result || "")],
  ["usage: rank metric not in notes", (e) => /no noted item carries/.test(e.result || "")],
  ["usage: no such section / element", (e) => /no such section|no element /.test(e.result || "")],
];
const rows = {}; const runs = {}, calls = {}, aborted = {};
for (const r of order) {
  const d = path.join("bench", r); if (!fs.existsSync(d)) continue;
  runs[r] = 0; calls[r] = 0; aborted[r] = 0;
  for (const f of fs.readdirSync(d).filter((x) => x.endsWith(".jsonl"))) {
    const ev = fs.readFileSync(path.join(d, f), "utf8").trim().split("\n").filter(Boolean).map((x) => JSON.parse(x));
    runs[r]++; calls[r] += ev.filter((e) => e.type === "tool_call").length;
    if (ev.some((e) => e.type === "aborted" || e.type === "step_limit")) aborted[r]++;
    for (const e of ev) if (e.type === "tool_result") for (const [name, test] of classes) if (test(e)) { rows[name] = rows[name] || {}; rows[name][r] = (rows[name][r] || 0) + 1; break; }
  }
}
const cols = Object.keys(runs);
console.log("per 100 tool calls".padEnd(46), cols.map((c) => c.replace("new-verify-", "nv-").replace("round", "r").slice(0, 9).padStart(9)).join(""));
console.log("runs / calls".padEnd(46), cols.map((c) => (runs[c] + "/" + calls[c]).padStart(9)).join(""));
for (const [name] of classes) console.log(name.padEnd(46), cols.map((c) => (((rows[name] || {})[c] || 0) / calls[c] * 100).toFixed(1).padStart(9)).join(""));
console.log("runs ended by stuck/limit guard".padEnd(46), cols.map((c) => String(aborted[c]).padStart(9)).join(""));
