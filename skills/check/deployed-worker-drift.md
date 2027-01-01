# Deployed worker drift

This section verifies each Cloudflare Worker the site uses against its deployed
counterpart. It assumes the caller already confirmed `CLOUDFLARE_ACCOUNT_ID` is
set and the active Cloudflare account matches it (the "Cloudflare account
alignment" check in the main check skill) — only proceed past that gate.

## Step 1 — Build the expected-worker list

Each folder in `worker/` with a `cloudflare.config.ts` is a Worker. `site` is the website itself. The others map to a deployed Worker name:

| Local config | Deployed Worker name | Skill |
|---|---|---|
| `worker/contact/cloudflare.config.ts` | `contact-form` | contact |
| `worker/forms/cloudflare.config.ts` | `forms-handler` | forms |
| `worker/subscribe/cloudflare.config.ts` | `newsletter-subscribe` | newsletter |
| `worker/membership/cloudflare.config.ts` | `anglesite-membership` | membership |
| `worker/ecommerce/cloudflare.config.ts` | `ecommerce-webhooks` | add-store |
| `worker/review/cloudflare.config.ts` | `review-form` | testimonials |

Read `worker.name` from each config rather than hard-coding — owners may have renamed a Worker. Every site has all six folders, so expect only the Workers of features that the owner uses: `.site-config` has the matching `CONTACT_WORKER_URL`, `FORMS_WORKER_URL`, `SUBSCRIBE_WORKER_URL`, `MEMBERSHIP_WORKER_URL`, `ECOMMERCE_WEBHOOK_URL`, or `REVIEW_WORKER_URL`.

For each expected Worker, also note the matching local source file (e.g. `worker/contact-worker.js`, `worker/forms-worker.js`). Step 3 uses its date.

## Step 2 — Verify deployment

This section needs the Cloudflare tools `workers_list`, `workers_get_worker`, and `workers_get_worker_code`, found by suffix as described in `${CLAUDE_PLUGIN_ROOT}/docs/cloudflare-mcp.md`. If they are not available in this session, skip Steps 2 and 3 and report once: "I couldn't compare your published Workers with the project — the Cloudflare connector isn't available here." Do not mark the category **All good** in that case.

Call `workers_list` once. For each expected Worker, check whether its name is in the returned list:

- **Missing entirely** — flag as "Worth fixing soon": "Your contact form code exists in the project, but it hasn't been published to Cloudflare yet. Run `/anglesite:deploy` to publish it."
- **Present** — continue to Step 3.

## Step 3 — Check freshness and drift

For each Worker that is present, call `workers_get_worker` to read deployment metadata (last-modified timestamp, route bindings). Compare:

1. **Local source mtime vs. deployed `modified_on`** — if the local `.js` file was edited *after* the last deploy, the deployed version is stale. Use `stat` to get the local mtime.
2. **Deployed code vs. local code** — the build changes the code, so the two are never identical. Build the local Worker with `npm run ai-worker -- deploy <folder> --dry-run` (it publishes nothing), then compare what `workers_get_worker_code` returns with `worker/<folder>/.cloudflare/output/v1/workers/default/bundle/index.js`. Ignore the source map comment and white space at the end. A newer `cf` can also change the output, so report drift only when a line of the Worker's own code is different.

## Step 4 — Verify Workers Logs (observability)

In the config of every expected Worker, look for `observability` with `enabled: true`. Workers Logs is what lets the owner diagnose a failed contact form / subscribe / webhook *after the fact* — without it, errors only show while somebody watches the live log, and then disappear.

| State | Severity | Plain-language framing |
|---|---|---|
| `observability` missing or `enabled: false` | Worth fixing soon | "Your [feature] worker isn't keeping logs, so if a submission fails we can't see why. Add `observability: { enabled: true, headSamplingRate: 1 }` to `worker/[name]/cloudflare.config.ts` and redeploy." |
| `observability` enabled locally but deployed Worker predates it | Worth fixing soon | "Logs are enabled in your project, but the live worker was deployed before that change. Re-run `/anglesite:deploy` to apply." |
| Enabled and deployed | All good | (include in scorecard, no separate bullet) |

Workers Logs is free on the Workers free plan; there's no reason to leave it off.

## Step 5 — Present findings

Report one bullet per expected Worker, using the existing severity vocabulary. Keep it boolean — owners don't need a diff:

| State | Severity | Plain-language framing |
|---|---|---|
| Worker missing on account | Worth fixing soon | "Your [feature] hasn't been published to Cloudflare yet. Run `/anglesite:deploy` to publish it." |
| Local newer than deployed | Worth fixing soon | "You changed your [feature] code on [date], but the live version is still from [earlier date]. Re-run `/anglesite:deploy` to publish your changes." |
| Code differs, mtimes match | Worth fixing soon | "The live version of your [feature] doesn't match what's in your project. Re-run `/anglesite:deploy` to bring them back in sync." |
| Up to date | All good | (include in scorecard, no separate bullet) |

Map "[feature]" to plain language — `contact-form` → "contact form", `newsletter-subscribe` → "newsletter signup", `forms-handler` → "custom forms", `anglesite-membership` → "members area", `ecommerce-webhooks` → "store order tracker", `review-form` → "review form."

This check is **read-only.** Never call any Workers write tool from here, and never offer to "fix" drift by editing the deployed code — the only safe remediation is `/anglesite:deploy`.
