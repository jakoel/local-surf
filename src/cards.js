// Tool-call cards in the chat: one card per real step, and ONE merged card per streak of routine page actions
// (scroll/click/...). createCards() returns step(action), which shows the card and gives back { done(ok, text) }.

export function createCards(chatEl, emptyEl) {
  const ICONS = { read_section: "🔎", open_many: "🗂", navigate: "🌐", read: "📖", note: "📝", site_note: "🧭", find: "🔍", outline: "🗂", rank: "🏆", filters: "🎛", filter: "☑", select: "▾", click: "👆", type: "⌨️", press: "⏎", scroll: "↕", back: "↩" };
  const host = (u) => String(u).replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, "");

  // Human wording for a tool call: [running title, done title, detail line].
  function describe(a) {
    const nSec = Array.isArray(a.reads) ? a.reads.reduce((n, r) => n + (r.sections || [r.section]).length, 0) : (a.sections || [a.section]).filter(Boolean).length;
    switch (a.tool) {
      case "navigate": {
        let q = null;
        try { const u = new URL(a.url || a.query); q = u.searchParams.get("q") || u.searchParams.get("query"); } catch {}
        return q ? ["Searching the web", "Searched the web", "“" + q + "”"] : ["Opening page", "Opened page", host(a.url || a.query || "")];
      }
      case "open_many": { const n = (a.urls || []).length; return ["Opening " + n + " page" + (n === 1 ? "" : "s"), "Opened " + n + " page" + (n === 1 ? "" : "s"), (a.urls || []).map(host).join(" · ")]; }
      case "read_section": return ["Reading " + nSec + " section" + (nSec === 1 ? "" : "s"), "Read " + nSec + " section" + (nSec === 1 ? "" : "s"), Array.isArray(a.reads) ? a.reads.map((r) => r.page + " " + (r.sections || [r.section]).join(",")).join("; ") : [a.page, ...(a.sections || [a.section])].join(" ")];
      case "read": return ["Reading the page", "Read the page", ""];
      case "note": return ["Taking a note", "Noted", a.text || ""];
      case "find": return ["Searching the page", "Searched the page", a.pattern || a.query || ""];
    case "outline": return ["Outlining the page", "Outlined the page", ""];
    case "rank": return ["Ranking the notes", "Ranked the notes", (a.by || "") + (a.n ? " top " + a.n : "")];
    case "filters": return ["Checking the filters", "Checked the filters", ""];
    case "filter": return ["Applying a filter", "Applied a filter", (a.on === false ? "off " : "on ") + (a.ref || "")];
    case "select": return ["Choosing an option", "Chose an option", a.value || ""];
    case "site_note": return ["Saving a site tip", "Saved a site tip", a.text || ""];
    case "click": return ["Clicking", "Clicked", a.ref || ""];
      case "type": return ["Typing", "Typed", a.text || ""];
      case "press": return ["Pressing key", "Pressed key", a.key || ""];
      case "scroll": return ["Scrolling", "Scrolled", a.direction || ""];
      case "back": return ["Going back", "Went back", ""];
      default: return [a.tool, a.tool, ""];
    }
  }

  // Activity card for one tool call. Returns a handle the agent uses to mark it finished.
  // Routine page actions (scroll, click, read, read_section, ...) are merged into ONE card per streak, so the chat stays quiet.
  const QUIET = { scroll: "scroll", click: "click", type: "typing", press: "key press", back: "back", read: "read", read_section: "section read" };
  let group = null;

  function quietStep(a) {
    emptyEl.remove();
    if (!group || chatEl.lastElementChild !== group.el) {
      const el = document.createElement("div");
      el.className = "msg card running";
      el.innerHTML = '<div class="chead"><span class="chip-ic">🖱</span><span class="ct">Browsing the page</span><span class="cs"></span></div><div class="cd"></div><div class="cx"></div>';
      el.addEventListener("click", () => el.classList.toggle("open"));
      chatEl.appendChild(el);
      group = { el, counts: {}, pending: 0, failed: 0, lines: [], lastErr: "" };
    }
    const g = group, NL = String.fromCharCode(10);
    g.pending++;
    g.counts[a.tool] = (g.counts[a.tool] || 0) + 1;
    g.el.classList.add("running");
    g.el.classList.remove("ok", "bad");
    const render = () => {
      g.el.querySelector(".cd").textContent = Object.entries(g.counts).map(([t, n]) => n + " " + QUIET[t] + (n > 1 && t !== "typing" && t !== "back" ? "s" : "")).join(" · ") + (g.failed ? " · " + g.failed + " failed" : "");
      g.el.querySelector(".cx").textContent = g.lines.join(NL);
    };
    const line = { tool: a.tool, text: JSON.stringify(a) };
    g.lines.push(line.text);
    render();
    chatEl.scrollTop = chatEl.scrollHeight;
    return {
      done(ok, text) {
        g.pending--;
        if (!ok) g.failed++;
        g.lines[g.lines.indexOf(line.text)] = line.text + " → " + (ok ? "" : "FAILED: ") + String(text || "ok").slice(0, 160);
        if (g.pending <= 0) {
          g.el.classList.remove("running");
          g.el.classList.add(g.failed ? "bad" : "ok");
          g.el.querySelector(".ct").textContent = g.failed ? "Browsing the page (some actions failed)" : "Browsed the page";
        }
        render();
      }
    };
  }

  function step(a) {
    if (QUIET[a.tool]) return quietStep(a);
    emptyEl.remove();
    const [running, done, detail] = describe(a);
    const d = document.createElement("div");
    d.className = "msg card running";
    d.innerHTML = '<div class="chead"><span class="chip-ic"></span><span class="ct"></span><span class="cs"></span></div><div class="cd"></div><div class="cx"></div>';
    d.querySelector(".chip-ic").textContent = ICONS[a.tool] || "•";
    d.querySelector(".ct").textContent = running;
    d.querySelector(".cd").textContent = String(detail).slice(0, 160);
    if (!detail) d.querySelector(".cd").remove();
    const cx = d.querySelector(".cx");
    cx.textContent = JSON.stringify(a, null, 1).slice(0, 600);
    d.addEventListener("click", () => d.classList.toggle("open"));
    chatEl.appendChild(d);
    chatEl.scrollTop = chatEl.scrollHeight;
    return {
      done(ok, text) {
        d.classList.remove("running");
        d.classList.add(ok ? "ok" : "bad");
        d.querySelector(".ct").textContent = ok ? done : "Failed: " + running.toLowerCase();
        if (!ok) { const e = document.createElement("div"); e.className = "cd err"; e.textContent = String(text).slice(0, 200); d.querySelector(".chead").after(e); }
        cx.textContent += String.fromCharCode(10) + "→ " + String(text || "ok").slice(0, 700);
      }
    };
  }

  // The "📝 extracted facts" lines belong inside the streak's card (expand it to read them), not in the chat.
  step.note = (text) => {
    if (!group || chatEl.lastElementChild !== group.el) return false;
    group.lines.push(text);
    group.el.querySelector(".cx").textContent = group.lines.join(String.fromCharCode(10));
    return true;
  };

  return step;
}
