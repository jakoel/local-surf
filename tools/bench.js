// Research benchmark: multi-source questions whose answers are checked against ground truth fetched from official APIs.
//   node tools/bench.js [--set dev|holdout|all] [--runs 3] [--only q1,q4] [--label baseline] [--verify]   (--verify turns the selection check on)
// Each question runs `runs` times in a fresh conversation, so reliability and time variance are visible.
// Writes logs/bench/<label>/results.json, report.md and a log per run. Needs tools/bridge.js and the paired sidebar.
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const BRIDGE = process.env.SURF_BRIDGE || "http://127.0.0.1:8765";
const TOKEN = process.env.SURF_TOKEN || fs.readFileSync(path.join(__dirname, ".bridge-token"), "utf8").trim();
const arg = (n, d) => { const i = process.argv.indexOf("--" + n); return i >= 0 ? (process.argv[i + 1] && !process.argv[i + 1].startsWith("--") ? process.argv[i + 1] : true) : d; };
const SET = String(arg("set", "dev")), RUNS = Number(arg("runs", 3)), ONLY = arg("only", null), LABEL = arg("label", new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")), VERIFY = process.argv.includes("--verify"); // the selection check is off unless asked for

const call = async (method, route, body, ms = 30000) => {
  const r = await fetch(BRIDGE + route, { method, headers: { Authorization: "Bearer " + TOKEN, "Content-Type": "application/json" }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(ms) });
  const t = await r.text();
  return [r.status, t ? JSON.parse(t) : null];
};
const getJson = async (url, headers = {}) => { const r = await fetch(url, { headers: { "User-Agent": "local-surf-bench", ...headers }, signal: AbortSignal.timeout(20000) }); if (!r.ok) throw new Error(url + " -> " + r.status); return r.json(); };

// ---------- helpers for the checks ----------
const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const has = (report, s) => norm(report).includes(norm(s));
function numbers(report) { // 190k, 190,123, 1.2M, 4567
  const out = [];
  for (const m of String(report).matchAll(/([0-9][0-9,]*(?:[.][0-9]+)?)\s*([kKmM])?\b/g)) {
    let v = parseFloat(m[1].replace(/,/g, "")); if (isNaN(v)) continue;
    if (m[2] && /k/i.test(m[2])) v *= 1000; if (m[2] && /m/i.test(m[2])) v *= 1e6;
    out.push(v);
  }
  return out;
}
const near = (report, truth, tol) => numbers(report).some((v) => Math.abs(v - truth) <= truth * tol);
const result = (checks) => ({ pass: Object.values(checks).every((c) => c === true), checks });

// ---------- the questions ----------
// truth() fetches the facts once per benchmark; check(report, truth) returns { pass, checks }.
const QUESTIONS = [
  { id: "q1-versions", task: "What are the latest released versions of the npm package 'express' and the PyPI package 'requests'? Give both version numbers.",
    truth: async () => ({ npm: (await getJson("https://registry.npmjs.org/express/latest")).version, pypi: (await getJson("https://pypi.org/pypi/requests/json")).info.version }),
    check: (r, t) => result({ npm: r.includes(t.npm), pypi: r.includes(t.pypi) }) },
  { id: "q2-github", task: "How many stars does the GitHub repository ollama/ollama have, and what is its latest release tag?",
    truth: async () => ({ stars: (await getJson("https://api.github.com/repos/ollama/ollama")).stargazers_count, tag: (await getJson("https://api.github.com/repos/ollama/ollama/releases/latest")).tag_name }),
    check: (r, t) => result({ stars: near(r, t.stars, 0.04), tag: r.includes(t.tag) || r.includes(t.tag.replace(/^v/, "")) }) },
  { id: "q3-compare", task: "Which has more GitHub stars, ollama/ollama or ggerganov/llama.cpp? Give both star counts.",
    truth: async () => ({ a: (await getJson("https://api.github.com/repos/ollama/ollama")).stargazers_count, b: (await getJson("https://api.github.com/repos/ggerganov/llama.cpp")).stargazers_count }),
    check: (r, t) => result({ countA: near(r, t.a, 0.04), countB: near(r, t.b, 0.04), winner: t.a > t.b ? /ollama/i.test(r.split(/llama[.]cpp/i)[0] || r) : /llama[.]cpp/i.test(r) }) },
  { id: "q4-hn-top3", task: "List the top 3 stories on Hacker News right now with their points.",
    // "top" is ambiguous (front-page order or most points): either reading passes, as long as the titles and points are right
    truth: async () => { const ids = (await getJson("https://hacker-news.firebaseio.com/v0/topstories.json")).slice(0, 12); return Promise.all(ids.map((i) => getJson("https://hacker-news.firebaseio.com/v0/item/" + i + ".json"))); },
    check: (r, t) => { const n = norm(r); const order = (items) => { const pos = items.map((s) => n.indexOf(norm(s.title).slice(0, 30))); return pos.every((p) => p >= 0) && pos.every((p, i) => i === 0 || p > pos[i - 1]) && items.every((s) => near(r, s.score, 0.08)); };
      const byPage = t.slice(0, 3), byPoints = [...t].sort((a, b) => b.score - a.score).slice(0, 3); return result({ pageOrderOrPointsOrder: order(byPage) || order(byPoints) }); } },
  { id: "q5-arxiv", task: "List the 3 most recently submitted cs.CL papers on arXiv with their titles.",
    truth: async () => { const x = await (await fetch("https://export.arxiv.org/api/query?search_query=cat:cs.CL&sortBy=submittedDate&sortOrder=descending&max_results=6", { headers: { "User-Agent": "local-surf-bench" } })).text(); return [...x.matchAll(/<entry>[\s\S]*?<title>([\s\S]*?)<[/]title>/g)].map((m) => m[1].replace(/\s+/g, " ").trim()); },
    check: (r, t) => result({ recent: t.filter((s) => has(r, s.slice(0, 35))).length >= 2 }) },
  { id: "q6-reddit", task: "What are the top 3 posts of the day in r/LocalLLaMA on Reddit, with their scores?",
    truth: async () => (await getJson("https://www.reddit.com/r/LocalLLaMA/top.json?t=day&limit=5")).data.children.map((c) => ({ title: c.data.title, score: c.data.score })),
    fallback: (r) => result({ threeItems: (r.match(/^\s*(?:[0-9]+[.)]|[-*])\s+/gm) || []).length >= 3, redditLinks: (r.match(/reddit\.com[/]r[/]/gi) || []).length >= 3, scores: numbers(r).filter((v) => v >= 1).length >= 3 }), // reddit.com blocks the json api: structural check only
    check: (r, t) => result({ top1: has(r, t[0].title.slice(0, 30)), top2: has(r, t[1].title.slice(0, 30)), top3: has(r, t[2].title.slice(0, 30)), score1: near(r, t[0].score, 0.06) }) },
  { id: "q7-wiki", task: "According to Wikipedia, how tall is Mount Everest and in which year was it first climbed?",
    truth: async () => ({}), check: (r) => result({ height: /8,?8[4-5][0-9]/.test(r), year: /1953/.test(r) }) },
  { id: "q8-search", task: "Find the 3 most starred GitHub repositories about 'ollama' and give their star counts.",
    truth: async () => (await getJson("https://api.github.com/search/repositories?q=ollama&sort=stars&order=desc&per_page=4")).items.map((i) => ({ name: i.full_name, stars: i.stargazers_count })),
    check: (r, t) => result({ top: has(r, t[0].name), two_of_three: t.slice(0, 3).filter((x) => has(r, x.name) || has(r, x.name.split("/")[1])).length >= 2 }) },
  { id: "q9-python", task: "On python.org find the release date of Python 3.12.0.",
    truth: async () => ({}), check: (r) => result({ date: /Oct(ober)?[.]? 2,? 2023|2023-10-02|2 Oct(ober)? 2023/i.test(r) }) },
  { id: "q10-two-news", task: "What is the top headline on bbc.com/news and on theguardian.com? Give one headline from each with its link.",
    truth: async () => ({}), check: (r) => result({ bbcLink: /bbc\.com[/]news/i.test(r), guardianLink: /theguardian\.com[/]/i.test(r), two: (r.match(/^\s*(?:[0-9]+[.)]|[-*])\s+/gm) || []).length >= 2 || /bbc/i.test(r) && /guardian/i.test(r) }) },
  { id: "q11-rust", task: "Find the official website of the Rust programming language and the latest stable Rust version.",
    truth: async () => ({ tag: (await getJson("https://api.github.com/repos/rust-lang/rust/releases/latest")).tag_name }),
    check: (r, t) => result({ site: /rust-lang\.org/i.test(r), version: r.includes(t.tag) }) }
];

// Held-out questions: different entities and topics, NOT used when tuning prompts, tools or guides. Run rarely (--set holdout)
// to see how well the agent generalises; if a failure here is fixed by adding something site-specific, that is overfitting.
const HOLDOUT = [
  { id: "h1-versions", task: "What are the latest released versions of the npm package 'lodash' and the PyPI package 'numpy'? Give both version numbers.",
    truth: async () => ({ npm: (await getJson("https://registry.npmjs.org/lodash/latest")).version, pypi: (await getJson("https://pypi.org/pypi/numpy/json")).info.version }),
    check: (r, t) => result({ npm: r.includes(t.npm), pypi: r.includes(t.pypi) }) },
  { id: "h2-github", task: "How many stars does the GitHub repository nodejs/node have, and what is its latest release tag?",
    truth: async () => ({ stars: (await getJson("https://api.github.com/repos/nodejs/node")).stargazers_count, tag: (await getJson("https://api.github.com/repos/nodejs/node/releases/latest")).tag_name }),
    check: (r, t) => result({ stars: near(r, t.stars, 0.04), tag: r.includes(t.tag) || r.includes(t.tag.replace(/^v/, "")) }) },
  { id: "h3-compare", task: "Which has more GitHub stars, pytorch/pytorch or tensorflow/tensorflow? Give both star counts.",
    truth: async () => ({ a: (await getJson("https://api.github.com/repos/pytorch/pytorch")).stargazers_count, b: (await getJson("https://api.github.com/repos/tensorflow/tensorflow")).stargazers_count }),
    check: (r, t) => result({ countA: near(r, t.a, 0.04), countB: near(r, t.b, 0.04) }) },
  { id: "h4-hn-most", task: "Which story on the Hacker News front page has the most points right now? Give its title and points.",
    truth: async () => { const ids = (await getJson("https://hacker-news.firebaseio.com/v0/topstories.json")).slice(0, 30); const items = await Promise.all(ids.map((i) => getJson("https://hacker-news.firebaseio.com/v0/item/" + i + ".json"))); return items.sort((a, b) => b.score - a.score)[0]; },
    check: (r, t) => result({ title: has(r, t.title.slice(0, 30)), points: near(r, t.score, 0.06) }) },
  { id: "h5-arxiv-lg", task: "List the 3 most recently submitted cs.LG papers on arXiv with their titles.",
    truth: async () => { const x = await (await fetch("https://export.arxiv.org/api/query?search_query=cat:cs.LG&sortBy=submittedDate&sortOrder=descending&max_results=6", { headers: { "User-Agent": "local-surf-bench" } })).text(); return [...x.matchAll(/<entry>[\s\S]*?<title>([\s\S]*?)<[/]title>/g)].map((m) => m[1].replace(/\s+/g, " ").trim()); },
    check: (r, t) => result({ recent: t.filter((s) => has(r, s.slice(0, 35))).length >= 2 }) },
  { id: "h6-wiki", task: "According to Wikipedia, in which year was the Eiffel Tower completed and how tall is it?",
    truth: async () => ({}), check: (r) => result({ year: /1889/.test(r), height: /3(30|24)/.test(r) }) },
  { id: "h7-python", task: "On python.org find the release date of Python 3.11.0.",
    truth: async () => ({}), check: (r) => result({ date: /Oct(ober)?[.]? 24,? 2022|2022-10-24|24 Oct(ober)? 2022/i.test(r) }) },
  { id: "h9-lobsters", task: "What are the top 3 stories on lobste.rs right now with their scores?",
    // "top" is ambiguous (page order or highest score): either reading passes when titles and scores are right
    truth: async () => (await getJson("https://lobste.rs/hottest.json")).slice(0, 10).map((s) => ({ title: s.title, score: s.score })),
    check: (r, t) => { const n = norm(r); const ok = (items) => items.every((s) => n.includes(norm(s.title).slice(0, 25)) && near(r, s.score, 0.1)); return result({ pageOrderOrScoreOrder: ok(t.slice(0, 3)) || ok([...t].sort((a, b) => b.score - a.score).slice(0, 3)) }); } },
  { id: "h10-so-votes", task: "What are the 3 highest voted questions tagged 'regex' on Stack Overflow? Give their titles and vote counts.",
    truth: async () => (await getJson("https://api.stackexchange.com/2.3/questions?order=desc&sort=votes&tagged=regex&site=stackoverflow&pagesize=3")).items.map((q) => ({ title: q.title.replace(/&#39;/g, "'").replace(/&quot;/g, '"'), score: q.score })),
    check: (r, t) => result({ titles: t.filter((q) => has(r, q.title.slice(0, 28))).length >= 2, scores: t.filter((q) => near(r, q.score, 0.03)).length >= 2 }) },
  { id: "h11-hn-ask", task: "What are the top 3 Ask HN posts right now with their points?",
    // only posts titled "Ask HN" count, as the question says; either reading of "top" passes
    truth: async () => { const ids = (await getJson("https://hacker-news.firebaseio.com/v0/askstories.json")).slice(0, 25); const items = await Promise.all(ids.map((i) => getJson("https://hacker-news.firebaseio.com/v0/item/" + i + ".json"))); return items.filter((s) => /^Ask HN/i.test(s.title)).slice(0, 10); },
    check: (r, t) => { const n = norm(r); const ok = (items) => items.every((s) => n.includes(norm(s.title).slice(0, 25)) && near(r, s.score, 0.1)); return result({ pageOrderOrPointsOrder: ok(t.slice(0, 3)) || ok([...t].sort((a, b) => b.score - a.score).slice(0, 3)) }); } },
  { id: "h8-search", task: "Find the 3 most starred GitHub repositories about 'rust web framework' and give their star counts.",
    truth: async () => (await getJson("https://api.github.com/search/repositories?q=rust+web+framework&sort=stars&order=desc&per_page=4")).items.map((i) => ({ name: i.full_name, stars: i.stargazers_count })),
    check: (r, t) => result({ two_of_three: t.slice(0, 3).filter((x) => has(r, x.name) || has(r, x.name.split("/")[1])).length >= 2 }) }
];

const ACTIVE = SET === "holdout" ? HOLDOUT : SET === "all" ? [...QUESTIONS, ...HOLDOUT] : QUESTIONS;

(async () => {
  const dir = path.join(ROOT, "logs", "bench", LABEL);
  fs.mkdirSync(dir, { recursive: true });
  const only = ONLY && ONLY !== true ? String(ONLY).split(",") : null;
  const results = [];
  for (const q of ACTIVE) {
    if (only && !only.some((o) => q.id.startsWith(o))) continue;
    let truth = null, truthErr = null;
    try { truth = await q.truth(); } catch (e) { truthErr = String(e.message || e); }
    console.log("== " + q.id + (truthErr ? "  (no ground truth: " + truthErr + ")" : ""));
    for (let run = 1; run <= RUNS; run++) {
      const t0 = Date.now();
      let res = null, err = null;
      try {
        let st; [st, res] = await call("POST", "/api/task", { task: q.task, newChat: true, timeout_s: 240, verify: VERIFY }, 270000);
        if (st === 202) { await call("POST", "/api/stop", {}); err = "timeout"; }
      } catch (e) { err = String(e.message || e); try { await call("POST", "/api/stop", {}); } catch {} }
      const [, log] = await call("GET", "/api/log?limit=2000").catch(() => [0, { events: [] }]);
      const ev = log.events || [];
      fs.writeFileSync(path.join(dir, q.id + ".run" + run + ".jsonl"), ev.map((e) => JSON.stringify(e)).join("\n"));
      const report = (res && res.result && res.result.report) || "";
      let verdict;
      try { verdict = truth !== null ? q.check(report, truth) : q.fallback ? q.fallback(report) : { pass: null, checks: { noTruth: true } }; } catch (e) { verdict = { pass: false, checks: { checkError: String(e.message) } }; }
      const seconds = Math.round((Date.now() - t0) / 1000);
      const row = { id: q.id, run, seconds, steps: ev.filter((e) => e.type === "tool_call").length, promptTokens: ev.filter((e) => e.type === "model").reduce((n, e) => n + (e.prompt_tokens || 0), 0), toolFails: ev.filter((e) => e.type === "tool_result" && (e.ok === false || /FAILED/.test(e.result || ""))).length, status: res && res.result ? res.result.status : err || "?", pass: verdict.pass, checks: verdict.checks, selection: ev.filter((e) => e.type === "selection_check").map((e) => ({ ok: e.ok, changed: e.changed })), report };
      results.push(row);
      console.log("  run " + run + ": " + (row.pass === true ? "PASS" : row.pass === null ? "n/a " : "FAIL") + " " + String(seconds).padStart(4) + "s " + String(row.steps).padStart(2) + " steps" + (row.toolFails ? " [" + row.toolFails + " tool failures]" : "") + " " + JSON.stringify(verdict.checks));
      fs.writeFileSync(path.join(dir, "results.json"), JSON.stringify(results, null, 1));
    }
  }
  // summary
  let md = "# Benchmark " + LABEL + (VERIFY ? " (selection check ON)" : "") + "\n\n| question | pass | mean s | max s | mean steps |\n|---|---|---|---|---|\n";
  let total = 0, passed = 0;
  for (const q of ACTIVE) {
    const rs = results.filter((r) => r.id === q.id); if (!rs.length) continue;
    const p = rs.filter((r) => r.pass === true).length, scored = rs.filter((r) => r.pass !== null).length;
    total += scored; passed += p;
    md += "| " + q.id + " | " + p + "/" + scored + " | " + Math.round(rs.reduce((s, r) => s + r.seconds, 0) / rs.length) + " | " + Math.max(...rs.map((r) => r.seconds)) + " | " + (rs.reduce((s, r) => s + r.steps, 0) / rs.length).toFixed(1) + " |\n";
  }
  md += "\n**Overall: " + passed + "/" + total + " runs passed.**\n";
  fs.writeFileSync(path.join(dir, "report.md"), md);
  console.log("\n" + md);
})();
