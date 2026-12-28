/**
 * Photos of people who send webmentions: the site copies each one and serves it
 * from its own address, so a visitor's browser never contacts the sender's
 * server and an approval covers the picture itself. Runs the real SQL.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import worker from "../template/worker/site-entry.js";
import { createRichWebmentionInbox } from "../template/worker/webmention-inbox.js";
import { MAX_PHOTO_BYTES, copyPhoto, imageType } from "../template/worker/webmention-photo.js";
import {
  buildDecisionSql,
  buildListSql,
  buildPhotoSql,
  parseArgs,
  photoFiles,
  type MentionRow,
} from "../template/scripts/webmentions.js";
import { createSqliteD1 } from "./helpers/sqlite-d1";

const TARGET = "https://example.com/notes/abc/";
const SOURCE = "https://alice.example/reply/1";
const PHOTO_URL = "https://alice.example/me";

const PAGE = `
  <div class="h-entry">
    <div class="p-author h-card">
      <a class="p-name u-url" href="https://alice.example/">Alice</a>
      <img class="u-photo" src="${PHOTO_URL}" alt="">
    </div>
    <a class="u-in-reply-to" href="${TARGET}">in reply to</a>
    <div class="e-content">Great post!</div>
    <a class="u-url" href="${SOURCE}">permalink</a>
  </div>`;

/** The first bytes of a PNG file, then `rest`. */
const png = (rest = "", size = 0) => {
  const text = new TextEncoder().encode(rest);
  const bytes = new Uint8Array(Math.max(8 + text.length, size));
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  bytes.set(text, 8);
  return bytes;
};
const bytesOf = (text: string) => new TextEncoder().encode(text);

describe("webmention photos", () => {
  let d1: ReturnType<typeof createSqliteD1>;
  let photo: () => Response;
  let inbox: ReturnType<typeof createRichWebmentionInbox>;

  const receive = (verifiedAt: number, source = SOURCE) =>
    inbox.store({ source, target: TARGET, verifiedAt });
  const list = (status: "pending" | "approved" | "hidden" = "pending"): MentionRow[] =>
    d1.execute(buildListSql(status));
  const decide = (status: "approved" | "hidden", rows: MentionRow[]) =>
    d1.execute(
      buildDecisionSql(status, rows.map((r) => ({ rowId: r.row_id, verifiedAt: r.verified_at }))),
    );
  const hashes = () => d1.execute("SELECT photo_hash FROM webmentions").map((r) => r.photo_hash);
  const get = (path: string, method = "GET") =>
    worker.fetch(
      new Request(`https://example.com${path}`, { method }),
      {
        ASSETS: { fetch: async () => new Response("asset") },
        WEBMENTION_INBOX: d1.binding,
        SITE_URL: "https://example.com",
      } as any,
      { waitUntil: vi.fn() } as any,
    );

  beforeEach(() => {
    d1 = createSqliteD1();
    photo = () => new Response(png("alice"));
    inbox = createRichWebmentionInbox(d1.binding, {
      fetchImpl: (async (url: string) =>
        String(url) === PHOTO_URL ? photo() : new Response(PAGE)) as any,
    });
  });

  it("serves the site's own copy, only while the mention is approved", async () => {
    await receive(1000);
    const path = `/webmention/photo/${hashes()[0]}`;
    expect((await get(path)).status).toBe(404);

    decide("approved", list());
    const shown = await get(path);
    expect(shown.status).toBe(200);
    expect(shown.headers.get("Content-Type")).toBe("image/png");
    expect(shown.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(shown.headers.get("Content-Security-Policy")).toContain("sandbox");
    expect(Array.from(new Uint8Array(await shown.arrayBuffer()))).toEqual(Array.from(png("alice")));
    expect((await inbox.list(TARGET))[0].photo_hash).toBe(hashes()[0]);

    decide("hidden", list("approved"));
    expect((await get(path)).status).toBe(404);
    expect(hashes()).toEqual([null]);
  });

  it("gives the owner the copy, not the sender's address, to look at", async () => {
    await receive(1000);
    const [row] = list();
    const id = { rowId: row.row_id, verifiedAt: row.verified_at };
    const [file] = photoFiles(d1.execute(buildPhotoSql([id])));
    expect(file.name).toBe("1-rs.png");
    expect(Array.from(file.data)).toEqual(Array.from(png("alice")));
    expect(d1.execute(buildPhotoSql([{ ...id, verifiedAt: 2000 }]))).toEqual([]);
    expect(parseArgs(["photo", "1-rs"])).toEqual({ command: "photo", ids: [id], local: false });
  });

  it("asks again when the picture changes at the same address", async () => {
    await receive(1000);
    decide("approved", list());
    photo = () => new Response(png("something else"));
    await receive(2000);
    expect(await inbox.list(TARGET)).toHaveLength(0);
    expect(list()).toHaveLength(1);
  });

  it("keeps the approval and the copy when the photo's server is down", async () => {
    await receive(1000);
    decide("approved", list());
    const before = hashes();
    photo = () => new Response("busy", { status: 503 });
    await receive(2000);
    expect(await inbox.list(TARGET)).toHaveLength(1);
    expect(hashes()).toEqual(before);
  });

  it("does not bring a hidden photo back", async () => {
    await receive(1000);
    decide("hidden", list());
    await receive(2000);
    expect(hashes()).toEqual([null]);
  });

  it("stores a mention without its photo when many wait", async () => {
    for (let i = 0; i < 201; i++) await receive(1000, `https://alice.example/${i}`);
    const stored = hashes();
    expect(stored).toHaveLength(201);
    expect(stored.filter((hash) => hash === null)).toHaveLength(1);
  });

  it("answers 404 for a name that is not a photo and 405 for a write", async () => {
    expect((await get("/webmention/photo/nothing")).status).toBe(404);
    expect((await get(`/webmention/photo/${"0".repeat(64)}`, "POST")).status).toBe(405);
  });
});

describe("copyPhoto()", () => {
  const copy = (body: BodyInit, init?: ResponseInit) =>
    copyPhoto(PHOTO_URL, (async () => new Response(body, init)) as any);

  it("takes the type from the file, not from the server", async () => {
    const copied = await copy(png("x"), { headers: { "content-type": "text/html" } });
    expect(copied?.type).toBe("image/png");
  });

  it("refuses files that are not photos", async () => {
    for (const body of ["<svg xmlns='http://www.w3.org/2000/svg'/>", "<html></html>", ""]) {
      expect(await copy(body, { headers: { "content-type": "image/png" } })).toBe(null);
    }
  });

  it("refuses a file over the limit, also when its size is not declared", async () => {
    expect((await copy(png("", MAX_PHOTO_BYTES)))?.type).toBe("image/png");
    expect(await copy(png("", MAX_PHOTO_BYTES + 1))).toBe(null);
    const stream = new Blob([png("", MAX_PHOTO_BYTES + 1)]).stream();
    expect(await copy(stream)).toBe(null);
  });

  it("does not fetch an address that is not http(s)", async () => {
    const fetchImpl = vi.fn(async () => new Response(png()));
    for (const url of ["data:image/png;base64,AA", "javascript:alert(1)", "/me.png", undefined]) {
      expect(await copyPhoto(url, fetchImpl as any)).toBe(null);
    }
    expect(fetchImpl.mock.calls.length).toBe(0);
  });
});

describe("imageType()", () => {
  it("knows each type that the site serves", () => {
    expect(imageType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(imageType(png())).toBe("image/png");
    expect(imageType(bytesOf("GIF89a..."))).toBe("image/gif");
    expect(imageType(bytesOf("RIFF\0\0\0\0WEBPVP8 "))).toBe("image/webp");
    expect(imageType(bytesOf("\0\0\0 ftypavif"))).toBe("image/avif");
    expect(imageType(bytesOf("RIFF\0\0\0\0WAVE"))).toBeUndefined();
  });
});
