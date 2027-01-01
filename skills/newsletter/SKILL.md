---
name: newsletter
description: "Set up an email newsletter (Buttondown or Mailchimp) with a subscribe form, and prepare blog posts to send to subscribers"
when_to_use: "Use when the owner wants to collect email subscribers, send a newsletter, or email new blog posts to followers."
allowed-tools: Bash(npm run build), Bash(npm run ai-worker *), Bash(npx cf auth *), Write, Read, Edit, Glob
disable-model-invocation: true
# Plugin source: hidden from skills.sh discovery. The installable Agent Skills
# copy is generated into Anglesite/agent-skills (docs/dev/agent-skills.md).
metadata:
  internal: true
---

Connect the site to a newsletter service (Buttondown recommended, Mailchimp supported). Sets up a subscribe form and helps the owner email blog posts to subscribers.

## Architecture decisions

- [ADR-0008 No third-party JS](${CLAUDE_PLUGIN_ROOT}/docs/decisions/0008-no-third-party-javascript.md) — subscribe form uses a Cloudflare Worker proxy, no client-side JS from newsletter services
- [ADR-0011 Owner ownership](${CLAUDE_PLUGIN_ROOT}/docs/decisions/0011-owner-controls-everything.md) — the owner controls the newsletter account and subscriber list

Read the existing newsletter platform guide: `${CLAUDE_PLUGIN_ROOT}/docs/platforms/buttondown.md`
Read the newsletter sending guide: `docs/newsletter-sending.md`

Read `EXPLAIN_STEPS` from `.site-config`. If `true` or not set, explain before every tool call that triggers a permission prompt. If `false`, proceed without pre-announcing.

## Step 0 — Choose a platform

If the site folder has a `wrangler.jsonc`, the site still uses Cloudflare's older tool, and the commands below don't work on it. Ask the owner to run `/anglesite:update` first: it moves the site to the new tool.

Ask the owner: "Do you want to send email newsletters to your customers? It's a great way to stay in touch."

If yes, ask: "Do you already use a newsletter service, or should we set one up?"

- **Buttondown** (recommended default) — free up to 100 subscribers, indie-run, privacy-respecting, simple
- **Mailchimp** — free up to 250 contacts, widely used, more features

Save to `.site-config` as `NEWSLETTER_PLATFORM=buttondown` (or `mailchimp`) using the Write tool.

## Step 1 — Platform setup

### Buttondown

Guide the owner:
1. Sign up at `https://buttondown.email`
2. Set sender name to their business name
3. Set reply-to to their business email
4. Enable double opt-in (Settings → Subscribers)
5. Add mailing address (CAN-SPAM requirement)
6. Go to Settings → API → copy the API key

### Mailchimp

Guide the owner:
1. Sign up at `https://mailchimp.com`
2. Create an audience (list)
3. Go to Account → Extras → API keys → create a key
4. Note the Audience ID (Audience → Settings → Audience name and defaults → Audience ID)

Save `MAILCHIMP_LIST_ID` to `.site-config` if using Mailchimp.

## Step 2 — Deploy the subscribe Worker

Tell the owner: "I'm setting up a subscribe form that protects your API key — subscribers' emails go through your Cloudflare account, not directly to the newsletter service."

The `subscribe` Worker ships with the template. Deploy the Worker first — secrets attach to an existing Worker:

```sh
npm run ai-worker -- deploy subscribe
```

Save the printed Worker URL to `.site-config` as `SUBSCRIBE_WORKER_URL`.

Then set its secrets by following `${CLAUDE_PLUGIN_ROOT}/docs/worker-secrets.md` for the `subscribe` Worker:

| Secret | Value | When |
|---|---|---|
| `NEWSLETTER_API_KEY` | the API key the owner copied in Step 1 — ask them to share it | always |
| `NEWSLETTER_PLATFORM` | `NEWSLETTER_PLATFORM` from `.site-config` (`buttondown` or `mailchimp`) | always |
| `MAILCHIMP_LIST_ID` | `MAILCHIMP_LIST_ID` from `.site-config` | Mailchimp only |

The API key lives only in the Worker's secret store. It is not kept in the project, so nothing here can read it back later.

## Step 3 — Add the subscribe page

The template ships `src/pages/subscribe.astro` and the confirmation page `src/pages/subscribe/thanks.astro`. The subscribe page reads `SUBSCRIBE_WORKER_URL` from `.site-config` at build time, so there is nothing to edit in either file — only recreate one from `${CLAUDE_PLUGIN_ROOT}/template/src/pages/` if it is missing.

Edit `public/_headers` so the CSP's `form-action` includes the Worker URL (`form-action 'self' <SUBSCRIBE_WORKER_URL>`), keeping any Worker URLs already listed there. Without it the browser blocks the form submission.

## Step 4 — Sending a post as a newsletter

Sending is a deliberate, owner-approved action — nothing is emailed automatically on deploy.

Tell the owner: "When you write a blog post you'd like to email, tick **Send to Newsletter** on the post (`sendNewsletter: true`). Then ask me to send it and I'll prepare the email for you."

When the owner asks to send a post (or a deploy has just published a post with `sendNewsletter: true` — ask first: "This post is marked for newsletter — want to send it to your subscribers now?"):

1. Read the post and draft the email following `docs/newsletter-sending.md` → "Content preparation": a subject line (usually the post title), a short intro, and a read-more link to the published post.
2. Show the owner the draft and have them send it from the platform's own composer — Buttondown: **Emails → New email**; Mailchimp: **Create → Email**. The site does not hold the API key, so the send happens in the owner's account, where they can preview it and choose the audience.
3. Once they confirm it went out, ask for the web-archive link of the sent email (if the platform shows one), add it to the post's `syndication` field, and set `sendNewsletter: false` so the post isn't offered again.

## Step 5 — Subscriber count

The live subscriber count is on the platform's dashboard (Buttondown: **Subscribers**; Mailchimp: **Audience**). New signups that come through the site's form also appear in `/anglesite:stats` under conversions (the `subscribe` Worker row), week over week.

## Step 6 — Verify

Build the site:

```sh
npm run build
```

Tell the owner: "Your newsletter is set up! Here's what we have:"
- A `/subscribe` page where visitors can sign up
- Posts you tick **Send to Newsletter** are ones I'll help you email — just ask me to send one
- New signups show up in `/anglesite:stats`

Suggest adding a subscribe link to the site navigation.
