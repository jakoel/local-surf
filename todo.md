# TODO

Ideas and follow-ups, roughly in priority order. Add a line when something comes up; remove it when it ships.

## Benchmark

- [x] Selection check compared: baseline 28/33, new code 29/33 (check off), 27/33 (check on, never fired). Off by default. Try a different verifier model (the machine has qwen3.8-27b) before dropping it.
- [ ] q3-compare (two GitHub repos): loops 30 steps when a page outline hides the fact. Added task-word stars on outlines and a 12-step no-progress stop: re-measure.
- [x] q4-hn-top3 is ambiguous ("top" = page order or most points): benchmark accepts both. Do not teach the agent a reading.
- [ ] Run the holdout set (`node tools/bench.js --set holdout`) once the tool-level changes settle, to measure generalisation; never tune against it.
- [ ] Grow the benchmark: more questions, harder multi-source research, exact-value checks for more sites.

## Selection and lookup

- [ ] Lobsters top 3 with scores fails 0/3 and Ask HN is 2/3-3/3: the model notes 3 first-screen items by hand and ranks only those, or opens the wrong page. A soft nudge was ignored. Options: block finishing until one more read/find/rank, `reasoning: always` for ranking tasks, a stronger model. Measure on the holdout list set.

- [ ] Holdout lists (lobste.rs, Stack Overflow by votes, Ask HN, HN most points): round 9 gave 6/12 with strict checkers; re-run with the fixed checkers and the coverage gate. If it passes there as well as on Reddit, the generic parts hold.
- [ ] Replace the attribute noise name list with a variance rule: keep an attribute only if its value differs across sibling elements of the same tag (score varies, telemetry does not).

- [x] Round 8 (find/outline): comparison questions 3/3 in 12 s and 4 steps (were 0/3 at 82 s, 14 steps). Overall 53/57. Open: q4 hacker-news top 3 (model answers from the first screen, 0/3), h2 run 2 release tag mismatch (a tag published during the run?).

- [ ] Measure `find` / `outline`: do steps and prompt tokens per question drop against round 6 (54/57)? Does the agent use `find` for single facts? Check `bench.js` mean prompt tokens.
- [ ] If `find` works, consider auto-running a cheap find for task keywords on arrival at a page.

- [ ] Re-measure q3-compare / h3-compare after `glance` (round 6: q3 0/3 with 14 steps, h3 3/3 with 13 steps); the aim is fewer steps, not only passes.

- [ ] Measure the `rank` tool on the benchmark (dev) and the holdout set: does the model call it for best / cheapest / most tasks, and does it help?
- [ ] Structured notes (title, value, url) so more of the report can be built by code from sorted data.

## Page understanding

- [ ] **Visual salience.** The agent reads document order only; people read what is big, bold and central.
  - Score each element by area, distance from the viewport centre, font size relative to the page median, and weight.
  - Use it to (1) rank the 30 elements in the page view, (2) find the main content as the largest central block when there is no `<main>` (Amazon, ynet), (3) rank filters by prominence.
  - Mark large or bold text blocks in the page text (for example `## Top story ...`) so "top headlines" or "the price" is easier to find.
  - Cap the work to a few hundred nodes (headings, links, large text blocks) to stay in tens of milliseconds.
  - Measure with and without it on news and shop sites (like the guides control run) and keep it only where it helps.
  - Build it after the filter tools are verified, so the two changes can be measured separately.

## Filters and acting on pages

- [x] Verified `filters` / `filter` on Amazon ("Free Shipping") and Booking ("Very good: 8+"). Still to check: `select` (sort menus) and other filter styles (price sliders, dropdown facets, "show more" lists).
- [ ] Required inputs: Booking shows no prices without dates. Teach the agent to notice a missing required input (dates, location) instead of reporting "price not shown".
- [ ] Confirmation step before actions that change things on a site (post, comment, upvote, buy). Needed before shipping "acting" guides.

## Site guides (`memory/sites.json`)

- [ ] Run the audit loop (`node tools/audit.js`) on the audit list (aliexpress.com, x.com) and on eBay after the new category tip; record lessons in `LEARNINGS.md`.

- [x] Guides written for Booking (dates in the url + filter by name), Yelp (search url + sortby) and Tripadvisor (not /Search; city list pages). Run `node tools/verify-guides.js booking.com,yelp.com,tripadvisor.com` after a reload to confirm.
- [ ] Only add a guide where the control run (`SURF_NO_GUIDES=1 node tools/verify-guides.js`) fails or is slow; compare with the control before keeping it.
- [ ] Trim the 13 existing guides to the tips that changed an outcome (most only repeated what the model already knew).
- [ ] Re-verify guides periodically (`node tools/verify-guides.js`); sites change.

## Reports and links

- [ ] CNN: items 2 and 3 have no links. YouTube links keep tracking parameters. Guardian: a link wraps only part of a title.
- [ ] eBay "cheapest first" returns accessories (stands, keycaps) for "keyboard": add a category hint or filter.

## Architecture

- [ ] Move the agent loop to the background script so remote control works with the sidebar closed.
- [ ] Optional: seed guides loaded from a `memory/` folder per site (one file per domain) if the single JSON gets unwieldy.
- [ ] Telegram bot on top of the bridge (user-ID allowlist).
