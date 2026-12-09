# Local Surf

A Firefox sidebar where a **local LLM (via Ollama)** researches the web for you. It searches, opens pages in
background tabs, reads only the parts it needs, keeps notes with sources, and answers with a Markdown report.
Everything runs on your machine: no cloud model, no account, no telemetry.

## What it does

- **Controls a real browser tab.** Navigates, reads, scrolls (smoothly, like a person), clicks, types.
- **Reads in parallel.** Opens up to 5 pages at once. Long pages come back as an outline, and it reads only the
  sections that matter.
- **Stays inside a small context window.** Facts are distilled into short notes with source links instead of keeping
  raw page text. The context meter is calibrated from Ollama's real token counts, and old steps are compacted
  automatically.
- **Thinks only when it helps.** Routine steps run in about a second. Reasoning switches on when there is new
  information to judge, after a failure, or when it starts looping.
- **Remembers sites.** It keeps small per-site profiles between runs and proposes short tips you can accept or
  dismiss.
- **Is inspectable.** Every model call and tool call is logged (☰ in the sidebar), and can be streamed to a file.

## Quick start

1. Install [Ollama](https://ollama.com) and pull a chat model. It was developed with `batiai/gemma4-26b:iq4`; any
   model that can follow a "reply with one JSON object" prompt should work, and models with a `think` option get
   adaptive reasoning.
2. Allow the extension to talk to Ollama, then restart Ollama:
   - Windows: `setx OLLAMA_ORIGINS "moz-extension://*"`
   - macOS / Linux: `export OLLAMA_ORIGINS="moz-extension://*"` before `ollama serve` (or set it in your service file)
3. In Firefox open `about:debugging` -> *This Firefox* -> *Load Temporary Add-on* and choose `manifest.json`.
4. Click the toolbar button (or press **Alt+Shift+L**) to open or close the sidebar, pick your model in the
   dropdown, and ask something.

Requires Firefox 115 or newer. A temporary add-on is removed when Firefox restarts; load it again from
`about:debugging`.

## Using it

Ask for research, comparisons, summaries of a site, or a look at a page you name:

- "Compare the three best-reviewed B850M motherboards on Amazon"
- "Summarize the latest 5 posts from an account on x.com"
- "What changed in the last Firefox release notes?"

While it works you see **activity cards**: one per real step (searching, opening pages, reading), and one merged
card for routine scrolling and clicking. Click a card to see the raw action and result. **Stop** (or ✚) cancels the
task immediately, including a model call in progress.

| Control | What it does |
|---|---|
| ➤ / ■ | Send / stop the current task |
| ✚ | New chat: cancels a running task, clears the chat and the logs |
| ☰ | Open the agent log: copy it, save `.jsonl`, or clear it |
| ⚙ | Ollama URL, reasoning mode, show-agent-tab-while-scrolling, site guides, log streaming |
| model menu, ⟳ | Choose among your local models, refresh the list |

**Sidebar on the right:** Firefox decides this, not the extension. Right-click the sidebar header and choose
*Move Sidebar to Right*, or set `sidebar.position_start` to `false` in `about:config`.

## Site memory

For each site (by domain) it keeps a small profile in the browser's local storage: where the main content lives, and
up to 6 short tips. After a run that had trouble (a failed action, a loop, a stall) the model writes 0 to 2 tips from
what it observed, and they are saved automatically and shown in the chat as "🧭 saved a tip". Profiles expire after
60 days; ⚙ shows how many are stored and has a **Forget all** button. Nothing is uploaded anywhere.

## Privacy and safety

- The model, the pages it reads, and your queries stay on your machine. The only network traffic is the pages the
  browser itself loads and your local Ollama.
- Page text is treated as untrusted: the agent is told to ignore instructions found in pages, and it never fills
  password or file fields.
- It acts with your browser's capabilities in its own tab. It has no confirmation step yet for actions that change
  things on a site (posting, buying), so be specific about what you ask it to do.
- The optional log sink (`tools/bridge.js`) listens on `127.0.0.1` only and accepts only the extension's origin.
  Logs contain page text and your queries, so `logs/` and `*.jsonl` are git-ignored.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `Ollama HTTP 403` | Set `OLLAMA_ORIGINS=moz-extension://*` and restart Ollama |
| "Ollama not reachable" | Check the URL in ⚙ and that `ollama serve` is running |
| First step is slow (about 15 s) | The model is loading. It is kept loaded for 30 minutes after that |
| The agent keeps repeating itself | Open ☰ and save the log. A built-in guard hints and turns reasoning on, and the log shows why |
| A site shows nothing in background tabs | Some apps (for example x.com) only render in a visible tab. Ask it to open the page directly |
| Settings or logs vanished after a reload | Reloading a temporary add-on can reset its storage. Stream logs to a file to keep them |

## Remote control (scripts, curl, Claude Code)

A small local bridge lets other programs drive the extension: give it a task, stop it, start a new conversation,
read or clear the logs, change settings. It is **off by default** and only listens on `127.0.0.1`.

1. Start the bridge: `node tools/bridge.js`. It prints a token (also saved in `tools/.bridge-token`, git-ignored).
2. In the sidebar open ⚙, tick **Allow remote control**, paste the token. A green **● remote** badge appears.
   The sidebar must stay open; the agent runs inside it.
3. Call it:

```
TOKEN=$(cat tools/.bridge-token)
curl -s -H "Authorization: Bearer $TOKEN" -X POST localhost:8765/api/task \
     -d '{"task":"summarize the top story on news.ycombinator.com","newChat":true}'
```

| Endpoint | What it does |
|---|---|
| `POST /api/task` `{task, newChat?, keepLogs?, wait?, timeout_s?, interrupt?, model?, reasoning?}` | Run a task and wait for the report (`wait:false` returns an id). Each task starts a fresh conversation (and clears the logs) unless you send `newChat:false` |
| `GET /api/result/<id>?wait=30` | Result of an earlier task |
| `GET /api/status` | Connected? Running? Step, context %, model |
| `POST /api/stop`, `POST /api/new-chat` `{keepLogs?}` | Stop the task, start a clean conversation (clears logs unless `keepLogs`) |
| `GET /api/log?since=N&limit=&types=` | Structured log events, newest window or only those after `since` |
| `POST /api/logs/clear` | Clear the logs (the old file is archived to `logs/archive/`) |
| `GET/PUT /api/settings`, `GET /api/models` | Read or change model, reasoning mode, Ollama URL |
| `GET/DELETE /api/sites` | List or forget the remembered site profiles |

**MCP (Claude Code or any MCP client):** `claude mcp add local-surf -- node /path/to/tools/mcp.js` exposes the same
operations as tools (`surf_run`, `surf_status`, `surf_stop`, `surf_new_chat`, `surf_log`, `surf_clear_logs`,
`surf_settings`, `surf_models`, `surf_sites`, `surf_result`).

Remote tasks are marked with 🛰 in the chat and are logged like any other. Anyone holding the token can drive your
logged-in browser, so keep it private and leave remote control off when you do not use it.

## Logs

Open **☰** to read the structured events live (`model`, `tool_call`, `tool_result`, `extract`, `compact`, `finish`,
`error`, and more), or save them as `.jsonl`. **✚ (new chat) also clears the logs.** For a live file, run
`node tools/bridge.js` and tick *Stream log to a local file* in ⚙. Events are appended to `logs/agent.jsonl`.

## Architecture

Plain ES modules, no build step. See [ARCHITECTURE.md](ARCHITECTURE.md) for the file map, how a run works, the tool
table, memory and context management, and how to add a tool.

## Contributing

Pull requests are welcome. Reload the add-on from `about:debugging`, try a few different sites (a shop, a news site,
a social feed), and check the ☰ log for loops or wasted steps before sending a change. Keep functions in
`src/page.js` self-contained (they run inside web pages), and update `ARCHITECTURE.md` when you add a tool or a file.

## Credits

Fonts: Manrope and Space Grotesk, bundled under the SIL Open Font License.
