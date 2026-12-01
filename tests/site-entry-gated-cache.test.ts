/**
 * Members-only responses must be sent `Cache-Control: private, no-store` so
 * neither a shared cache nor the PWA service worker (which skips responses
 * marked private/no-store) keeps a gated page after the membership lapses.
 */
import { describe, it, expect, vi } from "vitest";

vi.mock("../template/worker/_premium-routes.json", () => ({ default: ["/members/*"] }));

import worker from "../template/worker/site-entry.js";

const PREVIEW_TOKEN = "preview-token";

function makeEnv(overrides: Record<string, unknown> = {}) {
  return {
    ASSETS: {
      fetch: vi.fn(
        async () =>
          new Response("<html><body>page</body></html>", {
            headers: {
              "content-type": "text/html",
              "Cache-Control": "public, max-age=0, must-revalidate",
            },
          }),
      ),
    },
    MEMBERSHIP_SIGNING_KEY: "0".repeat(64),
    MEMBERSHIP_PREVIEW_TOKEN: PREVIEW_TOKEN,
    ...overrides,
  } as any;
}

function htmlRequest(path: string) {
  return new Request(`https://example.com${path}`, { headers: { Accept: "text/html" } });
}

const ctx = { waitUntil: vi.fn(), passThroughOnException: vi.fn() } as any;

describe("membership-gated responses", () => {
  it("marks a premium page served to an authorized visitor private, no-store", async () => {
    const response = await worker.fetch(
      htmlRequest(`/members/post?preview=${PREVIEW_TOKEN}`),
      makeEnv(),
      ctx,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  });

  it("leaves public pages with the asset's own Cache-Control", async () => {
    const response = await worker.fetch(htmlRequest("/about"), makeEnv(), ctx);
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=0, must-revalidate");
  });

  it("redirects an unauthorized visitor instead of serving the page", async () => {
    const env = makeEnv();
    const response = await worker.fetch(htmlRequest("/members/post"), env, ctx);
    expect(response.status).toBeGreaterThanOrEqual(300);
    expect(response.status).toBeLessThan(400);
    expect(env.ASSETS.fetch).not.toHaveBeenCalled();
  });
});
