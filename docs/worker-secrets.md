# Setting Worker secrets

The shell Claude runs commands in is not interactive, so neither Claude nor the
owner can type a value at a prompt. Set secrets from a file instead.

`<worker>` below is the Worker's folder name in `worker/`: `contact`, `forms`,
`subscribe`, `membership`, `ecommerce`, `review`, or `site` for the website.

1. **Deploy the Worker first.** Secrets attach to an existing Worker:

   ```sh
   npm run ai-worker -- deploy <worker>
   ```

   The site Worker is published with `npm run deploy` instead.

2. **Collect the values.** Reuse anything already in `.site-config` or given
   earlier in the conversation. Ask the owner in chat only for what is missing,
   framed by what it is for.

3. **Write the values** to `worker/.env.secrets.json` with the Write tool. The
   file is covered by the `.env.*` rule in `.gitignore`:

   ```json
   { "FIRST_SECRET": "value", "SECOND_SECRET": "value" }
   ```

4. **Save them:**

   ```sh
   npm run ai-worker -- secrets <worker> worker/.env.secrets.json
   ```

   The command empties the file, also when it fails, and then lists the names of
   all the Worker's secrets. Check that every name is there before moving on. If
   it failed, write the file again and retry.

To see the names later, run the same command without a file. Cloudflare never
shows a stored value again.

Never put a secret value in a shell command, a commit, `.site-config`, or a
message back to the owner. Secrets take effect immediately; no redeploy is
needed after step 4.
