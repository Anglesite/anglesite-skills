import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { collections } from "../template/src/content.config.js";

const templateDir = resolve(import.meta.dirname, "..", "template");

function astroFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return astroFiles(path);
    return path.endsWith(".astro") ? [path] : [];
  });
}

describe("content collection dates", () => {
  const dateFields = Object.entries(collections).flatMap(([name, { schema }]: [string, any]) =>
    ["publishDate", "date"]
      .filter((field) => field in schema.shape)
      .map((field) => ({ name: `${name}.${field}`, schema: schema.shape[field] })),
  );

  it("covers every collection that has a date", () => {
    expect(dateFields.map(({ name }) => name).sort()).toEqual([
      "episodes.publishDate",
      "events.date",
      "experiments.date",
      "notes.publishDate",
      "posts.publishDate",
      "testimonials.date",
    ]);
  });

  it("accepts a date with quotes, and one without as Keystatic saves it", () => {
    // YAML reads `publishDate: 2026-12-31` as a Date, and "2026-12-31" as a string.
    const saved = new Date("2026-12-31T00:00:00.000Z");
    for (const { schema } of dateFields) {
      for (const value of [saved, "2026-12-31", "2026-12-31T00:00:00.000Z"]) {
        expect(schema.parse(value).toISOString()).toBe(saved.toISOString());
      }
    }
  });

  it("rejects a value that is not a date", () => {
    // Otherwise an Invalid Date throws in toISOString() mid-render.
    for (const { schema } of dateFields) {
      for (const value of ["some day", "", 20261231, null, new Date("nonsense")]) {
        expect(schema.safeParse(value).success).toBe(false);
      }
      const typo = schema.safeParse("2026-13-45");
      expect(typo.error?.issues[0].message).toBe("Invalid date");
    }
  });

  it("formats dates in UTC so date-only values don't shift a day west of Greenwich", () => {
    const offenders = astroFiles(join(templateDir, "src"))
      .flatMap((file) => {
        const src = readFileSync(file, "utf-8");
        const calls = src.match(/toLocaleDateString\([^)]*\{[^}]*\}/g) ?? [];
        return calls.filter((call) => !/timeZone:\s*["']UTC["']/.test(call)).map(() => file);
      });
    expect(offenders).toEqual([]);
  });
});
