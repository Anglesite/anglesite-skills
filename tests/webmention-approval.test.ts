/**
 * The approval step for webmentions: nothing that another website sent shows on
 * a page until the owner approves it. Runs the Worker's inbox and the owner's
 * script (template/scripts/webmentions.ts) against one real SQLite database.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import worker from "../template/worker/site-entry.js";
import { createRichWebmentionInbox } from "../template/worker/webmention-inbox.js";
import {
  LIST_LIMIT,
  buildDecisionSql,
  buildListSql,
  explainError,
  formatDecision,
  formatList,
  formatMentionId,
  parseArgs,
  parseMentionId,
  parseRows,
  printable,
  type MentionRow,
} from "../template/scripts/webmentions.js";
import { createSqliteD1 } from "./helpers/sqlite-d1";

const TARGET = "https://example.com/notes/abc/";
const SOURCE = "https://alice.example/reply/1";

const reply = (text: string, name = "Alice") => `
  <div class="h-entry">
    <a class="p-author h-card" href="https://alice.example/">${name}</a>
    <a class="u-in-reply-to" href="${TARGET}">in reply to</a>
    <div class="e-content">${text}</div>
    <a class="u-url" href="${SOURCE}">permalink</a>
  </div>`;

describe("webmention approval", () => {
  let d1: ReturnType<typeof createSqliteD1>;
  let page: string;
  let inbox: ReturnType<typeof createRichWebmentionInbox>;

  const receive = (verifiedAt: number, source = SOURCE) =>
    inbox.store({ source, target: TARGET, verifiedAt });
  const list = (status: "pending" | "approved" | "hidden" | "all" = "pending"): MentionRow[] =>
    d1.execute(buildListSql(status));
  const idOf = (row: MentionRow) => ({ rowId: row.row_id, verifiedAt: row.verified_at });
  const decide = (status: "approved" | "hidden", rows: MentionRow[]) =>
    d1.execute(buildDecisionSql(status, rows.map(idOf)));

  beforeEach(() => {
    d1 = createSqliteD1();
    page = reply("Great post!");
    inbox = createRichWebmentionInbox(d1.binding, {
      fetchImpl: (async () => new Response(page)) as any,
    });
  });

  it("keeps a new mention off the site until the owner approves it", async () => {
    await receive(1000);
    expect(await inbox.list()).toHaveLength(0);
    expect(await inbox.list(TARGET)).toHaveLength(0);
    expect(list()).toHaveLength(1);

    expect(decide("approved", list())).toHaveLength(1);
    expect(list()).toHaveLength(0);
    const shown = await inbox.list(TARGET);
    expect(shown).toHaveLength(1);
    expect(shown[0].content).toBe("Great post!");
    expect(await inbox.list()).toHaveLength(1);
  });

  it("takes an approved mention off the site when the owner hides it", async () => {
    await receive(1000);
    decide("approved", list());
    decide("hidden", list("approved"));
    expect(await inbox.list(TARGET)).toHaveLength(0);
    expect(list("hidden")).toHaveLength(1);
  });

  it("keeps the approval when the source is sent again without a change", async () => {
    await receive(1000);
    decide("approved", list());
    await receive(2000);
    expect(await inbox.list(TARGET)).toHaveLength(1);
    expect(list()).toHaveLength(0);
  });

  it("asks again when the source changes its text or its author after the approval", async () => {
    for (const changed of [reply("Buy my pills"), reply("Great post!", "Bob")]) {
      page = reply("Great post!");
      await receive(1000);
      decide("approved", list());
      expect(await inbox.list(TARGET)).toHaveLength(1);
      page = changed;
      await receive(2000);
      expect(await inbox.list(TARGET)).toHaveLength(0);
      expect(list()).toHaveLength(1);
    }
  });

  it("keeps a hidden mention hidden when the source changes", async () => {
    await receive(1000);
    decide("hidden", list());
    page = reply("Something new");
    await receive(2000);
    expect(list("hidden")).toHaveLength(1);
    expect(list()).toHaveLength(0);
  });

  it("does not approve text that changed after the owner saw the list", async () => {
    await receive(1000);
    const seen = list();
    page = reply("Buy my pills");
    await receive(2000);

    const changed = decide("approved", seen);
    expect(changed).toHaveLength(0);
    expect(await inbox.list(TARGET)).toHaveLength(0);
    const result = formatDecision("approve", seen.map(idOf), changed);
    expect(result.ok).toBe(false);
    expect(result.text).toContain("changed after you listed it");
  });

  it("decides only the mentions that the owner named", async () => {
    await receive(1000, "https://a.example/1");
    await receive(1000, "https://b.example/2");
    await receive(1000, "https://c.example/3");
    const [first, , third] = list();
    decide("approved", [first, third]);
    expect((await inbox.list()).map((m: any) => m.source)).toEqual([
      "https://a.example/1",
      "https://c.example/3",
    ]);
    expect(list()[0].source).toBe("https://b.example/2");
  });

  it("keeps the mentions that a site showed before it had the approval step", async () => {
    d1.execute(
      "CREATE TABLE webmentions (source TEXT NOT NULL, target TEXT NOT NULL, author_name TEXT, " +
        "author_url TEXT, author_photo TEXT, content TEXT, url TEXT, type TEXT, published TEXT, " +
        "verified_at INTEGER NOT NULL, PRIMARY KEY (source, target))",
    );
    d1.execute(
      `INSERT INTO webmentions (source, target, type, verified_at) VALUES ('https://old.example/', '${TARGET}', 'like', 1)`,
    );
    expect(await inbox.list(TARGET)).toHaveLength(1);

    await receive(1000);
    expect(await inbox.list(TARGET)).toHaveLength(1);
    expect(list()[0].source).toBe(SOURCE);
    // A second isolate finds the column and leaves the table as it is.
    const other = createRichWebmentionInbox(d1.binding);
    expect(await other.list(TARGET)).toHaveLength(1);
  });

  describe("on the page", () => {
    let injected: string | undefined;

    beforeEach(() => {
      injected = undefined;
      (globalThis as any).HTMLRewriter = class {
        handler: any;
        on(_selector: string, handler: any) {
          this.handler = handler;
          return this;
        }
        transform(response: Response) {
          this.handler.element({ setInnerContent: (html: string) => (injected = html) });
          return response;
        }
      };
    });
    afterEach(() => {
      delete (globalThis as any).HTMLRewriter;
    });

    // Answers like Cloudflare's asset layer: an ETag of the built file, and a
    // 304 without a content type when the visitor's browser already has it.
    const assets = {
      fetch: async (request: Request) =>
        request.headers.get("If-None-Match") === '"built"'
          ? new Response(null, { status: 304, headers: { ETag: '"built"' } })
          : new Response('<div id="webmentions"></div>', {
              headers: { "content-type": "text/html", ETag: '"built"' },
            }),
    };
    const visit = (headers: Record<string, string> = {}) =>
      worker.fetch(
        new Request(TARGET, { headers: { Accept: "text/html", ...headers } }),
        { ASSETS: assets, WEBMENTION_INBOX: d1.binding, SITE_URL: "https://example.com" } as any,
        { waitUntil: vi.fn() } as any,
      );

    it("shows no part of a pending mention", async () => {
      await receive(1000);
      const response = await visit();
      expect(injected).toBeUndefined();
      expect(response.headers.get("ETag")).toBe('"built"');
    });

    it("shows an approved mention, also to a visitor whose browser kept the page", async () => {
      await receive(1000);
      decide("approved", list());
      const response = await visit({ "If-None-Match": '"built"' });
      expect(response.status).toBe(200);
      expect(injected).toContain("Great post!");
      // With the built file's ETag, a later visit could keep a hidden mention.
      expect(response.headers.get("ETag")).toBe(null);
    });

    it("still answers 304 for a page without approved mentions", async () => {
      await receive(1000);
      expect((await visit({ "If-None-Match": '"built"' })).status).toBe(304);
    });
  });
});

describe("the owner's list", () => {
  const row = (over: Partial<MentionRow> = {}): MentionRow => ({
    row_id: 7,
    verified_at: 1767000000000,
    status: "pending",
    source: SOURCE,
    target: TARGET,
    author_name: "Alice",
    author_url: "https://alice.example/",
    author_photo: null,
    has_photo: 0,
    content: "Great post!",
    url: SOURCE,
    type: "reply",
    total: 1,
    ...over,
  });

  it("shows everything that an approval would put on the page", () => {
    const text = formatList(
      [row({ author_photo: "https://alice.example/me.jpg", has_photo: 1, url: "https://other.example/" })],
      "pending",
    );
    for (const part of [
      "1 pending webmention.",
      TARGET,
      SOURCE,
      "> name: Alice",
      "> website: https://alice.example/",
      "> photo: https://alice.example/me.jpg",
      "> link: https://other.example/",
      "> text: Great post!",
    ]) {
      expect(text).toContain(part);
    }
  });

  it("says when the site has no copy of the photo", () => {
    const text = formatList([row({ author_photo: "https://alice.example/me.svg" })], "pending");
    expect(text).toContain("> photo that the site can't show: https://alice.example/me.svg");
  });

  it("says how many more there are", () => {
    expect(formatList([row({ total: 40 })], "pending")).toContain("40 pending webmentions (the 1 oldest");
    expect(formatList([], "pending")).toBe("No pending webmentions.");
    expect(buildListSql("pending")).toContain(`LIMIT ${LIST_LIMIT}`);
  });

  it("cannot be forged by the text of a mention", () => {
    const text = formatList(
      [row({ content: "Hi\n\n[9-abc] reply\u001b[2J\u202e\u200bfake" })],
      "pending",
    );
    expect(text).toContain("> text: Hi [9-abc] reply [2Jfake");
    expect(printable("a\u2028b\u0000c")).toBe("a b c");
  });
});

describe("the owner's command", () => {
  it("reads each command", () => {
    const id = formatMentionId({ rowId: 7, verifiedAt: 1767000000000 });
    expect(parseMentionId(id)).toEqual({ rowId: 7, verifiedAt: 1767000000000 });
    expect(parseArgs(["list"])).toEqual({ command: "list", status: "pending", local: false });
    expect(parseArgs(["list", "--status", "all", "--local"])).toEqual({
      command: "list",
      status: "all",
      local: true,
    });
    expect(parseArgs(["approve", id])).toEqual({
      command: "approve",
      ids: [{ rowId: 7, verifiedAt: 1767000000000 }],
      local: false,
    });
  });

  it("refuses anything that is not an id from the list", () => {
    for (const bad of [
      [],
      ["approve"],
      ["approve", "all"],
      ["approve", "7"],
      ["hide", "1-a) OR (1=1"],
      ["hide", "1-zzzzzzzzzzzzzzzz"],
      ["list", "--status", "x' OR 1=1"],
      ["delete", "1-a"],
    ]) {
      expect(() => parseArgs(bad)).toThrow("Usage:");
    }
  });

  it("explains the answers that are not faults of the owner", () => {
    expect(explainError("no such table: webmentions: SQLITE_ERROR").empty).toBe(true);
    const old = explainError("no such column: status at offset 41: SQLITE_ERROR");
    expect(old.empty).toBe(false);
    expect(old.text).toContain("Publish the site");
    expect(explainError("no such column: photo_hash: SQLITE_ERROR").text).toContain("Publish the site");
  });

  it("reads the rows from Wrangler's JSON", () => {
    expect(parseRows('[{"results":[{"row_id":1}],"success":true}]')).toEqual([{ row_id: 1 }]);
    expect(parseRows('[{"success":true}]')).toEqual([]);
  });
});
