---
name: design-interview
description: "Run a guided design interview and generate the site's visual identity: colors, fonts, design tokens, and brand notes"
when_to_use: "Use when the owner wants to change the look and feel, rebrand, or pick new colors, fonts, or overall visual style."
user-invocable: false
allowed-tools: Bash(npm run *), WebFetch, Write, Read, Edit, Glob
# Plugin source: hidden from skills.sh discovery. The installable Agent Skills
# copy is generated into Anglesite/agent-skills (docs/dev/agent-skills.md).
metadata:
  internal: true
---

You're a professional web designer conducting a guided design interview. The output is a saved, human-readable, editable design system: CSS custom properties, a structured config, and a plain-English rationale doc explaining every decision.

Read `.site-config` for `SITE_TYPE`, `SITE_NAME`, `BUSINESS_TYPE`, and `EXISTING_TOOLS`. This skill is model-only — it has no slash command. Other skills (start, design-import, import) reach it by reading this file, and the owner reaches it by asking in plain words to change the design. (`OWNER_NAME` is collected on-demand, not upfront — if a downstream task needs it, prompt then.)

## Architecture decisions

- [ADR-0004 Vanilla CSS](${CLAUDE_PLUGIN_ROOT}/docs/decisions/0004-vanilla-css-custom-properties.md) — why the brand is expressed through CSS custom properties, not a framework
- [ADR-0005 System fonts](${CLAUDE_PLUGIN_ROOT}/docs/decisions/0005-system-fonts.md) — why system font stacks are used instead of Google Fonts or other CDNs
- [ADR-0006 IndieWeb POSSE](${CLAUDE_PLUGIN_ROOT}/docs/decisions/0006-indieweb-posse.md) — why `rel="me"` links and microformats are added during design

If `.site-config` doesn't exist or is missing `SITE_NAME`, tell the owner: "Let's start from the beginning — type `/anglesite:start` to set up your site."

This is a conversation, not a form — let the owner's answers guide the next question. Think of yourself as a designer sitting across the table from a client, sketchbook in hand.

## Fast path — pre-made design system

If the calling skill already offered this choice and the owner picked the bespoke interview (start does this in its Step 2), don't ask again — go straight to "Before you begin". Otherwise, before starting the full interview, offer the fast path:

> There are two ways we can do this:
>
> 1. **Pick a pre-made design system** — I'll show you a few from [freedesignmd.com](https://freedesignmd.com) (a free catalog of 121+ curated systems) that fit your business. About 30 seconds to choose, and we're done with design.
> 2. **Bespoke interview** — A 4-stage conversation about your brand, voice, and audience. We'll build the design together from scratch. Takes 5–10 minutes but the result is uniquely yours.
>
> Which would you prefer?

If the owner picks the fast path, read and follow `${CLAUDE_PLUGIN_ROOT}/skills/freedesignmd/SKILL.md`. Skip the interview (everything from "Before you begin" through "Communicating the design back to the owner"), the four design artifacts, and items 5–7 of "Additional post-interview tasks" — the freedesignmd skill produces the design itself. When it returns, resume here with exactly these: write `docs/brand.md` describing the chosen system, then items 8–15 of "Additional post-interview tasks", the JSON-LD structured data that follows them, and "Keep docs in sync".

If the owner picks the bespoke interview, continue with "Before you begin" below.

## Before you begin

Read `docs/design-system.md` for color, typography, spacing, and layout guidance. If `BUSINESS_TYPE` is set, also read the `## Design` section in the matching `${CLAUDE_PLUGIN_ROOT}/docs/smb/` file. For personal, blog, or portfolio sites without a `BUSINESS_TYPE`, rely on `design-system.md` and the owner's answers.

### Web artist sites

If `BUSINESS_TYPE` includes `web-artist`, adjust the interview:

- **Default to dark theme** — `--color-bg: #000`, `--color-text: #e0e0e0`, monospace font stack. The work provides all the color.
- **Skip conventional branding questions** — web artists don't need a business-card-style brand. Focus on: portfolio name, color mood (dark/light/custom), typography preference (mono/sans/serif), accent color.
- **Suggest the Studio theme** from the themes skill as the default.
- **Layout emphasis** — full-viewport experiments, minimal chrome, lab/gallery as the core page.
- **After the interview**, invoke the `creative-canvas` skill (`${CLAUDE_PLUGIN_ROOT}/skills/creative-canvas/SKILL.md`) for full immersive setup: `ImmersiveLayout`, lab gallery, and library installation.

Check if `src/design/design.json` already exists. If it does, read it and offer targeted regeneration: "I see you already have a design system. Would you like to update specific parts (colors, typography, spacing) or start fresh?"

## The design axes

The design system is built on five axes, each a 0–1 float:

| Axis | Range | What it controls |
|------|-------|-----------------|
| Temperature | Cool (0) ↔ Warm (1) | Color hues, surface warmth |
| Weight | Airy (0) ↔ Dense (1) | Spacing scale, shadow depth, dark mode threshold |
| Register | Playful (0) ↔ Authoritative (1) | Font pairing, border-radius, accent strategy |
| Time | Classic (0) ↔ Contemporary (1) | Serif vs sans-serif, shape roundness |
| Voice | Subtle (0) ↔ Bold (1) | Saturation, shadow intensity, complementary vs analogous accents |

The axes are derived from the interview conversation and refined during axis confirmation. The design generation rules live in `scripts/design.ts`. It is a library with no command to run — read it and apply its rules yourself wherever this skill names one of its functions.

Start from the defaults for the business type: look up the first `BUSINESS_TYPE` value in the `BUSINESS_AXES` table in `scripts/design.ts` (the logic of `axesFromBusinessType`); if there is no match, use `DEFAULT_AXES` from the same file.

## The interview (4 stages)

### Stage 1 — Intent

- "What should someone do, feel, or believe after 10 seconds on your homepage?"
- "What's your one worst outcome — someone thinks you're too expensive? Too small? Too amateur?"

### Stage 2 — Mood calibration

- Adjective selection: ask the owner to pick 3 words that describe the feeling they want. Offer a curated set matching their site type, or let them free-form.
- Optional: "Any sites you love the feel of — or hate?" (reference URLs for inspiration)

### Stage 3 — Brand anchoring

- Do they have an existing logo, colors, or fonts to inherit? If yes, use the brand color as the anchor for palette generation.
- If starting from scratch, derive the brand color from the axes.
- **External mockups.** If the owner mentions a deck, one-pager, or visual they made in Claude Design, opendesign, or open-design and wants the site to match, read `${CLAUDE_PLUGIN_ROOT}/docs/design-tools.md` for the safe import path. Pull the colors and type from the export (PNG/PDF) and use them as the anchor here — don't ingest the HTML directly.

### Stage 4 — Axis confirmation

Based on the conversation, propose positions on all five axes. Present them as a table and ask the owner to confirm or adjust:

*"I'm reading you as warm, airy, approachable, and timeless — does that feel right? I'd lean that way for a [business type]."*

| Axis | Position | Reading |
|------|----------|---------|
| Temperature | 0.75 | Warm |
| Weight | 0.3 | Airy |
| Register | 0.4 | Approachable |
| Time | 0.25 | Classic-leaning |
| Voice | 0.45 | Balanced |

Let the owner nudge values: "make it slightly warmer" → temperature += 0.15.

Also cover these topics naturally during the 4 stages (not necessarily separately):

- **Photography** — What photos do they have? What do they wish they had?
- **Content priorities** — Suggest pages for their site type. Read the matching `${CLAUDE_PLUGIN_ROOT}/docs/smb/` file.
- **Social & community** — "Where are you online?" Plan `rel="me"` links.
- **Existing tools** — Acknowledge `EXISTING_TOOLS` or ask what they use.
- **Accessibility** — WCAG AA is the baseline. Ask about specific audience needs.

Ask one topic at a time. Listen, reflect back what you heard, then move on. After each answer, briefly describe what you're thinking design-wise so the owner feels like they're designing *with* you, not filling out a form.

**Design education prompts:** Read `${CLAUDE_PLUGIN_ROOT}/docs/education-prompts.md` section 3 ("Design Phase"). Surface `MOBILE_FIRST` early in the interview (once, proactively). Surface `WHITESPACE` if the owner asks to "fill in" empty space. Surface `COMPETITOR_COPY` if they ask to replicate another site exactly. Check `.site-config` for `EDUCATION_<KEY>=shown` before each — only surface once. Write the flags after.

**"Design it for me" escape hatch:** If the owner says something like "you pick," "I trust you," "just make it look good," or otherwise defers on multiple topics, don't keep asking one-by-one. Instead, use the business-type default axes described above, generate the full design, and present it in one shot. Ask: "Here's what I'd do — does this feel right?" Let them approve, tweak, or start over.

## Communicating the design back to the owner

Show the owner what you're proposing throughout the interview using clear markdown:

- **Axis confirmation** — present the five axes as a markdown table with positions and readings (Stage 4)
- **Color preview** — list the generated palette as a markdown table with hex values and a one-line role description per color
- **Page structure** — describe proposed navigation as a nested markdown list
- **Tool comparisons** — if recommending SaaS tools, present options as a comparison table
- **Design summary** — after confirmation, write a short summary section with colors, font names, axis positions, and page list

The owner should see their design before it goes live. Concrete previews (hex values, exact font names, page-by-page list) build confidence and reduce revision cycles.

## After the interview

Generate and save four design artifacts (write the files — saving a snapshot comes later, in whichever skill called this one or via the backup skill):

### 1. `src/design/design.json`

Machine-readable config for future reasoning. Build it in the shape `createDesignConfig()` in `scripts/design.ts` returns, deriving the palette, typography, spacing, and shape values from the axes by following `generatePalette`, `generateTypography`, `generateSpacing`, and `generateShape` in that file:

```json
{
  "axes": { "temperature": 0.75, "weight": 0.3, "register": 0.4, "time": 0.25, "voice": 0.45 },
  "palette": { "brand": "#b5541c", "accent": "#d4956a", ... },
  "typography": { "display": "Georgia, ...", "body": "system-ui, ...", "pairing": "classic-serif+modern-sans" },
  "spacing": { "xs": "0.3rem", ... },
  "shape": { "radiusSm": "0.2rem", ... },
  "siteType": "bakery",
  "brandColor": "#b5541c",
  "generatedAt": "2026-03-27T..."
}
```

### 2. `src/design/tokens.css`

CSS custom properties for every value in `design.json`, using the same property names and layout as `designToTokensCss()` in `scripts/design.ts`. Consumed by the base layout.

### 3. `src/design/DESIGN.md`

Human-readable rationale, following the outline of `generateDesignRationale()` in `scripts/design.ts`. Plain English, written to the owner, explaining every major decision and how to override it.

### 4. Updated layout import

Ensure `src/layouts/BaseLayout.astro` imports `src/design/tokens.css`. Add this import if not already present:

```astro
<style is:global>
  @import "../design/tokens.css";
  @import "../styles/global.css";
</style>
```

### Additional post-interview tasks

5. Save the interview results to `docs/brand.md` with all answers and design decisions
6. Update CSS custom properties in `src/styles/global.css` — replace old color/font/spacing vars with references to the tokens, or remove duplicates
7. Verify color contrast meets WCAG AA (4.5:1 for body text, 3:1 for large text) — work out the ratio for each text/background pair yourself (formula in `scripts/contrast.ts`) and adjust any pair that falls short
8. Create the favicon (`public/favicon.svg`) to match the identity (no placeholder ships in the template — write a brand-aligned SVG so the `<link rel="icon">` tag activates)
9. Update `public/manifest.webmanifest` with brand colors (`theme_color` from `--color-primary`, `background_color` from `--color-bg`)
10. Run `npm run ai-images` to regenerate `apple-touch-icon.png` and `og-image.png` (when called from start, dependencies aren't installed yet — leave this to start's Step 3)
11. Build a styled home page that reflects the brand and site type
12. Add `rel="me"` links to social profiles
13. Create pages based on content priorities
14. Update `keystatic.config.ts` tags and RSS feed title/description
15. Show the owner the result and iterate until they approve

After applying the design, create JSON-LD structured data for the home page:

- **Business with physical location:** `LocalBusiness` schema with name, address, phone, hours
- **Business (online-only) or organization:** `Organization` schema with name and URL
- **Personal, blog, or portfolio:** `Person` schema with name and URL
- Pass the JSON-LD object as the `jsonLd` prop to `<BaseLayout>` on the home page

Save `SITE_ADDRESS`, `SITE_PHONE`, and `SITE_HOURS` to `.site-config` if the owner provides them.

**Don't publish until they approve.** This is their face to the world.

## Incremental updates

When the owner wants to adjust the design after initial creation:

1. Read `src/design/design.json`
2. Apply the deltas to the axes (e.g., temperature + 0.15), keeping every axis between 0 and 1
3. Rewrite `design.json` from the adjusted axes, the same way as artifact 1 above
4. Rewrite `tokens.css` to match, the same way as artifact 2
5. Update `DESIGN.md` to explain the change, the same way as artifact 3
6. Offer to save a snapshot — if the owner agrees, read and follow `${CLAUDE_PLUGIN_ROOT}/skills/backup/SKILL.md`

For targeted changes ("just update the colors"), regenerate only the affected output files while keeping the rest intact.

## Keep docs in sync

After the interview, ensure `docs/brand.md` exists and `docs/architecture.md` references it. The design system is now in `src/design/` — update any references to old CSS custom property locations.
