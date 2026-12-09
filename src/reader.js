// The reading tools: open_many (parallel tabs -> full text or outline) and read_section (pull chosen sections).
// Facts are distilled into notes after every read (llm.rememberFacts), so raw text is never kept in the prompt.

import { state } from "./state.js";
import { MAX_PARALLEL, SHORT_PAGE, SECTION_CAP, MAX_SECTIONS_PER_CALL } from "./config.js";
import { readInNewTab, urlKey, currentPageSections } from "./browser.js";
import { rememberFacts } from "./llm.js";
import { outlineText } from "./memory.js";

// More text means more items to keep: a list page of 25 posts needs far more than the default 60 words of facts.
const wordsFor = (text) => Math.min(260, 60 + Math.floor(text.length / 40));

export async function openMany(urls, mem) {
  if (!Array.isArray(urls) || !urls.length) return { ok: false, error: "urls must be a non-empty array" };
  const fresh = [], dup = [], seen = new Set();
  for (const raw of urls) {
    let u;
    try { u = new URL(String(raw)); } catch { continue; }
    if (u.protocol !== "http:" && u.protocol !== "https:") continue;
    const key = urlKey(u.href);
    if (seen.has(key)) continue;
    seen.add(key);
    const known = mem.pages.find((p) => p.key === key);
    if (known) dup.push(known); else fresh.push(u.href);
  }
  if (!fresh.length && !dup.length) return { ok: false, error: "no valid http(s) urls" };
  const batch = fresh.slice(0, MAX_PARALLEL), deferred = fresh.slice(MAX_PARALLEL);
  const results = await Promise.all(batch.map(readInNewTab));
  const out = [];
  for (const r of results) {
    if (r.error) { out.push(r.url + " FAILED: " + r.error); continue; }
    const page = { id: "p" + (mem.pages.length + 1), key: urlKey(r.url), url: r.url, title: r.title || "", total: r.total, sections: r.sections, full: r.total <= SHORT_PAGE };
    mem.pages.push(page);
    if (page.total < 200) { // loaded but empty: a JS-only app or a login wall. Say so instead of letting the model retry it
      page.sections.forEach((s) => { s.read = true; });
      out.push("[" + page.id + "] " + page.title + " <" + page.url + "> NO READABLE CONTENT (" + page.total + " chars): the page loaded empty, it probably needs JavaScript or a login. Do not retry it; use another source.");
    } else if (page.full) {
      const text = page.sections.map((s) => (s.heading && s.heading !== "(intro)" ? s.heading + ": " : "") + s.text).join("\n");
      page.sections.forEach((s) => { s.read = true; });
      out.push("[" + page.id + "] " + page.title + " <" + page.url + "> (short page, " + page.total + " chars):\n" + (text || "(no readable text)"));
      if (!state.stop) await rememberFacts(mem, page, "full page", text, wordsFor(text));
    } else {
      out.push(outlineText(page, mem.task));
    }
  }
  if (dup.length) out.push("SKIPPED (already opened; only main content was read. To look up a fact use find, to see the page as it appears use navigate): " + dup.map((p) => p.id + " " + (p.title || p.url)).join("; "));
  if (deferred.length) out.push("NOT OPENED (max " + MAX_PARALLEL + " per call, ask again for these): " + deferred.join(" "));
  if (!batch.length) out.push("Nothing new to open. Use read_section on unread sections, or write the final report now.");
  return { ok: true, result: out.join("\n") };
}

// Models pass what they SEE where an id is wanted: a url, a page title, the whole outline line ("s1 (intro) / Add file"),
// a heading. Accept all of them instead of failing; the id is only a convenience.
export function resolvePage(mem, ref) {
  const raw = String(ref ?? "").trim();
  const byId = /^p?([0-9]+)([^0-9]|$)/i.exec(raw);
  if (byId) { const p = mem.pages.find((x) => x.id === "p" + byId[1]); if (p) return p; }
  const url = /https?:[^ <>"]+/.exec(raw);
  if (url) { try { const k = urlKey(url[0]); const p = mem.pages.find((x) => x.key === k); if (p) return p; } catch {} }
  const low = raw.toLowerCase();
  if (low.length >= 4) { const p = mem.pages.find((x) => x.title && (low.includes(x.title.toLowerCase().slice(0, 30)) || x.title.toLowerCase().includes(low))); if (p) return p; }
  return null;
}

function resolveSection(page, ref) {
  const raw = String(ref ?? "").trim();
  const byId = /^s([0-9]+)([^0-9]|$)/i.exec(raw) || /^([0-9]+)$/.exec(raw);
  if (byId) { const s = page.sections.find((x) => x.id === "s" + byId[1]); if (s) return s; }
  const low = raw.toLowerCase();
  return page.sections.find((x) => x.heading.toLowerCase() === low) || (low.length >= 3 ? page.sections.find((x) => x.heading.toLowerCase().includes(low)) : null) || null;
}

// a = {page, sections:[...]} or {reads:[{page, sections}, ...]}, optional offset for long sections.
export async function readSection(a, mem) {
  const reqs = Array.isArray(a.reads) && a.reads.length ? a.reads : [a];
  const off = Math.max(0, parseInt(a.offset, 10) || 0);
  const parts = [], problems = [];
  let budget = MAX_SECTIONS_PER_CALL, readCount = 0;
  for (const rq of reqs) {
    let page = resolvePage(mem, rq.page);
    if (!page && !mem.pages.length) page = await adoptCurrentPage(mem); // nothing opened yet: the model means the page in the tab
    if (!page) { problems.push("unknown page " + JSON.stringify(rq.page) + "; pages: " + (mem.pages.map((p) => p.id).join(", ") || "none")); continue; }
    if (!page.sections.length || page.total < 50) { problems.push(page.id + " loaded empty (it probably needs JavaScript or a login): use navigate to see it in the main tab"); continue; }
    let ids = Array.isArray(rq.sections) ? rq.sections : [rq.section ?? rq.id];
    ids = ids.filter(Boolean).map(String);
    if (String(ids[0]).toLowerCase() === "all") ids = page.sections.map((s) => s.id);
    if (!ids.length) { problems.push(page.id + ': give "sections":["s2","s3"]'); continue; }
    for (let id of ids) {
      if (budget <= 0) { problems.push("limit of " + MAX_SECTIONS_PER_CALL + " sections per call reached; ask again for " + page.id + " " + id + " and the rest"); break; }
      const s = resolveSection(page, id);
      if (!s) { problems.push(page.id + " " + id + ": no such section (valid: " + page.sections.map((x) => x.id).join(",") + ")"); continue; }
      budget--; readCount++;
      id = s.id;
      if (s.read && !off) { parts.push("[" + page.id + " " + id + " " + s.heading + "] already read; its facts are in Notes. To look up a specific fact use the find tool with a pattern (it searches the whole page), or finish and say it is not shown"); continue; }
      const chunk = s.text.slice(off, off + SECTION_CAP);
      s.read = true;
      const more = off + SECTION_CAP < s.text.length ? " (more: use offset " + (off + SECTION_CAP) + " of " + s.text.length + ")" : "";
      parts.push("[" + page.id + " " + id + " " + s.heading + "]" + more + "\n" + chunk);
      if (!state.stop) await rememberFacts(mem, page, id + " " + s.heading.slice(0, 40), chunk, wordsFor(chunk));
    }
  }
  if (!readCount) return { ok: false, error: problems.join("; ") || 'read_section needs {"page":"p1","sections":["s2","s3"]}' };
  return { ok: true, result: parts.concat(problems.map((p) => "NOTE: " + p)).join("\n") };
}

// The page the agent is on, as an opened page: sections with their text kept in memory (never in the prompt).
export async function adoptCurrentPage(mem) {
  const r = await currentPageSections();
  if (!r.sections.length) return null;
  const key = urlKey(r.url);
  let page = mem.pages.find((p) => p.key === key);
  if (!page) {
    page = { id: "p" + (mem.pages.length + 1), key, url: r.url, title: r.title || "", total: r.total, sections: r.sections, full: false };
    mem.pages.push(page);
  } else { // the page may have changed since it was registered (lazy loading, filters)
    const read = new Set(page.sections.filter((s) => s.read).map((s) => s.heading));
    page.sections = r.sections.map((s) => ({ ...s, read: read.has(s.heading) }));
    page.total = r.total;
  }
  return page;
}
