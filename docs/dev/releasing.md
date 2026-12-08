# Releasing

## Version management

Versions must stay in sync across three files:
- `package.json`
- `.claude-plugin/plugin.json`
- `template/package.json`

Use `bin/release.ts` (`pnpm tsx bin/release.ts patch`) to bump all at once. It also bumps the version recorded in `template/package-lock.json` (otherwise the next `npm install` in the template rewrites it), then commits the bump on a `release/v<version>` branch cut from `origin/main`, pushes it, opens a PR (needs `gh`), then switches back to your branch and deletes the local release branch. **Merging that PR publishes the release**: `release.yml` sees the version change on `main`, tags the merge commit `v<version>`, and creates the GitHub release. Don't push to `main` or push tags by hand. It skips npm lockfiles that don't exist, and `tests/release.test.ts` asserts each one present matches its `package.json`. The root `pnpm-lock.yaml` doesn't record the package's own version, so it needs no bump.

## CI/CD

**`.github/workflows/test.yml`** — Runs on PRs and pushes to `main`:
1. Verifies skill registry is up to date (`pnpm registry` + git diff check)
2. Runs the full test suite (`pnpm test`)

**`.github/workflows/release.yml`** — Triggered when a push to `main` changes `.claude-plugin/plugin.json` (a merged release PR), on a manually pushed `v*` tag, or by `workflow_dispatch` (re-releases the version on `main`):
1. Verifies version consistency across all manifests; on a `main` push, skips if that version's release already exists
2. Runs `scripts/pack-plugin.sh` to build plugin ZIP
3. Creates the GitHub Release with the ZIP artifact, creating the `v<version>` tag on the released commit if it doesn't exist

## Security hooks

The `hooks/hooks.json` defines a PreToolUse hook that runs `scripts/pre-deploy-check.sh` before any Bash tool use. It enforces four mandatory scans before deploying to `main`:
1. **PII scan** — emails, phone numbers (configurable allowlist via `PII_EMAIL_ALLOW` in `.site-config`)
2. **Token scan** — exposed API keys and secrets
3. **Third-party script scan** — blocks unauthorized external JS
4. **Keystatic admin route scan** — ensures CMS admin is not publicly exposed
