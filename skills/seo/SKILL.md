---
name: seo
description: "SEO audit, metadata editing, Schema.org, sitemap, and LLM/GEO optimization"
when_to_use: "Use when the owner wants to show up better in Google or AI search, asks about SEO, page titles, descriptions, structured data, or sitemaps."
argument-hint: "[page /about | schema | sitemap | og-images]"
allowed-tools: Bash(npm run build), Bash(npm run ai-seo*), Bash(rm public/llms.txt), Write, Read, Glob, Edit
disable-model-invocation: true
# Plugin source: hidden from skills.sh discovery. The installable Agent Skills
# copy is generated into Anglesite/agent-skills (docs/dev/agent-skills.md).
metadata:
  internal: true
---

Audit and fix the site's SEO — page titles, meta descriptions, Open Graph tags, Schema.org structured data, sitemap, robots.txt, and AI search visibility. This is also called automatically as a non-blocking step before every deploy.

Read `EXPLAIN_STEPS` from `.site-config`. If `true` or not set, explain before every tool call that will trigger a permission prompt.

## Architecture decisions

- [ADR-0001 Astro](${CLAUDE_PLUGIN_ROOT}/docs/decisions/0001-astro-static-site-generator.md) — static pages, file-based routing
- [ADR-0007 Pre-deploy scans](${CLAUDE_PLUGIN_ROOT}/docs/decisions/0007-mandatory-pre-deploy-scans.md) — mandatory pre-deploy checks
- [ADR-0008 No third-party JS](${CLAUDE_PLUGIN_ROOT}/docs/decisions/0008-no-third-party-javascript.md) — no external scripts

## Reference

- [SEO audit utilities](${CLAUDE_PLUGIN_ROOT}/template/scripts/seo.ts) — `auditPage`, `auditSite`, `validateSitemap`, `auditRobotsTxt`, `generateRobotsTxt`, `generateLlmsTxt`, `auditChunkability`, `formatSeoReport`, `inferPageSchemaType`, `generatePageJsonLd`, `detectFaqSections`, the `AGENTIC_CRAWLER_BOTS` constant, and the `AgenticCrawlersPolicy` type

## Subcommands

Parse the argument to determine what the owner is asking for. Every branch starts with Steps 1 and 2 (the audit always runs against the whole built site); the argument only narrows what you present and fix afterwards:

| Argument | After Steps 1–2 |
|---|---|
| *(none)* | Full site audit (default) — continue with Steps 3–6 |
| `page /slug` | In Step 3 present only the findings for that page; in Step 4 fix only that page; skip Step 5; then Step 6 |
| `schema` | In Step 3 present only the "no structured data" findings; in Step 4 do only "Missing Schema.org"; skip Step 5; then Step 6 |
| `sitemap` | In Step 3 present only the sitemap and `robots.txt` findings; in Step 4 do only "Missing sitemap entries" and "robots.txt issues"; skip Step 5; then Step 6 |
| `og-images` | In Step 3 present only the `og:image` and Twitter Card findings. If pages are missing a share image, read and follow `${CLAUDE_PLUGIN_ROOT}/skills/og-images/SKILL.md` to generate them; then Step 6 |

## Step 1 — Build

Build the site first. All audits run against the built output.

```sh
npm run build
```

If the build fails, fix it before proceeding.

## Step 2 — Full site audit

Run the audit script, which walks `dist/` and applies every audit function from `scripts/seo.ts`:

```sh
npm run ai-seo
```

The script writes the formatted report to `reports/seo-report.md` (the `reports/` directory is gitignored — regenerated on demand, never committed), prints a one-line summary to stderr, and exits 0 unless there are critical issues. Pages with `<meta name="robots" content="noindex">` are skipped. Pass `--warn-only` to always exit 0 (used during the predeploy non-blocking call) or `--json` to get the machine-readable form on stdout.

The audit covers:

1. **Per-page audit** — For each HTML file, call `auditPage(html, url)` to check:
   - Title present and 30–60 characters
   - Meta description present and 50–160 characters
   - Canonical URL present
   - Open Graph tags (og:title, og:description, og:image, og:url)
   - Twitter Card tags

2. **Cross-page audit** — Collect all page titles and descriptions, call `auditSite(pages)` to check:
   - Duplicate titles across pages
   - Duplicate descriptions across pages

3. **Schema.org audit** — For each page, check if `<script type="application/ld+json">` exists. Flag pages with no structured data.

4. **Sitemap validation** — Read `dist/sitemap-index.xml` (or `dist/sitemap-0.xml`), call `validateSitemap(xml, builtPages, siteUrl)` to check:
   - All built pages are listed
   - `<lastmod>` dates are present

5. **robots.txt audit** — Read `dist/robots.txt` and `AGENTIC_CRAWLERS` from `.site-config` (default `allow`), then call `auditRobotsTxt(content, siteUrl, agenticCrawlers)` to check:
   - Sitemap directive present
   - **Alignment with `AGENTIC_CRAWLERS`** — under `allow`, warn if any agentic crawler is blocked; under `block`, warn if any centralized agentic crawler is *not* disallowed (the policy and the file have drifted apart)
   - Cloudflare default AI bot blocking reminder (only under `allow`)
   - Whether `dist/llms.txt` exists when `AGENTIC_CRAWLERS=block` — if so, flag the inconsistency and offer to delete it (publishing an AI-readable index contradicts the owner's stance)

6. **LLM chunkability** — For content-heavy pages, call `auditChunkability(html, url)` to flag sections with >225 words of unbroken prose.

## Step 3 — Present results

Read `reports/seo-report.md` — the audit script already ranked the findings by severity. Present them to the owner in plain English:

- **Critical issues** — "These need to be fixed before your site goes live." Offer one-shot fixes.
- **Warnings** — "These would improve how your site appears in search results." Explain each.
- **Nice-to-have** — "Bonus improvements for even better visibility." Brief mention.

## Step 4 — Fix issues (if owner approves)

For each Critical or Warning issue, offer to fix it:

### Missing or bad titles/descriptions

Read the page content and generate appropriate SEO fields based on the actual content. Write them to the fields the template actually renders — there is no separate `seo:` block. For content entries (posts and other collections), edit the top-level frontmatter:

```yaml
title: "Residential Plumbing Services in Springfield — Joe's Plumbing"
description: "Licensed residential plumber serving Springfield, IL. Drain cleaning, water heater repair, and emergency plumbing. Call (555) 123-4567."
image: "/images/og/services.png"
```

For `.astro` pages, update the `title`, `description`, and `image` props passed to `<BaseLayout>`.

### Missing Schema.org

Read `BUSINESS_TYPE` from `.site-config`. Pick the Schema type from the kind of page: blog post → `BlogPosting`, article → `Article`, FAQ → `FAQPage`, event → `Event`, product → `Product`, about → `AboutPage`, contact → `ContactPage`, anything else → `WebPage`. Write the JSON-LD object by hand — `@context: "https://schema.org"`, `@type`, `name` (the page title), `url`, and `description` — and pass it via the `jsonLd` prop on `<BaseLayout>`. (`scripts/seo.ts` holds the same mapping and shapes if you need a reference; it is a library, not a command.)

For interactive experiment pages (canvas-based, WebGL, generative art), use `CreativeWork` or `VisualArtwork` Schema with `interactivityType: "active"`, `encodingFormat: "text/html"`, and `artMedium` matching the library used (e.g., "JavaScript", "WebGL", "p5.js"). For the lab/experiments index page, use `CollectionPage` with `hasPart` linking to individual experiments.

For pages with FAQ patterns (`<details>`/`<summary>` or `<dt>`/`<dd>` pairs), collect each question and answer from the page and generate `FAQPage` Schema with one `Question` / `acceptedAnswer` entry per pair in `mainEntity`.

For blog posts, generate `BlogPosting` with `datePublished`, `author`, and `image` from frontmatter.

### Missing sitemap entries

Verify `@astrojs/sitemap` is in `astro.config.ts` integrations. If pages are excluded, check for `noindex` in the page or explicit exclusion in the sitemap config.

### robots.txt issues

Read `AGENTIC_CRAWLERS` and `SITE_DOMAIN` from `.site-config` (policy defaults to `allow`) and edit `public/robots.txt` (the template ships one) so it matches the policy. Keep the existing `User-agent: *` / `Allow: /` / `Disallow: /keystatic/` block, and:

- **Sitemap** — if `SITE_DOMAIN` is set and there is no `Sitemap:` line, add `Sitemap: https://SITE_DOMAIN/sitemap-index.xml` at the end. If the domain isn't known yet, leave it — `/anglesite:deploy` adds it.
- **`allow`** — no individual AI crawler rules; remove any `Disallow: /` block aimed at an agentic crawler. Cloudflare's bot dashboard controls AI access at the CDN level.
- **`block`** — *before* the catch-all block, add one block per agentic crawler so `robots.txt` reflects the owner's stance even if Cloudflare's settings are bypassed:

  ```
  User-agent: GPTBot
  Disallow: /
  ```

  Repeat for every name in the `AGENTIC_CRAWLER_BOTS` array in `scripts/seo.ts` (read the file for the current list).

The audit (`npm run ai-seo`) and `/anglesite:check` compare `robots.txt` against that same `AGENTIC_CRAWLER_BOTS` list, so add any new agentic crawler there.

## Step 5 — LLM/GEO optimization

This step only runs when the owner allows agentic crawlers. Read `AGENTIC_CRAWLERS` from `.site-config` first:

- **`AGENTIC_CRAWLERS=block`** — skip this entire step. Don't generate `llms.txt`. If `public/llms.txt` already exists, delete it so it doesn't get republished:

  ```sh
  rm public/llms.txt
  ```

  Then confirm `robots.txt` blocks the centralized crawlers (fix it as described under "robots.txt issues" in Step 4 if needed).
- **`AGENTIC_CRAWLERS=allow`** (default when unset) — proceed with the steps below.

When agentic crawlers are allowed:

1. **Generate llms.txt** — Write `public/llms.txt` as a short markdown index of the site: a `# SITE_NAME` heading, a `> ` blockquote with the one-line site description, a `Website: https://SITE_DOMAIN` line, then a `## Pages` section with one `- [Page title](https://SITE_DOMAIN/path/): page description` bullet per public page (skip `noindex` pages and `/keystatic`). Take the titles and descriptions from the built pages. If `SITE_DOMAIN` isn't set yet, wait until the site has a domain.
2. **Explain Cloudflare bot settings** — Tell the owner: "Cloudflare blocks AI bots by default. To let AI search engines like ChatGPT and Perplexity cite your site, go to your Cloudflare dashboard → Security → Bot Management and allow the bots you want."
3. **FAQ generation** — For content-heavy pages, suggest adding FAQ sections. These pair with `FAQPage` Schema.org markup and are high-signal for AI search.

`AGENTIC_CRAWLERS` is the single source of truth across three surfaces:

| Surface | `AGENTIC_CRAWLERS=allow` (default) | `AGENTIC_CRAWLERS=block` |
|---|---|---|
| Deploy gate (a14y) | runs as a deploy gate | skipped (informational only in `/anglesite:check`) |
| `llms.txt` | written | not written; existing file is removed |
| `robots.txt` | no `Disallow` for centralized agentic crawlers | each entry in `AGENTIC_CRAWLER_BOTS` gets its own `Disallow: /` |

When new agentic crawlers need to be tracked, add them to `AGENTIC_CRAWLER_BOTS` in `scripts/seo.ts` — the audits read from that array.

## Step 6 — Verify fixes

After any changes, rebuild and re-run the audit:

```sh
npm run build
```

```sh
npm run ai-seo
```

Confirm all Critical issues are resolved. Present the updated report.

## Pre-deploy integration

`scripts/pre-deploy-check.ts` invokes `runAudit` from `scripts/seo-audit.ts` as a non-blocking step on every deploy. It writes `reports/seo-report.md` and surfaces a one-line summary in the predeploy warnings:

- **Critical issues** are surfaced as a `WARN:` line pointing at `reports/seo-report.md`. The deploy is not blocked — `/anglesite:deploy` reads the report and walks the owner through fixes.
- **Warnings and Nice-to-haves** are summarized in the same line.
- Pass `--skip-seo` to `npm run predeploy` (or `/anglesite:deploy --skip-seo`) to skip the audit entirely.

## Keep docs in sync

After fixes, update:
- `docs/architecture.md` if Schema.org or structured data changed
- `.site-config` if any SEO-related config was added
