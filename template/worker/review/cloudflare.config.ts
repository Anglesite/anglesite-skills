// Review form Worker — receives customer reviews for the owner to approve.
// Published by /anglesite:testimonials with: npm run ai-worker -- deploy review
//
// Secrets, set with: npm run ai-worker -- secrets review <file>
//   TURNSTILE_SECRET_KEY
//   CONTACT_EMAIL           — where to send review notifications
//   SITE_DOMAIN             — site domain for CORS validation

import { bindings, defineConfig } from "cf/config";
import { siteConfig } from "../site-config.ts";

export default defineConfig({
  // Publishing stops when the signed-in account is a different one.
  accountId: siteConfig("CLOUDFLARE_ACCOUNT_ID"),
  worker: {
    name: "review-form",
    entrypoint: "../review-worker.js",
    compatibilityDate: "2024-01-01",
    // Workers Logs keep each request's log, so a failure can be found after the
    // fact. Free on the Workers free plan. View at:
    // https://dash.cloudflare.com/?to=/:account/workers/services/view/review-form/production/observability/logs
    observability: { enabled: true, headSamplingRate: 1 },
    env: {
      // Cloudflare Email Service — sends each submission to the owner. SITE_DOMAIN
      // must be set up for sending, and CONTACT_EMAIL must be a
      // verified destination address (free on every Workers plan). Publishing
      // does not check either; a send fails until both are done.
      // https://developers.cloudflare.com/email-service/configuration/send-bindings/
      EMAIL: bindings.sendEmail({}),

      // Review submissions, for /anglesite:stats.
      // Best-effort: the Worker also runs without it.
      ANALYTICS: bindings.analyticsEngineDataset({ name: "anglesite_events" }),
    },
  },
});
