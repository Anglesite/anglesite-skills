import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const layout = readFileSync(
  join(__dirname, '..', 'template', 'src', 'layouts', 'BaseLayout.astro'),
  'utf-8',
);

describe('BaseLayout.astro', () => {
  it('does not hardcode "My Website" in the header', () => {
    expect(layout).not.toContain('>My Website<');
  });

  it('reads SITE_NAME from .site-config', () => {
    expect(layout).toMatch(/SITE_NAME/);
  });

  it('uses the site name variable in the header link', () => {
    // The header should use a variable, not a string literal
    expect(layout).toMatch(/<a[^>]*class="p-name u-url"[^>]*>\{[^}]*\}/);
  });

  it('always emits og:image meta tag (unconditional)', () => {
    // og:image should NOT be wrapped in a conditional — it always renders
    expect(layout).toMatch(/<meta property="og:image" content=\{ogImage\}/);
    expect(layout).not.toMatch(/\{ogImage &&.*og:image/);
  });

  it('resolves per-page OG image path from slug', () => {
    // The resolveOgImage function should reference /images/og/ directory
    expect(layout).toContain('/images/og/');
  });

  it('injects the Cloudflare Web Analytics beacon when CF_WEB_ANALYTICS_TOKEN is set', () => {
    // Workers Static Assets does not auto-inject the beacon — the layout must do it.
    expect(layout).toMatch(/CF_WEB_ANALYTICS_TOKEN/);
    expect(layout).toContain('static.cloudflareinsights.com/beacon.min.js');
    expect(layout).toContain('data-cf-beacon');
  });

  it('gates IndieWeb discovery links on per-endpoint .site-config flags', () => {
    expect(layout).toMatch(/INDIEWEB_INDIEAUTH/);
    expect(layout).toMatch(/INDIEWEB_MICROPUB/);
    expect(layout).toMatch(/INDIEWEB_WEBMENTION/);
  });

  it('emits all five IndieWeb discovery link rels', () => {
    expect(layout).toContain('rel="indieauth-metadata"');
    expect(layout).toContain('rel="authorization_endpoint"');
    expect(layout).toContain('rel="token_endpoint"');
    expect(layout).toContain('rel="micropub"');
    expect(layout).toContain('rel="webmention"');
  });

  it('uses indieauthPaths variables for IndieAuth hrefs instead of hardcoded strings', () => {
    expect(layout).toContain('href={indieauthPaths.metadata}');
    expect(layout).toContain('href={indieauthPaths.authorization}');
    expect(layout).toContain('href={indieauthPaths.token}');
  });

  it('tries to import @dwk/indieauth for resolved config', () => {
    expect(layout).toContain('@dwk/indieauth');
  });
});

describe('KioskLayout.astro', () => {
  const kiosk = readFileSync(
    join(__dirname, '..', 'template', 'src', 'layouts', 'KioskLayout.astro'),
    'utf-8',
  );

  it('injects the Cloudflare Web Analytics beacon when CF_WEB_ANALYTICS_TOKEN is set', () => {
    expect(kiosk).toMatch(/CF_WEB_ANALYTICS_TOKEN/);
    expect(kiosk).toContain('static.cloudflareinsights.com/beacon.min.js');
  });

  it('applies its stylesheets to the page in the slot, not only to its own elements', () => {
    expect(kiosk).toMatch(/<style is:global>\s*@import "\.\.\/styles\/global\.css";\s*@import "\.\.\/styles\/kiosk\.css";/);
  });
});

describe('ImmersiveLayout.astro', () => {
  const immersive = readFileSync(
    join(__dirname, '..', 'template', 'src', 'layouts', 'ImmersiveLayout.astro'),
    'utf-8',
  );

  it('injects the Cloudflare Web Analytics beacon when CF_WEB_ANALYTICS_TOKEN is set', () => {
    expect(immersive).toMatch(/CF_WEB_ANALYTICS_TOKEN/);
    expect(immersive).toContain('static.cloudflareinsights.com/beacon.min.js');
  });
});
