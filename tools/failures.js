// Groups every tool failure, soft failure (loops, no-change results) and guard event across all saved run logs. Run: node tools/failures.js
process.chdir(require("path").join(__dirname, "..", "logs"));
const fs = require("fs"), path = require("path");
const roots = ["bench", "verify", "verify-control", "audit", "eval", "eval-round2", "probe-new"];
const files = [];
const walk = (d) => { for (const f of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, f.name); if (f.isDirectory()) walk(p); else if (f.name.endsWith(".jsonl")) files.push(p); } };
for (const r of roots) if (fs.existsSync(r)) walk(r);
const norm = (s) => String(s || "").replace(/https?:[^\s)]+/g, "<url>").replace(/[0-9]+/g, "N").replace(/\s+/g, " ").slice(0, 110);
const sig = {};          // signature -> {n, tools:Set, runs:Set, ex}
let runsTotal = 0, stepsTotal = 0;
const add = (key, e, file, ex) => { const o = (sig[key] = sig[key] || { n: 0, files: new Set(), ex }); o.n++; o.files.add(file.split(path.sep).slice(0, 2).join("/")); };
const soft = [
  [/nothing visibly changed/i, "click: nothing visibly changed"], [/already read; its facts/i, "read_section: already read"], [/SKIPPED \(already opened/i, "open_many: SKIPPED already opened"],
  [/no new text on this page/i, "read: no new text"], [/NO READABLE CONTENT/i, "open_many: page loaded empty"], [/no match for/i, "find: no match"], [/already opened this page/i, "navigate: reopened a page"],
  [/the page text has not changed yet/i, "filter/select: no change seen"], [/no noted item carries/i, "rank: metric not in notes"], [/is not an opened page/i, "find: unknown page name (fallback)"]
];
for (const f of files) {
  let ev; try { ev = fs.readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map((x) => JSON.parse(x)); } catch { continue; }
  if (!ev.some((e) => e.type === "run_start")) continue;
  runsTotal++;
  stepsTotal += ev.filter((e) => e.type === "tool_call").length;
  for (const e of ev) {
    if (e.type === "tool_result") {
      const t = e.result || "";
      if (e.ok === false || /FAILED/.test(t)) add("HARD " + e.tool + " :: " + norm(t), e, f, t.slice(0, 160));
      else for (const [re, name] of soft) if (re.test(t)) { add("SOFT " + name, e, f, t.slice(0, 120)); break; }
    } else if (["parse_error", "think_fallback", "aborted", "step_limit", "truncated_report"].includes(e.type)) add("EVENT " + e.type + (e.reason ? " :: " + e.reason : ""), e, f, (e.message || e.reason || "").slice(0, 100));
    else if (e.type === "error") add("EVENT error :: " + norm(e.message), e, f, e.message);
  }
}
console.log("runs analysed:", runsTotal, "| tool calls:", stepsTotal, "\n");
const rows = Object.entries(sig).sort((a, b) => b[1].n - a[1].n);
for (const [k, v] of rows.slice(0, 45)) console.log(String(v.n).padStart(4), k.slice(0, 120), v.ex && k.startsWith("HARD") ? "\n       e.g. " + v.ex.replace(/\s+/g, " ").slice(0, 150) : "", "\n       in:", [...v.files].slice(0, 6).join(", "));
