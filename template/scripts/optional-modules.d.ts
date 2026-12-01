/**
 * Ambient declarations for modules the scripts load with `await import()`
 * but whose types aren't installed.
 *
 * - `pa11y`, `playwright`, `@axe-core/playwright` are optional: the
 *   accessibility audit installs them on demand and skips a scanner when its
 *   package is missing (see `a11y-audit.ts`).
 * - `qrcode` and `wawoff2` ship no type declarations; their call sites
 *   narrow the result themselves.
 *
 * Declaring them here keeps `astro check` clean on a fresh scaffold without
 * adding `@types/*` packages to every site.
 */
declare module "pa11y";
declare module "playwright";
declare module "@axe-core/playwright";
declare module "qrcode";
declare module "wawoff2";
