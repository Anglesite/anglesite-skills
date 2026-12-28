/**
 * Review the webmentions that other websites sent.
 *
 * The site Worker stores each new mention as "pending" and shows only
 * "approved" ones (worker/webmention-inbox.js). This script lists what waits
 * and records the owner's decision in the site's D1 database, through the
 * project's own Wrangler sign-in — so approval adds no public page, password,
 * or endpoint to the site.
 *
 * Everything in a mention was written by a stranger. The listing removes
 * control characters and marks the text as quoted, and decisions are sent by
 * number, so no mention text ever becomes part of an SQL statement.
 *
 * @module
 */

import { execFile } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

const USAGE = `Usage:
  npm run ai-webmentions -- list [--status pending|approved|hidden|all]
  npm run ai-webmentions -- photo <id> [<id> ...]
  npm run ai-webmentions -- approve <id> [<id> ...]
  npm run ai-webmentions -- hide <id> [<id> ...]

Add --local to use the preview database of \`npm run preview\` instead of the live site.`;

/** Mentions shown by one `list`. */
export const LIST_LIMIT = 25;

const STATUSES = ["pending", "approved", "hidden"] as const;
export type MentionStatus = (typeof STATUSES)[number];

const COMMAND_STATUS = { approve: "approved", hide: "hidden" } as const;

/** One row of the `webmentions` table, as `buildListSql` selects it. */
export interface MentionRow {
  row_id: number;
  verified_at: number;
  status: MentionStatus;
  source: string;
  target: string;
  author_name: string | null;
  author_url: string | null;
  author_photo: string | null;
  /** 1 when the site has a copy of the photo to show. */
  has_photo: 0 | 1;
  content: string | null;
  url: string | null;
  type: string | null;
  total: number;
}

/** A parsed mention id: the row, and the version of it that was listed. */
export interface MentionId {
  rowId: number;
  verifiedAt: number;
}

export type CliArgs =
  | { command: "list"; status: MentionStatus | "all"; local: boolean }
  | { command: "approve" | "hide" | "photo"; ids: MentionId[]; local: boolean };

/**
 * The id the owner's decision refers to. It names the row *and* the moment the
 * site last read the source, so a decision cannot land on text that changed
 * after it was listed.
 */
export function formatMentionId({ rowId, verifiedAt }: MentionId): string {
  return `${rowId}-${verifiedAt.toString(36)}`;
}

/** @returns undefined when `value` is not an id that `formatMentionId` made. */
export function parseMentionId(value: string): MentionId | undefined {
  const match = value.match(/^([1-9]\d*)-([0-9a-z]+)$/);
  if (!match) return undefined;
  const id = { rowId: Number(match[1]), verifiedAt: parseInt(match[2], 36) };
  if (!Number.isSafeInteger(id.rowId) || !Number.isSafeInteger(id.verifiedAt)) return undefined;
  return id;
}

/**
 * Parse CLI arguments.
 * @throws Error with the usage text when the arguments are invalid.
 */
export function parseArgs(argv: string[]): CliArgs {
  const local = argv.includes("--local");
  const [command, ...rest] = argv.filter((arg) => arg !== "--local");
  if (command === "list") {
    if (rest.length === 0) return { command, status: "pending", local };
    const [flag, status] = rest;
    if (rest.length === 2 && flag === "--status" && [...STATUSES, "all"].includes(status)) {
      return { command, status: status as MentionStatus | "all", local };
    }
  }
  if (command === "approve" || command === "hide" || command === "photo") {
    const ids = rest.map(parseMentionId).filter((id) => id !== undefined);
    if (ids.length > 0 && ids.length === rest.length) return { command, ids, local };
  }
  throw new Error(USAGE);
}

export function buildListSql(status: MentionStatus | "all"): string {
  const where = status === "all" ? "" : `WHERE status = '${status}' `;
  return (
    `SELECT rowid AS row_id, verified_at, status, source, target, author_name, author_url, ` +
    `author_photo, photo_hash IS NOT NULL AS has_photo, content, url, type, COUNT(*) OVER () AS total ` +
    `FROM webmentions ${where}ORDER BY verified_at ASC LIMIT ${LIST_LIMIT}`
  );
}

export function buildDecisionSql(status: MentionStatus, ids: MentionId[]): string {
  const rows = ids
    .map(({ rowId, verifiedAt }) => `(rowid = ${rowId} AND verified_at = ${verifiedAt})`)
    .join(" OR ");
  // A hidden mention gives up the site's copy of the photo too.
  const photo = status === "hidden" ? ", photo_hash = NULL, photo_type = NULL, photo_data = NULL" : "";
  return `UPDATE webmentions SET status = '${status}'${photo} WHERE ${rows} RETURNING rowid AS row_id, verified_at, target`;
}

/** The site's copies of the photos, as hex text because `--json` has no bytes. */
export function buildPhotoSql(ids: MentionId[]): string {
  const rows = ids
    .map(({ rowId, verifiedAt }) => `(rowid = ${rowId} AND verified_at = ${verifiedAt})`)
    .join(" OR ");
  return `SELECT rowid AS row_id, verified_at, photo_type, hex(photo_data) AS photo_hex FROM webmentions WHERE (${rows}) AND photo_data IS NOT NULL`;
}

export interface PhotoRow {
  row_id: number;
  verified_at: number;
  photo_type: string;
  photo_hex: string;
}

/** File name and content of each copied photo. */
export function photoFiles(rows: PhotoRow[]): { id: string; name: string; data: Buffer }[] {
  return rows.map((row) => {
    const id = formatMentionId({ rowId: row.row_id, verifiedAt: row.verified_at });
    const extension = row.photo_type.match(/^image\/(jpeg|png|gif|webp|avif)$/)?.[1] ?? "bin";
    return { id, name: `${id}.${extension}`, data: Buffer.from(row.photo_hex, "hex") };
  });
}

/**
 * One line of a stranger's text, safe to print: no line breaks, terminal
 * escape codes, or invisible characters that reorder or hide text.
 */
export function printable(value: string): string {
  return value
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ")
    .replace(/[\p{Cf}\p{Co}\p{Cs}]/gu, "")
    .trim();
}

function formatMention(row: MentionRow, showStatus: boolean): string {
  const id = formatMentionId({ rowId: row.row_id, verifiedAt: row.verified_at });
  const lines = [
    `[${id}] ${printable(row.type ?? "mention")}${showStatus ? ` (${row.status})` : ""}`,
    `  on your page: ${printable(row.target)}`,
    `  sent from:    ${printable(row.source)}`,
  ];
  const quoted: [string, string | null][] = [
    ["name", row.author_name],
    ["website", row.author_url],
    [row.has_photo ? "photo" : "photo that the site can't show", row.author_photo],
    ["link", row.url === row.source ? null : row.url],
    ["text", row.content],
  ];
  for (const [label, value] of quoted) {
    if (value) lines.push(`  > ${label}: ${printable(value)}`);
  }
  return lines.join("\n");
}

export function formatList(rows: MentionRow[], status: MentionStatus | "all"): string {
  const label = status === "all" ? "" : `${status} `;
  if (rows.length === 0) return `No ${label}webmentions.`;
  const total = rows[0].total;
  const heading = `${total} ${label}webmention${total === 1 ? "" : "s"}${
    total > rows.length ? ` (the ${rows.length} oldest are shown)` : ""
  }. Other people wrote the lines that start with ">".`;
  return [heading, ...rows.map((row) => formatMention(row, status === "all"))].join("\n\n");
}

/** Result text of a decision, and whether every id was found. */
export function formatDecision(
  command: "approve" | "hide",
  ids: MentionId[],
  changed: Pick<MentionRow, "row_id" | "verified_at" | "target">[],
): { ok: boolean; text: string } {
  const done = new Map(
    changed.map((row) => [
      formatMentionId({ rowId: row.row_id, verifiedAt: row.verified_at }),
      row.target,
    ]),
  );
  const lines: string[] = [];
  let ok = true;
  for (const id of new Set(ids.map(formatMentionId))) {
    const target = done.get(id);
    if (target === undefined) {
      ok = false;
      lines.push(`${id} is gone, or changed after you listed it. List the webmentions again.`);
    } else if (command === "approve") {
      lines.push(`Approved ${id}. It shows on ${printable(target)} within about a minute.`);
    } else {
      lines.push(`Hid ${id}. It does not show on ${printable(target)}.`);
    }
  }
  return { ok, text: lines.join("\n") };
}

/** Turn a Wrangler or D1 error into what to do next. */
export function explainError(message: string): { empty: boolean; text: string } {
  if (/no such table: webmentions/i.test(message)) {
    return { empty: true, text: "No webmentions yet — no other website has sent one." };
  }
  if (/no such column: status/i.test(message)) {
    return {
      empty: false,
      text:
        "The live site does not have the approval step yet, so it shows every webmention. " +
        "Publish the site, open one of its notes or blog posts, then run this again.",
    };
  }
  if (/no such column: photo_/i.test(message)) {
    return {
      empty: false,
      text:
        "The live site has an older version of the reply code. " +
        "Publish the site, open one of its notes or blog posts, then run this again.",
    };
  }
  return { empty: false, text: message.trim() };
}

/** Rows from the output of `wrangler d1 execute --json`. */
export function parseRows<T>(stdout: string): T[] {
  const parsed = JSON.parse(stdout) as { results?: T[] }[];
  return parsed[0]?.results ?? [];
}

function query<T>(sql: string, local: boolean): Promise<T[]> {
  // Run Wrangler's own file with Node: `npx` needs a shell on Windows, and a
  // shell would read the SQL.
  const wrangler = resolve(process.cwd(), "node_modules/wrangler/bin/wrangler.js");
  if (!existsSync(wrangler)) {
    return Promise.reject(new Error("Wrangler is not installed — run `npm install` first."));
  }
  const args = [
    wrangler,
    ...["d1", "execute", "WEBMENTION_INBOX", local ? "--local" : "--remote"],
    ...["--json", "--yes", "--command", sql],
  ];
  return new Promise((done, fail) => {
    execFile(process.execPath, args, { maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) return fail(new Error(`${stdout}\n${stderr}`.trim() || error.message));
      try {
        done(parseRows<T>(stdout));
      } catch {
        fail(new Error(`Wrangler returned an unexpected answer:\n${stdout}`));
      }
    });
  });
}

async function main(): Promise<number> {
  let args: CliArgs;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error((error as Error).message);
    return 2;
  }
  try {
    if (args.command === "list") {
      console.log(formatList(await query(buildListSql(args.status), args.local), args.status));
      return 0;
    }
    if (args.command === "photo") {
      const folder = join(".anglesite", "webmention-photos");
      const files = photoFiles(await query(buildPhotoSql(args.ids), args.local));
      mkdirSync(folder, { recursive: true });
      for (const { name, data } of files) writeFileSync(join(folder, name), data);
      const saved = new Map(files.map(({ id, name }) => [id, join(folder, name)]));
      const ids = [...new Set(args.ids.map(formatMentionId))];
      console.log(
        ids.map((id) => (saved.has(id) ? `Saved ${saved.get(id)}` : `${id} has no photo.`)).join("\n"),
      );
      return saved.size === ids.length ? 0 : 1;
    }
    const sql = buildDecisionSql(COMMAND_STATUS[args.command], args.ids);
    const result = formatDecision(args.command, args.ids, await query(sql, args.local));
    console.log(result.text);
    return result.ok ? 0 : 1;
  } catch (error) {
    const { empty, text } = explainError((error as Error).message);
    if (empty && args.command === "list") {
      console.log(text);
      return 0;
    }
    console.error(text);
    return 1;
  }
}

if (basename(process.argv[1] ?? "") === "webmentions.ts") {
  process.exit(await main());
}
