// Per-site memory: what the agent learned about a website, kept across runs in storage.local.
// A profile is small: the CSS selector where the page's main content lives (found by code, not by the model)
// and a few short tips (written by the model after a successful visit, or with the site_note tool).
//
// sites = { "<domain>": { updated: <ms>, main: "<css selector>", notes: ["tip", ...] } }

import { api, state } from "./state.js";
import { logEvent } from "./logger.js";

const MAX_NOTES = 6;      // tips kept per site (oldest dropped first)
const NOTE_LEN = 200;     // chars per tip
const MAX_AGE_DAYS = 60;  // profiles not refreshed for this long are forgotten (sites change)

// The page reader already tries these on every page, so remembering one of them would add nothing.
const DEFAULT_MAIN = ["main", "[role=main]"];

let sites = {};

// "https://www.amazon.com/s?k=x" -> "amazon.com"; "news.bbc.co.uk" -> "bbc.co.uk". "" for non-sites.
export function siteKey(url) {
  let h;
  try { h = new URL(url).hostname.toLowerCase().replace(/^www\./, ""); } catch { return ""; }
  if (!h || h === "localhost" || /^[0-9.]+$/.test(h)) return "";
  const p = h.split("."), n = p.length;
  if (n >= 3 && p[n - 1].length === 2 && /^(co|com|org|net|gov|ac|edu)$/.test(p[n - 2])) return p.slice(-3).join(".");
  return p.slice(-2).join(".");
}

export async function loadSites() {
  const saved = (await api.storage.local.get({ sites: {} })).sites || {};
  const cutoff = Date.now() - MAX_AGE_DAYS * 86400000;
  sites = {};
  for (const [k, v] of Object.entries(saved)) if (v && v.updated >= cutoff) sites[k] = v;
}

const save = () => api.storage.local.set({ sites }).catch(() => {});
const profile = (key) => (sites[key] = sites[key] || { updated: Date.now(), main: "", notes: [] });

export const profileFor = (url) => sites[siteKey(url)] || null;
const ENGINES = ["google.com", "bing.com", "duckduckgo.com", "yahoo.com", "brave.com", "startpage.com", "ecosia.org", "qwant.com"];
export const isSearchEngine = (key) => ENGINES.includes(key);

export const allSites = () => JSON.parse(JSON.stringify(sites));
export const siteCount = () => Object.keys(sites).length;
export function notesFor(url) { return (profileFor(url) || {}).notes || []; }

export async function clearSites() { sites = {}; await save(); }

// The line added to the prompt while the agent is on a known site.
export function guideText(url) {
  const key = siteKey(url), p = sites[key];
  if (!p) return "";
  const parts = [];
  if (p.main && !DEFAULT_MAIN.includes(p.main)) parts.push("main content is in " + p.main);
  parts.push(...p.notes);
  if (!parts.length) return "";
  return "Site guide for " + key + " (your tips from earlier visits; follow them): " + parts.join(" | ");
}

// Code-found fact: this page's main content sits under `selector`.
export function learnMain(url, selector) {
  const key = siteKey(url);
  if (!key || !selector || DEFAULT_MAIN.includes(selector) || (sites[key] && sites[key].main === selector)) return;
  const p = profile(key);
  p.main = selector;
  p.updated = Date.now();
  save();
  logEvent("site_learned", { site: key, main: selector });
}

// A tip is worth keeping only if it names something concrete: a url path or parameter, an offset, a selector.
export function isConcreteTip(tip) {
  if (/scroll down|no visible change|read the full/i.test(tip)) return false;
  return /\/[a-z0-9_-]+|[?&][a-z_]+=|\.json|offset \d|#[a-z][\w-]*|\[[^\]]+\]/i.test(tip);
}

// A short tip written by the model. Returns the cleaned tip, or "" if it was empty or already known.
export function addNote(url, text) {
  const key = siteKey(url);
  const tip = String(text || "").replace(/\s+/g, " ").trim().slice(0, NOTE_LEN);
  if (!key || tip.length < 8) return "";
  const p = profile(key);
  if (p.notes.some((n) => n.toLowerCase() === tip.toLowerCase())) return "";
  p.notes.push(tip);
  if (p.notes.length > MAX_NOTES) p.notes.shift();
  p.updated = Date.now();
  save();
  logEvent("site_learned", { site: key, note: tip });
  return tip;
}

// ---------- built-in guides (memory/sites.json) ----------
// Hand-verified starter guides shipped with the extension, read-only. Learned tips are added after them.
// Shape: { sites: { "reddit.com": { name, aliases:[], tips:[...], verified, test:{task, expect} } } }
let seeds = {};

export async function loadSeeds() {
  try {
    const res = await fetch(api.runtime.getURL("memory/sites.json"));
    seeds = (await res.json()).sites || {};
  } catch { seeds = {}; }
}
export const seedCount = () => Object.keys(seeds).length;

// Which remembered sites matter right now: the site of the current page, plus any site the task itself names
// ("on reddit.com", "search Amazon", "twitter"). The task match makes a lesson visible on step 1, before any page loads.
export function guideKeys(task, url) {
  if (state.guides === false) return []; // control runs: no guides at all
  const known = new Set([...Object.keys(seeds), ...Object.keys(sites)]);
  const keys = new Set();
  const cur = siteKey(url);
  if (cur && known.has(cur)) keys.add(cur);
  const t = String(task || "").toLowerCase();
  const words = t.split(/[^a-z0-9.]+/);
  for (const k of known) {
    const base = k.split(".")[0];
    const aliases = (((seeds[k] || {}).aliases) || []).map((x) => x.toLowerCase()); // curated, so even "bbc" is safe to match
    const hit = (n) => (n.includes(" ") ? t.includes(n) : words.includes(n));
    if (t.includes(k) || (base.length >= 4 && hit(base)) || (base.length >= 5 && words.some((w) => w.includes(base))) || aliases.some((a) => a.length >= 3 && hit(a))) keys.add(k); // a longer word that contains the name also counts
  }
  return [...keys];
}

// One imperative block for the prompt, for the given site keys (built-in tips first, then learned ones; max ~900 chars).
export function guideBlock(keys) {
  const lines = [];
  for (const key of keys) {
    const parts = [...(((seeds[key] || {}).tips) || [])];
    const p = sites[key];
    if (p) {
      if (p.main && !DEFAULT_MAIN.includes(p.main)) parts.push("main content is in " + p.main);
      for (const n of p.notes) if (!parts.some((x) => x.toLowerCase() === n.toLowerCase())) parts.push(n);
    }
    if (parts.length) lines.push(key + ": " + parts.join(" | "));
  }
  if (!lines.length) return "";
  return "Site guides (verified tips and your own lessons from earlier visits; apply them BEFORE you choose a url or action):\n" + lines.join("\n").slice(0, 900);
}

// Manual curation (bridge / seeds): add a tip without the model, drop one site.
export function addTipFor(site, text) {
  const key = siteKey(/^https?:/.test(site) ? site : "https://" + site + "/");
  const tip = String(text || "").replace(/\s+/g, " ").trim().slice(0, NOTE_LEN);
  if (!key || tip.length < 8) return "";
  const p = profile(key);
  if (!p.notes.some((n) => n.toLowerCase() === tip.toLowerCase())) { p.notes.push(tip); if (p.notes.length > MAX_NOTES) p.notes.shift(); }
  p.updated = Date.now();
  save();
  return key;
}
export function removeSite(site) {
  const key = siteKey(/^https?:/.test(site) ? site : "https://" + site + "/");
  if (!key || !sites[key]) return false;
  delete sites[key];
  save();
  return true;
}
