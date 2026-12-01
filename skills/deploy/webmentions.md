# Step 2a-webmention — Send webmentions (conditional on Webmention being enabled)

Read `INDIEWEB_WEBMENTION` from `.site-config`. If not `true`, skip this step entirely — the site has no Webmention endpoint set up (`/anglesite:indieweb`).

If `true`, run the build-time webmention sender against the built output:

```sh
npm run ai-webmention-send
```

This scans blog posts and notes for outbound links in their content, discovers each target's Webmention endpoint, and sends one — closing the loop with the site's own receiving endpoint (ADR-0020) instead of leaving sending to a third-party tool. Each (post, link) pair is attempted once, ever; state is tracked in `webmention-sent.json` at the project root. Never blocks the deploy — it only logs a summary line (e.g. "3 sent, 12 already sent, 1 no endpoint"). If `webmention-sent.json` changed, it needs to be committed along with any other site changes so the next deploy doesn't re-attempt the same pairs.
