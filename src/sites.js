// Per-site memory: what the agent learned about a website, kept across runs in storage.local.
// A profile is small: the CSS selector where the page's main content lives (found by code, not by the model)
// and a few short tips (written by the model after a successful visit, or with the site_note tool).
//
// sites = { "amazon.com": { updated: <ms>, main: "#search", notes: ["tip", ...] } }

import { api } from "./state.js";
import { logEvent } from "./logger.js";

const MAX_NOTES = 6;      // tips kept per site (oldest dropped first)
const NOTE_LEN = 200;     // chars per tip
const MAX_AGE_DAYS = 60;  // profiles not refreshed for this long are forgotten (sites change)

// The page reader already tries these on every page, so remembering one of them would add nothing.
const DEFAULT_MAIN = ["main", "[role=main]", "#dp", "#search", "#main-content", "#content"];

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
