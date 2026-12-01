---
name: qr
description: "Generate QR codes with UTM tracking, shortlink redirects, and campaign-tagged URLs"
when_to_use: "Use when the owner needs a QR code for print, signage, packaging, or an event, especially one that tracks where scans come from."
user-invocable: false
allowed-tools: Bash(npm run ai-qr *), Write, Read, Edit, Glob
# Plugin source: hidden from skills.sh discovery. The installable Agent Skills
# copy is generated into Anglesite/agent-skills (docs/dev/agent-skills.md).
metadata:
  internal: true
---

Generate branded QR codes for print materials and set up UTM-tracked shortlinks. Also generates campaign-tagged URLs for ad agencies or social media. Called when the owner asks about QR codes, print materials, or marketing links — not invoked directly.

## Architecture decisions

- [ADR-0008 No third-party JS](${CLAUDE_PLUGIN_ROOT}/docs/decisions/0008-no-third-party-javascript.md) — QR codes generated locally via `qrcode` npm package, no external APIs

## UTM best practices (enforced automatically)

All UTM values are automatically sanitized:
- **Lowercase only** — "Facebook" becomes "facebook" (prevents fragmented analytics)
- **Dashes for spaces** — "spring sale" becomes "spring-sale"
- **No .com suffixes** — "facebook.com" becomes "facebook"
- **No special characters** — only alphanumeric, dashes, underscores

### Parameter rules

| Parameter | What it is | What it is NOT | Examples |
|---|---|---|---|
| `utm_source` | The platform or origin | Not the channel type | `facebook`, `newsletter`, `qr`, `partner-site` |
| `utm_medium` | The channel type | Not the platform name | `print`, `email`, `paid-social`, `cpc`, `referral` |
| `utm_campaign` | The specific campaign | Not generic | `spring-flyer-2026`, `march-promo`, `table-tent` |
| `utm_content` | A/B test variant (optional) | | `headline-a`, `sidebar-ad`, `header-cta` |
| `utm_term` | Keyword or copy variant (optional) | | `pizza-near-me`, `free-trial` |

Valid medium values: `print`, `email`, `paid-social`, `organic-social`, `cpc`, `display`, `referral`, `affiliate`, `video`, `audio`, `sms`, `push`, `qr`

**Common mistakes the system prevents:**
- Using a platform name as the medium (e.g., medium="mailchimp" → should be medium="email", source="mailchimp")
- Same value for source and medium (redundant)
- Uppercase or inconsistent casing

## Step 1 — QR codes for print

When the owner asks for a QR code, determine what they need:

- **Homepage QR** — for business cards, window signs, general use
- **Page QR** — for menus, events, specific services
- **Multiple QRs** — for a print sheet with several codes

For each QR code, ask for a label (e.g., "table-tent", "business-card", "spring-flyer"). This becomes the `utm_campaign` value for tracking.

Generate one code per command. `--label` becomes both the `utm_campaign` value and the file name; `--path` is the page the code opens (omit it for the homepage):

```sh
npm run ai-qr -- --label business-card
```

```sh
npm run ai-qr -- --path /menu --label table-tent
```

With no arguments it writes `homepage.svg` for the homepage. The script reads `SITE_DOMAIN` from `.site-config` (it stops with a message if the site has no domain yet), cleans the label (lowercase, dashes), and prints the file name and the full tracked URL — read both back from its output rather than guessing them. For a sheet of several codes, run it once per code.

QR codes are saved as SVGs to `public/images/qr/`, branded with the site's primary color.

Tell the owner: "Your QR code is saved at `public/images/qr/[label].svg`. It's an SVG so it prints perfectly at any size — business card to poster."

## Step 2 — Shortlink redirects

For podcast-style URLs ("visit example.com/podcast" or "go to example.com/menu"):

1. Ask what the shortlink slug should be (e.g., `/podcast`, `/menu`, `/deal`)
2. Ask what page it should go to
3. Generate a `_redirects` line with UTM tracking baked in

Append to `public/_redirects`:

```
/podcast /?utm_source=podcast&utm_medium=audio&utm_campaign=episode-42 301
/menu /services?utm_source=qr&utm_medium=print&utm_campaign=menu-card 301
```

Tell the owner: "Anyone who visits example.com/podcast will be redirected to your homepage, and you'll see them in your analytics as 'podcast' traffic."

## Step 3 — Campaign URLs for ad agencies

When the owner (or their agency) needs UTM-tagged URLs for ads or social campaigns:

1. Ask for: platform (source), channel (medium), campaign name
2. Validate and auto-correct the parameters
3. Generate the tagged URL

Example interaction:
- Owner: "My ad agency needs a tracked link for our Facebook ad"
- Generate: `https://example.com?utm_source=facebook&utm_medium=paid-social&utm_campaign=march-promo`

If the values have issues (e.g., medium="facebook"), explain: "I adjusted 'facebook' to the source and set medium to 'paid-social' — this follows best practices so your analytics data stays clean."

## Step 4 — Viewing campaign results

Tell the owner: "You can see how each QR code, shortlink, and ad campaign is performing by running `/anglesite:stats`. It shows a breakdown of visits from each campaign."

The stats skill reads the campaign breakdown from Cloudflare Analytics.

## Keep docs in sync

After generating QR codes or shortlinks, update:
- `docs/architecture.md` — note the QR codes in `public/images/qr/`
- `public/_redirects` — any new shortlink entries
