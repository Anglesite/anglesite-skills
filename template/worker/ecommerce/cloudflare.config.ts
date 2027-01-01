// Store webhook Worker — receives order webhooks and logs revenue, so the
// owner can see when a paid plan is worth it.
// Published by /anglesite:add-store with: npm run ai-worker -- deploy ecommerce
//
// Secrets, set with: npm run ai-worker -- secrets ecommerce <file>
//   SNIPCART_SECRET_KEY     — Snipcart secret API key
//   STRIPE_WEBHOOK_SECRET   — Stripe webhook signing secret (whsec_...)
//   SHOPIFY_WEBHOOK_SECRET  — Shopify app secret
//   POLAR_WEBHOOK_SECRET    — Polar webhook secret (base64-encoded)
//   LS_WEBHOOK_SECRET       — Lemon Squeezy signing secret
//   PADDLE_WEBHOOK_SECRET   — Paddle webhook secret (pdl_ntfset_...)

import { bindings, defineConfig } from "cf/config";
import { siteConfig } from "../site-config.ts";

export default defineConfig({
  // Publishing stops when the signed-in account is a different one.
  accountId: siteConfig("CLOUDFLARE_ACCOUNT_ID"),
  worker: {
    name: "ecommerce-webhooks",
    entrypoint: "../ecommerce-webhook-worker.js",
    compatibilityDate: "2024-01-01",
    // Workers Logs keep each request's log, so a failure can be found after the
    // fact. Free on the Workers free plan. View at:
    // https://dash.cloudflare.com/?to=/:account/workers/services/view/ecommerce-webhooks/production/observability/logs
    observability: { enabled: true, headSamplingRate: 1 },
    env: {
      // Orders, for /anglesite:stats.
      // Best-effort: the Worker also runs without it.
      ANALYTICS: bindings.analyticsEngineDataset({ name: "anglesite_events" }),
    },
  },
});
