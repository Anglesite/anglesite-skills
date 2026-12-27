/**
 * An in-memory SQLite database behind the part of the D1 API that the Workers
 * use (`prepare` → `bind` → `run`/`all`), so a test runs the real SQL. D1 is
 * SQLite, and Node has one built in.
 *
 * `getBuiltinModule` instead of `import "node:sqlite"`: bundlers that do not
 * know this newer built-in drop the `node:` prefix and look for a package.
 */
export function createSqliteD1() {
  const { DatabaseSync } = (process as any).getBuiltinModule("node:sqlite");
  const db = new DatabaseSync(":memory:");
  const statement = (sql: string, args: unknown[] = []) => ({
    bind: (...values: unknown[]) => statement(sql, values),
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    run: async () => {
      db.prepare(sql).run(...args);
      return {};
    },
  });
  return {
    /** The `env` binding. */
    binding: { prepare: (sql: string) => statement(sql) } as any,
    /** Run SQL directly, as `wrangler d1 execute` does. */
    execute: (sql: string): any[] => db.prepare(sql).all(),
  };
}
