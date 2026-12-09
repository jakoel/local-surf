# Learnings

How we improve the agent, and what each round taught us. Newest lessons at the bottom of each table.

## Benchmark

`node tools/bench.js --runs 3 --label <name>` asks 11 multi-source questions whose answers are checked against ground truth fetched from official APIs (npm, PyPI, GitHub, Hacker News, arXiv). Baseline before the selection check: **28/33 runs (85%)**, all failures real. Compare labels with `--no-verify` to measure the selection check.

## Guide policy (do not overfit)

A guide holds only facts about how a site is built: URL and search patterns, where content lives, inputs a page needs (Booking needs dates for prices), known blocks (a verification wall on a path). It never holds answers, how to interpret a question, step-by-step instructions for a task, or advice about our own tools. Tool behaviour belongs in the tool descriptions and the tools; the model decides what to do. If a fix only works because it is tailored to a benchmark question, it is overfitting: drop it. The benchmark has a **dev** set (used while tuning) and a **holdout** set (`--set holdout`, different entities and topics, run rarely and never tuned against) to catch that.

## The loop

1. **Audit.** `node tools/audit.js <sites>` runs each site's test task WITH its guide and again WITHOUT (control), saves a log per run and writes `logs/audit/<time>/report.md` with seconds, steps, links, and automatic flags (slow, many steps, reasoning used, "not shown", no links, bot check, stuck, tool failed).
2. **Read.** Read the final report of every flagged run and the log behind it (`model` events show the prompt, the action and the guides that were in it). A passing regex is not proof: read the answer.
3. **Classify.** Is the cause general (fix the code: reader, tools, prompts, guards) or specific to one site (write or fix a guide)?
4. **Fix and re-audit.** Keep a guide only if it is not worse than the control. Delete tips the model already knew.
5. **Write it down here**, then commit.

The agent also learns by itself: after a run that had trouble it saves 0-2 concrete tips for the site (a url part, parameter, offset or selector). Review them with `GET /api/sites` and promote the good ones into `memory/sites.json`.

## What we learned

| Symptom | Root cause | Fix | Kind |
|---|---|---|---|
| Runs of 265 s, one call of 13,500 tokens | Reasoning ran unbounded and was switched on for routine steps | Reason only after a failure or loop, cap tokens, retry without reasoning if empty | code |
| Invented scores on Reddit | Vote counts live in web-component attributes and shadow DOM; `innerText` cannot see them | Read shadow roots and widget attributes; "never guess, say not shown" | code |
| Stack Overflow loop (26 steps) and wrong answer | `/search` shows a human-verification wall to automation | Bot-check detection in the page view; guide says use tag pages | code + guide |
| Amazon returned cables for "usb-c hub" | Guide recommended `s=review-rank`, which floats unrelated items with few ratings | Removed the sort tip | guide |
| Booking: "price not shown", 200 s loop | Prices appear only when dates are set; a date calendar swamped the filter list | Dates in the url (guide); calendars excluded; filter by name | guide + code |
| Product links missing from reports | Answers given straight from the first page view had no notes with urls | Keep links seen on pages; link items by their title start; keep post-time permalinks | code |
| Same action repeated 6-40 times | Model re-read "already read" sections; alternating calls hid the repetition | Actionable message; stuck guard counts repeats in a window | code |
| Guides did not help on 11 of 13 sites | The model already knew the common url patterns | Control run first; write a guide only where the control fails or is slow | process |
| eBay cheapest-first showed keycaps and stands | Sorting by price surfaces accessories | Narrow with the category menu (`select`) first | guide |
| Hacker News "top 3" returned the 3 highest-scoring stories, not the first 3 | My own prompt rule ("compare all items by the metric") overrode the page order where rank and points differ | Rank by a metric only when the task names one; otherwise keep the page order | code (found by the benchmark) |
| GitHub stars "not shown" on some runs | `open_many` sections dropped sidebars, where GitHub keeps the star count | Keep sidebars as a trailing "(sidebar)" section | code (found by the benchmark) |
| GitHub stars missing when a repo page is read with `open_many` | `open_many` reads the main content only; the star count is in the page header | The tool description and the "already opened" hint now say what `open_many` returns and that `navigate` shows the page as it appears; the model chooses | tool description |
| Hacker News "top 3 with points" returned the most-pointed stories about half the time | The question is ambiguous (page order or most points); I had first told the agent how to answer, which is overfitting | The benchmark accepts either reading; the agent is not told how to interpret a question | benchmark |
| Selection check (a second model call to re-verify "top N" picks) showed no gain | It fired in 0 of 33 runs (quick answers leave fewer than 4 note lines), and when fed the Hacker News case the same model approved the wrong draft 3 times out of 3 | Left in the code but OFF by default (`verify:true` to try it); a stronger or different verifier model is the thing to try | measured, not kept |
| Filter labels like `Wireless%2520%2526%2520Wired` | Some sites URL-encode facet labels | Decode labels | code |

## Open questions

See `todo.md`.
