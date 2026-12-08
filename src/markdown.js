// Tiny, safe Markdown renderer for reports: headings, lists, bold, code, http(s) links. HTML is escaped first.

function esc(s) {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function inline(s) {
  return s
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
    .replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>")
    .replace(/`([^`]+)`/g, "<code>$1</code>");
}

export function md(text) {
  let html = "", inList = false;
  for (const raw of esc(text).split("\n")) {
    const li = raw.match(/^\s*[-*]\s+(.*)/) || raw.match(/^\s*\d+\.\s+(.*)/);
    if (li) { if (!inList) { html += "<ul>"; inList = true; } html += "<li>" + inline(li[1]) + "</li>"; continue; }
    if (inList) { html += "</ul>"; inList = false; }
    const h = raw.match(/^#{1,3}\s+(.*)/);
    if (h) html += "<h2>" + inline(h[1]) + "</h2>";
    else if (raw.trim()) html += "<p>" + inline(raw) + "</p>";
  }
  return html + (inList ? "</ul>" : "");
}
