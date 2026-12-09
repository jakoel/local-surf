# TODO

State at commit `09116c9` (2026-12-09). History and the reasoning behind each past change live in `LEARNINGS.md`; this file is only what is still to do, most important first.

**How to measure any change** (the loop in `LEARNINGS.md`):
`node tools/bench.js --runs 3 --label <name>` (dev set) and `--set holdout` (never tune against it), then `node tools/failure-trend.js` and `node tools/failures.js`. Compare pass rate, mean steps, mean prompt tokens and tool failures with the previous label. Keep a change only if it helps; write what you learned in `LEARNINGS.md`.

**Last known numbers:** dev 33/33 and holdout 24/24 (round 5, before `find`); with `find`/`outline` 53/57; list pages (holdout) 10/12 best, 8/12 with the completeness gate on. Comparison questions about 12 s and 4 steps.

---

## 1. Ranking from lists the agent has only partly seen (biggest open problem)

Symptom: "top 3 posts with their points/scores" on Lobsters fails 0/3, Ask HN 2-3/3, Reddit feeds vary (the same pcmasterrace task took 13 steps once and 19 steps, partial, another time). The model notes 3 first-screen items by hand, or ranks only the first six items, or opens the wrong page.

- [ ] A soft nudge ("you have seen 38% of this page") was ignored (gate in `src/verify.js`, OFF by default). Try a stronger form: block `finish` until one more `read`, `find` or `rank` has run. Measure the extra step on simple tasks.
- [ ] Try `reasoning: always` for ranking tasks only (cost: 10-40 s per reasoning call) and compare accuracy.
- [ ] Try a different or stronger model for these tasks (the machine has `batiai/qwen3.8-27b:iq4`); also as the verifier for `src/verify.js`.
- [ ] Ambiguity ("top" = page order or most points): do not teach the agent one reading. Instead have the report state in one line which reading it used, so the user can correct it. Benchmark checkers already accept both.
- [ ] Reddit variance: run the pcmasterrace task 5+ times to see the real spread; check that the "no new matches" message from `find` stops the repeated-find loop.
- [ ] Structured notes (title, value, url) so more of a ranked report can be built by code from sorted data, not retyped by the model.
- [ ] Consider auto-running a cheap `find` for the task's keywords on arrival at a page.

## 2. Page understanding

- [ ] **Attribute noise filter:** replace the name list (`telemetry|bundle|event|source|...`) and the identifier rule with a variance rule: keep a custom-element attribute only if its value differs across sibling elements of the same tag (a score varies, a telemetry id does not). The current constants were tuned on one site.
- [ ] **Visual salience.** The agent reads document order; people read what is big, bold and central.
  - Score elements by area, distance from the viewport centre, font size relative to the page median, weight.
  - Use it to rank the 30 elements in the page view, to find the main content as the largest central block, and to rank filters.
  - Mark large or bold blocks in the page text (`## Top story ...`).
  - Cap the work to a few hundred nodes; measure with and without it on news and shop sites.
- [ ] **Required inputs:** Booking shows no prices without dates. Teach the agent to notice a missing required input (dates, location) instead of reporting "price not shown".
- [ ] **Filters:** `filters` / `filter` verified on Amazon and Booking, `select` on an eBay category menu. Still to check: price sliders, "show more" lists, dropdown facets, date pickers.
- [ ] The search-results adapter in `page.readPage` (Google/DuckDuckGo result unwrapping and card selectors) is the one deliberate site-specific part of `src/`; replace it with a general result detector if it breaks.

## 3. Acting on pages

- [ ] A confirmation step before actions that change something on a site (post, comment, upvote, buy). Required before writing any "acting" guide or the Reddit comment/upvote use case.
- [ ] Remote tasks: keep them read-only unless explicitly allowed.

## 4. Site guides (`memory/sites.json`)

Policy: facts about how a site is built only (URL patterns, where things are, required inputs, known blocks). No answers, interpretations, task steps or tool advice.

- [ ] Re-run the audit (`node tools/audit.js aliexpress.com,x.com`) on the audit list and on eBay; AliExpress and X were fine, eBay still returns accessories when sorted cheapest first.
- [ ] Trim guides to the tips that changed an outcome (control run: most only repeated what the model knows).
- [ ] Add a guide only where the control run (`SURF_NO_GUIDES=1 node tools/verify-guides.js`) fails or is slow.
- [ ] Re-verify guides periodically (`node tools/verify-guides.js`); sites change.
- [ ] The agent's own saved tips: review `GET /api/sites` now and then; promote good ones into `memory/sites.json`.

## 5. Benchmark

- [ ] Grow it: more list/ranking questions on non-Reddit sites, harder multi-source research, exact-value checks for more sites.
- [ ] Run each question 5+ times: results vary a lot between close runs.
- [ ] Keep the dev/holdout split honest: a failure fixed only by something site-specific is overfitting.
- [ ] Re-measure after any prompt or tool change: tool failures per run should stay near zero (the benchmark prints them).

## 6. Reports and links

- [ ] CNN: items 2 and 3 have no links. YouTube links keep tracking parameters. The Guardian: a link wraps only part of a title.
- [ ] Prices come in the visitor's currency (ILS); say so in the report when a currency is not USD.

## 7. Architecture and project

- [ ] Move the agent loop to the background script so remote control works with the sidebar closed.
- [ ] Telegram bot on top of the bridge (user-id allowlist).
- [ ] Optional: one guide file per site under `memory/` if the single JSON gets unwieldy.
- [ ] Add a `LICENSE` (needed before outside contributions) and a screenshot to the README.
- [ ] The add-on id is still `page-agent@localhost`; renaming it resets saved settings, so do it deliberately.
- [ ] After the next reload run one sanity pass (a few simple tasks plus the list questions): the committed state has the completeness gate and the selection check OFF, and that exact state has not been run live yet.
