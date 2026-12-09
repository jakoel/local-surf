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
  // Web components keep their data (a score, a count, a timestamp) in attributes that innerText cannot show. Read the
  // data-like ones: skip boilerplate names and values that are long or already part of the element's visible text.
  const NOISE = /telemetry|analytics|tracking|experiment|bundle|event|source|noun|action/i; // names of instrumentation, not data
  const BOILER = /^(class|id|style|slot|role|tabindex|hidden|lang|dir|href|src|srcset|target|rel|part|is|name|type|aria-.*|data-.*|on.*)$/;
  const dataAttrs = (e) => {
    const own = clean(e.textContent || "");
    const out = [];
    for (const a of e.attributes) {
      const v = a.value.trim();
      if (BOILER.test(a.name) || NOISE.test(a.name) || !v || v.length > 80 || own.includes(v) || (!/[0-9 /]/.test(v) && /^[a-z][a-z_-]*$/i.test(v))) continue; // identifiers like "sort_switch" are not data
      out.push(a.name + "=" + v);
      if (out.length >= 6) break;
    }
    return out;
  };
  const isWidget = (e) => e.tagName.includes("-") && (e.shadowRoot || [...e.attributes].some((a) => !BOILER.test(a.name) && /[0-9]/.test(a.value)));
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
        const a = dataAttrs(node);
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
    for (const sel of [opts.main, "main", "[role=main]"]) {
      if (!sel) continue;
      let m = null;
      try { m = document.querySelector(sel); } catch {}
      if (m && (m.innerText || "").trim().length > 300) { mainSel = sel; return m; }
    }
    // No semantic <main>: descend into the child that holds most of the text, skipping page chrome (the usual way to find the content container)
    const CHROME = "nav,header,footer,aside,[role=navigation],[role=banner],[role=contentinfo],[role=complementary],script,style";
    const len = (el) => (el.innerText || "").length;
    let cur = document.body;
    for (let d = 0; d < 12; d++) {
      const kids = [...cur.children].filter((c) => !c.matches(CHROME));
      const total = kids.reduce((n, c) => n + len(c), 0);
      const big = kids.find((c) => total > 0 && len(c) >= 0.7 * total);
      if (!big || len(big) < 300) break;
      cur = big;
    }
    return cur;
  })();
  if (opts.window) return textWindow(clean, mainEl, opts.window[0], opts.window[1]);
  if (opts.find) return findInPage(opts.find);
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
    const gather = (strict, box) => {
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
    results = gather(true, mainEl);
    if (results.length < 3) results = gather(false, mainEl);
    if (results.length < 3) results = gather(true, document.body); // the content container missed them: look everywhere
    const nx = document.querySelector('a#pnnext, a[rel=next], a[aria-label="Next page"], a.sb_pagN');
    if (nx && nx.href) next = nx.href.slice(0, 160);
  }

  for (const el of deepAll(document, '[data-agent-ref^="e"]')) el.removeAttribute("data-agent-ref"); // refs of the previous snapshot would otherwise point at the wrong element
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

  // grep for the agent: search the WHOLE page text (headers, sidebars and component attributes included) and return short
  // snippets with the nearest heading, instead of putting the page into the prompt.
  function findInPage(q) {
    const text = textOf(document.body);
    const ctx = q.context || 90, cap = q.max || 10;
    const hits = [];
    let re = null;
    try { re = new RegExp(q.pattern, "gi"); } catch {} // not a valid regex: fall back to a plain, case-insensitive text search
    if (re) {
      let m;
      while ((m = re.exec(text)) && hits.length < 80) { hits.push({ pos: m.index, len: Math.max(1, m[0].length) }); if (!m[0].length) re.lastIndex++; }
    } else {
      const low = text.toLowerCase(), needle = String(q.pattern).toLowerCase();
      for (let i = low.indexOf(needle); needle && i >= 0 && hits.length < 80; i = low.indexOf(needle, i + needle.length)) hits.push({ pos: i, len: needle.length });
    }
    const heads = [];
    let from = 0;
    for (const h of deepAll(document, "h1,h2,h3,h4")) {
      const t = clean(h.innerText);
      const p = t ? text.indexOf(t, from) : -1;
      if (p >= 0) { heads.push({ pos: p, text: t.slice(0, 50) }); from = p; }
    }
    const matches = [];
    let last = -1e9;
    for (const h of hits) {
      if (h.pos - last < ctx) continue; // overlaps the previous snippet
      last = h.pos;
      const head = heads.filter((x) => x.pos <= h.pos).pop();
      matches.push({ pos: h.pos, heading: head ? head.text : "", snippet: text.slice(Math.max(0, h.pos - ctx), h.pos + h.len + ctx) });
      if (matches.length >= cap) break;
    }
    let near = [];
    if (hits.length <= 3) { // few or no matches: tell the model what the numbers on this page are called
      const seen = {};
      for (const m of text.slice(0, 40000).matchAll(/[0-9][0-9,.]*[kKmM]?[ ]+([a-z]{3,})|([a-z][a-z-]{2,})[ =:]+[$€₪£]?[0-9]/gi)) { const w = (m[1] || m[2]).toLowerCase(); seen[w] = (seen[w] || 0) + 1; }
      near = Object.entries(seen).sort((x, y) => y[1] - x[1]).slice(0, 6).map(([w]) => w);
    }
    return { ok: true, total: text.length, count: hits.length, matches, near };
  }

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
      const h = u.origin + u.pathname.replace(/\/ref=.*$/, "") + (u.pathname.split("/").filter(Boolean).length <= 1 ? u.search : "");
      if (have.has(h)) continue;
      have.add(h);
      links.push({ t: t.slice(0, 70), h: h.slice(0, 140) });
    }
    return { ok: true, total: text.length, offset, text: win, links };
  }
}

// Lists the filter and sort controls of the page (checkboxes, radios, toggles, facet links, <select>s), tagged f1, f2, ...
// They are usually in a side panel outside the viewport, which the normal snapshot does not show.
// opts.match: instead of listing everything, find the controls whose label contains that text (any case).
export function listFilters(opts = {}) {
  const clean = (s) => String(s || "").replace(/\s+/g, " ").trim();
  const deepAll = (root, sel) => {
    const res = [...root.querySelectorAll(sel)];
    for (const el of root.querySelectorAll("*")) if (el.shadowRoot) res.push(...deepAll(el.shadowRoot, sel));
    return res;
  };
  for (const el of deepAll(document, '[data-agent-ref^="f"]')) el.removeAttribute("data-agent-ref"); // earlier filter tags
  const AREA = '[class*="filter" i],[id*="filter" i],[data-testid*="filter" i],[aria-label*="filter" i],[class*="refine" i],[id*="refine" i],[class*="facet" i],[id*="facet" i],aside,[role=complementary],fieldset,[role=group],[role=radiogroup]';
  const NOT_A_FILTER = '[role=grid],table,[class*="calendar" i],[class*="datepicker" i],[class*="date-picker" i],[data-testid*="calendar" i],[data-testid*="datepicker" i]'; // date pickers are made of checkbox-like cells
  const CTRL = 'input[type=checkbox],input[type=radio],[role=checkbox],[role=radio],[role=switch],[role=menuitemcheckbox],[aria-checked],[aria-pressed]';
  const stateOf = (el) => {
    if (el.tagName === "INPUT" && /^(checkbox|radio)$/.test(el.type)) return !!el.checked;
    const a = el.getAttribute("aria-checked") ?? el.getAttribute("aria-pressed") ?? el.getAttribute("aria-selected");
    if (a !== null) return a === "true";
    const cls = String(el.className || "") + " " + [...el.querySelectorAll("*")].slice(0, 6).map((c) => String(c.className || "")).join(" ");
    return /(^|[ _-])(checked|selected|active)([ _-]|$)/i.test(cls) && !/unchecked|unselected/i.test(cls);
  };
  const labelOf = (el) => {
    let t = el.getAttribute("aria-label") || "";
    if (!t && el.id) { const l = document.querySelector('label[for="' + CSS.escape(el.id) + '"]'); if (l) t = l.innerText; }
    if (!t) { const l = el.closest("label"); if (l) t = l.innerText; }
    if (!t) t = el.innerText || el.getAttribute("title") || el.getAttribute("value") || "";
    if (!t && el.parentElement) t = el.parentElement.innerText;
    for (let i = 0; i < 2 && /%[0-9A-Fa-f]{2}/.test(t); i++) { try { t = decodeURIComponent(t); } catch { break; } } // some sites URL-encode labels (twice)
    return clean(t).replace(/^Apply (the )?/i, "").replace(/ filter to narrow results$/i, "").slice(0, 70);
  };
  const groupOf = (el) => {
    for (let n = el, d = 0; n && d < 9; n = n.parentElement || (n.getRootNode() && n.getRootNode().host), d++) {
      const prev = n.previousElementSibling;
      if (prev && (/^(H[1-6]|LEGEND|SUMMARY)$/.test(prev.tagName) || prev.getAttribute("role") === "heading")) return clean(prev.innerText).slice(0, 40);
      const h = n.querySelector(":scope > h1,:scope > h2,:scope > h3,:scope > h4,:scope > h5,:scope > legend,:scope > summary,:scope > [role=heading]");
      if (h) return clean(h.innerText).slice(0, 40);
      const al = d > 0 && n.getAttribute && n.getAttribute("aria-label");
      if (al) return clean(al).slice(0, 40);
    }
    return "Filters";
  };
  const find = !!opts.match;
  const want = String(opts.match || "").toLowerCase().trim();
  const MAXC = find ? 300 : 70;
  const groups = new Map(), areaGroups = new Set(), all = [], seen = new Set();
  let nref = 0;
  const add = (el, kind) => {
    if (nref >= MAXC || seen.has(el)) return;
    if (el.closest(NOT_A_FILTER)) return;
    const label = labelOf(el);
    if (label.length < 2 || /^(filters?|skip to.*)$/i.test(label)) return;
    seen.add(el);
    const g = groupOf(el);
    if (!find && (groups.get(g) || []).length >= 14) return;
    const ref = "f" + (++nref);
    el.setAttribute("data-agent-ref", ref);
    const on = kind === "select" ? false : stateOf(el);
    all.push({ ref, label, group: g, on });
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push((on ? "[x] " : "[ ] ") + ref + " " + label);
    if (el.closest(AREA)) areaGroups.add(g);
  };
  // 1. real checkbox-like controls; 2. links and buttons that act as facets inside a filter-looking area
  for (const el of deepAll(document, CTRL)) add(el, "ctrl");
  for (const el of deepAll(document, "a[href],button")) {
    if (seen.has(el)) continue;
    const area = el.closest(AREA);
    if (!area || !/filter|refine|facet/i.test((area.className || "") + " " + (area.id || "") + " " + (area.getAttribute("data-testid") || "") + " " + (area.getAttribute("aria-label") || ""))) continue;
    if (clean(el.innerText).length > 60) continue;
    if (el.querySelector('[class*="checkbox" i],[class*="check" i]') || /checkbox|facet|filter|refine/i.test(el.className + " " + (el.getAttribute("aria-label") || "")) || /[?&](rh|refinements?|filter|f|facet)[a-z_]*=/i.test(el.getAttribute("href") || "")) add(el, "link");
  }
  if (find) return { matches: all.filter((o) => o.label.toLowerCase().includes(want)).slice(0, 8), count: nref };
  // filter-looking groups first, then the rest
  const order = [...groups.keys()].sort((x, y) => (areaGroups.has(y) ? 1 : 0) - (areaGroups.has(x) ? 1 : 0));
  const lines = order.map((g) => "[" + g + "] " + groups.get(g).join(" | "));
  const selects = [];
  for (const s of deepAll(document, "select")) {
    if (seen.has(s) || nref >= 90) continue;
    seen.add(s);
    const ref = "f" + (++nref);
    s.setAttribute("data-agent-ref", ref);
    const name = labelOf(s) || s.getAttribute("name") || "select";
    selects.push(ref + " " + name.slice(0, 30) + " = " + clean(s.options[s.selectedIndex] ? s.options[s.selectedIndex].text : "") + " {" + [...s.options].slice(0, 12).map((o) => clean(o.text).slice(0, 28)).join(" | ") + "}");
  }
  return { filters: lines.join("\n").slice(0, 3200), selects: selects.join("\n").slice(0, 1200), count: nref };
}

// click / type / press / scroll on elements tagged by readPage.
export async function applyAction(a) {
  // looks inside open shadow roots too (web components)
  const deepFind = (root, sel) => {
    const hit = root.querySelector(sel);
    if (hit) return hit;
    for (const el of root.querySelectorAll("*")) if (el.shadowRoot) { const r = deepFind(el.shadowRoot, sel); if (r) return r; }
    return null;
  };
  const find = (ref) => {
    const raw = String(ref ?? "").trim();
    const tagged = deepFind(document, '[data-agent-ref="' + CSS.escape(raw) + '"]');
    if (tagged || /^[ef][0-9]+$/i.test(raw)) return tagged;
    // a name instead of a ref ("search-bar", "Add to cart"): the visible interactive element whose label matches best
    const low = raw.toLowerCase();
    if (low.length < 2) return null;
    const SEL = 'a,button,input,textarea,select,summary,[role="button"],[role="link"],[role="textbox"],[role="checkbox"],[role="radio"],[role="tab"],[contenteditable="true"]';
    const all = [];
    const collect = (root) => { all.push(...root.querySelectorAll(SEL)); for (const el of root.querySelectorAll("*")) if (el.shadowRoot) collect(el.shadowRoot); };
    collect(document);
    let best = null, bestScore = 0;
    for (const el of all) {
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) continue;
      // every name the element has: its label, text, placeholder, title, name attribute and id
      const names = [el.getAttribute("aria-label"), el.innerText, el.getAttribute("placeholder"), el.getAttribute("title"), el.getAttribute("name"), el.id].map((x) => String(x || "").replace(/'+chr(92)+'s+/g, " ").trim().toLowerCase()).filter(Boolean);
      for (const l of names) {
        if (l !== low && !l.includes(low) && !low.includes(l)) continue;
        const score = (l === low ? 3 : 1) + 1 / (1 + l.length);
        if (score > bestScore) { best = el; bestScore = score; }
      }
    }
    return best;
  };
  if (a.tool === "filter") { // tick or untick one filter found by `filters`
    const el = find(a.ref);
    if (!el) return { ok: false, error: "no filter " + a.ref + " (call filters first, then use its f-refs)" };
    const stateOf = (e) => {
      if (e.tagName === "INPUT" && /^(checkbox|radio)$/.test(e.type)) return !!e.checked;
      const v = e.getAttribute("aria-checked") ?? e.getAttribute("aria-pressed") ?? e.getAttribute("aria-selected");
      if (v !== null) return v === "true";
      const cls = String(e.className || "") + " " + [...e.querySelectorAll("*")].slice(0, 6).map((c) => String(c.className || "")).join(" ");
      return /(^|[ _-])(checked|selected|active)([ _-]|$)/i.test(cls) && !/unchecked|unselected/i.test(cls);
    };
    const want = a.on !== false;
    if (stateOf(el) === want) return { ok: true, result: "already " + (want ? "ON" : "OFF") + ", nothing to do" };
    el.scrollIntoView({ block: "center" });
    el.click();
    if (el.tagName === "A") return { ok: true, result: "clicked the filter link; the page is reloading with it applied" }; // a link navigates: do not wait inside the page
    await new Promise((r) => setTimeout(r, 500));
    const now = stateOf(el);
    return { ok: true, result: "clicked; the filter is now " + (now ? "ON" : "OFF") + (now === want ? "" : " (unclear: check the page text)") };
  }
  if (a.tool === "select") { // choose an option of a <select> (sort order, price range, ...)
    const el = find(a.ref);
    if (!el || el.tagName !== "SELECT") return { ok: false, error: "no <select> " + a.ref + " (call filters first)" };
    const want = String(a.value || "").toLowerCase().trim();
    const opts = [...el.options];
    const opt = opts.find((o) => o.text.trim().toLowerCase() === want) || opts.find((o) => o.text.toLowerCase().includes(want));
    if (!opt) return { ok: false, error: "no option matching " + JSON.stringify(a.value) + "; options: " + opts.slice(0, 15).map((o) => o.text.trim()).join(" | ") };
    el.value = opt.value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return { ok: true, result: "selected " + opt.text.trim() };
  }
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
  const clean = (s) => String(s || "").replace(/\s+/g, " ").trim();
  const SKIP = "script,style,noscript,svg,template,iframe,nav,footer,header,[role=navigation],[role=banner],[role=contentinfo],[aria-hidden=true]";
  const ASIDE = "aside,[role=complementary]"; // kept, as one trailing "(sidebar)" section: facts such as counters often live there
  // Web components (keep in sync with readPage): innerText cannot see inside shadow roots, and custom elements keep data
  // such as a post's score in attributes. textOfNode returns the flat-tree text, including those attributes.
  // Web components keep their data (a score, a count, a timestamp) in attributes that innerText cannot show. Read the
  // data-like ones: skip boilerplate names and values that are long or already part of the element's visible text.
  const NOISE = /telemetry|analytics|tracking|experiment|bundle|event|source|noun|action/i; // names of instrumentation, not data
  const BOILER = /^(class|id|style|slot|role|tabindex|hidden|lang|dir|href|src|srcset|target|rel|part|is|name|type|aria-.*|data-.*|on.*)$/;
  const dataAttrs = (e) => {
    const own = clean(e.textContent || "");
    const out = [];
    for (const a of e.attributes) {
      const v = a.value.trim();
      if (BOILER.test(a.name) || NOISE.test(a.name) || !v || v.length > 80 || own.includes(v) || (!/[0-9 /]/.test(v) && /^[a-z][a-z_-]*$/i.test(v))) continue; // identifiers like "sort_switch" are not data
      out.push(a.name + "=" + v);
      if (out.length >= 6) break;
    }
    return out;
  };
  const isWidget = (e) => e.tagName.includes("-") && (e.shadowRoot || [...e.attributes].some((a) => !BOILER.test(a.name) && /[0-9]/.test(a.value)));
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
        const a = dataAttrs(node);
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
    const out = [], side = [];
    let cur = { level: 0, heading: "(intro)", parts: [] };
    const flush = () => {
      const text = cur.parts.join("\n").replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n").trim();
      if (text || cur.level) out.push({ level: cur.level, heading: cur.heading, text: text.slice(0, 20000) });
    };
    const walk = (el) => {
      for (const ch of el.children) {
        if (ch.matches(SKIP)) continue;
        if (ch.matches(ASIDE)) { const t = textOfNode(ch); if (t && t.trim()) side.push(t.replace(/[ 	]+/g, " ").trim()); continue; }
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
    if (side.length) out.push({ level: 0, heading: "(sidebar)", text: side.join("\n").slice(0, 3000) });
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
