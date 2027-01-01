---
status: accepted
date: 2026-03-27
decision-makers: [Anglesite maintainers]
---

# Use build-time variants with edge assignment for A/B testing

## Context and Problem Statement

Small business owners need to test what works on their website (headlines, CTAs, page structure) but traditional A/B testing tools are inaccessible: they require JavaScript snippets, introduce layout flicker that hurts Core Web Vitals, and produce dashboards that require statistical literacy to interpret.

Anglesite needs a testing approach that: works with static sites, produces zero layout flicker, requires no statistical knowledge from the owner, and keeps all data on the owner's infrastructure.

## Decision Drivers

* Zero layout flicker — variant must be resolved before HTML reaches the browser
* Static site compatibility — Astro generates static HTML, no server-side rendering in production
* Privacy by default — no third-party cookies or external analytics services
* Owner comprehension — results must be interpretable without statistical training
* Cloudflare-native — leverage existing infrastructure (Workers, KV, Analytics Engine, D1)

## Considered Options

* Build-time variants with edge assignment (Worker-entry middleware)
* Client-side JavaScript variant swap
* Server-side rendering with variant selection
* Third-party A/B testing service (Optimizely, Google Optimize, VWO)

## Decision Outcome

Chosen option: "Build-time variants with edge assignment", because it eliminates layout flicker entirely (the correct variant HTML is served from the edge before any bytes reach the browser), works with Astro's static output, keeps all data on Cloudflare, and requires no client-side JavaScript.

### Architecture

1. **Build time:** Astro generates all variant HTML files as separate static pages (e.g., `index.html` and `index.variant-a.html`)
2. **Edge:** A Worker-entry middleware intercepts requests, checks for an existing assignment cookie, assigns new visitors via weighted random selection, and serves the correct variant file
3. **Tracking:** Impressions are logged to Analytics Engine (non-blocking); conversions are logged from client-side beacon
4. **Analysis:** Bayesian A/B test (Beta-Binomial model with Monte Carlo simulation) runs on a schedule, producing plain-language summaries
5. **Storage:** Active config in KV (mutable without rebuild), outcomes in D1 (long-term learning)

### Consequences

* Good, because zero layout flicker — variant is selected at the CDN edge before HTML is served
* Good, because variant pages are fully static and independently cacheable (during non-experiment periods)
* Good, because Bayesian analysis is interpretable at any sample size — no fixed-duration requirement
* Good, because all data stays on the owner's Cloudflare account (Analytics Engine, KV, D1)
* Good, because the AI handles the full lifecycle — the owner just says what to test
* Bad, because pages under active experiment must set `Cache-Control: no-store` to prevent cross-variant cache contamination
* Bad, because each variant doubles the number of HTML files for that page during the test
* Bad, because Analytics Engine applies adaptive sampling at very high traffic — queries must account for `_sample_interval` (defensive, unlikely to affect small business traffic)

## Amendment (2026-11-30): what shipped

The decision stands. Making the feature work end to end fixed these details:

* **Variant pages** are `src/pages/ab/<experiment-id>/<variant>.astro`, built to `/ab/<experiment-id>/<variant>/` — not `index.variant-a.html` beside the control. Astro's directory output never produced that file name, and a fixed prefix lets the Worker locate a variant without knowing how the page under test is laid out on disk. The Worker answers 404 for direct `/ab/` visits and the sitemap skips them; variants pass `canonicalPath` to the layout to keep the control's canonical URL.
* **The Worker must run first.** `worker/site/cloudflare.config.ts` sets `assets.runWorkerFirst` to `"/*"` minus exclusions for build output, images, fonts, and static file types; without it Workers Static Assets serves matching files directly and no edge assignment happens. The exclusions keep a page view at one Worker invocation — on the free plan, requests past the daily limit on Worker-first routes get a 429 rather than the file.
* **Tracking:** one impression per *assignment* (not per page view). Conversions come from a first-party beacon (`src/scripts/experiment-goal.ts` → `POST /ab/event`); the Worker attributes them from the visitor's own assignment cookie. The assignment cookie lasts 30 days. Conversions are counted as distinct sessions (connection + day), not events, and the beacon is accepted only from same-origin pages. Client-reported conversions can still be forged by someone who scripts both the page view and the beacon — acceptable for a small-business test, not for anything adversarial.
* **Analysis** runs on demand (`npm run ai-experiment -- results`), not on a schedule.
* **Storage:** the active config is `experiments.json` in the project, published to KV. Outcomes go to `experiments-history.json` in the project instead of D1 — nothing at the edge reads them, so a database (and its provisioning, binding, and token scope) bought nothing over a committed file the AI can read directly.
