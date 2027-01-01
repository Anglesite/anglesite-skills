// Membership Worker — issues signed cookies after it checks a newsletter
// subscription (free tier) or a Stripe checkout (paid tier), checks them again on
// demand, and sends members to the Stripe Customer Portal.
// Published by /anglesite:membership with: npm run ai-worker -- deploy membership
//
// Secrets, set with: npm run ai-worker -- secrets membership <file>
//   MEMBERSHIP_SIGNING_KEY  — 32 random bytes, hex encoded
//   SITE_DOMAIN             — apex domain (no scheme)
//   MEMBERSHIP_TIERS        — "free" | "paid" | "free,paid"
//   NEWSLETTER_API_KEY      — required if free tier enabled
//   NEWSLETTER_PLATFORM     — "buttondown" | "mailchimp"
//   MAILCHIMP_LIST_ID       — required for mailchimp
//   STRIPE_SECRET_KEY       — required if paid tier enabled
//   STRIPE_WEBHOOK_SECRET   — required if paid tier enabled

import { bindings, defineConfig } from "cf/config";
import { siteConfig } from "../site-config.ts";

export default defineConfig({
  // Publishing stops when the signed-in account is a different one.
  accountId: siteConfig("CLOUDFLARE_ACCOUNT_ID"),
  worker: {
    name: "anglesite-membership",
    entrypoint: "../membership-worker.js",
    compatibilityDate: "2024-09-23",
    // Workers Logs keep each request's log, so a failure can be found after the
    // fact. Free on the Workers free plan. View at:
    // https://dash.cloudflare.com/?to=/:account/workers/services/view/anglesite-membership/production/observability/logs
    observability: { enabled: true, headSamplingRate: 1 },
    env: {
      // /anglesite:membership creates the KV namespace and fills in the id.
      MEMBERSHIPS: bindings.kv({ id: "REPLACE_WITH_KV_NAMESPACE_ID" }),

      // Free signups, paid unlocks, webhook results, and errors, for /anglesite:stats.
      // Best-effort: the Worker also runs without it.
      ANALYTICS: bindings.analyticsEngineDataset({ name: "anglesite_events" }),
    },
  },
});
