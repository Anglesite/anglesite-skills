/**
 * Tests for the mail that the contact, review, and forms Workers send through
 * the Cloudflare Email Service binding (`env.EMAIL`).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import contactWorker from "../template/worker/contact-worker.js";
import reviewWorker from "../template/worker/review-worker.js";
import { sendEmail as sendFormEmail } from "../template/worker/forms-worker.js";

const workerDir = resolve(import.meta.dirname!, "..", "template", "worker");

const env = (send?: (message: unknown) => Promise<unknown>) => ({
  CONTACT_EMAIL: "owner@example.com",
  SITE_DOMAIN: "example.com",
  TURNSTILE_SECRET_KEY: "test",
  ...(send ? { EMAIL: { send } } : {}),
});

// The Workers rate-limit by IP in memory, so each request uses its own.
let ip = 0;
const post = (body: Record<string, unknown>) =>
  new Request("https://worker.example/", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "CF-Connecting-IP": `192.0.2.${++ip}`,
      Origin: "https://example.com",
    },
    body: JSON.stringify({ "cf-turnstile-response": "token", ...body }),
  });

const contact = { name: "Ada\r\nBcc: x", email: "ada@example.org", message: "Hello" };
const review = { name: "Ada", rating: 4, text: "Good bread" };

const senderError = () =>
  Promise.reject(
    Object.assign(new Error("not set up"), { code: "E_SENDER_DOMAIN_NOT_AVAILABLE" }),
  );

beforeEach(() => {
  // Only Turnstile may be reached with fetch.
  vi.stubGlobal("fetch", async (url: string) => {
    expect(String(url)).toContain("challenges.cloudflare.com");
    return new Response(JSON.stringify({ success: true }));
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("contact Worker email", () => {
  it("sends to the owner, from the site's domain, with the visitor as reply-to", async () => {
    const send = vi.fn(async () => ({ messageId: "1" }));
    const response = await contactWorker.fetch(post(contact), env(send));
    expect(response.status).toBe(200);
    expect(send).toHaveBeenCalledTimes(1);
    const message = send.mock.calls[0][0];
    expect(message.to).toBe("owner@example.com");
    expect(message.from.email).toBe("contact@example.com");
    expect(message.replyTo).toEqual({ email: "ada@example.org", name: "AdaBcc: x" });
    expect(message.subject).not.toMatch(/[\r\n]/);
    expect(message.from.name).not.toMatch(/[\r\n]/);
    expect(message.text).toContain("Hello");
  });

  it("answers 500 and logs the code when the send is refused", async () => {
    const response = await contactWorker.fetch(post(contact), env(senderError));
    expect(response.status).toBe(500);
    expect(vi.mocked(console.error).mock.calls.flat()).toContain(
      "E_SENDER_DOMAIN_NOT_AVAILABLE",
    );
  });

  it("answers 500 when the EMAIL binding is missing", async () => {
    const response = await contactWorker.fetch(post(contact), env());
    expect(response.status).toBe(500);
  });
});

describe("review Worker email", () => {
  it("sends the review to the owner for approval", async () => {
    const send = vi.fn(async () => ({ messageId: "1" }));
    const response = await reviewWorker.fetch(post(review), env(send));
    expect(response.status).toBe(200);
    const message = send.mock.calls[0][0];
    expect(message.to).toBe("owner@example.com");
    expect(message.from.email).toBe("reviews@example.com");
    expect(message.subject).toContain("★★★★☆");
    expect(message.text).toContain("Good bread");
  });

  it("answers 500 when the send is refused", async () => {
    const response = await reviewWorker.fetch(post(review), env(senderError));
    expect(response.status).toBe(500);
  });
});

describe("forms Worker email", () => {
  const form = {
    slug: "rsvp",
    title: "RSVP",
    destinationEmail: "events@example.com",
    fields: [
      { name: "name", label: "Name", type: "text" },
      { name: "email", label: "Email", type: "email" },
    ],
  };

  it("sends to the form's own destination", async () => {
    const send = vi.fn(async () => ({ messageId: "1" }));
    const sent = await sendFormEmail(env(send), form, {
      name: "Ada",
      email: "ada@example.org",
    });
    expect(sent).toBe(true);
    const message = send.mock.calls[0][0];
    expect(message.to).toBe("events@example.com");
    expect(message.from.email).toBe("forms@example.com");
    expect(message.replyTo).toBe("ada@example.org");
    expect(message.text).toContain("Name: Ada");
  });

  it("leaves out reply-to when the form has no email value", async () => {
    const send = vi.fn(async () => ({ messageId: "1" }));
    await sendFormEmail(env(send), form, { name: "Ada" });
    expect(send.mock.calls[0][0]).not.toHaveProperty("replyTo");
  });

  it("returns false when the send is refused", async () => {
    expect(await sendFormEmail(env(senderError), form, { name: "Ada" })).toBe(false);
  });
});

describe("Worker settings", () => {
  it.each(["wrangler.toml", "review-wrangler.toml", "forms-wrangler.toml"])(
    "%s binds EMAIL",
    (file) => {
      const toml = readFileSync(resolve(workerDir, file), "utf-8");
      expect(toml).toMatch(/^\[\[send_email\]\]\nname = "EMAIL"$/m);
    },
  );

  it.each(["contact-worker.js", "review-worker.js", "forms-worker.js"])(
    "%s does not call MailChannels",
    (file) => {
      const code = readFileSync(resolve(workerDir, file), "utf-8");
      expect(code.toLowerCase()).not.toContain("mailchannels");
    },
  );
});
