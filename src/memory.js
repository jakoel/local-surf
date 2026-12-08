// What the agent remembers during one task, and how it is rendered into the prompt. Pure functions, no imports.
//
// mem = {
//   task, summary,             // summary replaces old actions after a context compaction
//   notes: [{text, url}],      // facts with sources (auto-extracted or saved by the model)
//   pages: [{id, key, url, title, total, full, sections:[{id, level, heading, text, read}]}],
//   log:   [{act, res}]        // recent actions and their results
// }

export const newMem = (task) => ({ task, summary: "", notes: [], pages: [], log: [] });

export const notesText = (notes) =>
  notes.map((n, i) => (i + 1) + ". " + n.text + " (" + n.url + ")").join("\n");

// Only the newest result is shown in full; older ones are cut so they stop costing context.
export function logText(log, lastCap) {
  return log.map((e, i) => e.act + " -> " + (i === log.length - 1 ? e.res.slice(0, lastCap) : e.res.slice(0, 150))).join("\n") || "none";
}

// Outline of a long page: the model reads this, then asks for sections with read_section.
export function outlineText(p) {
  return "[" + p.id + "] " + p.title + " <" + p.url + "> (" + p.total + " chars, " + p.sections.length + " sections; use read_section)\n" +
    p.sections.map((s) => "  " + s.id + " " + (s.level ? "h" + s.level : "text") + " " + s.heading.slice(0, 70) + " · " + s.text.length +
      " chars · " + s.text.slice(0, 70).replace(/\s+/g, " ")).join("\n");
}

// One line per opened page in every prompt; a check mark = section already read.
export const pageLine = (p) => p.id + " " + p.title.slice(0, 70) + " <" + p.url.slice(0, 100) + "> " +
  (p.full ? "(read fully)" : "sections: " + p.sections.slice(0, 14).map((s) => s.id + " " + s.heading.slice(0, 25) + (s.read ? "✓" : "")).join(", "));
