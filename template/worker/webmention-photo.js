// The photos of people who send webmentions.
//
// A photo is a file on a stranger's server. A page that loads it from there
// tells that server about each visitor, lets the owner of the server change the
// picture after the site's owner approved the mention, and needs an `img-src`
// that permits every website. So the site keeps its own copy, made when the
// mention arrives, and serves it from its own address (`PHOTO_PATH`).
import { safeFetch } from "@dwk/webmention";

export const PHOTO_PATH = "/webmention/photo/";

/** A larger photo is left out: the copy is shown at 48 × 48 and not resized. */
export const MAX_PHOTO_BYTES = 256 * 1024;

const TIMEOUT_MS = 5000;

// The type comes from the first bytes, never from the server's Content-Type.
// SVG is not in the list on purpose: it can hold scripts.
const ascii = (bytes, start, end) => String.fromCharCode(...bytes.subarray(start, end));
const SIGNATURES = [
  ["image/jpeg", (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff],
  ["image/png", (b) => b[0] === 0x89 && ascii(b, 1, 8) === "PNG\r\n\x1a\n"],
  ["image/gif", (b) => /^GIF8[79]a$/.test(ascii(b, 0, 6))],
  ["image/webp", (b) => ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 12) === "WEBP"],
  ["image/avif", (b) => /^ftypavi[fs]$/.test(ascii(b, 4, 12))],
];

/** The image type of `bytes`, or undefined when it is not one we serve. */
export function imageType(bytes) {
  return SIGNATURES.find(([, matches]) => matches(bytes))?.[0];
}

/** The body, or null when it is over the limit or takes too long. */
async function readCapped(response) {
  if (Number(response.headers.get("content-length")) > MAX_PHOTO_BYTES || !response.body) return null;
  const reader = response.body.getReader();
  let late = false;
  const timer = setTimeout(() => {
    late = true;
    reader.cancel().catch(() => {});
  }, TIMEOUT_MS);
  try {
    const chunks = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_PHOTO_BYTES) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
    return late ? null : new Uint8Array(await new Blob(chunks).arrayBuffer());
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Copy a photo. Returns `{ hash, type, data }`, or null when there is no photo
 * that the site can show — a mention without its photo is still a mention.
 */
export async function copyPhoto(url, fetchImpl) {
  if (!/^https?:\/\//i.test(url ?? "")) return null;
  try {
    // safeFetch refuses private and local addresses, also after a redirect.
    const { response } = await safeFetch(
      fetchImpl,
      url,
      { headers: { accept: "image/avif,image/webp,image/png,image/jpeg,image/gif" } },
      { timeoutMs: TIMEOUT_MS },
    );
    const data = response.ok ? await readCapped(response) : null;
    const type = data && imageType(data);
    if (!type) return null;
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
    const hash = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
    return { hash, type, data };
  } catch (err) {
    console.error("Webmention photo copy failed:", err?.message);
    return null;
  }
}

/** Page address of a copied photo, or null when `hash` is not one. */
export function photoPath(hash) {
  return /^[0-9a-f]{64}$/.test(hash ?? "") ? `${PHOTO_PATH}${hash}` : null;
}

/** Answer `GET /webmention/photo/<hash>` with the photo of an approved mention. */
export async function servePhoto(request, inbox) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
  }
  const hash = new URL(request.url).pathname.slice(PHOTO_PATH.length);
  let photo = null;
  try {
    if (photoPath(hash)) photo = await inbox.photo(hash);
  } catch (err) {
    console.error("Webmention photo query failed:", err?.message);
  }
  if (!photo) {
    return new Response("Not found", { status: 404, headers: { "Cache-Control": "no-store" } });
  }
  return new Response(request.method === "HEAD" ? null : photo.data, {
    headers: {
      "Content-Type": photo.type,
      // A day, so that a photo leaves visitors' browsers soon after it is hidden.
      "Cache-Control": "public, max-age=86400",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
    },
  });
}
