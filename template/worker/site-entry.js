/**
 * Cloudflare Worker entry — wraps env.ASSETS.fetch() with the runtime
 * middleware that used to live in functions/_middleware.ts under the old
 * Cloudflare Pages model. Three responsibilities, in order:
 *
 *   1. Membership gate — if the requested path is in the premium route
 *      manifest (worker/_premium-routes.json), verify the signed
 *      __anglesite_member cookie before allowing the request through.
 *      Configured by /anglesite:membership.
 *   2. A/B test variant routing — assigns a variant via cookie and serves
 *      the pre-rendered variant page (built from
 *      src/pages/ab/<experiment-id>/<variant>.astro) in place of the control.
 *      Zero layout flicker. Also receives the conversion beacon at
 *      POST /ab/event. Configured by /anglesite:experiment.
 *   3. Consent geo injection — when CONSENT_GEO=true, injects
 *      <meta name="cf-country"> into HTML responses so the consent banner
 *      runtime can apply EU/UK default-deny on first paint. Configured by
 *      /anglesite:consent.
 *   4. IndieWeb endpoints — IndieAuth (/auth), Micropub (/micropub, /media),
 *      and Webmention (/webmention) handlers, each gated on its D1 binding.
 *      Configured by /anglesite:indieweb.
 *   5. Webmention edge-render — on note/post HTML responses, injects the
 *      mentions of that page that the owner has approved into a
 *      <div id="webmentions"> container via HTMLRewriter. Gated to note/post target paths that actually have
 *      mentions: a per-isolate cache of known target URLs (refreshed at most
 *      once per minute) means mention-free pages pay no per-request D1 query
 *      and no rewrite.
 *
 * Every feature is gated on its binding/var being present, so a site that
 * hasn't run any of these skills serves identically to a bare ASSETS-only
 * worker (one extra hop, no behavior change).
 *
 * Bindings (configured in worker/site/cloudflare.config.ts):
 *   ASSETS                       — Static assets fetcher (always present)
 *   EXPERIMENTS (KV, optional)   — Active A/B experiment config
 *   ANALYTICS   (AED, optional)  — A/B impression + conversion event stream
 *   AUTH_DB     (D1, optional)   — IndieAuth codes + tokens
 *   MICROPUB_DB (D1, optional)   — Micropub post records + DPoP jti replay
 *   WEBMENTION_INBOX (D1, optional) — Verified webmention inbox (@dwk/webmention)
 *   MEDIA       (R2, optional)   — Micropub media-endpoint blob storage
 *   WEBMENTION_QUEUE (Queue, optional) — Async webmention verification
 *
 *   SITE_URL    (var, optional)  — Site origin; @dwk/webmention baseUrl
 *
 * Vars / secrets:
 *   MEMBERSHIP_SIGNING_KEY (optional) — hex HMAC key, set as a
 *                                       secret on this Worker to enable the
 *                                       premium gate. Must match the helper
 *                                       Worker that issues the cookie.
 *   MEMBERSHIP_PREVIEW_TOKEN (optional) — query param value that bypasses
 *                                         the gate, for owner preview.
 *   CONSENT_GEO (optional)            — "true" to enable cf-country meta
 *                                       injection.
 *   TOKEN_SIGNING_KEY (secret, optional) — IndieAuth access-token signing
 *                                          material. The same key signs (in
 *                                          @dwk/indieauth) and verifies (in
 *                                          @dwk/micropub), so /auth and
 *                                          /micropub share it.
 *   GITHUB_TOKEN (secret, optional)   — Fine-grained PAT for Micropub bridge.
 */

import premiumRoutes from "./_premium-routes.json";
import { createIndieAuth } from "@dwk/indieauth";
import { createMicropub } from "@dwk/micropub";
import {
  createWebmention,
  createWebmentionQueueConsumer,
} from "@dwk/webmention";
import { createRichWebmentionInbox } from "./webmention-inbox.js";
import { PHOTO_PATH, photoPath, servePhoto } from "./webmention-photo.js";
import { createWebAuthn, WebAuthnObject } from "@dwk/webauthn";
import { sync as syncMicropubBridge } from "./indieweb-bridge.js";
import {
  OWNER_COOKIE,
  readCookie,
  verifyOwnerSession,
  verifyConsentToken,
  issueOwnerSession,
  mintConsentToken,
  redeemBackupCode,
} from "./owner-auth.js";
import { renderConsentPage, renderRegisterPage } from "./auth-pages.js";

// The passkey store is a Durable Object: Cloudflare runs the class that this
// Worker exports (`exports` in worker/site/cloudflare.config.ts).
export { WebAuthnObject };

// @dwk/webauthn looks for its store in `env.WEBAUTHN`. Hand it this Worker's own
// export, so a review copy (`npm run ai-preview`) has a passkey store of its own.
function webauthnEnv(env, ctx) {
  return env.WEBAUTHN ? env : { ...env, WEBAUTHN: ctx?.exports?.WebAuthnObject };
}

const COOKIE_NAME = "__anglesite_member";

// A/B experiments: variant pages are built under AB_PREFIX and the conversion
// beacon (src/scripts/experiment-goal.ts) posts to AB_EVENT_PATH.
const AB_PREFIX = "/ab/";
const AB_EVENT_PATH = "/ab/event";
// A path under AB_PREFIX that no build can produce (Astro skips dot-files),
// fetched to get the asset layer's own "not found" response.
const AB_MISSING_PATH = "/ab/.not-found";
// How long a visitor keeps their assigned version. Long enough that a
// returning visitor sees the same version (and is counted once) for the
// length of a typical test.
const AB_COOKIE_MAX_AGE = 60 * 60 * 24 * 30;

// Post-URL policy for @dwk/micropub. The library calls this with the parsed
// mf2 post and the extracted Micropub commands (e.g. `mp-slug`); we return a
// root-relative permalink under /notes/ so the D1→GitHub bridge
// (indieweb-bridge.js) materializes each post at src/content/notes/<slug>.mdoc
// and the returned Location matches where Astro serves it. Mirrors the
// package's default slug policy: explicit mp-slug → slug from `name` → random.
function micropubSlug(post, commands) {
  const explicit = commands?.slug;
  if (explicit) return explicit;
  const name = post?.properties?.name?.[0];
  if (typeof name === "string" && name.trim()) {
    const slug = name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 80);
    if (slug) return slug;
  }
  const time = Date.now().toString(36);
  const rand = Math.floor(Math.random() * 36 ** 4)
    .toString(36)
    .padStart(4, "0");
  return `${time}-${rand}`;
}

// The IndieAuth authentication + consent hook. @dwk/indieauth owns the protocol;
// proving the owner's identity (passkey/backup code) and obtaining consent is
// ours. Returns an AuthorizationApproval only when the request carries a valid
// owner-session cookie AND a consent token bound to this exact request;
// otherwise returns the consent page (the library forwards it verbatim).
function makeApproveAuthorization(env) {
  return async (authReq, httpRequest) => {
    const sessionKey = env.INDIEAUTH_SESSION_KEY;
    const cookie = readCookie(
      httpRequest.headers.get("Cookie") ?? "",
      OWNER_COOKIE,
    );
    const session = await verifyOwnerSession(cookie, sessionKey);
    const consent = new URL(httpRequest.url).searchParams.get("_consent");
    const bound = {
      clientId: authReq.clientId,
      redirectUri: authReq.redirectUri,
      scope: authReq.scope,
    };
    if (session && consent && (await verifyConsentToken(consent, sessionKey, bound))) {
      return {
        me: env.SITE_URL,
        scopes: authReq.scopes,
        profile: { url: env.SITE_URL },
      };
    }
    return new Response(
      renderConsentPage({ request: httpRequest, authenticated: !!session }),
      { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
    );
  };
}

// POST /auth/consent — prove ownership (passkey assertion, backup code, or an
// existing session's explicit Approve), then 302 back to /auth carrying a fresh
// owner-session cookie and a request-bound consent token so approveAuthorization
// completes. 401 on any failed proof.
async function handleConsent(request, env, ctx) {
  const sessionKey = env.INDIEAUTH_SESSION_KEY;
  let body = {};
  const contentType = request.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    body = await request.json().catch(() => ({}));
  } else {
    const form = await request.formData().catch(() => null);
    if (form) body = Object.fromEntries(form);
  }
  const query = String(body.query ?? "");

  let ok = false;
  if (body.backupCode && env.OWNER_AUTH_DB) {
    ok = await redeemBackupCode(env.OWNER_AUTH_DB, String(body.backupCode));
  } else if (body.assertion) {
    const verifyReq = new Request(
      new URL("/auth/webauthn/authenticate/verify", request.url),
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body.assertion),
      },
    );
    const verifyRes = await authFor(env).webauthn(verifyReq, webauthnEnv(env, ctx), ctx);
    ok = verifyRes.ok;
  } else if (body.approve) {
    const cookie = readCookie(request.headers.get("Cookie") ?? "", OWNER_COOKIE);
    ok = !!(await verifyOwnerSession(cookie, sessionKey));
  }
  if (!ok) return new Response("Unauthorized", { status: 401 });

  const params = new URLSearchParams(query);
  const bound = {
    clientId: params.get("client_id") ?? "",
    redirectUri: params.get("redirect_uri") ?? "",
    scope: params.get("scope") ?? "",
  };
  const session = await issueOwnerSession(sessionKey, 900);
  const consent = await mintConsentToken(sessionKey, bound, 300);
  params.set("_consent", consent);
  return new Response(null, {
    status: 302,
    headers: {
      Location: `/auth?${params.toString()}`,
      "Set-Cookie": `${OWNER_COOKIE}=${session}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=900`,
      "Cache-Control": "no-store",
    },
  });
}

// @dwk/webmention's factories take config (baseUrl) at construction, but the
// Worker only has `env` at request/queue time — and the queue consumer has no
// request URL to derive an origin from. Build the receiver, the (separate) queue
// consumer, and the inbox reader once per `env` and memoize them. `baseUrl` comes
// from the SITE_URL var, which the Worker config fills in from SITE_DOMAIN.
const webmentionByEnv = new WeakMap();
function webmentionFor(env) {
  let bundle = webmentionByEnv.get(env);
  if (!bundle) {
    const baseUrl = env.SITE_URL;
    // @dwk/webmention validates inbound `target`s against baseUrl. An empty
    // baseUrl would make the receiver reject every mention silently — surface it
    // once (memoization means this block runs once per isolate).
    if (env.WEBMENTION_INBOX && !baseUrl) {
      console.error(
        "SITE_URL is not set — @dwk/webmention cannot validate webmention " +
          "targets and will reject all inbound mentions. Run /anglesite:indieweb " +
          "to configure it.",
      );
    }
    // The rich inbox parses each verified source's microformats2 so mentions
    // carry the author h-card + content, not just the source/target pair. It
    // backs BOTH the queue consumer (verification writes the rich row) and the
    // edge-render reader (the page shows it).
    const inbox = env.WEBMENTION_INBOX
      ? createRichWebmentionInbox(env.WEBMENTION_INBOX)
      : null;
    bundle = {
      handler: createWebmention({ baseUrl }),
      consumer: createWebmentionQueueConsumer({ baseUrl, inbox }),
      inbox,
    };
    webmentionByEnv.set(env, bundle);
  }
  return bundle;
}

// IndieAuth + WebAuthn factories also need config (origin/rpId) derived from
// env.SITE_URL, available only at request time. Build once per env and memoize.
const authByEnv = new WeakMap();
function authFor(env) {
  let bundle = authByEnv.get(env);
  if (!bundle) {
    const origin = env.SITE_URL;
    const rpId = origin ? new URL(origin).host : undefined;
    bundle = {
      indieauth: createIndieAuth({
        baseUrl: origin,
        approveAuthorization: makeApproveAuthorization(env),
      }),
      webauthn: createWebAuthn({ rpId, rpName: rpId ?? "site", origin }),
    };
    authByEnv.set(env, bundle);
  }
  return bundle;
}

// @dwk/micropub also needs request-time config: `baseUrl`/`me` come from
// env.SITE_URL, so the handler is built per-env (not at module load) and
// memoized. The handler self-asserts its MEDIA / MICROPUB_DB / AUTH_DB /
// TOKEN_SIGNING_KEY bindings on each request and validates IndieAuth-issued
// access tokens with TOKEN_SIGNING_KEY — the same secret @dwk/indieauth signs
// them with.
const micropubByEnv = new WeakMap();
function micropubFor(env) {
  let handler = micropubByEnv.get(env);
  if (!handler) {
    const origin = env.SITE_URL;
    if (!origin) {
      // Fast-fail with a clear message rather than @dwk/micropub's opaque
      // "baseUrl is not a valid URL" throw. SITE_URL is set by
      // /anglesite:indieweb; don't memoize so it recovers once configured.
      return () =>
        new Response(
          "Micropub is not configured: SITE_URL is unset. Run /anglesite:indieweb to set it.",
          { status: 503, headers: { "content-type": "text/plain; charset=utf-8" } },
        );
    }
    handler = createMicropub({
      baseUrl: origin,
      me: origin,
      generatePostUrl: (post, commands) =>
        `/notes/${micropubSlug(post, commands)}/`,
    });
    micropubByEnv.set(env, handler);
  }
  return handler;
}

const worker = {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const accept = request.headers.get("Accept") ?? "";
    const isHtmlRequest = accept.includes("text/html");

    // 1. Membership gate — runs before A/B assignment so non-members never
    //    see (or get counted in the impressions for) gated variants.
    //    `gated` marks a response that only a member (or owner preview) may
    //    see, so it is sent `private, no-store` and never kept by a shared
    //    cache or by the PWA service worker after the membership lapses.
    let gated = false;
    if (
      isHtmlRequest &&
      env.MEMBERSHIP_SIGNING_KEY &&
      isPremiumRoute(url.pathname, premiumRoutes)
    ) {
      const previewToken = url.searchParams.get("preview");
      const allowedPreview =
        env.MEMBERSHIP_PREVIEW_TOKEN &&
        previewToken &&
        previewToken === env.MEMBERSHIP_PREVIEW_TOKEN;

      if (!allowedPreview) {
        const cookieHeader = request.headers.get("Cookie") ?? "";
        const cookieValue = readCookie(cookieHeader, COOKIE_NAME);
        const payload = await verifyMembershipCookie(
          cookieValue,
          env.MEMBERSHIP_SIGNING_KEY,
        );
        if (!payload) {
          return unlockRedirect(url.pathname, url.search);
        }
      }
      gated = true;
    }

    // 2. A/B test variant routing
    //    Variant pages are build output under /ab/<experiment-id>/<variant>/.
    //    Only the router below may serve them (through env.ASSETS, which does
    //    not re-enter this Worker), so a direct visit gets the site's normal
    //    404 — visitors and crawlers never see a variant under its own URL.
    //    This is unconditional, not gated on the EXPERIMENTS binding: a variant
    //    of a members-only page holds members-only content, and the membership
    //    gate above only knows the page's real path.
    if (url.pathname === AB_EVENT_PATH) return handleExperimentEvent(request, env);
    if (isVariantPath(url.pathname)) {
      // Answer exactly as the site does for a page that does not exist.
      return env.ASSETS.fetch(new Request(new URL(AB_MISSING_PATH, url.origin), request));
    }

    let response;
    let assetRequest = request;
    let setCookieHeader = null;
    if (isHtmlRequest && request.method === "GET" && env.EXPERIMENTS) {
      const experiment = await loadActiveExperiment(env.EXPERIMENTS, url.pathname);
      if (experiment) {
        const cookieHeader = request.headers.get("Cookie") ?? "";
        const existingVariant = parseVariantCookie(cookieHeader, experiment.id);
        const knownVariant =
          existingVariant && experiment.variants.includes(existingVariant)
            ? existingVariant
            : null;
        const variant =
          knownVariant ?? assignVariant(experiment.variants, experiment.weights);

        let served = variant === "control";
        if (!served) {
          const variantUrl = new URL(
            resolveVariantPath(experiment.id, variant),
            url.origin,
          );
          const variantRequest = new Request(variantUrl.toString(), request);
          const variantResponse = await env.ASSETS.fetch(variantRequest);
          // A missing variant page (config published before the deploy that
          // builds it, or a typo) must not break the page: serve the control
          // and leave the visitor unassigned and uncounted.
          if (variantResponse.status === 404) {
            console.error(
              `A/B experiment "${experiment.id}": variant page ${variantUrl.pathname} is missing — serving the control.`,
            );
          } else {
            response = variantResponse;
            assetRequest = variantRequest;
            served = true;
          }
        }

        // One impression per assignment (not per page view), so the rate the
        // analysis computes is conversions per assigned visitor.
        if (served && !knownVariant) {
          setCookieHeader = serializeVariantCookie(experiment.id, variant);
          // `npm run ai-experiment -- verify` probes with this User-Agent;
          // its requests are assigned like any visitor but not counted.
          const isCheck =
            request.headers.get("User-Agent") === "anglesite-experiment-check";
          if (env.ANALYTICS && !isCheck) {
            try {
              env.ANALYTICS.writeDataPoint(
                buildImpressionDataPoint(experiment.id, variant, hashSession(request)),
              );
            } catch {
              // Non-blocking
            }
          }
        }
      }
    }

    // 4. IndieWeb endpoints — each gated on its D1 binding being present.
    const p = url.pathname;
    if (env.AUTH_DB && p === "/auth/register" && request.method === "GET")
      return new Response(
        renderRegisterPage({ token: url.searchParams.get("token") ?? "" }),
        { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
      );
    // Owner-only gate: the package's /register/* enrols any passkey, so the
    // first enrolment must carry the one-time INDIEWEB_REG_TOKEN, and later ones
    // a valid owner session. /authenticate/* stays open (it only proves
    // possession of an already-registered credential).
    if (env.AUTH_DB && p.startsWith("/auth/webauthn/register/")) {
      const tokenOk =
        env.INDIEWEB_REG_TOKEN &&
        url.searchParams.get("token") === env.INDIEWEB_REG_TOKEN;
      const session = await verifyOwnerSession(
        readCookie(request.headers.get("Cookie") ?? "", OWNER_COOKIE),
        env.INDIEAUTH_SESSION_KEY,
      );
      if (!tokenOk && !session)
        return new Response("Forbidden", { status: 403 });
    }
    if (env.AUTH_DB && p.startsWith("/auth/webauthn/"))
      return authFor(env).webauthn(request, webauthnEnv(env, ctx), ctx);
    if (env.AUTH_DB && p === "/auth/consent" && request.method === "POST")
      return handleConsent(request, env, ctx);
    if (env.AUTH_DB && p.startsWith("/auth"))
      return authFor(env).indieauth(request, env, ctx);
    if (env.MICROPUB_DB && (p === "/micropub" || p === "/media"))
      return micropubFor(env)(request, env, ctx);
    if (env.WEBMENTION_INBOX && p === "/webmention")
      return webmentionFor(env).handler(request, env, ctx);
    if (env.WEBMENTION_INBOX && p.startsWith(PHOTO_PATH))
      return servePhoto(request, webmentionFor(env).inbox);

    if (!response) {
      response = await env.ASSETS.fetch(request);
    }

    // 3. Consent geo injection
    if (isHtmlRequest && env.CONSENT_GEO === "true") {
      const contentType = response.headers.get("content-type") ?? "";
      if (contentType.includes("text/html")) {
        const cf = request.cf;
        const rawCountry = cf?.country ?? "XX";
        const country =
          rawCountry.replace(/[^A-Z0-9]/gi, "").slice(0, 4).toUpperCase() || "XX";
        response = new HTMLRewriter()
          .on("head", new CountryInjector(country))
          .transform(response);
      }
    }

    // 5. Webmention edge-render — inject approved mentions into note/post pages.
    //    Gating order keeps the cost off pages that can't have mentions:
    //    HTML request → WEBMENTION_INBOX bound → note/post path → HTML response
    //    (or a 304, which has no content type)
    //    → page is a known mention target (cached set, refreshed at most once
    //    a minute per isolate) → only then read the inbox for that page's
    //    mentions and rewrite. Pages with no approved mentions pay no
    //    per-request read and no rewrite.
    if (
      isHtmlRequest &&
      env.WEBMENTION_INBOX &&
      isWebmentionTarget(url.pathname)
    ) {
      const contentType = response.headers.get("content-type") ?? "";
      const notModified = response.status === 304;
      if (notModified || contentType.includes("text/html")) {
        const target = `${url.origin}${url.pathname}`;
        const inbox = webmentionFor(env).inbox;
        const targets = await loadWebmentionTargets(env.WEBMENTION_INBOX, inbox);
        if (targets.has(target)) {
          const mentions = await loadWebmentions(inbox, target);
          if (mentions.length > 0) {
            // An asset's ETag describes the built file, not the mentions, so a
            // 304 would leave a returning visitor on the page as it was before
            // the owner approved or hid one. Get the full page, and send the
            // page with mentions without a validator.
            if (notModified) {
              response = await env.ASSETS.fetch(withoutValidators(assetRequest));
            }
            response = new HTMLRewriter()
              .on("#webmentions", new WebmentionInjector(mentions))
              .transform(response);
            response = new Response(response.body, response);
            response.headers.delete("ETag");
            response.headers.delete("Last-Modified");
          }
        }
      }
    }

    if (setCookieHeader || gated) {
      const headers = new Headers(response.headers);
      if (setCookieHeader) headers.append("Set-Cookie", setCookieHeader);
      headers.set("Cache-Control", gated ? "private, no-store" : "no-store");
      response = new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }

    return response;
  },

  async queue(batch, env, ctx) {
    if (env.WEBMENTION_INBOX) {
      await webmentionFor(env).consumer(batch, env, ctx);
    }
    ctx.waitUntil(syncMicropubBridge(env));
  },

  async scheduled(_event, env, ctx) {
    // @dwk/webmention has no scheduled arm — verification runs off the queue.
    // The cron exists for the Micropub bridge's retry sync.
    ctx.waitUntil(syncMicropubBridge(env));
  },
};

export default worker;

class CountryInjector {
  constructor(country) {
    this.country = country;
  }
  element(el) {
    el.append(`<meta name="cf-country" content="${this.country}">`, { html: true });
  }
}

// ---------------------------------------------------------------------------
// Webmention edge-render helpers (§3.5 of the active-IndieWeb design)
// ---------------------------------------------------------------------------

// Only note and blog-post permalinks can be webmention targets. The collection
// index pages (`/notes`, `/blog`) are excluded — the trailing-slash strip means
// a bare `/notes` never matches `"/notes/"`.
function isWebmentionTarget(pathname) {
  const p = pathname.replace(/\/+$/, "");
  return p.startsWith("/notes/") || p.startsWith("/blog/");
}

function withoutValidators(request) {
  const headers = new Headers(request.headers);
  headers.delete("If-None-Match");
  headers.delete("If-Modified-Since");
  return new Request(request, { headers });
}

// The set of target URLs that have at least one approved mention, cached per
// WEBMENTION_INBOX binding so each isolate runs the list() scan at
// most once per TTL — every other note/post request is an in-memory set
// lookup. An approved mention therefore appears within a minute. A query
// failure serves the stale set (or an empty one) rather than breaking the page
// render.
const WEBMENTION_TARGETS_TTL_MS = 60_000;
const webmentionTargetsCache = new WeakMap();

// `dbKey` is the WEBMENTION_INBOX binding (the stable cache key); `inbox` is the
// rich inbox reader over it. Each isolate runs the full list() scan at most
// once per TTL — every other note/post request is an in-memory set lookup. A
// failure serves the stale (or empty) set rather than breaking the render.
async function loadWebmentionTargets(dbKey, inbox) {
  const cached = webmentionTargetsCache.get(dbKey);
  if (cached && cached.expires > Date.now()) return cached.targets;
  try {
    const mentions = await inbox.list();
    const targets = new Set(mentions.map((m) => m.target));
    webmentionTargetsCache.set(dbKey, {
      targets,
      expires: Date.now() + WEBMENTION_TARGETS_TTL_MS,
    });
    return targets;
  } catch (err) {
    console.error("Webmention target-set query failed:", err?.message);
    return cached?.targets ?? new Set();
  }
}

// Approved mentions of a target URL via the rich inbox. A failure
// degrades to "no mentions" so a transient inbox error never breaks the render.
async function loadWebmentions(inbox, target) {
  try {
    return await inbox.list(target);
  } catch (err) {
    console.error("Webmention edge-render query failed:", err?.message);
    return [];
  }
}

class WebmentionInjector {
  constructor(mentions) {
    this.mentions = mentions;
  }
  element(el) {
    const items = this.mentions.map(renderMention).join("");
    el.setInnerContent(
      `<h2 class="webmentions-title">Mentions</h2>` +
        `<ol class="webmentions-list">${items}</ol>`,
      { html: true },
    );
  }
}

// Render one approved mention as an author card. A column that is added here must
// also go in REVIEWED_COLUMNS (webmention-inbox.js), so that an approval covers
// everything on the card. All of it comes from an arbitrary external site, and an
// approval does not make it safe markup: text is escaped, URLs must pass the
// http(s) scheme allow-list, and links are `nofollow ugc noopener`.
const MENTION_TYPES = new Set(["mention", "reply", "like", "repost", "bookmark"]);

export function renderMention(m) {
  // Every external URL is scheme-checked before it can reach an href/src —
  // escapeHtml alone wouldn't block `javascript:`/`data:` (stored XSS, since
  // webmention data is attacker-controlled). A mention with no usable http(s)
  // permalink/source is hostile or malformed, so drop it entirely.
  const permalink = safeUrl(m.url) ?? safeUrl(m.source);
  if (!permalink) return "";
  const authorUrl = safeUrl(m.author_url);
  // The site's own copy. The sender's address never reaches the page.
  const authorPhoto = photoPath(m.photo_hash);
  // safeUrl returns normalized, valid URL strings, so re-parsing for a display
  // host cannot throw.
  const name = escapeHtml(
    m.author_name ||
      (authorUrl ? new URL(authorUrl).host : new URL(permalink).host),
  );
  const type = MENTION_TYPES.has(m.type) ? m.type : "mention";

  const photo = authorPhoto
    ? `<img class="u-photo" src="${authorPhoto}" alt="" width="48" height="48" loading="lazy" />`
    : "";
  const author = authorUrl
    ? `<a class="p-author h-card u-url" rel="nofollow ugc noopener noreferrer" href="${escapeHtml(authorUrl)}">${name}</a>`
    : `<span class="p-author">${name}</span>`;
  const content = m.content
    ? `<div class="p-content">${escapeHtml(m.content)}</div>`
    : "";
  const link = `<a class="u-url" rel="nofollow ugc noopener noreferrer" href="${escapeHtml(permalink)}">permalink</a>`;
  return `<li class="h-cite webmention-${type}">${photo}${author}${content}${link}</li>`;
}

// Return the URL only if it parses to an http(s) URL, else null. Blocks
// javascript:/data:/vbscript:/mailto: and any other scheme from reaching an
// href/src attribute. Relative URLs are rejected (no base to resolve against
// here); webmention source URLs are absolute in practice.
export function safeUrl(value) {
  if (!value) return null;
  try {
    const u = new URL(String(value).trim());
    return u.protocol === "http:" || u.protocol === "https:" ? u.href : null;
  } catch {
    return null;
  }
}

function escapeHtml(value) {
  return String(value).replace(
    /[&<>"']/g,
    (c) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[c],
  );
}

// ---------------------------------------------------------------------------
// Membership helpers (mirrors template/scripts/membership.ts)
// ---------------------------------------------------------------------------

function isPremiumRoute(pathname, routes) {
  if (!routes || routes.length === 0) return false;
  const normalized = pathname.replace(/\/+$/, "") || "/";
  for (const entry of routes) {
    if (entry.endsWith("/*")) {
      const prefix = entry.slice(0, -2);
      if (normalized === prefix || normalized.startsWith(prefix + "/")) return true;
    } else {
      const e = entry.replace(/\/+$/, "") || "/";
      if (normalized === e) return true;
    }
  }
  return false;
}

function unlockRedirect(originalPath, search) {
  const target = `/unlock?return=${encodeURIComponent(originalPath + search)}`;
  return new Response(null, {
    status: 302,
    headers: { Location: target, "Cache-Control": "no-store" },
  });
}

function base64urlDecode(str) {
  const padded = str.replace(/-/g, "+").replace(/_/g, "/");
  const pad = padded.length % 4 ? "=".repeat(4 - (padded.length % 4)) : "";
  const bin = atob(padded + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.substr(i * 2, 2), 16);
  }
  return out;
}

async function verifyMembershipCookie(value, signingKeyHex) {
  if (!value || !signingKeyHex) return null;
  const dot = value.indexOf(".");
  if (dot < 0) return null;

  const payloadB64 = value.slice(0, dot);
  const sigHex = value.slice(dot + 1);
  if (!/^[0-9a-f]+$/i.test(sigHex)) return null;

  let payloadBytes;
  try {
    payloadBytes = base64urlDecode(payloadB64);
  } catch {
    return null;
  }

  const key = await crypto.subtle.importKey(
    "raw",
    hexToBytes(signingKeyHex),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const ok = await crypto.subtle.verify(
    "HMAC",
    key,
    hexToBytes(sigHex),
    payloadBytes,
  );
  if (!ok) return null;

  let payload;
  try {
    payload = JSON.parse(new TextDecoder().decode(payloadBytes));
  } catch {
    return null;
  }
  if (typeof payload?.exp !== "number") return null;
  if (payload.exp * 1000 < Date.now()) return null;
  if (payload.tier !== "free" && payload.tier !== "paid") return null;
  return payload;
}

// ---------------------------------------------------------------------------
// A/B experiment helpers (mirrors template/scripts/experiments.ts)
// ---------------------------------------------------------------------------

// The KV key `active-experiments` holds a JSON array of experiment
// definitions (the project's experiments.json, published by
// /anglesite:experiment). Any read or parse failure means "no experiments" —
// the site keeps serving its normal pages.
async function loadExperiments(kv) {
  try {
    const experiments = JSON.parse((await kv.get("active-experiments")) ?? "[]");
    return Array.isArray(experiments) ? experiments.filter(isRunnable) : [];
  } catch {
    return [];
  }
}

function isRunnable(exp) {
  return (
    exp &&
    exp.active === true &&
    typeof exp.id === "string" &&
    /^[a-z0-9-]+$/.test(exp.id) &&
    typeof exp.page === "string" &&
    Array.isArray(exp.variants) &&
    exp.variants.length > 1 &&
    exp.variants.every((v) => typeof v === "string" && /^[a-z0-9-]+$/.test(v)) &&
    Array.isArray(exp.weights) &&
    exp.weights.length === exp.variants.length &&
    // "impression" is the event name impressions are stored under; a goal of
    // the same name would count every visitor as a conversion.
    exp.metric !== "impression"
  );
}

// True for any spelling of a path under /ab/. The asset layer decodes
// percent-escapes and matches case-insensitively on some filesystems, so the
// check normalizes the same way before comparing — otherwise /%61b/… or //AB/…
// would slip past a plain prefix test and be served as a file.
function isVariantPath(pathname) {
  let path = pathname;
  try {
    path = decodeURIComponent(path);
  } catch {
    // Malformed escapes cannot name a real file; compare the raw path.
  }
  path = path.replace(/\\/g, "/").replace(/\/+/g, "/").toLowerCase();
  return path === "/ab" || path.startsWith(AB_PREFIX);
}

async function loadActiveExperiment(kv, pathname) {
  const normalized = pathname.replace(/\/+$/, "") || "/";
  const experiments = await loadExperiments(kv);
  return experiments.find((exp) => exp.page === normalized) ?? null;
}

// POST /ab/event — the conversion beacon. The body names a goal; the visitor's
// own assignment cookies decide which experiment and variant get the credit,
// so the browser never has to know (or be trusted to say) which variant it saw.
// Always answers 204 so the beacon reveals nothing about running experiments.
async function handleExperimentEvent(request, env) {
  if (request.method !== "POST") {
    return new Response(null, { status: 405, headers: { Allow: "POST" } });
  }
  const done = new Response(null, {
    status: 204,
    headers: { "Cache-Control": "no-store" },
  });
  if (!env.EXPERIMENTS || !env.ANALYTICS) return done;

  // Only the site's own pages may report a goal. Browsers always send one of
  // these headers on a POST; a request with neither did not come from a page.
  const fetchSite = request.headers.get("Sec-Fetch-Site");
  const sameOrigin = fetchSite
    ? fetchSite === "same-origin"
    : request.headers.get("Origin") === new URL(request.url).origin;
  if (!sameOrigin) return done;

  let goal;
  try {
    goal = JSON.parse((await request.text()).slice(0, 512)).goal;
  } catch {
    return done;
  }
  if (typeof goal !== "string" || !/^[a-z0-9-]{1,64}$/.test(goal)) return done;

  const cookieHeader = request.headers.get("Cookie") ?? "";
  for (const exp of await loadExperiments(env.EXPERIMENTS)) {
    if (exp.metric !== goal) continue;
    const variant = parseVariantCookie(cookieHeader, exp.id);
    if (!variant || !exp.variants.includes(variant)) continue;
    try {
      env.ANALYTICS.writeDataPoint({
        indexes: [exp.id],
        blobs: [variant, goal, hashSession(request)],
        doubles: [1],
      });
    } catch {
      // Non-blocking
    }
  }
  return done;
}

function parseVariantCookie(cookieHeader, experimentId) {
  const name = `exp_${experimentId}`;
  for (const pair of cookieHeader.split(/;\s*/)) {
    const [key, ...rest] = pair.split("=");
    if (key.trim() === name) return rest.join("=").trim();
  }
  return undefined;
}

function serializeVariantCookie(experimentId, variant) {
  return `exp_${experimentId}=${variant}; Path=/; Max-Age=${AB_COOKIE_MAX_AGE}; SameSite=Lax; HttpOnly; Secure`;
}

function assignVariant(variants, weights) {
  const roll = Math.random();
  let cumulative = 0;
  for (let i = 0; i < weights.length; i++) {
    cumulative += weights[i];
    if (roll < cumulative) return variants[i];
  }
  return variants[variants.length - 1];
}

// src/pages/ab/<experiment-id>/<variant>.astro builds to
// /ab/<experiment-id>/<variant>/index.html.
function resolveVariantPath(experimentId, variant) {
  return `${AB_PREFIX}${experimentId}/${variant}/`;
}

function buildImpressionDataPoint(experimentId, variant, sessionId) {
  return {
    indexes: [experimentId],
    blobs: [variant, "impression", sessionId],
    doubles: [1],
  };
}

// A coarse label for "the same visitor today". The analysis counts distinct
// labels, so repeat reports of one goal from one connection count once. Deliberately leaves out the User-Agent —
// it is free to vary, and including it would let one client mint unlimited
// "visitors".
function hashSession(request) {
  const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
  const date = new Date().toISOString().slice(0, 10);
  let hash = 0;
  const str = `${ip}:${date}`;
  for (let i = 0; i < str.length; i++) {
    hash = ((hash << 5) - hash + str.charCodeAt(i)) | 0;
  }
  return hash.toString(36);
}
