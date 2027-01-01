# Using Cloudflare MCP tools

Skills prefer Cloudflare's MCP tools for provisioning and lookups because they
return resource ids directly. Anglesite does not ship a Cloudflare MCP server:
the owner gets one from their Claude setup (the claude.ai Cloudflare connector,
Cloudflare's own plugin, or a server they configured), so the tool's full name
differs from one install to the next.

## Finding a tool

An MCP tool's full name is `mcp__<server>__<tool>`. Only the `<tool>` suffix is
stable, so skills name tools by suffix alone — for example `kv_namespace_create`.

1. Look through the tools available in this session for one whose name ends in
   `__<tool>` (e.g. `…__kv_namespace_create`) and comes from a Cloudflare server.
2. **Found** — call it by the full name exactly as listed.
3. **Not found** — use the fallback the skill gives for that step (usually an
   `npm run ai-worker -- cf …` command). Never guess a server prefix or call a name that is
   not in the session's tool list.

A Cloudflare server that offers only general `search` / `execute` tools does not
have the named tool; treat that as "not found" and use the fallback.

These tools are not pre-approved by the skill, because the server prefix cannot
be known in advance. The owner may see a permission prompt the first time each
one is used — say what you are about to do and why before calling it.

## Choosing the account

Owners often have more than one Cloudflare account. The site's account is
`CLOUDFLARE_ACCOUNT_ID` in `.site-config` (saved by `/anglesite:deploy`).

- **To list accounts:** call `accounts_list` if it is available. Otherwise run
  `npx cf accounts list`, which prints each account's `name` and `id`.
- **To act on the site's account:** if `set_active_account` is available, call it
  once with `CLOUDFLARE_ACCOUNT_ID` before other Cloudflare tools. If it is not,
  pass `account_id: <CLOUDFLARE_ACCOUNT_ID>` on every Cloudflare tool call that
  accepts it.
- If `CLOUDFLARE_ACCOUNT_ID` is not set yet, run `/anglesite:deploy` first, or
  ask the owner which account to use and save their answer.

Never create a resource without knowing which account it will land in.
- **The `cf` fallback** uses the site's account by itself. `npm run ai-worker --
  cf <worker> <command>` runs [`cf`](https://developers.cloudflare.com/cf/) in
  that Worker's folder, where the config names the account. Plain `npx cf` in
  the site folder does not know it.

## Finding a `cf` command

Cloudflare's own pages often show only Wrangler commands. Sites made with
Anglesite don't have Wrangler. Find the `cf` command in the
[Wrangler to `cf` reference](https://developers.cloudflare.com/cf/wrangler/reference/),
or search for it with a plain description of the task:

```sh
npx cf cli search "create a KV namespace"
```

Add `--dry-run` to see the request without sending it.
