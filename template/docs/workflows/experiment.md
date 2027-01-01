# A/B testing and funnel optimization

Test different versions of your pages to find what converts best. The AI proposes experiments, creates variants, manages the test, and tells you the results in plain language.

## How it works

1. **You describe what to test** — "Test two versions of my homepage headline"
2. **AI generates variants** — you review and approve the copy
3. **Test runs at the edge** — visitors are randomly assigned to a version with zero flicker
4. **You ask how it's going** — the AI reads the numbers and reports in plain English
5. **Winner is promoted** — the best version becomes the default automatically

## What gets tested

In order of typical impact:

1. Hero headline
2. Call-to-action copy ("Get a Quote" vs "Book a Free Call")
3. Social proof placement (above vs below the fold)
4. Contact form length
5. Pricing framing
6. Page narrative structure

One test at a time. The AI manages the queue.

## Prerequisites

- Site deployed to Cloudflare Workers
- At least some traffic (experiments need visitors to produce results)
- To read results: a Cloudflare API token in `.env` with **Account → Analytics Engine → Read** (the same token `/anglesite:stats` uses)

The first time you run a test, the AI switches on two free Cloudflare resources and connects them in `worker/site/cloudflare.config.ts`: a KV namespace (`EXPERIMENTS`) and the Analytics Engine event log (`ANALYTICS`).

## Where things live

| What | Where | Why |
|---|---|---|
| Test definitions | `experiments.json` (published to the `EXPERIMENTS` KV namespace) | Version-controlled source of truth; KV is the copy read at the edge |
| Variant pages | `src/pages/ab/<test-id>/<variant>.astro` | Built as normal pages, served under the original page's address |
| Live impressions and conversions | Analytics Engine (`anglesite_events`) | Fast, non-blocking, SQL-queryable |
| Outcomes and learnings | `experiments-history.json` | Long-term history, committed with your site |

A conversion is counted when a visitor uses the element marked `data-experiment-goal` — submitting a form or clicking a link or button. `src/scripts/experiment-goal.ts` reports it to your own site at `/ab/event`.

## Commands

| Command | What it does |
|---|---|
| `npm run ai-experiment -- check` | Confirms the site is set up for testing and `experiments.json` is valid |
| `npm run ai-experiment -- verify` | Confirms the live site is really showing each version |
| `npm run ai-experiment -- results <test-id>` | Prints the current numbers in plain language |
| `npm run ai-experiment -- conclude <test-id> --winner <version>` | Records the outcome and ends the test |
| `npm run ai-experiment -- cleanup <test-id>` | Deletes a finished test's variant pages |

## Privacy

- First-party cookie only (no third-party tracking); it lasts 30 days and holds only the version name
- Variant pages can't be opened directly and are left out of the sitemap
- No PII collected or stored
- All data stays in your Cloudflare account
- No consent banner required (functional cookie)

## Checking results

Ask "How is the test going?" at any time. The AI will query the latest data and explain the results:

> **Homepage Hero Test**
> Version B is outperforming the original by about 18%.
> We're 87% confident — a bit more data will confirm it.

## Acting on results

- **"Go with Version B"** — promotes the winner, cleans up test files
- **"Stop the test"** — ends the experiment, keeps the original
- **"What have we learned?"** — shows experiment history and patterns
