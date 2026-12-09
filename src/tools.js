// The tool dispatcher: one small handler per tool the model can call. agent.js calls perform() and nothing else.
// Every handler returns { ok, result? , error? } and does not throw for expected problems.

import { api, state, cfg } from "./state.js";
import { rememberFacts } from "./llm.js";
import { openMany, readSection } from "./reader.js";
import { inTab, navigate, goBack, currentUrl, sleep, pageHint } from "./browser.js";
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

async function navigateTool(a) {
  let raw = a.url ?? a.href ?? a.link ?? a.target ?? a.address;
  if (!raw && (a.query || a.q)) raw = "https://duckduckgo.com/html/?q=" + encodeURIComponent(a.query || a.q);
  let u;
  try { u = new URL(String(raw)); } catch { return { ok: false, error: 'navigate needs {"url":"https://..."}; you sent ' + JSON.stringify(a).slice(0, 150) }; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return { ok: false, error: "only http(s) urls allowed" };
  const t = await navigate(u.href);
  return { ok: true, result: "loaded " + t.title + " <" + t.url + ">" };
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

const HANDLERS = {
  note,
  site_note: siteNote,
  navigate: navigateTool,
  back,
  read,
  open_many: (a, mem) => openMany(a.urls, mem),
  read_section: (a, mem) => readSection(a, mem),
  filters: filtersTool, filter: filterTool, select: pageAction,
  click: pageAction, type: pageAction, press: pageAction, scroll: pageAction
};

export async function perform(a, mem) {
  const h = HANDLERS[a.tool];
  if (!h) return { ok: false, error: "unknown tool " + a.tool };
  return h(a, mem);
}
