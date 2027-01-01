# Move a site from Wrangler to `cf`

Sites made before this version of Anglesite publish with Cloudflare's older
command, Wrangler. New sites use [`cf`](https://developers.cloudflare.com/cf/wrangler/),
which covers all of Cloudflare with one sign-in. `/anglesite:update` does the
move. The owner keeps the same website, address, data, and passkeys.

Cloudflare has its own `cf migrate`. Don't use it here: it doesn't know the
site's other Workers, and it leaves the passkey store for someone to convert by
hand.

Tell the owner: "Your site still publishes with Cloudflare's older tool. I'll
move it to the new one. Your live site doesn't change until you say so, and I
can undo this up to that point."

## 1. See if the site can move

```sh
node "${CLAUDE_PLUGIN_ROOT}/scripts/migrate-to-cf.mjs" check .
```

- **"There is nothing to move."** Go back to the update.
- **"It can move to cf."** Continue.
- **"What stops the move"** Settle each line first:
  - *A page or action runs on a server for each visit.* The new setup publishes
    finished pages. If the page can be built ahead, change it. If not, leave the
    site on Wrangler, tell the owner why, and continue the update without the
    move. Skip every template change that belongs to `cf` (see "Stay on Wrangler").
  - *A setting has no automatic equal.* Look it up in the
    [Wrangler to `cf` reference](https://developers.cloudflare.com/cf/wrangler/reference/).
    If it has an equal, add `--by-hand <setting>` to the command in step 2, and
    add the setting to the new file afterwards. A Durable Object of the owner's
    own needs an entry in `exports` with
    [the storage that it already uses](https://developers.cloudflare.com/cf/wrangler/migrate/#durable-objects).
    The wrong storage type stops the publish.
  - *Two different Cloudflare accounts.* Ask the owner which account the live
    site is in, and correct the wrong line. Don't guess.
  - *Files that are not committed.* Make the safety snapshot.

## 2. Convert the settings

```sh
node "${CLAUDE_PLUGIN_ROOT}/scripts/migrate-to-cf.mjs" convert .
```

This changes files on this computer only. Each Worker gets a
`worker/<name>/cloudflare.config.ts` with the names, ids, and settings of its
Wrangler file, and the Wrangler files go away (git keeps them). Do each item
under "Left to do by hand" now.

## 3. Bring the code up to date

Replace these files with the template's versions. They belong together with the
new settings:

- `worker/*.js` and every file in `scripts/`. If the owner changed one, merge
  instead. `worker/site-entry.js` must come from this version: the older one
  can't find the passkey store.

Then bring the packages to the versions that were tested together:

1. In `package.json`, set every package that the template also has to the
   template's version, and take the template's `overrides` and `engines`. Keep
   the packages that the owner added.
2. Replace `package-lock.json` with the template's. The next command adds the
   owner's own packages to it. Without this, npm can pick newer versions that
   nobody tested, and `npx astro check` can fail.


```sh
npm install
```

## 4. Compare the new settings with the old ones

Do this before you commit anything:

```sh
node "${CLAUDE_PLUGIN_ROOT}/scripts/migrate-to-cf.mjs" verify .
```

Correct every difference it names. Don't continue until it says that the
settings match. Add what you did by hand in step 2 to your own check: the script
can't see those.

Then go on with the update at its Step 1. The packages are done, so skip the
versions in its Step 3. The site may not build until the update has added the
template's new files, so its build check comes later. After that check, also
run:

```sh
npm run deploy -- --dry-run
```

It builds, scans, and lists what would be published. It publishes nothing.

## 5. Publish

Only publish when the owner asks for it. `cf` keeps its own sign-in, so the
first time needs one:

```sh
npx cf auth login
```

Then publish with `/anglesite:deploy`. The secrets that are stored on Cloudflare
stay there.

Check the live site right after: the home page, the contact form, signing in
with a passkey, and each feature that the owner uses.

The other Workers (contact form, newsletter, membership, store) keep running as
they are. They need a new publish only when something about them changes.

If the site publishes from GitHub, the move also changed
`.github/workflows/deploy.yml`. The `CLOUDFLARE_API_TOKEN` and
`CLOUDFLARE_ACCOUNT_ID` secrets there stay the same.

## The way back

**Before the first publish with `cf`:** restore the safety snapshot, as
`/anglesite:update` describes. Nothing on Cloudflare has changed.

**After it:** the snapshot needs one change before it can publish again, because
Cloudflare [doesn't accept the old `migrations` list any more](https://developers.cloudflare.com/durable-objects/reference/durable-objects-migrations/#migrate-from-the-legacy-migrations-flow).

1. Restore the files from the commit before the move.
2. In `wrangler.jsonc`, replace the whole `migrations` list with this:

   ```jsonc
   "exports": { "WebAuthnObject": { "type": "durable-object", "storage": "sqlite" } }
   ```

3. Run `npm install --save-dev wrangler@latest`. Older versions don't know `exports`.
4. Publish with `npm run deploy`.

Never delete the site's Worker on Cloudflare to start again. The passkeys are
stored in it.

## Stay on Wrangler

A site can wait. Its `npm run deploy` still publishes with Wrangler. While it
waits:

- Skills that set up something on Cloudflare don't work on it. They ask for this
  move first.
- In an update, leave these as they are: `worker/`, `scripts/worker.ts`,
  `wrangler.jsonc`, `astro.config.ts`, the `preview` and `deploy` scripts, the
  Cloudflare packages in `package.json`, and `.github/workflows/deploy.yml`.

## Sites with no `wrangler.jsonc`

There is nothing to convert. The update adds the new files. If such a site is
live on Cloudflare Pages, its first publish makes a new copy next to the live
one, and visitors see no change until
[the address moves to the new copy](https://developers.cloudflare.com/workers/static-assets/migration-guides/migrate-from-pages/).
