// The reading tools: open_many (parallel tabs -> full text or outline) and read_section (pull chosen sections).
// Facts are distilled into notes after every read (llm.rememberFacts), so raw text is never kept in the prompt.

import { state } from "./state.js";
import { MAX_PARALLEL, SHORT_PAGE, SECTION_CAP, MAX_SECTIONS_PER_CALL } from "./config.js";
import { readInNewTab, urlKey } from "./browser.js";
import { rememberFacts } from "./llm.js";
import { outlineText } from "./memory.js";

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
      if (!state.stop) await rememberFacts(mem, page, "full page", text);
    } else {
      out.push(outlineText(page, mem.task));
    }
  }
  if (dup.length) out.push("SKIPPED (already opened; only main content was read. To see the page as it appears, headers and counters included, use navigate): " + dup.map((p) => p.id + " " + (p.title || p.url)).join("; "));
  if (deferred.length) out.push("NOT OPENED (max " + MAX_PARALLEL + " per call, ask again for these): " + deferred.join(" "));
  if (!batch.length) out.push("Nothing new to open. Use read_section on unread sections, or write the final report now.");
  return { ok: true, result: out.join("\n") };
}

// a = {page, sections:[...]} or {reads:[{page, sections}, ...]}, optional offset for long sections.
export async function readSection(a, mem) {
  const reqs = Array.isArray(a.reads) && a.reads.length ? a.reads : [a];
  const off = Math.max(0, parseInt(a.offset, 10) || 0);
  const parts = [], problems = [];
  let budget = MAX_SECTIONS_PER_CALL, readCount = 0;
  for (const rq of reqs) {
    const pid = String(rq.page ?? "").replace(/^p/i, "");
    const page = mem.pages.find((p) => p.id === "p" + pid);
    if (!page) { problems.push("unknown page " + JSON.stringify(rq.page) + "; pages: " + (mem.pages.map((p) => p.id).join(", ") || "none")); continue; }
    let ids = Array.isArray(rq.sections) ? rq.sections : [rq.section ?? rq.id];
    ids = ids.filter(Boolean).map(String);
    if (ids[0] === "all") ids = page.sections.map((s) => s.id);
    if (!ids.length) { problems.push(page.id + ': give "sections":["s2","s3"]'); continue; }
    for (const id of ids) {
      if (budget <= 0) { problems.push("limit of " + MAX_SECTIONS_PER_CALL + " sections per call reached; ask again for " + page.id + " " + id + " and the rest"); break; }
      const s = page.sections.find((x) => x.id === id);
      if (!s) { problems.push(page.id + " " + id + ": no such section (valid: " + page.sections.map((x) => x.id).join(",") + ")"); continue; }
      budget--; readCount++;
      if (s.read && !off) { parts.push("[" + page.id + " " + id + " " + s.heading + "] already read; its facts are in Notes. If the fact you need is not there it is not in this section: open the page with navigate, or finish and say it is not shown"); continue; }
      const chunk = s.text.slice(off, off + SECTION_CAP);
      s.read = true;
      const more = off + SECTION_CAP < s.text.length ? " (more: use offset " + (off + SECTION_CAP) + " of " + s.text.length + ")" : "";
      parts.push("[" + page.id + " " + id + " " + s.heading + "]" + more + "\n" + chunk);
      if (!state.stop) await rememberFacts(mem, page, id + " " + s.heading.slice(0, 40), chunk);
    }
  }
  if (!readCount) return { ok: false, error: problems.join("; ") || 'read_section needs {"page":"p1","sections":["s2","s3"]}' };
  return { ok: true, result: parts.concat(problems.map((p) => "NOTE: " + p)).join("\n") };
}
