---
name: contact
description: "Set up a contact form with Cloudflare Workers and Turnstile"
when_to_use: "Use when the owner wants a contact form so visitors can send messages without exposing an email address."
allowed-tools: Bash(npm run build), Bash(npm run ai-worker *), Bash(npx cf auth *), Bash(npx astro check), Bash(grep *), Write, Read, Glob
disable-model-invocation: true
# Plugin source: hidden from skills.sh discovery. The installable Agent Skills
# copy is generated into Anglesite/agent-skills (docs/dev/agent-skills.md).
metadata:
  internal: true
---

Set up a contact form that forwards messages to the owner's email. Uses a Cloudflare Worker backend with Turnstile spam protection. By default no data is stored — messages are forwarded and discarded. To also persist them to a browseable inbox in Keystatic, run `/anglesite:inbox` after this skill completes.

## Architecture decisions

- [ADR-0003 Cloudflare Workers](${CLAUDE_PLUGIN_ROOT}/docs/decisions/0003-cloudflare-workers-hosting.md) — why Cloudflare (free CDN, Git integration, at-cost domains)
- [ADR-0008 No third-party JS](${CLAUDE_PLUGIN_ROOT}/docs/decisions/0008-no-third-party-javascript.md) — why Turnstile is the only accepted third-party script (same vendor as hosting)
- [ADR-0011 Owner ownership](${CLAUDE_PLUGIN_ROOT}/docs/decisions/0011-owner-controls-everything.md) — the Worker runs on the owner's Cloudflare account

Read `EXPLAIN_STEPS` from `.site-config`. If `true` or not set, explain before every tool call that will trigger a permission prompt — tell the owner what you're about to do and why in plain English. If `false`, proceed without pre-announcing tool calls.

## Step 0 — Check prerequisites

If the site folder has a `wrangler.jsonc`, the site still uses Cloudflare's older tool, and the commands below don't work on it. Ask the owner to run `/anglesite:update` first: it moves the site to the new tool.

Read `.site-config` and verify:
- `CF_PROJECT_NAME` is set (site has been deployed at least once)
- `SITE_DOMAIN` is set (custom domain configured)

If either is missing, tell the owner: "The contact form needs your site to be deployed first. Run `/anglesite:deploy` to set up Cloudflare, then come back here."

If `CONTACT_WORKER_URL` is already set in `.site-config`, the contact form is already configured. Ask the owner if they want to reconfigure it or if they need help with something else.

## Step 1 — Get the owner's contact email

Ask: "What email address should contact form messages go to?"

Save it to `.site-config` as `CONTACT_EMAIL=owner@example.com` using the Write tool (update the existing file).

Also add it to the PII allowlist so the pre-deploy scan doesn't flag it:
- If `PII_EMAIL_ALLOW` exists, append the email (comma-separated)
- If not, add `PII_EMAIL_ALLOW=owner@example.com`

Then get Cloudflare ready to send to that address by following `${CLAUDE_PLUGIN_ROOT}/docs/form-email.md`: verify the address, and set up the domain for sending. The Worker deploys without this, but every message fails until both are done.

## Step 2 — Set up Cloudflare Turnstile

Tell the owner: "To protect your contact form from spam, we'll use Cloudflare Turnstile — it's a free, privacy-friendly alternative to CAPTCHA. Let's set it up."

Guide them through the Cloudflare dashboard:

1. Open: `https://dash.cloudflare.com/?to=/:account/turnstile`
2. Click "Add site"
3. Site name: use the value from `SITE_NAME` in `.site-config`
4. Domain: use the value from `SITE_DOMAIN` in `.site-config`
5. Widget type: **Managed** (recommended — only shows a challenge when needed)
6. Click "Create"

The dashboard will show a **Site Key** and a **Secret Key**. Ask the owner to share both.

Save the site key to `.site-config` as `TURNSTILE_SITE_KEY=0x...` using the Write tool.

Tell the owner: "I'll need to save the secret key securely in Cloudflare — it won't be stored in your code."

## Step 3 — Deploy the Worker

Tell the owner: "I'm setting up the server that will receive contact form submissions and forward them to your email."

Deploy the Worker first — secrets attach to an existing Worker:

```sh
npm run ai-worker -- deploy contact
```

Then set its three secrets by following `${CLAUDE_PLUGIN_ROOT}/docs/worker-secrets.md` for the `contact` Worker.

| Secret | Value |
|---|---|
| `TURNSTILE_SECRET_KEY` | the Secret Key the owner shared in Step 2 |
| `CONTACT_EMAIL` | the address messages are forwarded to, from Step 1 |
| `SITE_DOMAIN` | `SITE_DOMAIN` from `.site-config` (e.g., `example.com`) |

After deployment, the command prints the Worker URL (e.g., `https://contact-form.ACCOUNT.workers.dev`). Save it to `.site-config` as `CONTACT_WORKER_URL=https://...` using the Write tool.

## Step 4 — Update CSP for the Worker URL

The Content Security Policy in `public/_headers` needs to allow form submissions to the Worker URL.

Read `public/_headers`. Update the `form-action` directive from `'self'` to `'self' WORKER_URL` where `WORKER_URL` is the deployed Worker URL from Step 3.

## Step 5 — Verify

Build the site to confirm the contact page works:

```sh
npm run build
```

If the build succeeds, tell the owner: "Your contact form is ready! Here's what we set up:"

- A `/contact` page with a simple form (name, email, message)
- Turnstile spam protection (no annoying CAPTCHAs)
- Messages go directly to their email — nothing is stored
- A `/contact/thanks` page shows after submission

Tell the owner: "You can try it out on your preview site. Run `/anglesite:deploy` when you're ready to publish it."

After the owner publishes the site, have them send one test message through the form and confirm that it arrives. If it does not, follow "When a message does not arrive" in `${CLAUDE_PLUGIN_ROOT}/docs/form-email.md`.

Suggest adding a link to the contact page in their site navigation (header or footer). If they want a copy of every submission accessible inside the CMS instead of digging through email, run `/anglesite:inbox` to add a Keystatic inbox view (KV-backed; works for both contact and `/anglesite:forms`).
