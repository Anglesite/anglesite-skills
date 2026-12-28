// Rich `InboxStore` for @dwk/webmention: re-fetches each verified source and parses its mf2 into an extended `webmentions` table so mentions render as full author cards. Wire the SAME instance into the queue consumer and the edge-render reader.
//
// Every new mention starts as "pending" and list() returns only "approved" ones, so nothing another site wrote reaches a page until the owner approves it (scripts/webmentions.ts, `npm run ai-webmentions`). The owner can also mark one "hidden".
import { safeFetch } from "@dwk/webmention";
import { mf2 } from "microformats-parser";
import { copyPhoto } from "./webmention-photo.js";

const CREATE_TABLE_SQL =
  `CREATE TABLE IF NOT EXISTS webmentions (` +
  `source TEXT NOT NULL, ` +
  `target TEXT NOT NULL, ` +
  `author_name TEXT, ` +
  `author_url TEXT, ` +
  `author_photo TEXT, ` +
  `content TEXT, ` +
  `url TEXT, ` +
  `type TEXT, ` +
  `published TEXT, ` +
  `verified_at INTEGER NOT NULL, ` +
  `status TEXT NOT NULL DEFAULT 'pending', ` +
  `photo_hash TEXT, ` +
  `photo_type TEXT, ` +
  `photo_data BLOB, ` +
  `PRIMARY KEY (source, target))`;

// Columns that a table from an older version does not have.
//
// `status`: the rows from before the approval step were public, so this one
// statement keeps them public ("approved"); a separate UPDATE could race with a
// new mention. The default applies to those rows only, because every insert
// below names its own status.
const ADDED_COLUMNS = {
  status: `TEXT NOT NULL DEFAULT 'approved'`,
  photo_hash: `TEXT`,
  photo_type: `TEXT`,
  photo_data: `BLOB`,
};
const PHOTO_INDEX_SQL = `CREATE INDEX IF NOT EXISTS webmentions_photo ON webmentions (photo_hash)`;

// Mentions can come from anyone, so photos of unread ones must not fill the
// database (500 MB on the free plan). Above this many, new ones come without.
const MAX_WAITING_PHOTOS = 200;

// Everything renderMention() puts on the page. An approval covers these values:
// anyone can make the site read a source again, so a source that changes one of
// them after the approval goes back to "pending".
const REVIEWED_COLUMNS = ["author_name", "author_url", "content", "url", "type"];

// No new copy of a photo whose address is the same: its server was down, or too
// many mentions wait. Keep the copy that we have. The photo is reviewed by its
// content, so a picture that changes at the same address asks again.
const KEEP_PHOTO = `(excluded.photo_hash IS NULL AND excluded.author_photo IS webmentions.author_photo)`;
const SAME_AS_REVIEWED = [
  ...REVIEWED_COLUMNS.map((c) => `webmentions.${c} IS excluded.${c}`),
  `(${KEEP_PHOTO} OR webmentions.photo_hash IS excluded.photo_hash)`,
].join(" AND ");
const updatePhoto = (column) =>
  `${column} = CASE WHEN ${KEEP_PHOTO} THEN webmentions.${column} ` +
  `WHEN webmentions.status = 'hidden' THEN NULL ELSE excluded.${column} END, `;

const UPSERT_SQL =
  `INSERT INTO webmentions ` +
  `(source, target, author_name, author_url, author_photo, content, url, type, published, verified_at, status, photo_hash, photo_type, photo_data) ` +
  `VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 'pending', ?11, ?12, ?13) ` +
  `ON CONFLICT (source, target) DO UPDATE SET ` +
  `author_name = excluded.author_name, author_url = excluded.author_url, ` +
  `author_photo = excluded.author_photo, content = excluded.content, ` +
  `url = excluded.url, type = excluded.type, published = excluded.published, ` +
  `verified_at = excluded.verified_at, ` +
  [`photo_hash`, `photo_type`, `photo_data`].map(updatePhoto).join("") +
  `status = CASE ` +
  `WHEN webmentions.status = 'hidden' THEN 'hidden' ` +
  `WHEN webmentions.status = 'approved' AND ${SAME_AS_REVIEWED} THEN 'approved' ` +
  `ELSE 'pending' END`;

// `published` is nullable TEXT; `verified_at` is INTEGER ms. A raw
// COALESCE(published, verified_at) would sort by type affinity (all integers
// before all text), so undated rows normalize to an ISO string — keeping the
// sort key uniformly text and chronological.
const ORDER_BY = `ORDER BY COALESCE(published, datetime(verified_at / 1000, 'unixepoch')) ASC`;
const SELECT_COLUMNS = `source, target, author_name, author_url, author_photo, content, url, type, published, verified_at, photo_hash`;

function rowToMention(row) {
  return {
    source: row.source,
    target: row.target,
    author_name: row.author_name ?? undefined,
    author_url: row.author_url ?? undefined,
    author_photo: row.author_photo ?? undefined,
    photo_hash: row.photo_hash ?? undefined,
    content: row.content ?? undefined,
    url: row.url ?? row.source,
    type: row.type ?? "mention",
    published: row.published ?? undefined,
    verifiedAt: row.verified_at,
  };
}

async function upgradeTable(db) {
  const missingColumns = async () => {
    const { results } = await db.prepare(`PRAGMA table_info(webmentions)`).all();
    const existing = new Set((results ?? []).map((column) => column.name));
    return Object.keys(ADDED_COLUMNS).filter((name) => !existing.has(name));
  };
  for (const name of await missingColumns()) {
    try {
      await db.prepare(`ALTER TABLE webmentions ADD COLUMN ${name} ${ADDED_COLUMNS[name]}`).run();
    } catch (err) {
      // Another isolate can add the column between the check and the ALTER.
      if ((await missingColumns()).includes(name)) throw err;
    }
  }
  await db.prepare(PHOTO_INDEX_SQL).run();
}

/**
 * Build the rich `InboxStore`. `fetchImpl` is injectable for tests; production
 * uses the global `fetch`.
 */
export function createRichWebmentionInbox(db, { fetchImpl = fetch } = {}) {
  let ready = null;
  const ensureSchema = () => {
    // Clear the cached promise on failure so a transient D1 error on the first
    // write doesn't permanently wedge the inbox for this isolate — the next call
    // retries the CREATE TABLE rather than re-awaiting a rejected promise.
    if (!ready) {
      ready = db
        .prepare(CREATE_TABLE_SQL)
        .run()
        .then(() => upgradeTable(db))
        .catch((err) => {
          ready = null;
          throw err;
        });
    }
    return ready;
  };

  const canCopyPhoto = async () => {
    const { results } = await db
      .prepare(`SELECT COUNT(*) AS waiting FROM webmentions WHERE status = 'pending' AND photo_hash IS NOT NULL`)
      .all();
    return (results?.[0]?.waiting ?? 0) < MAX_WAITING_PHOTOS;
  };

  return {
    async store(mention) {
      await ensureSchema();
      let parsed = { type: "mention", url: mention.source };
      try {
        const { response } = await safeFetch(
          fetchImpl,
          mention.source,
          { headers: { accept: "text/html" } },
          // Cap below the package default (10s) so one slow source can't stall
          // the queue drain, which processes a batch's messages in sequence.
          { timeoutMs: 5000 },
        );
        if (response.ok) {
          parsed = { ...parsed, ...parseMention(await response.text(), mention) };
        }
      } catch (err) {
        // SSRF block, timeout, or unparseable source — keep the verified pair.
        console.error("Webmention mf2 parse failed:", err?.message);
      }
      const photo =
        parsed.author_photo && (await canCopyPhoto())
          ? await copyPhoto(parsed.author_photo, fetchImpl)
          : null;
      await db
        .prepare(UPSERT_SQL)
        .bind(
          mention.source,
          mention.target,
          parsed.author_name ?? null,
          parsed.author_url ?? null,
          parsed.author_photo ?? null,
          parsed.content ?? null,
          parsed.url ?? mention.source,
          parsed.type ?? "mention",
          parsed.published ?? null,
          mention.verifiedAt,
          photo?.hash ?? null,
          photo?.type ?? null,
          photo?.data ?? null,
        )
        .run();
    },

    async remove(source, target) {
      await ensureSchema();
      await db
        .prepare(`DELETE FROM webmentions WHERE source = ?1 AND target = ?2`)
        .bind(source, target)
        .run();
    },

    /** Approved mentions only — of `target`, or of every page without one. */
    async list(target) {
      await ensureSchema();
      const statement =
        target === undefined
          ? db.prepare(`SELECT ${SELECT_COLUMNS} FROM webmentions WHERE status = 'approved' ${ORDER_BY}`)
          : db
              .prepare(
                `SELECT ${SELECT_COLUMNS} FROM webmentions WHERE target = ?1 AND status = 'approved' ${ORDER_BY}`,
              )
              .bind(target);
      const { results } = await statement.all();
      return (results ?? []).map(rowToMention);
    },

    /** The copied photo with this hash, when an approved mention shows it. */
    async photo(hash) {
      await ensureSchema();
      const { results } = await db
        .prepare(
          `SELECT photo_type, photo_data FROM webmentions WHERE photo_hash = ?1 AND status = 'approved' LIMIT 1`,
        )
        .bind(hash)
        .all();
      const row = results?.[0];
      // D1 returns a BLOB as an array of numbers.
      return row ? { type: row.photo_type, data: new Uint8Array(row.photo_data) } : null;
    },
  };
}

// ---------------------------------------------------------------------------
// microformats2 extraction — turn a source page into a rich mention record.
// ---------------------------------------------------------------------------

// Reply/like/repost/bookmark properties, in the order we report them. The first
// one whose value points at the target decides the mention's `type`.
const RESPONSE_TYPES = [
  ["like-of", "like"],
  ["repost-of", "repost"],
  ["in-reply-to", "reply"],
  ["bookmark-of", "bookmark"],
];

/** First string-ish value of an mf2 property, or undefined. */
function valueOf(prop) {
  if (prop == null) return undefined;
  if (typeof prop === "string") return prop;
  // Html ({ value, html }) or Image ({ value, alt }) or h-* root ({ value }).
  if (typeof prop.value === "string") return prop.value;
  return undefined;
}

function firstString(properties, key) {
  const values = properties?.[key];
  return Array.isArray(values) ? valueOf(values[0]) : undefined;
}

/** Whether an mf2 property value (string, h-cite root, or url) is `target`. */
function pointsAt(prop, target) {
  if (typeof prop === "string") return prop === target;
  if (prop && typeof prop === "object") {
    if (valueOf(prop) === target) return true;
    const url = prop.properties && firstString(prop.properties, "url");
    if (url === target) return true;
  }
  return false;
}

function detectType(properties, target) {
  for (const [key, type] of RESPONSE_TYPES) {
    const values = properties?.[key];
    if (Array.isArray(values) && values.some((v) => pointsAt(v, target))) {
      return type;
    }
  }
  return "mention";
}

function extractAuthor(properties) {
  const author = properties?.author?.[0];
  if (author == null) return {};
  if (typeof author === "string") return { author_name: author };
  const props = author.properties ?? {};
  return {
    author_name: firstString(props, "name"),
    author_url: firstString(props, "url"),
    author_photo: firstString(props, "photo"),
  };
}

function extractContent(properties) {
  const content = properties?.content?.[0];
  const text =
    valueOf(content) ?? firstString(properties, "summary") ?? firstString(properties, "name");
  if (!text) return undefined;
  // Cap stored content; the edge-render escapes it, this just bounds storage.
  return text.length > 1000 ? `${text.slice(0, 1000)}…` : text;
}

/**
 * Parse the `h-entry` (or bare `h-card`) of a webmention source into the row
 * the edge-render expects. `mention` provides `source`/`target` fallbacks.
 */
export function parseMention(html, { source, target }) {
  let entry;
  let card;
  try {
    const { items } = mf2(html, { baseUrl: source });
    for (const item of items ?? []) {
      const types = item.type ?? [];
      if (!entry && types.includes("h-entry")) entry = item;
      if (!card && types.includes("h-card")) card = item;
    }
  } catch (err) {
    console.error("Webmention mf2 parse error:", err?.message);
  }

  // A bare h-card source (e.g. a "likes" aggregator) still yields an author.
  const properties = entry?.properties ?? {};
  const author = entry
    ? extractAuthor(properties)
    : card
      ? extractAuthor({ author: [card] })
      : {};

  return {
    author_name: author.author_name,
    author_url: author.author_url,
    author_photo: author.author_photo,
    content: extractContent(properties),
    url: firstString(properties, "url") ?? source,
    type: detectType(properties, target),
    published: firstString(properties, "published"),
  };
}
