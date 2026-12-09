// What the agent remembers during one task, and how it is rendered into the prompt. Pure functions, no imports.
//
// mem = {
//   task, summary,             // summary replaces old actions after a context compaction
//   notes: [{text, url}],      // facts with sources (auto-extracted or saved by the model)
//   pages: [{id, key, url, title, total, full, sections:[{id, level, heading, text, read}]}],
//   log:   [{act, res}]        // recent actions and their results
// }

// seen: normalized note lines (to drop repeats); readEnd: where the last `read` of each url ended; idle: steps since the last new note
export const newMem = (task) => ({ task, summary: "", notes: [], pages: [], log: [], seen: new Set(), readEnd: {}, idle: 0, pageLinks: [], glanced: new Set(), visits: {}, gated: false });

// Every line of every note gets one running number, so "5 posts" can be checked by counting. The source url ends each note.
export function notesText(notes) {
  let n = 0;
  return notes.map((note) => {
    const lines = note.text.split("\n").filter(Boolean);
    return lines.map((l, i) => (++n) + ". " + l + (i === lines.length - 1 ? " (" + note.url + ")" : "")).join("\n");
  }).join("\n");
}

// Only the newest result is shown in full; older ones are cut so they stop costing context.
export function logText(log, lastCap) {
  return log.map((e, i) => e.act + " -> " + (i === log.length - 1 ? e.res.slice(0, lastCap) : e.res.slice(0, 150))).join("\n") || "none";
}

// Words that tell which section of a page matters: the task's own words, minus filler.
const FILLER = new Set(["which", "what", "with", "from", "that", "this", "have", "give", "both", "their", "there", "about", "list", "find", "show", "tell", "into", "more", "most", "than", "then", "when", "where", "does", "each", "also", "such", "some", "please", "using", "page", "site"]);
const keywords = (task) => [...new Set(String(task || "").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 4 && !FILLER.has(w)).map((w) => w.replace(/s$/, "")))];

// Outline of a long page: the model reads this, then asks for sections with read_section. The (up to two) sections whose
// text best matches the task's words are starred, so a fact kept in a sidebar or footer section is not overlooked.
export function outlineText(p, task = "") {
  const words = keywords(task);
  // a word that appears in nearly every section ("ollama" on the ollama page) says nothing; a rare one ("stars") says a lot
  const texts = p.sections.map((s) => (s.heading + " " + s.text).toLowerCase());
  const weight = {};
  for (const w of words) { const df = texts.filter((t) => t.includes(w)).length; weight[w] = df ? 1 / df : 0; }
  const scores = texts.map((t) => words.reduce((n, w) => n + (t.includes(w) ? weight[w] : 0), 0));
  const top = scores.map((v, i) => [v, i]).filter(([v]) => v > 0).sort((x, y) => y[0] - x[0]).slice(0, 2).map(([, i]) => i);
  const starred = (i) => top.includes(i);
  return "[" + p.id + "] " + p.title + " <" + p.url + "> (" + p.total + " chars, " + p.sections.length + " sections; use read_section)\n" +
    p.sections.map((s, i) => "  " + s.id + " " + (s.level ? "h" + s.level : "text") + " " + s.heading.slice(0, 70) + " · " + s.text.length +
      " chars" + (starred(i) ? " ★ matches the task" : "") + " · " + s.text.slice(0, 70).replace(/\s+/g, " ")).join("\n");
}

// One line per opened page in every prompt; a check mark = section already read.
export const pageLine = (p) => p.id + " " + p.title.slice(0, 70) + " <" + p.url.slice(0, 100) + "> " +
  (p.full ? "(read fully)" : "sections: " + p.sections.slice(0, 14).map((s) => s.id + " " + s.heading.slice(0, 25) + (s.read ? "✓" : "")).join(", "));

// The current page as compact text (about half the tokens of JSON): header, text or search results, then elements.
export function pageBlock(p) {
  const out = [(p.title || "") + " <" + (p.url || "") + ">"];
  if (p.note) out.push(p.note);
  if (p.blocked) out.push("BOT CHECK: this page is a human-verification or access wall, not the content. Do not retry this url or its forms; use a different url pattern or another source (for example a Google site: search).");
  if (p.results) {
    out.push("results:");
    for (const r of p.results) out.push(r.n + ". " + r.title + " <" + r.url + "> " + (r.snippet || ""));
    if (p.next) out.push("next page: " + p.next);
  } else if (p.text) out.push("text[" + p.textLength + " chars, first " + p.text.length + "]: " + p.text);
  const els = (p.elements || []).filter((e) => e.name || e.value).map((e) =>
    e.ref + " " + (e.tag === "a" ? "link" : e.tag + (e.type && e.type !== "button" && e.type !== "submit" ? ":" + e.type : "")) +
    ' "' + (e.name || "") + '"' + (e.value ? " =" + e.value : "") + (e.href && !p.results ? " " + e.href.replace(/^https?:\/\/[^/]+/, "").slice(0, 50) : ""));
  if (els.length) out.push("elements:\n" + els.slice(0, p.results ? 12 : 30).join("\n"));
  return out.join("\n");
}

// Makes the final report cite its sources the same way every time, whatever the model typed:
// repairs doubled schemes ("httpshttps://") and links each item that has a url in the notes.
export function linkifyReport(report, notes, pageLinks = []) {
  let out = String(report).replace(/https?(?=https?:\/\/)/g, "");
  const used = new Set();
  const re = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const all = [...notes, { lines: pageLinks.map((l) => l.t + ": " + l.h) }]; // links seen on the pages themselves count too (answers given straight from a snapshot have no notes)
  for (const n of all) {
    for (const line of n.lines || []) {
      const m = line.match(/https?:\/\/[^\s)]+/);
      if (!m) continue;
      const url = m[0].replace(/[.,;]+$/, "");
      const title = line.split(": ")[0].replace(/^\[[^\]]*\]\s*/, "").trim();
      const stamp = /^([0-9]+[smhdw]|[A-Z][a-z]{2} [0-9]{1,2})$/.test(title); // "11h", "Dec 7": the time link of a post
      if (used.has(url) || (title.length < 12 && !stamp) || out.includes(url)) continue;
      const head = title.split(/[,(|]| - /)[0].trim(); // the report often shortens a long product title: match its longest leading part
      const words = head.split(" ");
      let hit = null;
      if (stamp) { // a post time like "11h": match it only as a whole token
        const rx = new RegExp(re(title), "g");
        let mm;
        while ((mm = rx.exec(out))) {
          const b = out[mm.index - 1] || " ", a = out[mm.index + mm[0].length] || " ";
          if (b === "[") continue; // already a link (an earlier post with the same time label): look at the next occurrence
          if (!/[A-Za-z0-9]/.test(b) && !/[A-Za-z0-9]/.test(a)) { hit = mm; break; }
        }
      }
      for (let k = stamp ? 0 : words.length; k >= 3 && !hit; k--) { const cand = words.slice(0, k).join(" "); if (cand.length >= 12) hit = new RegExp(re(cand), "i").exec(out); }
      if (!hit) continue;
      if (!stamp) { // the item already carries a link of its own (up to the next numbered item): do not add a second, possibly wrong one
        const rest = out.slice(hit.index);
        const next = rest.slice(1).search(/\n *[0-9]+[.)] /);
        if (/https?:[/][/]/.test(next >= 0 ? rest.slice(0, next + 1) : rest)) continue;
      }
      const before = out[hit.index - 1], after = out.slice(hit.index + hit[0].length, hit.index + hit[0].length + 2);
      if (before === "[" || after === "](") continue; // already a link
      out = out.slice(0, hit.index) + "[" + hit[0] + "](" + url + ")" + out.slice(hit.index + hit[0].length);
      used.add(url);
    }
  }
  return out;
}

// Leaving a page: keep what its first screen showed (once per page; notes from a read can miss what the header says), so the facts on the first screen are not
// forgotten when it navigates to the next page. Without this a two-page comparison loops A, B, A, B: the model has
// to re-read A because nothing about it was saved. At most 5 pages, and only the start of the text.
export function glance(mem, page) {
  if (!page || !page.url || !page.text || mem.glanced.has(page.url) || mem.glanced.size >= 5) return;
  mem.glanced.add(page.url);
  const title = (page.title || page.url).slice(0, 60);
  const line = title + ": " + page.text.replace(/\s+/g, " ").slice(0, 360);
  mem.notes.push({ text: "seen " + line, lines: [line], url: page.url });
}
