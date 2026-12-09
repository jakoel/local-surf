# Learnings

How we improve the agent, and what each round taught us. Newest lessons at the bottom of each table.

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
| Filter labels like `Wireless%2520%2526%2520Wired` | Some sites URL-encode facet labels | Decode labels | code |

## Open questions

See `todo.md`.
