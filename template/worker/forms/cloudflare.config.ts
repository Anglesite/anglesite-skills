// Forms Worker — the contact form pattern for any form the owner defines.
// Published by /anglesite:forms with: npm run ai-worker -- deploy forms
//
// Secrets, set with: npm run ai-worker -- secrets forms <file>
//   TURNSTILE_SECRET_KEY
//   SITE_DOMAIN
//   INBOX_SECRET   (optional — required to fetch the Keystatic inbox)

import { bindings, defineConfig } from "cf/config";
import { siteConfig } from "../site-config.ts";

export default defineConfig({
  // Publishing stops when the signed-in account is a different one.
  accountId: siteConfig("CLOUDFLARE_ACCOUNT_ID"),
  worker: {
    name: "forms-handler",
    entrypoint: "../forms-worker.js",
    compatibilityDate: "2024-09-23",
    // Workers Logs keep each request's log, so a failure can be found after the
    // fact. Free on the Workers free plan. View at:
    // https://dash.cloudflare.com/?to=/:account/workers/services/view/forms-handler/production/observability/logs
    observability: { enabled: true, headSamplingRate: 1 },
    env: {
      // Submissions inbox (ADR-0019) — /anglesite:inbox creates the database,
      // then uncomments this line and fills in the id. Without it the Worker
      // still sends the email; saving to the inbox is best-effort.
      // INBOX_DB: bindings.d1({ name: "form_submissions", id: "REPLACE_WITH_D1_DATABASE_ID" }),

      // Cloudflare Email Service — sends each submission to the owner. SITE_DOMAIN
      // must be set up for sending, and each form's destinationEmail must be a
      // verified destination address (free on every Workers plan). Publishing
      // does not check either; a send fails until both are done.
      // https://developers.cloudflare.com/email-service/configuration/send-bindings/
      EMAIL: bindings.sendEmail({}),

      // Form submits and errors, for /anglesite:stats.
      // Best-effort: the Worker also runs without it.
      ANALYTICS: bindings.analyticsEngineDataset({ name: "anglesite_events" }),
    },
  },
});
