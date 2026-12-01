---
name: i18n
description: "Set up multi-language support with localized routes, hreflang, and language switcher"
when_to_use: "Use when the site needs content in more than one language, translated pages, or a language switcher."
user-invocable: false
allowed-tools: Bash(npm run build), Bash(npx astro check), Write, Read, Glob, Edit
# Plugin source: hidden from skills.sh discovery. The installable Agent Skills
# copy is generated into Anglesite/agent-skills (docs/dev/agent-skills.md).
metadata:
  internal: true
---

Add multi-language support to the site. Not invoked directly by the owner.

`${CLAUDE_PLUGIN_ROOT}/template/scripts/i18n.ts` holds reference implementations of the config, hreflang tags, and language switcher described below — read it for the exact output. A skill cannot call those functions, so write the equivalent config and markup by hand as each step shows.

## When to invoke this skill

- When the owner asks to add a language to their site
- Business types that commonly need i18n: restaurant, salon, healthcare, house-of-worship, social-services, childcare, cleaning, laundry

## Step 1 — Determine languages

Ask the owner: "Does your business serve customers who speak languages other than English? For example, many [business type] businesses offer their site in Spanish too."

If yes, ask which languages. Common combinations for US small businesses:
- English + Spanish (most common)
- English + Chinese (Mandarin)
- English + Vietnamese
- English + Korean
- English + French (Louisiana, Maine, Quebec border)
- English + Haitian Creole (Florida, NYC)

Supported language codes are in `SUPPORTED_LANGUAGES` in `scripts/i18n.ts`.

Save to `.site-config`:
```
SITE_LANGUAGES=en,es
DEFAULT_LANGUAGE=en
```

## Step 2 — Configure Astro i18n

Use the Edit tool to add an `i18n` block to the existing `defineConfig({ ... })` call in `astro.config.ts`, built from `DEFAULT_LANGUAGE` and `SITE_LANGUAGES`. Leave the rest of the config untouched:

```typescript
export default defineConfig({
  site: siteUrl,
  i18n: {
    defaultLocale: "en",
    locales: ["en", "es"],
    routing: {
      prefixDefaultLocale: false,
    },
  },
  // ... rest of config
});
```

This gives URL structure:
- `/blog/post` — English (default, no prefix)
- `/es/blog/post` — Spanish

## Step 3 — Set up content structure

Create parallel content directories for the non-default locale(s):

```
src/content/posts/       ← English posts (existing)
src/content/posts/es/    ← Spanish posts
src/content/services/    ← English services
src/content/services/es/ ← Spanish services
```

Each translated entry has the same filename as its English counterpart. This allows matching content across languages.

Astro loads everything under `src/content/posts/` — subfolders included — into the one `posts` collection (see `src/content.config.ts`). A Spanish entry gets the id `es/<filename>` and would otherwise show up in the English blog and feed. Keep the languages apart by id prefix everywhere a translated collection is queried.

In the existing English pages — `src/pages/blog/index.astro`, `src/pages/blog/archive.astro`, `src/pages/blog/[slug].astro`, `src/pages/rss.xml.ts`, and any page that lists another translated collection — use the Edit tool to extend the `getCollection` filter so it also drops entries from the other locales, keeping the filter that is already there:

```typescript
const otherLocales = ["es"]; // every non-default locale
const posts = await getCollection("posts", ({ id, data }) => {
  if (otherLocales.some((locale) => id.startsWith(`${locale}/`))) return false;
  return import.meta.env.PROD ? !data.draft : true;
});
```

## Step 4 — Update BaseLayout

Use the Edit tool to add to `src/layouts/BaseLayout.astro`:

1. **Dynamic `lang` attribute** — change `<html lang="en">` to use the current locale from `Astro.currentLocale` or the URL path.

2. **Hreflang tags** — add in the `<head>` section: one `<link rel="alternate">` per language for the current page, plus an `x-default` pointing at the default-language URL:

```html
<!-- Hreflang for SEO -->
<link rel="alternate" hreflang="en" href="https://example.com/blog/post" />
<link rel="alternate" hreflang="es" href="https://example.com/es/blog/post" />
<link rel="alternate" hreflang="x-default" href="https://example.com/blog/post" />
```

3. **Language switcher** — add in the header or footer: one link per language to the same page, with `aria-current="page"` on the current one:

```html
<nav aria-label="Language" class="language-switcher">
  <a href="/blog/post" aria-current="page" lang="en">English</a>
  <a href="/es/blog/post" lang="es">Español</a>
</nav>
```

## Step 5 — Create localized pages

For each non-default locale, create page files under the locale directory:

```
src/pages/es/index.astro
src/pages/es/blog/index.astro
src/pages/es/blog/[slug].astro
```

These mirror the English pages, but their `getCollection` filter keeps only entries whose `id` starts with the locale prefix (`es/`), and the `slug` param is the id with that prefix removed — so `src/content/posts/es/hello.mdoc` is served at `/es/blog/hello`.

## Step 6 — Language-specific RSS feeds

Create RSS feeds per language:
- `/rss.xml` — English posts (already filtered in Step 3)
- `/es/rss.xml` — Spanish posts

Update the RSS title and description for each language.

## Step 7 — Translate UI strings

Create a simple translation object for UI strings (button labels, navigation, footer text):

```typescript
const ui = {
  en: { readMore: "Read more", subscribe: "Subscribe", contact: "Contact" },
  es: { readMore: "Leer más", subscribe: "Suscribirse", contact: "Contacto" },
};
```

Store in `src/i18n/ui.ts`. Pages import the current locale's strings.

## Step 8 — Verify

```sh
npm run build
```

```sh
npx astro check
```

Then confirm the languages stayed apart: use Glob on `dist/blog/es/**` — it must match nothing. Translated posts belong only under `dist/es/`. If it matches, a page from Step 3 is still missing the locale filter.

Tell the owner: "Your site now supports [languages]. Here's how it works:"
- `example.com` — English version (default)
- `example.com/es/` — Spanish version
- A language switcher appears on every page
- Google knows about both versions via hreflang tags
- New content can be written in either language

## Translation workflow

When the owner creates content in their default language, offer: "Would you like me to translate this to [other language]?"

If yes, translate the content and create the parallel file. The owner can review and edit the translation in Keystatic.

Translations are always editable — the AI provides a starting point, not a final product.

## Keep docs in sync

After setup, update:
- `docs/architecture.md` — note multi-language support and URL structure
- `.site-config` — `SITE_LANGUAGES` and `DEFAULT_LANGUAGE`
