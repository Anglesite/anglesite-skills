import { describe, it, expect } from "vitest";
import {
  parseHistory,
  addOutcome,
  serializeHistory,
  type ExperimentOutcome,
} from "../template/scripts/ab-outcomes.js";

function outcome(overrides: Partial<ExperimentOutcome> = {}): ExperimentOutcome {
  return {
    experimentId: "homepage-hero",
    name: "Homepage headline",
    page: "/",
    metric: "contact-form-submit",
    hypothesis: "A specific headline converts better",
    controlCopy: "Welcome",
    variantCopy: "Fresh eggs, every week",
    winner: "variant-a",
    results: [
      { name: "control", impressions: 400, conversions: 12 },
      { name: "variant-a", impressions: 410, conversions: 27 },
    ],
    startedAt: "2026-03-01",
    concludedAt: "2026-03-21",
    notes: "",
    ...overrides,
  };
}

describe("parseHistory", () => {
  it("treats a missing or empty file as no history", () => {
    expect(parseHistory("")).toEqual([]);
    expect(parseHistory("  \n")).toEqual([]);
  });

  it("parses a stored history", () => {
    expect(parseHistory(JSON.stringify([outcome()]))).toEqual([outcome()]);
  });

  it("rejects a file that is not a JSON array", () => {
    expect(() => parseHistory("{}")).toThrow(/JSON array/);
    expect(() => parseHistory("not json")).toThrow();
  });
});

describe("addOutcome", () => {
  it("puts the newest outcome first", () => {
    const older = outcome({ experimentId: "pricing-cta", startedAt: "2026-01-05" });
    const history = addOutcome([older], outcome());
    expect(history.map((entry) => entry.experimentId)).toEqual(["homepage-hero", "pricing-cta"]);
  });

  it("replaces an earlier record of the same run instead of duplicating it", () => {
    const history = addOutcome([outcome({ winner: "inconclusive" })], outcome());
    expect(history).toHaveLength(1);
    expect(history[0].winner).toBe("variant-a");
  });

  it("keeps a re-run of the same experiment id as a separate record", () => {
    const history = addOutcome([outcome()], outcome({ startedAt: "2026-06-01" }));
    expect(history).toHaveLength(2);
  });

  it("does not mutate the history it was given", () => {
    const original = [outcome({ experimentId: "pricing-cta" })];
    addOutcome(original, outcome());
    expect(original).toHaveLength(1);
  });
});

describe("serializeHistory", () => {
  it("round-trips through parseHistory, including quotes in owner copy", () => {
    const history = [outcome({ variantCopy: `Sam's "best" eggs`, notes: "line\nbreak" })];
    const text = serializeHistory(history);
    expect(text.endsWith("\n")).toBe(true);
    expect(parseHistory(text)).toEqual(history);
  });
});
