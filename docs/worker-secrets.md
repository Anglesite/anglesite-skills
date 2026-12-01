# Setting Worker secrets

`npx wrangler secret put NAME` prompts for the value on stdin. The shell Claude
runs commands in is not interactive, so neither Claude nor the owner can answer
that prompt. Set secrets from a file with `wrangler secret bulk` instead.

`<config>` below is the Worker's wrangler config (e.g. `worker/wrangler.toml`).
For the main site Worker (`wrangler.jsonc` at the project root), omit
`--config <config>` from every command.

1. **Deploy the Worker first.** Secrets attach to an existing Worker:

   ```sh
   npx wrangler deploy --config <config>
   ```

2. **Collect the values.** Reuse anything already in `.site-config` or given
   earlier in the conversation. Ask the owner in chat only for what is missing,
   framed by what it is for.

3. **Write the values** to `worker/.env.secrets.json` with the Write tool. The
   file is covered by the `.env.*` rule in `.gitignore`:

   ```json
   { "FIRST_SECRET": "value", "SECOND_SECRET": "value" }
   ```

4. **Upload them:**

   ```sh
   npx wrangler secret bulk worker/.env.secrets.json --config <config>
   ```

5. **Empty the file** straight away — also when step 4 failed — by overwriting
   it with `{}` using the Write tool.

6. **Verify** every name is listed before moving on:

   ```sh
   npx wrangler secret list --config <config>
   ```

Never put a secret value in a shell command, a commit, `.site-config`, or a
message back to the owner. Secrets take effect immediately; no redeploy is
needed after step 4.
