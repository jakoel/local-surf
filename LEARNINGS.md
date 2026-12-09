# Learnings

How we improve the agent, and what each round taught us. Newest lessons at the bottom of each table.

## Benchmark

`node tools/bench.js --runs 3 --label <name>` asks 11 multi-source questions whose answers are checked against ground truth fetched from official APIs (npm, PyPI, GitHub, Hacker News, arXiv). Baseline before the selection check: **28/33 runs (85%)**, all failures real. Compare labels with `--no-verify` to measure the selection check.

## Guide policy (do not overfit)

A guide holds only facts about how a site is built: URL and search patterns, where content lives, inputs a page needs (Booking needs dates for prices), known blocks (a verification wall on a path). It never holds answers, how to interpret a question, step-by-step instructions for a task, or advice about our own tools. Tool behaviour belongs in the tool descriptions and the tools; the model decides what to do. If a fix only works because it is tailored to a benchmark question, it is overfitting: drop it. The same goes for code: no site names, selectors or attribute lists in `src/` (the one deliberate exception is the search-engine results adapter in `page.readPage`). The benchmark has a **dev** set (used while tuning) and a **holdout** set (`--set holdout`, different entities and topics, run rarely and never tuned against) to catch that.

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
| Reddit "top 5 of the week" missed the #1 post (27K) although it was in the notes | The model picks the top items from a long list unreliably (it listed items from the last chunk only); also `open_many` notes were cut to 480 chars mid-item, a closed agent tab broke `navigate`, and "subreddit" did not match the Reddit guide | New `rank` tool sorts the Notes by a number (score, price, rating...) exactly; note budget grows with text and cuts at line boundaries; `navigate` reopens a closed tab; guide matching accepts "subreddit" | tool + code |
| Asking the agent "why did you miss X?" gave an invented explanation | A new chat has no memory of the earlier run (no notes, no log): it guessed from the prompt text | Investigate from the saved log, never from the agent's own account | process |
| `open_many` failed on every page after a refactor, yet the benchmark passed 57/57 | A helper copied into the section reader called a function that only exists in the other page-side function; the agent fell back to `navigate` and read pages by hand (slower, 2-5x the steps). Mock tests never ran that function | The mock test now runs `buildSections` too; the benchmark counts failed tool calls per run, so a pass with failures is visible | code + test |
| Two-page comparison failed 3/3: the agent alternated page A, B, A, B and answered "not shown" | Facts seen in a page view (not read, not noted) were forgotten when it navigated away, so it had to re-read A after B, forever | `glance`: leaving a page that was only looked at saves the start of its text as a note (max 5 pages). `rank` errors now list the numbers the notes do carry | code |
| The agent re-opened the same two GitHub pages again and again (14 steps, wrong answer) | Notes said "star count not shown" (a section lacked it, stored as if the page did), and my glance fix was disabled by notes from the same url that carried no facts | Absent-fact clauses are dropped from notes (lines with no number and almost no words too); glance always runs once per page when leaving it | code |
| The agent could only read pages linearly and could not look anything up | No search over the page; one fact meant reading 6,000-character windows into the prompt | `find` (grep over the whole page, or an opened page, with the section of each hit; hits go to Notes), `outline` (the current page as a tree that becomes an opened page), the visit ledger on `navigate`, and an extractor that omits missing facts instead of writing "not shown" | tools |
| After adding `find`/`outline`, 14 of 57 runs logged a tool error and Reddit slowed from 35 s to 61 s | Models guess page names ("p1") after navigating, so `find`/`read_section` errored; and any tool error switched reasoning on (a 47 s, 2,994-token call for the final answer) | An unknown page name falls back to the page in the tab; `read_section` adopts the tab when nothing is open; errors of lookup tools (a wrong argument) no longer trigger reasoning | tools |
| Reddit questions took 12-13 steps and 46-60k prompt tokens (were 2 steps) after the attribute reader was generalised | Making it read every attribute of a custom element dumped telemetry (`bundlename`, `sort-event`, `telemetry-source`): the page text grew from 26k to 93k characters; and a failed `find` ("points") gave no hint that the page says `score` | Attributes: skip instrumentation names and bare identifier values, keep numbers, dates and text; `find` with no match now lists the words that sit next to numbers on the page | code |
| A "top 3 by points" answer ranked only the first six items of a list (Ask HN: skipped a 586-point post lower on the page) | The model answers from the first screen of a long list and nothing tells it the list continues | Completeness gate: before a ranking task finishes, once per run, say how much of the page was looked at and what to do (finish if the site order is the answer; otherwise read, find or rank over the rest). Holdout checkers for lists now accept both readings of "top" | tool |
| The completeness gate never fired in the first live run (0 of 12) | Its threshold (pages over 4,000 characters) was above the real list pages (3,100-3,700 characters, first screen = 32-38%) | Threshold now: pages over 2,500 characters with under 50% seen. Measure the effect on simple tasks, not only on list pages | tuning |
| Completeness gate ("you have seen only 38% of this page") did not help | It fired in 8 of 12 list runs; on Lobsters the model answered the nudge by sending the same finish again (0/3), and it added a step to simple "most points" tasks (6 s to 10 s). Without it the same set scored 10/12 | OFF by default (`state.gate = true` to try); a stronger form (block finishing until one more read/find/rank) or a stronger model is the next experiment | measured, not kept |
| Selection check (a second model call to re-verify "top N" picks) showed no gain | It fired in 0 of 33 runs (quick answers leave fewer than 4 note lines), and when fed the Hacker News case the same model approved the wrong draft 3 times out of 3 | Left in the code but OFF by default (`verify:true` to try it); a stronger or different verifier model is the thing to try | measured, not kept |
| Filter labels like `Wireless%2520%2526%2520Wired` | Some sites URL-encode facet labels | Decode labels | code |

## Failure taxonomy (382 runs, 1,324 tool calls, round 1 to 8)

`node tools/failures.js` groups every failure in the saved logs; `node tools/failure-trend.js` shows each class per 100 tool calls by benchmark round.

| Class | Share of tool calls | Cause | Fix |
|---|---|---|---|
| Loops: "already read", "SKIPPED already opened" | 20-28% before `find`, 4.5% after | The model cannot find a fact in what it has and asks again | `find` (look up instead of re-reading); messages now name `find` |
| Code bugs (open_many crashed in the page) | 17-22% in one round | A helper used a function that did not exist in that page-side function | Fixed; mock test now runs the function; the benchmark counts tool failures |
| Wrong ids: `p1` for a page never opened, a url, a title, the whole outline line as a section, an element name as a ref | 2-10% | Models pass what they see where an id is wanted | Resolvers accept ids, urls, titles, headings and element names; unknown pages fall back to the page in the tab |
| `rank` by a metric the notes word differently (score vs points, rating vs stars) | 2-4% | Synonyms | `rank` tries words that mean the same, and says which it used |
| Empty pages ("no such section (valid: )") | rare | JavaScript-only or login pages open empty in a background tab | The error now says the page loaded empty and to use `navigate` |
| Guard events (12 steps without a new fact, same action 6 times, step limit) | 1-3 runs per round, 0 in round 8 | The loops above | Kept as safety nets |
| Ollama HTTP 500, unparseable reply | 3 in 382 runs | Server hiccups | Retry once, then answer from notes |

Lesson: most "failures" were not the web breaking; they were the tools being too strict about how they were called. Tolerate what a person would type.

## Open questions

See `todo.md`.
