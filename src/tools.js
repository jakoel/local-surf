// The tool dispatcher: one small handler per tool the model can call. agent.js calls perform() and nothing else.
// Every handler returns { ok, result? , error? } and does not throw for expected problems.

import { api, state, cfg } from "./state.js";
import { rememberFacts } from "./llm.js";
import { openMany, readSection } from "./reader.js";
import { inTab, navigate, goBack, currentUrl, sleep } from "./browser.js";
import { readPage, applyAction } from "./page.js";

const READ_WINDOW = 6000;  // chars of page text per `read`
const READ_OVERLAP = 250;  // start a little early so an item cut by the window keeps its title

// A window of the page's main text (and the links inside it).
const textWindow = (offset, limit) => inTab(readPage, [{ window: [offset, limit] }]);

async function note(a, mem) {
  if (!a.text) return { ok: false, error: "missing text" };
  mem.notes.push({ text: String(a.text).slice(0, 500), url: String(a.url || (await currentUrl()) || "") });
  return { ok: true, result: "saved note " + mem.notes.length };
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

// Raw text is shown to the model once; the facts are distilled into notes right away (a feed scrolls away and is gone).
async function read(a, mem) {
  const r = await textWindow(Math.max(0, (parseInt(a.offset, 10) || 0) - READ_OVERLAP), READ_WINDOW);
  const end = r.offset + r.text.length;
  if (r.text.length > 200) {
    const url = (await currentUrl()) || "";
    await rememberFacts(mem, { id: "read", title: url, url }, "text " + r.offset + "-" + end, r.text, 140, r.links);
  }
  const tail = end < r.total ? " [" + (r.total - end) + " chars unread; read offset " + end + " for more]" : " [end of page]";
  return { ok: true, result: "text[" + r.offset + "/" + r.total + "]: " + r.text + tail };
}

// click / type / press / scroll run inside the page. Clicks report whether anything changed, so the model does not loop.
async function pageAction(a) {
  if (a.tool === "scroll" && cfg.watch && state.agentTabId) {
    try { await api.tabs.update(state.agentTabId, { active: true }); } catch {} // a hidden tab cannot animate its scroll
  }
  const probe = async () => (await textWindow(0, 400)).text;
  const before = a.tool === "click" ? await probe().catch(() => "") : "";
  const r = await inTab(applyAction, [a]);
  if (a.tool === "click") {
    await sleep(1200);
    if (r.ok) {
      const after = await probe().catch(() => "");
      r.result = after !== before ? "ok, the page content changed" : "ok, but nothing visibly changed (do not repeat this click)";
    }
  }
  if (a.tool === "scroll") await sleep(450); // let lazy content load
  return r;
}

const HANDLERS = {
  note,
  navigate: navigateTool,
  back,
  read,
  open_many: (a, mem) => openMany(a.urls, mem),
  read_section: (a, mem) => readSection(a, mem),
  click: pageAction, type: pageAction, press: pageAction, scroll: pageAction
};

export async function perform(a, mem) {
  const h = HANDLERS[a.tool];
  if (!h) return { ok: false, error: "unknown tool " + a.tool };
  return h(a, mem);
}
