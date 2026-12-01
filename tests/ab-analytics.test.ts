import { describe, it, expect } from "vitest";
import {
  buildConversionQuery,
  buildImpressionDataPoint,
  buildConversionDataPoint,
  tallyVariantCounts,
} from "../template/scripts/ab-analytics.js";

// ---------------------------------------------------------------------------
// buildConversionQuery
// ---------------------------------------------------------------------------

describe("buildConversionQuery", () => {
  it("generates SQL for a given experiment ID", () => {
    const sql = buildConversionQuery("homepage-hero", 14);
    expect(sql).toContain("homepage-hero");
    expect(sql).toContain("_sample_interval");
    expect(sql).toContain("14");
  });

  it("includes variant grouping", () => {
    const sql = buildConversionQuery("pricing-cta", 7);
    expect(sql).toContain("GROUP BY");
    expect(sql).toContain("blob1");
  });

  it("calculates weighted counts using _sample_interval", () => {
    const sql = buildConversionQuery("test", 30);
    expect(sql).toMatch(/SUM\(.*_sample_interval/);
  });

  it("filters by experiment ID in index1", () => {
    const sql = buildConversionQuery("my-exp", 14);
    expect(sql).toContain("index1 = 'my-exp'");
  });

  it("returns per-variant, per-event counts as JSON", () => {
    const sql = buildConversionQuery("my-exp", 14);
    expect(sql).toContain("blob2 AS event");
    expect(sql).toContain("GROUP BY variant, event");
    expect(sql.trim().endsWith("FORMAT JSON")).toBe(true);
  });

  it("counts distinct sessions so repeat reports are one conversion", () => {
    expect(buildConversionQuery("my-exp", 14)).toContain("count(DISTINCT blob3) AS sessions");
  });

  it("strips characters that could break out of the SQL literal", () => {
    expect(buildConversionQuery("x' OR 1=1 --", 14)).toContain("index1 = 'xOR11--'");
  });

  it("uses the specified lookback days", () => {
    const sql = buildConversionQuery("test", 90);
    expect(sql).toContain("90");
  });
});

// ---------------------------------------------------------------------------
// buildImpressionDataPoint / buildConversionDataPoint
// ---------------------------------------------------------------------------

describe("buildImpressionDataPoint", () => {
  it("returns the correct shape", () => {
    const dp = buildImpressionDataPoint("homepage-hero", "variant-a", "sess-123");
    expect(dp.indexes).toEqual(["homepage-hero"]);
    expect(dp.blobs).toEqual(["variant-a", "impression", "sess-123"]);
    expect(dp.doubles).toEqual([1]);
  });
});

describe("buildConversionDataPoint", () => {
  it("returns the correct shape with event type", () => {
    const dp = buildConversionDataPoint(
      "homepage-hero",
      "variant-a",
      "contact-form-submit",
      "sess-456",
    );
    expect(dp.indexes).toEqual(["homepage-hero"]);
    expect(dp.blobs).toEqual(["variant-a", "contact-form-submit", "sess-456"]);
    expect(dp.doubles).toEqual([1]);
  });
});

// ---------------------------------------------------------------------------
// tallyVariantCounts
// ---------------------------------------------------------------------------

describe("tallyVariantCounts", () => {
  const variants = ["control", "variant-a"];

  it("folds rows into per-variant totals in variant order", () => {
    const rows = [
      { variant: "variant-a", event: "contact-form-submit", events: "9" },
      { variant: "control", event: "impression", events: "120" },
      { variant: "variant-a", event: "impression", events: 118 },
      { variant: "control", event: "contact-form-submit", events: 4 },
    ];
    expect(tallyVariantCounts(rows, variants, "contact-form-submit")).toEqual([
      { name: "control", impressions: 120, conversions: 4 },
      { name: "variant-a", impressions: 118, conversions: 9 },
    ]);
  });

  it("counts only the experiment's own metric as a conversion", () => {
    const rows = [
      { variant: "control", event: "impression", events: 10 },
      { variant: "control", event: "newsletter-signup", events: 5 },
    ];
    expect(tallyVariantCounts(rows, variants, "contact-form-submit")[0].conversions).toBe(0);
  });

  it("reports zeros for a variant with no rows and ignores unknown variants", () => {
    const rows = [{ variant: "variant-z", event: "impression", events: 50 }];
    expect(tallyVariantCounts(rows, variants, "goal")).toEqual([
      { name: "control", impressions: 0, conversions: 0 },
      { name: "variant-a", impressions: 0, conversions: 0 },
    ]);
  });

  it("counts conversions by distinct session, impressions by event", () => {
    const rows = [
      { variant: "control", event: "impression", events: 200, sessions: 150 },
      // One visitor clicking 40 times, plus two others.
      { variant: "control", event: "goal", events: 42, sessions: 3 },
    ];
    expect(tallyVariantCounts(rows, variants, "goal")[0]).toEqual({
      name: "control",
      impressions: 200,
      conversions: 3,
    });
  });

  it("caps conversions at impressions", () => {
    const rows = [
      { variant: "control", event: "impression", events: 3 },
      { variant: "control", event: "goal", events: 7 },
    ];
    expect(tallyVariantCounts(rows, variants, "goal")[0]).toEqual({
      name: "control",
      impressions: 3,
      conversions: 3,
    });
  });
});
