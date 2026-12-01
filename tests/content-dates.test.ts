import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

const templateDir = resolve(import.meta.dirname, "..", "template");
const contentConfig = readFileSync(join(templateDir, "src/content.config.ts"), "utf-8");

function astroFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return astroFiles(path);
    return path.endsWith(".astro") ? [path] : [];
  });
}

describe("content collection dates", () => {
  it("parses every date field through the validating dateString() helper", () => {
    // A bare `z.string().transform((str) => new Date(str))` lets typos through
    // as Invalid Date, which then throws in toISOString() mid-render.
    expect(contentConfig).not.toMatch(/z\.string\(\)\.transform\(\(str\) => new Date\(str\)\)/);
    expect(contentConfig).toMatch(/Number\.isNaN\(Date\.parse\(str\)\)/);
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
