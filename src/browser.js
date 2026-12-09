// Everything that touches browser tabs: the agent's tab, navigation, snapshots, parallel page reading.
// Page-side code lives in page.js; this file is the extension-side counterpart.

import { api, state } from "./state.js";
import { readPage, buildSections, textSize } from "./page.js";
import { profileFor } from "./sites.js";

// Sleeps, but wakes up at once when the user presses Stop.
export const sleep = (ms) => new Promise((r) => {
  const t = setTimeout(r, ms);
  if (state.ctl) state.ctl.signal.addEventListener("abort", () => { clearTimeout(t); r(); }, { once: true });
});
export const urlKey = (href) => { const u = new URL(href); return u.origin + u.pathname.replace(/\/$/, ""); };

// ---------- the agent's own background tab ----------
export async function ensureTab() {
  if (state.agentTabId != null) {
    try { await api.tabs.get(state.agentTabId); return state.agentTabId; } catch { state.agentTabId = null; }
  }
  const tab = await api.tabs.create({ url: "about:blank", active: false });
  state.agentTabId = tab.id;
  return state.agentTabId;
}

export async function closeAgentTab() {
  if (state.agentTabId != null) { try { await api.tabs.remove(state.agentTabId); } catch {} state.agentTabId = null; }
}

// Run a page-side function (from page.js) inside the agent tab and return its result.
export async function inTab(func, args = []) {
  const id = await ensureTab();
  const [r] = await api.scripting.executeScript({ target: { tabId: id }, func, args });
  return r.result;
}

// The main-content selector remembered for the site the agent tab is on ("" if none).
export async function pageHint() {
  try { return (profileFor((await api.tabs.get(await ensureTab())).url) || {}).main || ""; } catch { return ""; }
}

export async function snapshot() {
  try {
    return await inTab(readPage, [{ main: await pageHint() }]);
  } catch {
    const t = await api.tabs.get(await ensureTab());
    return { url: t.url, title: t.title, text: "", elements: [], note: "page not readable (blank or restricted)" };
  }
}

// ---------- navigation ----------
// Waits for a *new* page to finish loading. The old page's "complete" status must not count
// (that made the first navigate return after 19 ms while the tab was still about:blank).
async function waitForLoad(tabId, prevUrl) {
  const end = Date.now() + 15000, soft = Date.now() + 3000;
  let sawLoading = false;
  while (Date.now() < end && !state.stop) {
    const t = await api.tabs.get(tabId);
    if (t.status === "loading") sawLoading = true;
    const moved = sawLoading || (t.url && t.url !== prevUrl);
    if (t.status === "complete" && (moved || Date.now() > soft)) break;
    await sleep(250);
  }
  await sleep(600); // let client-side rendering settle
}

// Wait (at most ~3 s) until the page text stops growing.
async function settle() {
  let last = -1;
  for (let i = 0; i < 7; i++) {
    let size = 0;
    try { size = await inTab(textSize); } catch { return; }
    if (size === last && size > 0) return;
    last = size;
    await sleep(450);
  }
}

const goneTab = (e) => /invalid tab id|no tab with id/i.test(String((e && e.message) || e));

export async function navigate(url) {
  let id = await ensureTab();
  let prev;
  try { prev = (await api.tabs.get(id)).url; await api.tabs.update(id, { url }); }
  catch (e) { if (!goneTab(e)) throw e; state.agentTabId = null; id = await ensureTab(); prev = (await api.tabs.get(id)).url; await api.tabs.update(id, { url }); } // the tab was closed under us: open a new one once
  await waitForLoad(id, prev);
  await settle(); // single-page apps fill in their content after the load event
  const t = await api.tabs.get(id);
  return { title: t.title || "", url: t.url };
}

export async function goBack() {
  const id = await ensureTab();
  const prev = (await api.tabs.get(id)).url;
  await api.tabs.goBack(id);
  await waitForLoad(id, prev);
}

export async function currentUrl() {
  return (await api.tabs.get(await ensureTab())).url;
}

// ---------- parallel reading (used by reader.js) ----------
async function waitComplete(tabId) {
  const end = Date.now() + 15000;
  while (Date.now() < end && !state.stop) {
    const t = await api.tabs.get(tabId);
    if (t.status === "complete" && t.url !== "about:blank") break;
    await sleep(300);
  }
  await sleep(600);
}

// Chunk unstructured pages, merge tiny sections, cap the count, assign ids s1..sN.
export function finishSections(raw) {
  let secs = raw.filter((s) => s.text || s.heading);
  if (secs.length <= 1 && secs[0] && secs[0].text.length > 3000) {
    const t = secs[0].text;
    secs = [];
    for (let i = 0, k = 1; i < t.length; i += 2500, k++) secs.push({ level: 0, heading: "part " + k, text: t.slice(i, i + 2500) });
  }
  const merged = [];
  for (const s of secs) {
    const p = merged[merged.length - 1];
    if (p && s.text.length < 200) {
      p.text += "\n" + (s.heading && s.heading !== "(intro)" ? s.heading + ": " : "") + s.text;
      if (s.heading) p.heading = (p.heading + " / " + s.heading).slice(0, 100);
    } else merged.push({ ...s });
  }
  while (merged.length > 30) {
    const last = merged.pop();
    merged[merged.length - 1].text += "\n" + last.heading + ": " + last.text;
  }
  return merged.map((s, i) => ({ ...s, id: "s" + (i + 1), read: false }));
}

// Open a URL in a temporary background tab, split it into sections, close the tab.
// Sections of the page in the agent tab (same shape as readInNewTab returns for a page opened in a new tab).
export async function currentPageSections() {
  const id = await ensureTab();
  const t = await api.tabs.get(id);
  const r = await inTab(buildSections);
  const sections = finishSections((r && r.sections) || []);
  return { url: t.url, title: t.title || "", total: sections.reduce((n, s) => n + s.text.length, 0), sections };
}

export async function readInNewTab(url) {
  let tab;
  try {
    tab = await api.tabs.create({ url, active: false });
    await waitComplete(tab.id);
    // single-page apps fill in their content after load: wait (max ~3 s) until the text stops growing
    for (let i = 0, last = -1; i < 7; i++) {
      const [sz] = await api.scripting.executeScript({ target: { tabId: tab.id }, func: textSize });
      if (sz.result === last && last > 0) break;
      last = sz.result;
      await sleep(450);
    }
    const t = await api.tabs.get(tab.id);
    const [r] = await api.scripting.executeScript({ target: { tabId: tab.id }, func: buildSections });
    const sections = finishSections(r.result.sections);
    return { url: t.url, title: t.title, total: sections.reduce((n, s) => n + s.text.length, 0), sections };
  } catch (e) {
    return { url, error: e.message || String(e) };
  } finally {
    if (tab) { try { await api.tabs.remove(tab.id); } catch {} }
  }
}
