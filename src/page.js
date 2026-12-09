// Page-side functions. Each one is serialized by scripting.executeScript({ func }) and run INSIDE the web page,
// so every function here must be completely self-contained: no imports, no references to module variables.
// They return plain JSON-serializable data to the extension.

// Snapshot for the model: visible interactive elements (tagged data-agent-ref), page text, and on search-engine
// pages the full list of organic results.
export function readPage(opts = {}) {
  const clean = (s) => String(s || "").replace(/\s+/g, " ").trim();
  // Web components: innerText cannot see inside shadow roots, and custom elements often keep their data (a post's score,
  // its comment count) in attributes. These helpers look inside open shadow roots and read those attributes.
  const deepAll = (root, sel) => {
    const res = [...root.querySelectorAll(sel)];
    for (const el of root.querySelectorAll("*")) if (el.shadowRoot) res.push(...deepAll(el.shadowRoot, sel));
    return res;
  };
  const inside = (anc, el) => { for (let n = el; n; n = n.parentNode || n.host) if (n === anc) return true; return false; };
  const WIDGET_ATTRS = ["post-title", "author", "subreddit-prefixed-name", "score", "comment-count", "created-timestamp", "permalink"];
  const isWidget = (e) => e.tagName.includes("-") && (e.shadowRoot || WIDGET_ATTRS.some((k) => e.hasAttribute(k)));
  const textOf = (root) => {
    let n = 0, widgets = false;
    for (const e of root.querySelectorAll("*")) { if (++n > 4000) break; if (isWidget(e)) { widgets = true; break; } }
    if (!widgets) return clean(root.innerText); // ordinary page: the browser's own rendered text
    const out = [];
    let budget = 60000;
    const walk = (node) => {
      if (--budget < 0) return;
      if (node.nodeType === 3) { const t = clean(node.nodeValue); if (t) out.push(t); return; }
      if (node.nodeType !== 1) return;
      const tag = node.tagName.toLowerCase();
      if (/^(script|style|noscript|template|svg|head)$/.test(tag) || node.hidden || node.getAttribute("aria-hidden") === "true") return;
      const cs = getComputedStyle(node);
      if (cs.display === "none" || cs.visibility === "hidden") return;
      if (tag.includes("-")) {
        const a = WIDGET_ATTRS.filter((k) => node.hasAttribute(k)).map((k) => k + "=" + node.getAttribute(k));
        if (a.length) out.push("[" + a.join(" | ") + "]");
      }
      if (tag === "slot") { // rendered content of a slot = what was assigned to it (or its fallback)
        const assigned = node.assignedNodes({ flatten: true });
        for (const c of assigned.length ? assigned : node.childNodes) walk(c);
        return;
      }
      if (node.shadowRoot) { for (const c of node.shadowRoot.childNodes) walk(c); return; } // light children show only through slots
      for (const c of node.childNodes) walk(c);
    };
    walk(root);
    return clean(out.join(" "));
  };
  // Prefer the page's main content over site chrome (nav bars, footers, sidebars). opts.main is a selector learned
  // on an earlier visit; mainSel reports which selector matched, so the extension can remember it.
  let mainSel = "";
  const mainEl = (() => {
    for (const sel of [opts.main, "main", "[role=main]", "#dp", "#search", "#main-content", "#content"]) {
      if (!sel) continue;
      let m = null;
      try { m = document.querySelector(sel); } catch {}
      if (m && (m.innerText || "").trim().length > 300) { mainSel = sel; return m; }
    }
    return document.body;
  })();
  if (opts.window) return textWindow(clean, mainEl, opts.window[0], opts.window[1]);
  const ENGINE = /(^|\.)(google|bing|duckduckgo|yahoo|brave|startpage|ecosia|qwant)\.[a-z.]+$/;
  const host = location.hostname.replace(/^www\./, "");
  const isSearch = ENGINE.test(host) && (/[?&](q|p|query)=/.test(location.search) || location.pathname.startsWith("/html"));

  // On a search-results page list EVERY organic result (not just those in the viewport).
  let results = null, next = "";
  if (isSearch) {
    const unwrap = (href) => {
      try {
        const u = new URL(href, location.href);
        if (/duckduckgo\./.test(u.hostname) && u.pathname.startsWith("/l/") && u.searchParams.get("uddg")) return u.searchParams.get("uddg");
        if (/google\./.test(u.hostname) && u.pathname === "/url" && u.searchParams.get("q")) return u.searchParams.get("q");
        return u.href;
      } catch { return ""; }
    };
    const box = document.querySelector("#rso, #search, #b_results, #links, .results, [data-testid=mainline], main") || document.body;
    const gather = (strict) => {
      const out = [], seen = new Set();
      for (const a of box.querySelectorAll("a[href]")) {
        const url = unwrap(a.getAttribute("href"));
        if (!/^https?:/.test(url) || seen.has(url)) continue;
        let h = "";
        try { h = new URL(url).hostname.replace(/^www\./, ""); } catch { continue; }
        if (ENGINE.test(h) || !a.getClientRects().length) continue;
        const head = a.querySelector("h1,h2,h3,h4");
        const title = clean(head ? head.innerText : a.innerText);
        const resultLike = head || a.classList.contains("result__a") || (a.parentElement && /^H[1-4]$/.test(a.parentElement.tagName));
        if (title.length < (strict ? 6 : 25) || (strict && !resultLike)) continue;
        seen.add(url);
        const holder = a.closest("div.g, li.b_algo, .result, article, .snippet, [data-hveid]") || (a.parentElement && a.parentElement.parentElement);
        let snippet = holder ? clean(holder.innerText) : "";
        if (snippet.startsWith(title)) snippet = snippet.slice(title.length).trim();
        out.push({ n: out.length + 1, title: title.slice(0, 90), url: url.slice(0, 160), snippet: snippet.slice(0, 110) });
        if (out.length >= 15) break;
      }
      return out;
    };
    results = gather(true);
    if (results.length < 3) results = gather(false);
    const nx = document.querySelector('a#pnnext, a[rel=next], a[aria-label="Next page"], a.sb_pagN');
    if (nx && nx.href) next = nx.href.slice(0, 160);
  }

  const nodes = deepAll(document, 'a,button,input,textarea,select,summary,[role="button"],[role="link"],[role="textbox"],[role="checkbox"],[role="radio"],[role="tab"],[contenteditable="true"]');
  const elements = [];
  const maxEl = results ? 12 : 30;
  const seen = [];
  let scanned = 0;
  for (const el of nodes) {
    if (++scanned > 600) break;
    const rect = el.getBoundingClientRect();
    if (rect.bottom < 0 || rect.top > innerHeight || rect.width < 2 || rect.height < 2) continue;
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") continue;
    seen.push(el);
  }
  // Rank: inside the main content first, then everything else, site chrome (nav/header/footer/aside) last. Sort is stable.
  const chrome = (el) => !!el.closest("nav,header,footer,aside,[role=navigation],[role=banner],[role=contentinfo]");
  const rank = (el) => (mainEl !== document.body && inside(mainEl, el) ? 0 : chrome(el) ? 2 : 1);
  seen.sort((x, y) => rank(x) - rank(y));
  const dup = new Set();
  for (const el of seen) {
    if (elements.length >= maxEl) break;
    const ref = "e" + (elements.length + 1);
    const type = (el.getAttribute("type") || "").toLowerCase();
    let name = el.getAttribute("aria-label") || "";
    if (!name && el.id) {
      const lab = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
      if (lab) name = lab.innerText;
    }
    if (!name) name = el.innerText || el.getAttribute("placeholder") || el.getAttribute("title") || el.getAttribute("name") || "";
    const item = { ref, tag: el.tagName.toLowerCase(), type, name: name.replace(/\s+/g, " ").trim().slice(0, 80) };
    if (el.tagName === "A" && el.href) item.href = el.href.slice(0, 120);
    if (type !== "password" && el.value) item.value = String(el.value).slice(0, 60);
    const key = item.name + "|" + (item.href || "");
    if (!item.name && !item.value) continue; // unnamed: useless to the model
    if (dup.has(key)) continue; // same label and target repeated (e.g. four "all news" links)
    dup.add(key);
    el.setAttribute("data-agent-ref", ref);
    elements.push(item);
  }
  if (results) return { url: location.href, title: document.title, mainSel, results, ...(next ? { next } : {}), elements };
  const text = textOf(mainEl);
  // A bot check / access wall is not the page the agent asked for: say so, so it does not retry it in a loop.
  const blocked = /human verification|are you a (human|robot)|verify (that )?you are (a )?human|captcha|unusual traffic|access denied|just a moment|attention required/i.test(document.title + " " + text.slice(0, 600));
  return { url: location.href, title: document.title, mainSel, ...(blocked ? { blocked: true } : {}), links: textWindow(clean, mainEl, 0, 1200, text).links.slice(0, 15), textLength: text.length, text: text.slice(0, 1200), elements };

  // Text window for the "read" tool, plus the links whose titles appear in that window (so notes can cite them).
  function textWindow(clean, root, offset, limit, preText) {
    const text = preText === undefined ? textOf(root) : preText;
    const win = text.slice(offset, offset + limit);
    const links = [], have = new Set();
    let scanned = 0;
    for (const a of deepAll(root, "a[href]")) {
      if (++scanned > 800 || links.length >= 40) break;
      const t = clean(a.innerText || a.getAttribute("aria-label"));
      const stamp = !!a.querySelector("time"); // a post time ("11h") links to the post itself: keep it so notes can cite the permalink
      if ((t.length < 20 && !stamp) || !/^https?:/.test(a.href) || !win.includes(t.slice(0, 25))) continue;
      let u;
      try { u = new URL(a.href); } catch { continue; }
      const h = u.origin + u.pathname.replace(/\/ref=.*$/, "") + (u.hostname.includes("youtube") ? u.search : "");
      if (have.has(h)) continue;
      have.add(h);
      links.push({ t: t.slice(0, 70), h: h.slice(0, 140) });
    }
    return { ok: true, total: text.length, offset, text: win, links };
  }
}

// click / type / press / scroll on elements tagged by readPage.
export async function applyAction(a) {
  // looks inside open shadow roots too (web components such as Reddit's)
  const deepFind = (root, sel) => {
    const hit = root.querySelector(sel);
    if (hit) return hit;
    for (const el of root.querySelectorAll("*")) if (el.shadowRoot) { const r = deepFind(el.shadowRoot, sel); if (r) return r; }
    return null;
  };
  const find = (ref) => deepFind(document, '[data-agent-ref="' + CSS.escape(String(ref || "")) + '"]');
  if (a.tool === "click") {
    const el = find(a.ref);
    if (!el) return { ok: false, error: "no element " + a.ref };
    el.click();
    return { ok: true };
  }
  if (a.tool === "type") {
    const el = find(a.ref);
    if (!el) return { ok: false, error: "no element " + a.ref };
    const type = (el.getAttribute("type") || "").toLowerCase();
    if (type === "password" || type === "file") return { ok: false, error: type + " fields are skipped" };
    el.focus();
    const text = String(a.text ?? "");
    if (el.isContentEditable) {
      el.textContent = text;
      el.dispatchEvent(new InputEvent("input", { bubbles: true, data: text }));
    } else {
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement : HTMLInputElement;
      const desc = Object.getOwnPropertyDescriptor(proto.prototype, "value");
      if (desc && desc.set) desc.set.call(el, text); else el.value = text;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    }
    if (a.submit === true || a.submit === "true") {
      if (el.form && el.form.requestSubmit) el.form.requestSubmit();
      else if (el.form) el.form.submit();
    }
    return { ok: true };
  }
  if (a.tool === "press") {
    const key = String(a.key || "Enter");
    const el = document.activeElement || document.body;
    el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
    if (key === "Enter" && el.form && el.form.requestSubmit) el.form.requestSubmit();
    return { ok: true };
  }
  if (a.tool === "scroll") {
    const dir = a.direction === "up" ? -1 : 1;
    const amount = Math.max(300, Math.round(innerHeight * 0.8)) * dir;
    const root = document.scrollingElement || document.documentElement;
    const canScroll = (el) => {
      if (el === root) return root.scrollHeight > root.clientHeight + 4;
      const oy = getComputedStyle(el).overflowY;
      return /(auto|scroll|overlay)/.test(oy) && el.scrollHeight > el.clientHeight + 4 && el.clientHeight > 40;
    };
    const room = (el) => dir > 0 ? el.scrollHeight - el.clientHeight - el.scrollTop : el.scrollTop; // px left in this direction
    let target = null, label = "page";
    const start = a.ref ? find(a.ref) : null;
    if (a.ref && !start) return { ok: false, error: "no element " + a.ref };
    for (let el = start; el && el !== document.body && el !== document.documentElement; el = el.parentElement) {
      if (canScroll(el)) { target = el; label = "element " + a.ref; break; }
    }
    if (!target && canScroll(root) && room(root) > 2) target = root;
    if (!target) { // largest scrollable container that still has room
      let best = 0;
      for (const el of document.querySelectorAll("*")) {
        if (el === root || !canScroll(el) || room(el) <= 2) continue;
        const r = el.getBoundingClientRect();
        const area = Math.max(0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0)) * r.width;
        if (area > best) { best = area; target = el; label = "inner container <" + el.tagName.toLowerCase() + ">"; }
      }
    }
    if (!target) return { ok: true, result: "nothing scrollable in that direction (already at " + (dir > 0 ? "bottom" : "top") + ")" };
    const before = target.scrollTop;
    // Human-like scroll: a varied distance, eased in and out over ~0.5-1.4 s (a hidden tab cannot animate, so it jumps).
    const dist = Math.round(amount * (0.8 + Math.random() * 0.3));
    const dur = Math.min(1400, 450 + Math.abs(dist) * 0.9) * (0.9 + Math.random() * 0.2);
    const ease = (t) => t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
    const by = (d) => { const o = { top: d, left: 0, behavior: "instant" }; if (target === root) window.scrollBy(o); else target.scrollBy(o); };
    if (document.hidden) by(dist);
    else await new Promise((done) => {
      const t0 = performance.now(); let sent = 0;
      const tick = (now) => {
        const t = Math.min(1, (now - t0) / dur), y = Math.round(dist * ease(t));
        if (y !== sent) { by(y - sent); sent = y; }
        if (t < 1) requestAnimationFrame(tick); else done();
      };
      requestAnimationFrame(tick);
      setTimeout(done, dur + 1500);
    });
    const moved = Math.round(Math.abs(target.scrollTop - before));
    const total = target.scrollHeight - target.clientHeight;
    const pct = total > 0 ? Math.round((target.scrollTop / total) * 100) : 100;
    if (target === root && label === "page" && !moved) return { ok: true, result: "page did not move (already at " + (dir > 0 ? "bottom" : "top") + ")" };
    return { ok: true, result: "scrolled " + label + " " + (dir > 0 ? "down " : "up ") + moved + "px, now " + pct + "% down" + (room(target) <= 2 ? " (at " + (dir > 0 ? "bottom" : "top") + ")" : "") };
  }
  return { ok: false, error: "unknown tool " + a.tool };
}

// Splits the readable content into sections by headings; nav/footer/aside are skipped. Used by open_many.
export function buildSections() {
  const SKIP = "script,style,noscript,svg,template,iframe,nav,footer,aside,header,[role=navigation],[role=banner],[role=contentinfo],[role=complementary],[aria-hidden=true]";
  // Web components (keep in sync with readPage): innerText cannot see inside shadow roots, and custom elements keep data
  // such as a post's score in attributes. textOfNode returns the flat-tree text, including those attributes.
  const WIDGET_ATTRS = ["post-title", "author", "subreddit-prefixed-name", "score", "comment-count", "created-timestamp", "permalink"];
  const isWidget = (e) => e.tagName.includes("-") && (e.shadowRoot || WIDGET_ATTRS.some((k) => e.hasAttribute(k)));
  const containsWidget = (root) => {
    let n = 0;
    if (isWidget(root)) return true;
    for (const e of root.querySelectorAll("*")) { if (++n > 4000) break; if (isWidget(e)) return true; }
    return false;
  };
  const deepText = (root) => {
    const out = [];
    let budget = 60000;
    const walk = (node) => {
      if (--budget < 0) return;
      if (node.nodeType === 3) { const t = node.nodeValue.replace(/\s+/g, " ").trim(); if (t) out.push(t); return; }
      if (node.nodeType !== 1) return;
      const tag = node.tagName.toLowerCase();
      if (/^(script|style|noscript|template|svg|head)$/.test(tag) || node.hidden || node.getAttribute("aria-hidden") === "true") return;
      const cs = getComputedStyle(node);
      if (cs.display === "none" || cs.visibility === "hidden") return;
      if (tag.includes("-")) {
        const a = WIDGET_ATTRS.filter((k) => node.hasAttribute(k)).map((k) => k + "=" + node.getAttribute(k));
        if (a.length) out.push("[" + a.join(" | ") + "]");
      }
      if (tag === "slot") {
        const assigned = node.assignedNodes({ flatten: true });
        for (const c of assigned.length ? assigned : node.childNodes) walk(c);
        return;
      }
      if (node.shadowRoot) { for (const c of node.shadowRoot.childNodes) walk(c); return; }
      for (const c of node.childNodes) walk(c);
    };
    walk(root);
    return out.join(" ");
  };
  const textOfNode = (el) => (containsWidget(el) ? deepText(el) : el.innerText);
  const collect = (root) => {
    const out = [];
    let cur = { level: 0, heading: "(intro)", parts: [] };
    const flush = () => {
      const text = cur.parts.join("\n").replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n").trim();
      if (text || cur.level) out.push({ level: cur.level, heading: cur.heading, text: text.slice(0, 20000) });
    };
    const walk = (el) => {
      for (const ch of el.children) {
        if (ch.matches(SKIP)) continue;
        if (/^H[1-4]$/.test(ch.tagName)) {
          const h = ch.innerText.replace(/\s+/g, " ").trim();
          if (!h) continue;
          flush();
          cur = { level: +ch.tagName[1], heading: h.slice(0, 100), parts: [] };
        } else if (ch.querySelector("h1,h2,h3,h4")) {
          walk(ch);
        } else {
          const t = textOfNode(ch);
          if (t && t.trim()) cur.parts.push(t);
        }
      }
    };
    walk(root);
    flush();
    return out;
  };
  const size = (secs) => secs.reduce((n, s) => n + s.text.length, 0);
  const main = document.querySelector("main,[role=main],article");
  let sections = main ? collect(main) : [];
  if (!main || size(sections) < 300) sections = collect(document.body);
  return { total: size(sections), sections };
}

// Size of the page text (the extension polls it to know when a lazy-loading page has settled).
export function textSize() {
  return document.body ? document.body.innerText.length : 0;
}
