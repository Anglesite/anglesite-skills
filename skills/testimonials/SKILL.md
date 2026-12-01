---
name: testimonials
description: "Set up customer review collection, moderation, and display with star ratings"
when_to_use: "Use when the owner wants to collect, approve, and show customer reviews or testimonials on the site."
user-invocable: false
allowed-tools: Bash(npm run build), Bash(npx wrangler *), Write, Read, Glob
# Plugin source: hidden from skills.sh discovery. The installable Agent Skills
# copy is generated into Anglesite/agent-skills (docs/dev/agent-skills.md).
metadata:
  internal: true
---

Set up customer testimonial collection and display. Called when the owner asks about reviews, testimonials, or social proof — not invoked directly.

## Architecture decisions

- [ADR-0008 No third-party JS](${CLAUDE_PLUGIN_ROOT}/docs/decisions/0008-no-third-party-javascript.md) — Turnstile for spam protection on the review form (same Cloudflare vendor exception)
- [ADR-0011 Owner ownership](${CLAUDE_PLUGIN_ROOT}/docs/decisions/0011-owner-controls-everything.md) — reviews are moderated by the owner, not auto-published

## What gets set up

1. **Review submission page** (`/review`) — name, star rating (1-5), review text, Turnstile spam protection
2. **Review Worker** — validates, verifies Turnstile, emails submission to owner for moderation
3. **Testimonials page** (`/testimonials`) — displays approved reviews with CSS-only star ratings
4. **AggregateRating JSON-LD** — for Google rich results (star ratings in search results)

## Step 1 — Deploy the review Worker

`worker/review-wrangler.toml` ships with the template. Deploy the Worker first — secrets attach to an existing Worker:

```sh
npx wrangler deploy --config worker/review-wrangler.toml
```

Then set its three secrets by following `${CLAUDE_PLUGIN_ROOT}/docs/worker-secrets.md` with `--config worker/review-wrangler.toml` (`wrangler secret put` prompts for input the shell can't supply):

| Secret | Value |
|---|---|
| `TURNSTILE_SECRET_KEY` | the Turnstile Secret Key. The owner has it from the contact-form setup (Cloudflare dashboard → Turnstile → the site → Settings); ask them to share it again — it is not stored in the project |
| `CONTACT_EMAIL` | where new reviews are sent for approval. Use `CONTACT_EMAIL` from `.site-config` if set; otherwise ask: "Which email address should new reviews go to so you can approve them?" and save it there |
| `SITE_DOMAIN` | `SITE_DOMAIN` from `.site-config` |

Save the Worker URL to `.site-config` as `REVIEW_WORKER_URL`.

## Step 2 — Update CSP

Update `public/_headers` `form-action` to include the review Worker URL.

## Step 3 — Verify the pages

Build the site:

```sh
npm run build
```

Tell the owner: "Your review system is ready! Here's how it works:"

- Customers visit `/review` and submit their rating and review
- You get an email with the submission
- To approve a review, add it as a testimonial in Keystatic (or ask me to add it)
- Approved reviews appear on `/testimonials` with star ratings
- Google can show your star rating in search results

## Step 4 — Approving reviews

When the owner receives a review email, they can:
1. Open Keystatic and add a new testimonial entry
2. Or tell the agent: "Add this review: [paste email content]"

The agent creates a new file in `src/content/testimonials/` with the review data.

## Prompting the owner

During `/anglesite:check`, if there are few or no testimonials, suggest: "Would you like to set up a review page so customers can share their experience? It helps with Google search results too."

## Keep docs in sync

After setup, update:
- `docs/architecture.md` — note the /review and /testimonials pages
- `.site-config` — `REVIEW_WORKER_URL` value
