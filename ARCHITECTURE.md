# Architecture

Local Surf is a Firefox sidebar extension. You type a research task; a **local Ollama model** drives a background
browser tab (search, open pages, read, take notes) and writes a Markdown report with sources. Nothing leaves your
machine except the web requests the pages themselves make.

There is **no build step**: plain ES modules, loaded by `sidebar.html` via `<script type="module" src="src/ui.js">`.

## File map

```
manifest.json        MV3 manifest: sidebar_action, permissions (tabs, scripting, storage, unlimitedStorage, <all_urls>)
sidebar.html         Markup + all CSS (dark theme tokens at the top). Loads src/ui.js
fonts/               Local copies of Manrope and Space Grotesk (OFL licensed)
tools/bridge.js      Local bridge: log stream to logs/agent.jsonl + HTTP API for remote control (see below)
tools/bench.js       Research benchmark: multi-source questions checked against ground truth from official APIs, several runs each
tools/audit.js       Guide vs control audit with automatic flags
tools/verify-guides.js  Re-tests the built-in guides
tools/mcp.js         MCP server (stdio) wrapping the bridge API, for Claude Code and other MCP clients
src/
  background.js      Toolbar button: toggles the sidebar open/closed (sidebarAction.toggle)
  config.js          Constants (limits, thresholds) and the SYSTEM prompt (the tool descriptions the model sees)
  state.js           `api`, shared mutable `state`, user `cfg`, `baseUrl()`
  bus.js             `ui` bridge: lets agent code show messages without touching the DOM
  logger.js          Event log: memory + storage.local + optional live stream; `logEvent`, `clip`
  sites.js           Per-site memory in storage.local: main-content selector + short tips, injected on matching sites
  memory.js          Shape of one task's memory (`mem`) and the prompt formatting helpers
  markdown.js        Small, escaped Markdown renderer for reports
  page.js            Functions injected INTO web pages (must be self-contained)
  browser.js         Everything that touches tabs: agent tab, navigate, snapshot, parallel page reading
  llm.js             Everything that talks to Ollama: chat, prompt, context accounting, helper calls
  reader.js          Reading tools: open_many and read_section
  verify.js          Selection check: for top-N / best / cheapest tasks, asks once whether the draft lists the right items and rewrites it if not
  tools.js           Tool dispatcher: one small handler per tool, perform(action, mem)
  agent.js           The loop (runAgent): snapshot -> ask -> perform -> log. Start reading here
  cards.js           Tool-call cards in the chat (routine scroll/click actions merge into one card)
  remote.js          Connects out to tools/bridge.js, runs the commands it hands over (task, stop, new chat, settings, ...)
  ui.js              Entry point: DOM, chat, settings, log viewer, events
```

## Dependency direction

Dependencies only point downward; there are no cycles. `state`, `config`, `bus`, `memory`, `markdown` and `page`
import nothing from the project (or only `state`).

```
ui ──▶ agent ──▶ tools ──▶ reader ──▶ llm ──▶ memory
 │       │         │         │        │
 │       │         └─────────┴──▶ browser ──▶ page
 │       └──────────────────────▶ logger ──▶ state, config
 └──▶ cards, markdown, bus (bindUi)
```

`ui.js` is the only module that touches the DOM. The agent reaches the UI exclusively through `bus.js`
(`ui.addMsg`, `ui.step`, `ui.thinking`, `ui.status`, `ui.ctx`).

## How a run works

`ui.js` submit handler -> `agent.runAgent(task)`:

1. **Snapshot** (`browser.snapshot` -> `page.readPage`): URL, title, visible interactive elements tagged
   `data-agent-ref="e1"…`, and ~1200 chars of text. On search-engine pages it instead lists *every* organic result
   (`results: [{n,title,url,snippet}]`).
2. **Decide** (`llm.askModel`): builds one prompt = system prompt + earlier chat turns + a state message
   (task, today's date, notes, page list, recent actions, current page, context %). Asks Ollama for **one JSON
   action**. Reasoning is adaptive (`agent.shouldThink`): off for routine steps (~1 s), on when there are 3+ notes,
   after a failed action, or from step 8.
3. **Act** (`tools.js` (add a handler to `HANDLERS`)): runs the tool, returns `{ok, result|error}`.
4. **Remember**: the result goes into `mem.log`; reading tools also distil facts into `mem.notes`.
5. Repeat until `finish`, Stop, 3 consecutive failures, or `MAX_STEPS`. The last two cases still produce an answer
   from the notes (`llm.finalReport`).

### Tools (what the model can call)

| Tool | Implemented in | Notes |
|---|---|---|
| `navigate {url}` | tools.js -> browser.navigate | Waits for the *new* page to load; http(s) only |
| `open_many {urls}` | reader.openMany | Up to 5 parallel background tabs. Pages <= `SHORT_PAGE` chars return in full, longer ones as a section outline. Already-opened URLs are skipped |
| `read_section {page, sections}` / `{reads:[…]}` | reader.readSection | Max 4 sections per call, `SECTION_CAP` chars each; text comes from memory, no tab needed |
| `read` | tools.read -> page.readPage (window mode) | Returns the next UNREAD part of the page text (position tracked in `mem.readEnd`; the model picks no offsets). Says so when nothing new has loaded; an explicit earlier `offset` re-reads |
| `note {text,url}` | tools.note | Model-written note |
| `find {pattern,page?}` | tools.findTool -> page.readPage (find mode) / stored sections | A grep over the whole page (or an opened page `pN`, or `all`): short snippets with their heading, saved to Notes. Looks things up instead of reading the page into the prompt |
| `outline` | tools.outlineTool -> reader.adoptCurrentPage | The page in the tab as a tree of sections; it becomes `pN`, so `read_section` and `find` work on it without reopening it |
| `rank {by,n,order}` | tools.rankTool | Sorts the Notes by a number the items carry (score, points, price, rating, stars) and returns the top n, deduplicated. Exact work the model does unreliably |
| `filters` `filter {ref,on}` `select {ref,value}` | tools.js -> page.listFilters / page.applyAction | `filters` lists checkboxes, radios, facet links and `<select>`s (also in side panels outside the viewport) as `f1…`; `filter` ticks or unticks one and reports the new state; `select` picks a menu option |
| `click` `type` `press` `scroll` `back` | page.applyAction / browser.goBack | Scroll is human-like (varied distance, eased over ~0.5-1.4 s, inner containers supported); a hidden tab cannot animate, so the *Show the agent tab while it scrolls* setting (`cfg.watch`) brings it to the front |
| `finish {report}` | agent.runAgent | Ends the run |

### Memory and context management

The model has a small context window (`NUM_CTX`), so raw page text is never kept in the prompt:

- **Outline first**: long pages become `s1…sN` section outlines (`page.buildSections` + `browser.finishSections`).
- **Facts, not text**: after each read, a separate no-thinking model call (`llm.rememberFacts`) extracts <= 60 words
  of task-relevant facts into `mem.notes` with the source URL.
- **Pages list**: every prompt lists opened pages and which sections are read (`memory.pageLine`), so the model never
  reopens a page.
- **Only the newest result is shown in full**; older results are cut to 150 chars (`memory.logText`).
- **Calibrated meter**: `state.charsPerToken` is re-learned from Ollama's real `prompt_eval_count` after each call.
- **Compact page block**: the snapshot is rendered by `memory.pageBlock` as plain lines (`e5 link "Home" /home`), about half the tokens of JSON.
- **`read` is distilled too**: its text is shown once, then facts go to `mem.notes` (feeds scroll away). Click results say whether the page changed.
- **Loop guard**: the same action with the same outcome 3 times in the last 8 steps appends a warning to the result and switches reasoning on (`agent.shouldThink`).
- **Compaction**: at >= 65 % the action log is replaced by a model-written summary (`llm.compact`).

### Site memory (`sites.js`)

Per registrable domain (`amazon.com`, `bbc.co.uk`) the agent keeps a small profile in `storage.local`:
- `main`: the CSS selector where the page's main content lives. Found by code (`page.readPage` reports `mainSel`), reused
  as a hint on the next visit; the model never writes it.
- `notes`: up to 6 short tips. Written by the model with `site_note`, or by `llm.reflectOnSite`, a no-thinking call after a
  successful run (>= 3 steps, site visited >= 2 snapshots) asking for 0-2 reusable tips.
- While the agent is on a known site, `llm.buildMessages` adds one `Site guide for <domain> ...` line. Profiles unused for
  60 days are dropped. ⚙ shows the count and a *Forget all* button.

### State

- `state` (state.js): `stop`, `history`, `agentTabId`, `runId`, `ctxPct`, `charsPerToken`.
- `cfg` (state.js): `base`, `model`, `reason`, `sinkOn`, `sinkUrl`. Mirrored from the settings panel by `ui.syncCfg()`
  and persisted in `storage.local`.
- `mem` (memory.js): per task, discarded when the task ends. Only the final report (clipped) is kept in `state.history`.

## Logging

Every step emits structured events through `logger.logEvent`: `run_start`, `model` (timing, tokens, reasoning text,
raw output, prompt), `tool_call`, `tool_result`, `extract`, `compact`, `parse_error`, `finish`, `stopped`, `aborted`,
`step_limit`, `error`.

- Open the **☰ log** in the sidebar to read them live, copy them, or save a `.jsonl`.
- Events persist in `storage.local` (last `MAX_LOG`).
- Optional live file: run `node tools/bridge.js`, then tick *Stream log to a local file* in ⚙. Events are appended to
  `logs/agent.jsonl` (git-ignored). The sink listens on 127.0.0.1 only and accepts only `moz-extension://` origins.

## Remote control

The browser cannot host a server, so the extension connects OUT: `remote.js` long-polls `GET /ext/poll` on
`tools/bridge.js` (carrying a state snapshot), receives `{id,type,payload}`, runs the handler registered in `ui.js`
(`setupRemote`), and posts the outcome to `/ext/report`. Clients call `/api/*` on the bridge (Bearer token); the bridge
queues a command and waits for the report. Commands: `task`, `stop`, `new_chat`, `clear_logs`, `get/put_settings`,
`get_models`, `get_sites`, `clear_sites`. The agent still runs in the sidebar page, so the sidebar must be open.
Log events stream to the bridge (`POST /log`), which keeps a ring buffer for `/api/log` and appends `logs/agent.jsonl`;
a `logs_cleared` event makes it archive the file. Security: loopback only, Host check, token, no web-page origins,
off by default. `tools/mcp.js` maps the same API to MCP tools.

## Extending

**Add a tool**
1. Describe it (one line, exact JSON) in `SYSTEM` in `config.js`.
2. Implement it as a handler in `tools.js` (add it to `HANDLERS`), or a function in `reader.js` / `browser.js`.
3. If it runs inside the page, add a self-contained function to `page.js` and call it with `inTab(fn, args)`.
4. Add its card wording in `describe()` and an icon in `ICONS` in `cards.js` (optional).

**Tune behaviour**: all thresholds are in `config.js`; reasoning policy is `agent.shouldThink`.

**Web components:** `page.readPage` looks inside open shadow roots (text, links, clickable elements) and, on pages that use custom
elements, also reads attributes such as `score`, `comment-count`, `post-title` (Reddit's `shreddit-post`) into the text, because
`innerText` cannot see either. `applyAction` finds refs inside shadow roots too. `buildSections` (the `open_many` section reader) does the same for leaf blocks; keep the two copies of the helper in sync.

**Page-side code rule**: functions in `page.js` are serialized with `executeScript({func})`. They cannot use imports
or outer variables, and must return JSON-serializable data.

## Requirements and gotchas

- Firefox 115+ (Manifest V3 with `sidebar_action`). Load via `about:debugging` -> This Firefox -> Load Temporary Add-on.
- Ollama must accept extension requests: set `OLLAMA_ORIGINS=moz-extension://*` and restart Ollama (otherwise HTTP 403).
- A model that supports the `think` option (e.g. Gemma 4) makes adaptive reasoning meaningful; others ignore it.
- Reloading a temporary add-on can give it a new internal storage folder, which resets saved settings and logs.
