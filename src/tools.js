// The tool dispatcher: one small handler per tool the model can call. agent.js calls perform() and nothing else.
// Every handler returns { ok, result? , error? } and does not throw for expected problems.

import { api, state, cfg } from "./state.js";
import { rememberFacts } from "./llm.js";
import { openMany, readSection, adoptCurrentPage, resolvePage } from "./reader.js";
import { outlineText } from "./memory.js";
import { inTab, navigate, goBack, currentUrl, sleep, pageHint, urlKey } from "./browser.js";
import { addNote } from "./sites.js";
import { readPage, applyAction, listFilters } from "./page.js";

const READ_WINDOW = 6000;  // chars of page text per `read`
const READ_OVERLAP = 250;  // start a little early so an item cut by the window keeps its title

// A window of the page's main text (and the links inside it).
const textWindow = async (offset, limit) => inTab(readPage, [{ window: [offset, limit], main: await pageHint() }]);

async function note(a, mem) {
  if (!a.text) return { ok: false, error: "missing text" };
  mem.notes.push({ text: String(a.text).slice(0, 500), url: String(a.url || (await currentUrl()) || "") });
  return { ok: true, result: "saved note " + mem.notes.length };
}

// A tip about the current site, kept for future visits (see sites.js).
async function siteNote(a) {
  const tip = addNote((await currentUrl()) || "", a.text);
  return tip ? { ok: true, result: "saved site tip" } : { ok: false, error: "tip empty, too short or already known" };
}

async function navigateTool(a, mem) {
  let raw = a.url ?? a.href ?? a.link ?? a.target ?? a.address;
  if (!raw && (a.query || a.q)) raw = "https://duckduckgo.com/html/?q=" + encodeURIComponent(a.query || a.q);
  let u;
  try { u = new URL(String(raw)); } catch { return { ok: false, error: 'navigate needs {"url":"https://..."}; you sent ' + JSON.stringify(a).slice(0, 150) }; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return { ok: false, error: "only http(s) urls allowed" };
  const t = await navigate(u.href);
  // visit ledger: opening the same page again rarely helps; say what to do instead
  let key = "";
  try { key = urlKey(t.url); } catch {}
  const before = (mem.visits[key] || 0) + (mem.pages.some((p) => p.key === key) ? 1 : 0);
  if (key) mem.visits[key] = (mem.visits[key] || 0) + 1;
  const hint = before ? " NOTE: you already opened this page " + before + " time" + (before > 1 ? "s" : "") + ". What you saw is in Notes; use find (search it) or outline (its sections) instead of opening it again." : "";
  return { ok: true, result: "loaded " + t.title + " <" + t.url + ">" + hint };
}

async function back() {
  await goBack();
  return { ok: true };
}

// `read` keeps its own position: each call returns the next UNREAD part of the page text, so the model never has to
// pick an offset (it used to copy the page length from the header and read only the tail). An explicit earlier offset
// still re-reads from there. Reading is cheap to repeat: when nothing new has loaded it says so and asks for a scroll.
async function read(a, mem) {
  const url = (await currentUrl()) || "";
  const prev = mem.readEnd[url] || { end: 0, total: -1 };
  const asked = parseInt(a.offset, 10);
  const reread = Number.isFinite(asked) && asked >= 0 && asked < prev.end - READ_OVERLAP; // wants an earlier part
  let from = reread ? asked : Math.max(0, prev.end - READ_OVERLAP);
  let r = await textWindow(from, READ_WINDOW);
  let replaced = false;
  if (r.total < from) { replaced = true; from = 0; r = await textWindow(0, READ_WINDOW); } // the page's text was replaced (feeds drop old items)
  const end = r.offset + r.text.length;
  const fresh = reread || replaced || prev.end === 0 ? r.text.length : end - prev.end; // chars not read before
  if (!reread && !replaced && prev.end > 0 && fresh < 300) {
    return { ok: true, result: "no new text on this page since your last read (" + r.total + " chars loaded, all read). Scroll down to load more, or finish if the Notes already answer the task." };
  }
  mem.readEnd[url] = { end: Math.max(end, reread && !replaced ? prev.end : 0), total: r.total };
  for (const l of r.links || []) if (!mem.pageLinks.some((x) => x.h === l.h)) mem.pageLinks.push(l); // so the report can link them
  if (r.text.length > 200) {
    await rememberFacts(mem, { id: "read", title: url, url }, "text " + r.offset + "-" + end, r.text, r.links.length >= 8 ? 260 : 140, r.links); // a list page (many links) needs room for every item
  }
  const tail = end < r.total ? " [" + (r.total - end) + " chars unread; call read again for the next part]" : " [that was all the loaded text; scroll down to load more]";
  return { ok: true, result: "text[" + r.offset + "/" + r.total + "]: " + r.text + tail };
}

// Lists the page's filters and sort menus, including the ones in side panels that the snapshot does not show.
async function filtersTool() {
  const r = await inTab(listFilters);
  if (!r.count) return { ok: true, result: "no filter or sort controls found on this page" };
  const parts = [];
  if (r.filters) parts.push('Filters ([x] = on). Tick or untick with {"tool":"filter","ref":"f3","on":true}:\n' + r.filters);
  if (r.selects) parts.push('Menus. Choose with {"tool":"select","ref":"f9","value":"Price: Low to High"}:\n' + r.selects);
  return { ok: true, result: parts.join("\n") };
}

// click / type / press / scroll run inside the page. Clicks report whether anything changed, so the model does not loop.
async function pageAction(a) {
  if (a.tool === "scroll" && cfg.watch && state.agentTabId) {
    try { await api.tabs.update(state.agentTabId, { active: true }); } catch {} // a hidden tab cannot animate its scroll
  }
  const probe = async () => (await textWindow(0, 400)).text;
  const changes = a.tool === "click" || a.tool === "filter" || a.tool === "select"; // actions after which the page content should change
  const before = changes ? await probe().catch(() => "") : "";
  const r = await inTab(applyAction, [a]);
  if (changes) {
    await sleep(a.tool === "click" ? 1200 : 2200); // filters reload the results: give them time
    if (r.ok) {
      const after = await probe().catch(() => "");
      if (a.tool === "click") r.result = after !== before ? "ok, the page content changed" : "ok, but nothing visibly changed (do not repeat this click)";
      else r.result = r.result + (after !== before ? "; the results changed, read them now" : "; the page text has not changed yet (results may still be loading: read again)");
    }
  }
  if (a.tool === "scroll") await sleep(450); // let lazy content load
  return r;
}

// `ref` is normally an f-ref from `filters`, but models also send the filter's name ("Very good"): look it up then.
async function filterTool(a) {
  let ref = String(a.ref ?? a.label ?? a.name ?? "");
  if (!/^f[0-9]+$/.test(ref)) {
    const r = await inTab(listFilters, [{ match: ref }]);
    const found = (r.matches || []).slice().sort((x, y) => x.label.length - y.label.length); // the shortest label is the closest match
    if (!found.length) return { ok: false, error: 'no filter matching "' + ref + '" on this page; call filters to see what exists' };
    ref = found[0].ref;
  }
  return pageAction({ ...a, tool: "filter", ref });
}

// `rank`: sort the noted items by a number they carry (score, points, price, rating, stars ...) and return the top n.
// A small model often picks the wrong items from a long list; sorting is exact work, so it is a tool, and the model
// decides when to use it. Items are the note lines; the number is the one next to the metric word ("score 27371", "4.6 stars", "$19.99").
const NUM = "([$€₪£]?[ ]?[0-9][0-9,.]*[kKmM]?)";
function metricValue(line, by) {
  const w = by.toLowerCase().replace(/s$/, "");
  const money = /^(price|cost|cheap|amount|fee)/.test(w) ? /(?:[$€₪£]|ILS|USD|EUR)[ ]?([0-9][0-9,.]*[kKmM]?)/.exec(line) : null; // "$19.99", "ILS 1,052"
  const m = money || new RegExp(w + "s?[ =:]*" + NUM, "i").exec(line) || new RegExp(NUM + "[ ]*" + w + "s?(?![a-z])", "i").exec(line);
  if (!m) return null;
  const raw = m[1].replace(/[$€₪£ ,]/g, "");
  let v = parseFloat(raw);
  if (Number.isNaN(v)) return null;
  if (/k$/i.test(raw)) v *= 1000;
  if (/m$/i.test(raw)) v *= 1000000;
  return v;
}

function rankTool(a, mem) {
  const by = String(a.by || a.metric || "").trim();
  if (!by) return { ok: false, error: 'rank needs {"by":"score","n":5} (the number to sort by: score, points, price, rating, stars ...)' };
  const n = Math.max(1, Math.min(20, parseInt(a.n, 10) || 5));
  const asc = /^(asc|low|lowest|cheap|cheapest|oldest|smallest)/i.test(String(a.order || ""));
  // words that mean the same thing in notes: "score" may be written as points, "price" as cost, "rating" as stars
  const SAME = [["score", "point", "upvote", "vote", "like"], ["price", "cost", "amount", "fee"], ["rating", "star", "rated"], ["comment", "repl"], ["view"], ["follower"]];
  const collect = (metric) => {
    const found = [];
    for (const note of mem.notes) {
      for (const line of note.lines || note.text.split(String.fromCharCode(10))) {
        const value = metricValue(line, metric);
        if (value === null) continue;
        const words = new Set(line.toLowerCase().split(/[^a-z0-9]+/).filter((x) => x.length >= 4));
        if (found.some((it) => it.value === value && [...words].filter((x) => it.words.has(x)).length >= Math.min(4, words.size))) continue; // the same item noted twice (two reads of one page)
        found.push({ line, value, words, url: note.url });
      }
    }
    return found;
  };
  let items = collect(by), used = by;
  if (!items.length) { // the notes may say "points" where the model said "score": try the words that mean the same
    const stem = by.toLowerCase().replace(/s$/, "");
    const group = SAME.find((g) => g.some((w) => stem.startsWith(w) || w.startsWith(stem))) || [];
    for (const w of group) { const alt = collect(w); if (alt.length) { items = alt; used = w; break; } }
  }
  if (!items.length) {
    const seen = {}; // which words sit next to numbers in the notes: that is what can be ranked by
    for (const note of mem.notes) for (const line of note.lines || note.text.split(String.fromCharCode(10))) {
      for (const m of line.matchAll(/[0-9][0-9,.]*[kKmM]?[ ]+([a-z]{3,})|([a-z]{3,})[ =:]+[$€₪£]?[0-9]/gi)) { const w = (m[1] || m[2]).toLowerCase(); seen[w] = (seen[w] || 0) + 1; }
    }
    const hint = Object.entries(seen).sort((x, y) => y[1] - x[1]).slice(0, 4).map(([w]) => w).join(", ");
    return { ok: false, error: "no noted item carries a '" + by + "' number" + (hint ? "; the notes have numbers next to: " + hint + ". Rank by one of those" : "; read the page first") };
  }
  items.sort((x, y) => (asc ? x.value - y.value : y.value - x.value));
  const out = items.slice(0, n).map((it, i) => (i + 1) + ". " + it.line + (/https?:/.test(it.line) ? "" : " (" + it.url + ")"));
  return { ok: true, result: "Top " + Math.min(n, items.length) + " of " + items.length + " noted items by " + used + (used !== by ? " (the notes say " + used + ", not " + by + ")" : "") + " (" + (asc ? "lowest" : "highest") + " first):\n" + out.join("\n") };
}

// ---------- find / outline: look things up in the page instead of reading it into the prompt ----------
const norm = (l) => l.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().slice(0, 80);

// Plain-text grep over one stored text (a section of an opened page). Same rules as the page-side search.
function grep(text, pattern, ctx, cap) {
  let re = null;
  try { re = new RegExp(pattern, "gi"); } catch {}
  const hits = [];
  if (re) { let m; while ((m = re.exec(text)) && hits.length < 80) { hits.push({ pos: m.index, len: Math.max(1, m[0].length) }); if (!m[0].length) re.lastIndex++; } }
  else { const low = text.toLowerCase(), needle = pattern.toLowerCase(); for (let i = low.indexOf(needle); needle && i >= 0 && hits.length < 80; i = low.indexOf(needle, i + needle.length)) hits.push({ pos: i, len: needle.length }); }
  const out = [];
  let last = -1e9;
  for (const h of hits) { if (h.pos - last < ctx) continue; last = h.pos; out.push(text.slice(Math.max(0, h.pos - ctx), h.pos + h.len + ctx)); if (out.length >= cap) break; }
  return out;
}

// find {pattern, page?}: page = "" (the page in the tab), "pN" (an opened page) or "all" (the tab and every opened page).
async function findTool(a, mem) {
  const pattern = String(a.pattern ?? a.query ?? a.q ?? a.text ?? "").trim();
  if (!pattern) return { ok: false, error: 'find needs {"pattern":"stars|forks"} (a word or a regular expression)' };
  let target = String(a.page || "").trim().toLowerCase();
  let note = "";
  const asked = resolvePage(mem, a.page);
  if (asked) target = asked.id;
  const stored = (id) => mem.pages.some((p) => p.id === id);
  if (target && target !== "all" && !stored(target)) { // p0, p1, "current", "this page": models guess page names; the page in the tab is what they mean
    note = "(" + target + " is not an opened page, so the page in the tab was searched) ";
    target = "";
  }
  const found = []; // { where, snippet }
  const pages = target === "all" ? mem.pages : /^p[0-9]+$/.test(target) ? mem.pages.filter((p) => p.id === target) : [];
  for (const p of pages) {
    for (const s of p.sections) for (const snip of grep(s.text, pattern, 90, 5)) found.push({ where: "[" + p.id + " " + s.id + " " + s.heading.slice(0, 30) + "]", snippet: snip.replace(/\s+/g, " ").trim(), url: p.url });
  }
  let total = 0, near = [];
  if (!target || target === "all" || target === "current") {
    const r = await inTab(readPage, [{ find: { pattern, context: 90, max: 10 } }]);
    total = r.total;
    near = r.near || [];
    for (const m of r.matches || []) found.push({ where: "[this page" + (m.heading ? ": " + m.heading : "") + "]", snippet: m.snippet.replace(/\s+/g, " ").trim(), url: (await currentUrl()) || "" });
  }
  if (!found.length) {
    const hint = near.length ? " Numbers on this page sit next to: " + near.join(", ") + ". Search for one of those words." : "";
    return { ok: true, result: note + 'no match for "' + pattern + '"' + (total ? " in the " + total + " characters of this page" : "") + "." + (hint || " Try another word or a looser pattern (a|b|c).") };
  }
  const shown = found.slice(0, 12);
  const alreadyKnown = shown.every((f) => mem.seen.has(norm(f.snippet)));
  const nearHint = near.length && shown.length <= 3 ? " Numbers on this page sit next to: " + near.join(", ") + "." : "";
  if (alreadyKnown) return { ok: true, result: note + "no NEW matches: these " + shown.length + " were already found by an earlier find and are in Notes. Searching the same pattern again will not help: use another word" + (nearHint ? "." + nearHint : ", read the page, or look at its outline.") };
  // what was looked up is remembered: the snippets go to Notes (once each)
  const fresh = shown.filter((f) => { const k = norm(f.snippet); if (!k || mem.seen.has(k)) return false; mem.seen.add(k); return true; });
  if (fresh.length) mem.notes.push({ text: "find " + pattern + ": " + fresh.map((f) => f.snippet).join(String.fromCharCode(10)), lines: fresh.map((f) => f.snippet), url: fresh[0].url });
  return { ok: true, result: note + shown.length + " match" + (shown.length === 1 ? "" : "es") + ' for "' + pattern + '" (saved to Notes):' + String.fromCharCode(10) + shown.map((f, i) => (i + 1) + ". " + f.where + " ..." + f.snippet + "...").join(String.fromCharCode(10)) + (nearHint ? String.fromCharCode(10) + "Only a few matches." + nearHint : "") };
}

// outline: the page in the tab as a tree of sections. It becomes an opened page (pN), so read_section and find work on it
// without opening it again in another tab.
async function outlineTool(a, mem) {
  const page = await adoptCurrentPage(mem);
  if (!page) return { ok: false, error: "nothing to outline on this page" };
  return { ok: true, result: outlineText(page, mem.task) + String.fromCharCode(10) + "(this page is now " + page.id + ": read_section and find work on it)" };
}

const HANDLERS = {
  note,
  site_note: siteNote,
  navigate: (a, mem) => navigateTool(a, mem),
  back,
  read,
  open_many: (a, mem) => openMany(a.urls, mem),
  read_section: (a, mem) => readSection(a, mem),
  find: findTool,
  outline: outlineTool,
  rank: rankTool,
  filters: filtersTool, filter: filterTool, select: pageAction,
  click: pageAction, type: pageAction, press: pageAction, scroll: pageAction
};

export async function perform(a, mem) {
  const h = HANDLERS[a.tool];
  if (!h) return { ok: false, error: "unknown tool " + a.tool };
  return h(a, mem);
}
