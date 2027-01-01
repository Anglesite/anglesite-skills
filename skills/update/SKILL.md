---
name: update
description: "Update site dependencies and template files to the latest version"
when_to_use: "Use when the owner asks to update the site, get the latest Anglesite features, or fix outdated dependencies or security warnings."
allowed-tools: Bash(bash *), Bash(npm run *), Bash(npm install *), Bash(npm outdated *), Bash(npm audit *), Bash(npx astro check), Bash(git status *), Bash(git rev-parse *), Bash(git checkout draft), Bash(git checkout -b draft), Bash(git add *), Bash(git commit *), Bash(git restore *), Write, Read, Glob, Edit
disable-model-invocation: true
# Plugin source: hidden from skills.sh discovery. The installable Agent Skills
# copy is generated into Anglesite/agent-skills (docs/dev/agent-skills.md).
metadata:
  internal: true
---

Update the owner's site to the latest Anglesite template and dependencies. This is the ongoing maintenance command — safe, incremental, and explained in plain English.

Read `EXPLAIN_STEPS` from `.site-config`. If `true` or not set, explain before every tool call that will trigger a permission prompt — tell the owner what you're about to do and why. If `false`, proceed without pre-announcing tool calls.

## Step 0 — Check current state

Read `.site-config` and confirm the site was scaffolded with Anglesite (`ANGLESITE_VERSION` should be present). If `ANGLESITE_VERSION` is missing, the site predates version tracking — tell the owner: "This is your first update — I'll set up version tracking so future updates are even smoother." Proceed normally; the script will treat the site as version `0.0.0`.

Run a baseline build to make sure the site is healthy before making changes:

```sh
npm run build
```

If the build fails, stop and fix it first. Don't update a broken site — tell the owner: "Let's fix this build issue before updating. You can run `/anglesite:check` to diagnose it."

### Safety snapshot

Before changing anything, save the site exactly as it is so the update can be undone. Tell the owner: "First I'll save a snapshot of your site as it is right now, so we can go back if anything goes wrong."

Check which branch is active — the owner's work lives on `draft`, and this skill never commits to `main`:

```sh
git rev-parse --abbrev-ref HEAD
```

If it isn't `draft`, switch to it:

```sh
git checkout draft
```

If that fails because `draft` doesn't exist yet, create it:

```sh
git checkout -b draft
```

Then check for unsaved work:

```sh
git status --porcelain
```

If the output is empty, the last saved snapshot is already the restore point — skip the commit. Otherwise commit everything:

```sh
git add -A
```

```sh
git commit -m "Pre-update snapshot — YYYY-MM-DD"
```

Replace `YYYY-MM-DD` with today's date. Don't push — Step 6 saves the finished update.

**To undo the update** (any time before Step 6), stage everything so newly added files are included:

```sh
git add -A
```

Restore the snapshot:

```sh
git restore --source=HEAD --staged --worktree -- .
```

Then reinstall the packages the snapshot expects:

```sh
npm install
```

To undo a single changed file instead, run `git restore --source=HEAD --staged --worktree -- <path>` with that file's path.

## Step 1 — Compare template files

Run the update comparison script to see what's changed between the site and the latest template:

```sh
bash "${CLAUDE_PLUGIN_ROOT}/scripts/update.sh" .
```

The script outputs a categorized file list:

- `A path` — **New file** in the template that the site doesn't have yet. Safe to add.
- `= path` — **Identical** to the template. Already up to date. Nothing to do.
- `M path` — **Modified** — the site's version differs from the template. Could be a user customization, a template improvement, or both. Needs careful review.

Parse the output and group files by category.

## Step 2 — Apply safe updates

### New files (`A`)

Add all new template files to the site. These are files that didn't exist when the site was scaffolded — new scripts, docs, or config improvements.

For each new file, copy it from the template:
- Read the file from `${CLAUDE_PLUGIN_ROOT}/template/<path>`
- Write it to `./<path>` in the site directory

Tell the owner what was added: "I've added [N] new files that weren't in your original setup — [brief description of what they do]."

### Modified files (`M`)

This is the careful part. For each modified file, determine whether the difference is:

1. **User customization** — The owner (or their agent) changed this file on purpose. Examples: `src/styles/global.css` (brand colors), `src/layouts/BaseLayout.astro` (custom layout), `src/pages/*.astro` (custom pages), content files in `src/content/`.

2. **Outdated template code** — The file hasn't been touched by the owner but differs because the template was improved. Examples: `scripts/setup.ts`, `scripts/check-prereqs.ts`, `docs/workflows/*.md`.

3. **Both** — The template improved AND the owner customized the file.

To tell the difference:

- Read both versions (template and site)
- Look at the nature of the changes:
  - Brand colors, business name, content, custom pages → user customization
  - Bug fixes, new features, dependency updates, tooling improvements → template update
  - If it's a mix, identify which parts are which

**Rules for modified files:**

| File type | Action |
|---|---|
| `src/styles/global.css` | **Never overwrite.** Contains brand colors and custom styles. If the template added new utility classes or fixed a bug, add only those specific changes. |
| `src/layouts/*.astro` | **Merge carefully.** Preserve the owner's structure. Add new template features (accessibility improvements, meta tags) without replacing custom layout. |
| `src/pages/*.astro` | **Never overwrite.** These are the owner's pages. Only update if the page is completely unmodified from the template. One exception: a `src/pages/search.astro` that loads `/pagefind/pagefind-ui.js` never shows a search box. Replace it with the template's page, and carry over any text or styling the owner added. |
| `src/content.config.ts` | **Merge carefully.** Keep the owner's collections and fields. One change is required: older copies read a date with `dateString()` or `z.string().transform((str) => new Date(str))`. Both refuse a date that the editor saved, and the build stops. Replace them with `dateField()` from the template. |
| `src/content/**` | **Never overwrite.** This is the owner's content. |
| `scripts/*.ts` | **Safe to update** unless the owner has customized them (rare). Replace with template version. |
| `docs/**` | **Safe to update.** These are reference docs. Replace with template version. But preserve `docs/brand.md`, `docs/architecture.md`, and any other site-specific docs. |
| `package.json` | **Merge dependencies.** Don't replace the whole file — update `dependencies` and `devDependencies` versions to match the template. Preserve any packages the owner added. Add each `ai-*` entry of the template's `scripts` that the site does not have. Two entries of older sites scan the previous build and then publish a new one: if `predeploy` is exactly `tsx scripts/pre-deploy-check.ts`, replace it and `deploy` with the template's entries, so the scan reads the build that goes online. If the owner changed either entry, keep their additions but put the scan after the build and before the publish command. |
| `worker/webmention-inbox.js`, `worker/webmention-photo.js`, `worker/site-entry.js` | **Safe to update** unless customized. Update all three together: they decide which replies from other websites show on the site. The current version shows only replies that the owner approved; replies that already show stay. Photos of people who reply show for replies that arrive after the update. |
| `astro.config.ts` | **Merge carefully.** The owner may have added integrations. Update template portions, preserve additions. Three template settings are required — add each if missing, whatever else the owner changed: (1) `session: { driver: sessionDrivers.lruCache() }` in `defineConfig`, with `sessionDrivers` added to the `astro/config` import — without it the Cloudflare adapter adds a `SESSION` KV binding that duplicates every `kv_namespaces` entry in `wrangler.jsonc`, and Wrangler refuses to run once any KV namespace is bound; (2) the sitemap `filter` that skips `/ab/` pages (A/B variant pages); (3) the `pagefind()` entry that `SEARCH_ENABLED` turns on, with its `astro-pagefind` import (replace a bare `pagefind()` entry with it). If the site has `SEARCH_ENABLED=true`, also run `npm run ai-csp` after `scripts/` is updated: search needs `'wasm-unsafe-eval'` in the Content Security Policy. |
| `wrangler.jsonc` | **Merge carefully — never overwrite.** It holds the owner's Worker `name`, `SITE_URL`, and every binding id the skills filled in (KV, D1, R2, queues). Preserve all of those, including blocks the owner's site has uncommented, and apply only additive template changes. The required addition is the `run_worker_first` array inside the `assets` block, copied exactly from `${CLAUDE_PLUGIN_ROOT}/template/wrangler.jsonc` (`"/*"` plus the `!` exclusions for build output, images, fonts, and static file types) — without `"/*"` Cloudflare serves built pages directly and `worker/site-entry.js` (membership gate, A/B routing, consent geo) never sees them; without the exclusions every image invokes the Worker and counts toward the plan's daily request limit. Add it if the `assets` block has no `run_worker_first`. If the site has the older two-entry form `["/*", "!/_astro/*"]`, replace it with the template's list; leave any other owner-edited value alone. Also copy over any commented-out binding blocks the template added (e.g. the `EXPERIMENTS` / `ANALYTICS` block) when the site has neither the commented nor the live form. Tell the owner the site needs a redeploy for the change to take effect. |
| `keystatic.config.ts` | **Merge carefully.** The owner may have added or modified content collections. Update template portions, preserve additions. |
| `worker/*.toml` | **Merge carefully.** The owner has pasted real ids into these (KV namespace ids, D1 `database_id`, account names, `SITE_DOMAIN`, etc.) — never overwrite. Read both versions, preserve every owner-supplied value, and apply only the additive template changes. The current required additions are: (1) an `[observability]` block (`enabled = true`, `head_sampling_rate = 1.0`) right after `compatibility_date` — add it if missing; (2) in `wrangler.toml`, `review-wrangler.toml`, and `forms-wrangler.toml`, the `[[send_email]]` block with `name = "EMAIL"` — add it if missing, together with the matching `worker/*-worker.js` from the template. Older copies of those Workers send through MailChannels, which [stopped accepting mail from Workers](https://support.mailchannels.com/hc/en-us/articles/26814255454093-End-of-Life-Notice-Cloudflare-Workers) in 2024, so their forms deliver nothing. Before you redeploy one of them, follow `${CLAUDE_PLUGIN_ROOT}/docs/form-email.md` with the owner. If the file is otherwise identical to the template apart from owner-supplied ids, that's expected; don't flag it. Tell the owner the worker needs a redeploy for changes to take effect. |
| `.github/workflows/deploy.yml` | **Merge carefully.** The `Build` step of older copies runs `npm run build` and publishes with no scan. Replace that step with the template's `Build and scan` step. |
| `.gitignore` | **Append only.** Add new entries from the template without removing existing ones. |
| Config files (`tsconfig.json`, etc.) | **Safe to update** unless customized. |

For each modified file you update, keep a note of what changed for the summary.

For files you skip (user customizations), note them too — the owner should know what was left alone and why.

## Step 3 — Update dependencies

Check for outdated packages:

```sh
npm outdated
```

Update dependencies to match the template's `package.json` versions:

```sh
npm install
```

If the template has newer dependency versions than the site, update them. For each package:

```sh
npm install package@version
```

Use the exact versions from the template's `package.json` (`${CLAUDE_PLUGIN_ROOT}/template/package.json`), not `@latest` — the template versions are tested together.

After updating, check for security issues:

```sh
npm audit
```

If `npm audit` finds vulnerabilities, try `npm audit fix`. Report anything that can't be auto-fixed.

## Step 4 — Verify the build

Run the full build to make sure nothing broke:

```sh
npx astro check
```

```sh
npm run build
```

If the build fails after updates:
1. Read the error message carefully
2. Identify which update caused the break
3. Revert that specific change with the single-file `git restore` command from "Safety snapshot" in Step 0 (for a dependency, restore `package.json` and `package-lock.json`, then run `npm install`). If you can't isolate the cause, undo the whole update with the full restore sequence from the same section.
4. Tell the owner what happened and why that file was left at its current version
5. Re-run the build to confirm it passes

## Step 5 — Stamp the new version

Update `ANGLESITE_VERSION` in `.site-config` to the current plugin version. Read the version from `${CLAUDE_PLUGIN_ROOT}/package.json`.

Use the **Edit tool** to update `.site-config` — read the current contents and replace the `ANGLESITE_VERSION` line (add it if it's missing), leaving every other line as it is.

In the same edit, update the maintenance log: set `MAINTENANCE_QUARTERLY_LAST` to today's date in `YYYY-MM-DD` format, and also refresh `MAINTENANCE_MONTHLY_LAST` (running `/anglesite:update` exercises the build and dependency checks that the monthly health pass would cover). If today is on or after the existing `MAINTENANCE_ANNUAL_LAST` plus 365 days — or if `MAINTENANCE_ANNUAL_LAST` is missing — also stamp `MAINTENANCE_ANNUAL_LAST` and walk the owner through the annual checklist yourself (see `docs/webmaster.md` → "Annually"). The owner should never be asked to read a doc; you read it and surface concrete recommendations:

- **Domain renewal** — read `SITE_DOMAIN` from `.site-config`. Remind the owner to check when the registration renews (Cloudflare emails reminders, but flag it now) — the date is in their Cloudflare dashboard under Domain Registration.
- **Design refresh** — ask: "It's been a year since the site went up. Has the business changed in any way that should be reflected on the site — new services, new audience, new brand colors?"
- **Costs** — list the paid tools currently configured in `.site-config` (e.g., `BOOKING_PROVIDER`, `ECOMMERCE_PROVIDER`, `NEWSLETTER_PROVIDER`) and ask: "Are you still using each of these? I can wire down anything you've stopped using."
- **Map listings** — ask: "Quick check — are your Google, Apple, and OpenStreetMap business listings still claimed and accurate? If anything's changed (hours, address, phone), I can help update them."

Frame it as a short conversation, not homework. See `docs/webmaster.md` → Maintenance schedule for what each stamp covers.

## Step 6 — Save a snapshot

Commit the finished update to `draft` (the branch Step 0 switched to):

```sh
git add -A
```

```sh
git commit -m "Update: Anglesite <old-version> → <new-version>"
```

Replace `<old-version>` and `<new-version>` with the actual versions from the comparison output.

## Step 7 — Report to the owner

Present a plain-English summary. No file paths, no package names, no version numbers in isolation. Translate everything into what it means for their site.

**Template:**

"I've updated your website from version [old] to [new]. Here's what changed:

**Added:**
- [Description of new files and what they do]

**Updated:**
- [Description of template improvements applied]
- [Description of dependency updates and why they matter]

**Left alone (your customizations):**
- [Files that were skipped because the owner customized them]

**Security:**
- [npm audit results — clean or what was fixed]

Your site builds successfully and everything looks good. Want me to deploy the update?"

If nothing meaningful changed (site was already up to date), keep it short: "Your site is already up to date — no changes needed."

## Keep docs in sync

If template docs were updated, the site's `docs/` directory may have new or updated workflow guides. Mention this to the owner: "I also updated your documentation with the latest guides."
