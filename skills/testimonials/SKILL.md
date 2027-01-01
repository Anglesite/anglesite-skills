---
name: testimonials
description: "Set up customer review collection, moderation, and display with star ratings"
when_to_use: "Use when the owner wants to collect, approve, and show customer reviews or testimonials on the site."
user-invocable: false
allowed-tools: Bash(npm run build), Bash(npm run ai-worker *), Bash(npx cf auth *), Write, Read, Edit, Glob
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

## Step 0 — Check the spam-protection key

If the site folder has a `wrangler.jsonc`, the site still uses Cloudflare's older tool, and the commands below don't work on it. Ask the owner to run `/anglesite:update` first: it moves the site to the new tool.

Read `.site-config` for `TURNSTILE_SITE_KEY` — the `/review` page reads it to show the Turnstile spam check, and leaves the check out when it is missing (the Worker then rejects every submission). If it is not set, create the Turnstile widget first by following Step 2 of `${CLAUDE_PLUGIN_ROOT}/skills/contact/SKILL.md`, which saves the site key and has the owner share the Secret Key needed below.

## Step 1 — Deploy the review Worker

The Worker emails each review to `CONTACT_EMAIL` with Cloudflare Email Service. If the contact form does not already deliver to that address, follow `${CLAUDE_PLUGIN_ROOT}/docs/form-email.md` first.

The `review` Worker ships with the template. Deploy the Worker first — secrets attach to an existing Worker:

```sh
npm run ai-worker -- deploy review
```

Then set its three secrets by following `${CLAUDE_PLUGIN_ROOT}/docs/worker-secrets.md` for the `review` Worker:

| Secret | Value |
|---|---|
| `TURNSTILE_SECRET_KEY` | the Turnstile Secret Key. The owner has it from the contact-form setup (Cloudflare dashboard → Turnstile → the site → Settings); ask them to share it again — it is not stored in the project |
| `CONTACT_EMAIL` | where new reviews are sent for approval. Use `CONTACT_EMAIL` from `.site-config` if set; otherwise ask: "Which email address should new reviews go to so you can approve them?" and save it there |
| `SITE_DOMAIN` | `SITE_DOMAIN` from `.site-config` |

The deploy prints the Worker URL (e.g., `https://review-form.ACCOUNT.workers.dev`). Save it to `.site-config` as `REVIEW_WORKER_URL=https://...` with the Edit tool.

## Step 2 — Update CSP

Read `public/_headers`. With the Edit tool, add the review Worker URL to the `form-action` directive of the Content-Security-Policy line, keeping the sources already there (e.g., `form-action 'self' https://review-form.ACCOUNT.workers.dev`).

## Step 3 — Verify the pages

Build the site:

```sh
npm run build
```

If the build succeeds, tell the owner: "Your review system is set up! Here's how it works:"

- Customers visit `/review` and submit their rating and review
- You get an email with the submission
- To approve a review, add it as a testimonial in Keystatic (or ask me to add it)
- Approved reviews appear on `/testimonials` with star ratings
- Google can show your star rating in search results

The form only works on the published site. Ask the owner to run `/anglesite:deploy`, then send one test review from `/review` and confirm the email arrives. Don't call the review system finished until it does. If no email arrives, re-check the three secrets (`npm run ai-worker -- secrets review`) and the `form-action` entry from Step 2.

## Step 4 — Approving reviews

When the owner receives a review email, they can:
1. Open Keystatic and add a new testimonial entry
2. Or tell the agent: "Add this review: [paste email content]"

The agent creates a new file in `src/content/testimonials/` with the review data.

## Keep docs in sync

After setup, update:
- `docs/architecture.md` — note the /review and /testimonials pages
- `.site-config` — `REVIEW_WORKER_URL` value
