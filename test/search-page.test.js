import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const searchPage = readFileSync(
  join(__dirname, '..', 'template', 'src', 'pages', 'search.astro'),
  'utf-8',
);

const astroConfig = readFileSync(
  join(__dirname, '..', 'template', 'astro.config.ts'),
  'utf-8',
);

describe('search.astro', () => {
  it("uses astro-pagefind's search component, with its file extension", () => {
    // The package exports "./components/*", so the bare name doesn't resolve.
    expect(searchPage).toContain('from "astro-pagefind/components/Search.astro"');
  });

  it('does not import pagefind-ui.js as a module', () => {
    // It is an IIFE that sets window.PagefindUI and exports nothing, so
    // `(await import(…)).PagefindUI` is undefined and no search box appears.
    expect(searchPage).not.toContain('pagefind-ui.js');
  });

  it('has no inline script — the site CSP blocks them', () => {
    expect(searchPage).not.toMatch(/<script\s[^>]*is:inline[^>]*>/);
  });

  it('turns off the blob: web worker, which the site CSP blocks', () => {
    expect(searchPage).toContain('"no-worker": true');
  });

  it('shows the box only when search is set up', () => {
    expect(searchPage).toContain('SEARCH_ENABLED');
    expect(searchPage).toMatch(/\{searchEnabled \? \(/);
  });

  it('includes a noscript fallback', () => {
    expect(searchPage).toMatch(/<noscript>/);
  });

  it('themes the search box with site design tokens', () => {
    expect(searchPage).toContain('--pf-outline-focus: var(--color-primary)');
    expect(searchPage).toContain('--pf-text: var(--color-text)');
    expect(searchPage).toContain('--pf-background: var(--color-bg)');
  });

  it('sets the theme variables on .site-search, not :root (Astro scoping)', () => {
    // :root in a scoped <style> becomes :root[data-astro-cid-xxx] which never
    // matches because <html> is rendered by BaseLayout without this scope hash.
    expect(searchPage).not.toMatch(/:root\s*\{[^}]*--pf-/s);
    expect(searchPage).toMatch(/\.site-search\s*\{[^}]*--pf-/s);
  });
});

describe('astro.config.ts search index', () => {
  it('builds the index when SEARCH_ENABLED is true, and not in dev', () => {
    expect(astroConfig).toContain('import pagefind from "astro-pagefind"');
    expect(astroConfig).toContain(
      '...(!isDev && readConfig("SEARCH_ENABLED") === "true" ? [pagefind()] : [])',
    );
  });
});
