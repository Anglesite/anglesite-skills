---
name: search
description: "Add on-site search so visitors can find content quickly"
when_to_use: "Use when the site has enough pages or posts that visitors need a search box to find things."
allowed-tools: Bash(npm install astro-pagefind), Bash(npm run build), Write, Read, Edit, Glob, Bash(npm run ai-csp *)
disable-model-invocation: true
# Plugin source: hidden from skills.sh discovery. The installable Agent Skills
# copy is generated into Anglesite/agent-skills (docs/dev/agent-skills.md).
metadata:
  internal: true
---

Add on-site search powered by Pagefind. Builds a search index at build time from the site's static HTML output. Visitors search entirely client-side with no external API, no account, and no ongoing cost. The search JavaScript only loads on the `/search` page.

## Architecture decisions

- [ADR-0008 No third-party JS](${CLAUDE_PLUGIN_ROOT}/docs/decisions/0008-no-third-party-javascript.md) — Pagefind JS is first-party (generated at build time, served from the same origin). Only loaded on the `/search` page, matching the Turnstile pattern on `/contact`.
- [ADR-0011 Owner ownership](${CLAUDE_PLUGIN_ROOT}/docs/decisions/0011-owner-controls-everything.md) — No external search service. The index lives in the build output. Owner controls everything.
- [ADR-0015 Site search](${CLAUDE_PLUGIN_ROOT}/docs/decisions/0015-site-search.md) — Research and rationale for choosing Pagefind over 10 alternatives.

Read `EXPLAIN_STEPS` from `.site-config`. If `true` or not set, explain before every tool call that will trigger a permission prompt. If `false`, proceed without pre-announcing.

## Step 0 — Check prerequisites

Read `.site-config` for `SEARCH_ENABLED`. If it's already `true`, tell the owner: "Your site already has search set up. Would you like to reconfigure it, or is something not working?" If something is not working, go to "If search shows no box or no results" below.

Verify the site builds cleanly: run `npm run build`. If the build fails, fix it before proceeding.

Most of the pieces ship with the site. In Steps 1–4, check each one first and only add what is missing — never overwrite a file that is already there.

## Step 1 — Turn search on

Add to `.site-config` with the Edit tool:

```
SEARCH_ENABLED=true
```

This one key turns on the search index (`astro.config.ts`), the search box (`src/pages/search.astro`), and the browser permission that search needs (Step 2).

Then read `package.json`. `astro-pagefind` is normally already listed under `dependencies`, at version 2 or later. Only if it is missing or older, install it:

```sh
npm install astro-pagefind
```

Read `astro.config.ts`. If it already imports `astro-pagefind`, leave it alone. Otherwise (an older site) use the Edit tool to add the import next to the other integration imports:

```typescript
import pagefind from "astro-pagefind";
```

Then add this as the last entry of the existing `integrations` array, after the `sitemap(...)` entry (it runs post-build). Leave every other entry exactly as it is:

```typescript
...(!isDev && readConfig("SEARCH_ENABLED") === "true" ? [pagefind()] : []),
```

## Step 2 — Allow search in the Content Security Policy

Pagefind's search code is WebAssembly. The shipped `public/_headers` does not permit WebAssembly; without this step the site builds fine and then search finds nothing in production. Run:

```sh
npm run ai-csp
```

It adds `'wasm-unsafe-eval'` to `script-src` in `public/_headers` and prints what it added. "up to date" means it was already there. The keyword permits WebAssembly from the site itself. It does not permit inline scripts or JavaScript `eval()` ([Pagefind's hosting notes](https://pagefind.app/docs/hosting/#content-security-policy-csp)).

If the script doesn't exist, or it doesn't add the keyword (an older site), add `'wasm-unsafe-eval'` after `'self'` in the `script-src` directive with the Edit tool, keeping the sources already there.

## Step 3 — Check content is marked for indexing

Read `src/layouts/BaseLayout.astro`. It normally already has `data-pagefind-body` on `<main>` (so Pagefind only indexes page content) and `data-pagefind-ignore` on `<header>` and `<footer>`. Only if an attribute is missing, add it with the Edit tool:

```html
<main id="main" data-pagefind-body>
```

```html
<header class="h-card" data-pagefind-ignore>
```

```html
<footer data-pagefind-ignore>
```

## Step 4 — Check the search page

`src/pages/search.astro` ships with the site. Read it:

- **It imports `astro-pagefind/components/Search.astro`:** leave it as it is.
- **It loads `/pagefind/pagefind-ui.js`, or the file is missing (an older site):** the old page never shows a search box, because it treats that file as a module and the file is not one. Read `${CLAUDE_PLUGIN_ROOT}/template/src/pages/search.astro` and write the same content to `src/pages/search.astro`. If the owner added their own text or styling to the old page, carry it over.

The search container on that page carries `data-pagefind-ignore` so the search page itself is not indexed (avoids circular results).

## Step 5 — Add search link to navigation

Read `src/layouts/BaseLayout.astro`. Add a search link to the `<header>` with the Edit tool:

```html
<header class="h-card" data-pagefind-ignore>
  <a href="/" class="p-name u-url">{siteName}</a>
  <nav>
    <a href="/search">Search</a>
  </nav>
</header>
```

If the site already has a `<nav>` in the header, add the search link to the existing nav. If there's no nav yet, create one.

Style the nav link to match existing navigation. Add minimal CSS if needed:

```css
header {
  display: flex;
  justify-content: space-between;
  align-items: center;
}

header nav a {
  color: var(--color-primary);
  text-decoration: none;
}

header nav a:hover {
  text-decoration: underline;
}
```

## Step 6 — Build and verify

Run `npm run build` to generate the site and Pagefind index.

After a successful build, verify:
1. The build log says `Pagefind indexed N pages`, with N above zero
2. `dist/client/pagefind/pagefind.js` exists (`dist/pagefind/` on a site without the Cloudflare adapter)
3. `dist/client/search/index.html` contains `<pagefind-searchbox`
4. `public/_headers` has `'wasm-unsafe-eval'` in `script-src`

The build also logs a warning that output type `server` will not work with astro-pagefind. Ignore it: Anglesite makes every page static, so there are pages to index.

If the build fails, diagnose and fix before presenting to the owner.

Search has no index in `npm run dev`. To try it, use `npm run preview` or the deployed site: open `/search`, type a word that is on a page, and confirm that results appear.

Tell the owner: "Search is ready! Your site now has a `/search` page where visitors can find any content. The search index updates automatically every time you deploy. Want to preview it?"

## If search shows no box or no results

The browser console on `/search` usually names the cause.

| What you see | Cause | Repair |
|---|---|---|
| "Search isn't available on this site yet" | `SEARCH_ENABLED=true` is missing from `.site-config` | Step 1, then rebuild |
| Only the heading, with no box | The older search page | Step 4 |
| A box, and a console error about WebAssembly or `unsafe-eval` | The Content Security Policy | Step 2, then deploy |
| A box, and a 404 for `/pagefind/pagefind.js` | No index: the integration is missing, or this is `npm run dev` | Step 1, then rebuild |
| A box, and no results for a word that is on the site | The page content isn't marked | Step 3, then rebuild |

## Re-running the command

If `/anglesite:search` is run again on a site that already has search:

1. Read `.site-config` for `SEARCH_ENABLED`
2. Ask what the owner wants to change (styling, placement, removal)
3. Update as needed and rebuild to verify

## Content-heavy sites

If the site has more than ~200 pages and the owner reports slow search or large page loads, consult [ADR-0015](${CLAUDE_PLUGIN_ROOT}/docs/decisions/0015-site-search.md) for upgrade paths:

- **100-500 pages:** Consider Orama (self-hosted, ~45 KB, adds fuzzy/typo-tolerant search)
- **500+ pages:** Consider Typesense Cloud (~$7-40/month, fixed cost, no per-query charges)
- **Google Workspace users:** Google Programmable Search Engine (free with ads)

Present these as options only when Pagefind proves insufficient. For most small business sites (5-50 pages), Pagefind is the right choice.
