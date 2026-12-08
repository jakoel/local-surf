# Local Surf

A Firefox sidebar where a **local LLM (via Ollama)** researches the web for you: it searches, opens pages in
background tabs, reads only the sections it needs, keeps notes, and answers with a sourced Markdown report.
Everything runs on your machine.

## Quick start

1. Install [Ollama](https://ollama.com) and pull a chat model (developed with `batiai/gemma4-26b:iq4`).
2. Let the extension talk to Ollama, then restart Ollama:
   ```
   setx OLLAMA_ORIGINS "moz-extension://*"
   ```
3. In Firefox open `about:debugging` -> *This Firefox* -> *Load Temporary Add-on* and pick `manifest.json`.
4. Open the sidebar, choose your model in the dropdown, and ask something.

## Docs

- [ARCHITECTURE.md](ARCHITECTURE.md): file map, how a run works, how to add a tool, logging.

## Dev notes

- No build step: plain ES modules in `src/`.
- `node tools/log-sink.js` streams the agent's structured log to `logs/agent.jsonl` (git-ignored).
- Fonts (Manrope, Space Grotesk) are bundled under the SIL Open Font License.
