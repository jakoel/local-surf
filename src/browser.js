// Everything that touches browser tabs: the agent's tab, navigation, snapshots, parallel page reading.
// Page-side code lives in page.js; this file is the extension-side counterpart.

import { api, state } from "./state.js";
import { readPage, buildSections } from "./page.js";

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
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

export async function snapshot() {
  try {
    return await inTab(readPage);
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
  while (Date.now() < end) {
    const t = await api.tabs.get(tabId);
    if (t.status === "loading") sawLoading = true;
    const moved = sawLoading || (t.url && t.url !== prevUrl);
    if (t.status === "complete" && (moved || Date.now() > soft)) break;
    await sleep(250);
  }
  await sleep(600); // let client-side rendering settle
}

export async function navigate(url) {
  const id = await ensureTab();
  const prev = (await api.tabs.get(id)).url;
  await api.tabs.update(id, { url });
  await waitForLoad(id, prev);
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
  while (Date.now() < end) {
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
export async function readInNewTab(url) {
  let tab;
  try {
    tab = await api.tabs.create({ url, active: false });
    await waitComplete(tab.id);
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
