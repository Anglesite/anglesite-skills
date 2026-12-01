import { describe, it, expect } from "vitest";
import {
  parseExperiments,
  getActiveExperiment,
  assignVariant,
  parseVariantCookie,
  serializeVariantCookie,
  resolveVariantPath,
  variantSourcePath,
  validateExperiments,
  type Experiment,
  type ExperimentConfig,
} from "../template/scripts/experiments.js";

// ---------------------------------------------------------------------------
// parseExperiments
// ---------------------------------------------------------------------------

describe("parseExperiments", () => {
  it("parses a single experiment", () => {
    const config: ExperimentConfig = {
      "homepage-hero": {
        page: "/",
        variants: ["control", "variant-a"],
        weights: [0.5, 0.5],
        metric: "contact-form-submit",
      },
    };
    const result = parseExperiments(config);
    expect(result).toHaveLength(1);
    expect(result[0].id).toBe("homepage-hero");
    expect(result[0].page).toBe("/");
    expect(result[0].variants).toEqual(["control", "variant-a"]);
  });

  it("parses multiple experiments", () => {
    const config: ExperimentConfig = {
      "homepage-hero": {
        page: "/",
        variants: ["control", "variant-a"],
        weights: [0.5, 0.5],
        metric: "contact-form-submit",
      },
      "pricing-cta": {
        page: "/pricing",
        variants: ["control", "variant-a", "variant-b"],
        weights: [0.34, 0.33, 0.33],
        metric: "checkout-start",
      },
    };
    const result = parseExperiments(config);
    expect(result).toHaveLength(2);
    expect(result[1].id).toBe("pricing-cta");
    expect(result[1].variants).toHaveLength(3);
  });

  it("returns empty array for empty config", () => {
    expect(parseExperiments({})).toEqual([]);
  });

  it("defaults active to true when not specified", () => {
    const config: ExperimentConfig = {
      "test-exp": {
        page: "/test",
        variants: ["control", "variant-a"],
        weights: [0.5, 0.5],
        metric: "click",
      },
    };
    const result = parseExperiments(config);
    expect(result[0].active).toBe(true);
  });

  it("preserves active: false", () => {
    const config: ExperimentConfig = {
      "test-exp": {
        page: "/test",
        variants: ["control", "variant-a"],
        weights: [0.5, 0.5],
        metric: "click",
        active: false,
      },
    };
    const result = parseExperiments(config);
    expect(result[0].active).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// getActiveExperiment
// ---------------------------------------------------------------------------

describe("getActiveExperiment", () => {
  const experiments: Experiment[] = [
    {
      id: "homepage-hero",
      page: "/",
      variants: ["control", "variant-a"],
      weights: [0.5, 0.5],
      metric: "contact-form-submit",
      active: true,
    },
    {
      id: "pricing-cta",
      page: "/pricing",
      variants: ["control", "variant-a"],
      weights: [0.5, 0.5],
      metric: "checkout-start",
      active: true,
    },
    {
      id: "paused-test",
      page: "/about",
      variants: ["control", "variant-a"],
      weights: [0.5, 0.5],
      metric: "scroll-depth",
      active: false,
    },
  ];

  it("returns the experiment matching the pathname", () => {
    const result = getActiveExperiment("/", experiments);
    expect(result?.id).toBe("homepage-hero");
  });

  it("returns the experiment for a nested path", () => {
    const result = getActiveExperiment("/pricing", experiments);
    expect(result?.id).toBe("pricing-cta");
  });

  it("returns undefined for a path with no experiment", () => {
    expect(getActiveExperiment("/contact", experiments)).toBeUndefined();
  });

  it("skips inactive experiments", () => {
    expect(getActiveExperiment("/about", experiments)).toBeUndefined();
  });

  it("normalizes trailing slashes", () => {
    expect(getActiveExperiment("/pricing/", experiments)?.id).toBe("pricing-cta");
  });

  it("returns undefined for empty experiments array", () => {
    expect(getActiveExperiment("/", [])).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// assignVariant — weighted random assignment
// ---------------------------------------------------------------------------

describe("assignVariant", () => {
  it("returns a variant from the list", () => {
    const variants = ["control", "variant-a"];
    const weights = [0.5, 0.5];
    const result = assignVariant(variants, weights);
    expect(variants).toContain(result);
  });

  it("respects weights over many iterations", () => {
    const variants = ["control", "variant-a"];
    const weights = [0.9, 0.1];
    const counts: Record<string, number> = { control: 0, "variant-a": 0 };
    for (let i = 0; i < 1000; i++) {
      counts[assignVariant(variants, weights)]++;
    }
    // With 90/10 split over 1000 trials, control should dominate
    expect(counts.control).toBeGreaterThan(800);
    expect(counts["variant-a"]).toBeGreaterThan(30);
  });

  it("handles a single variant", () => {
    expect(assignVariant(["control"], [1])).toBe("control");
  });

  it("handles three variants", () => {
    const variants = ["control", "variant-a", "variant-b"];
    const weights = [0.34, 0.33, 0.33];
    const result = assignVariant(variants, weights);
    expect(variants).toContain(result);
  });
});

// ---------------------------------------------------------------------------
// parseVariantCookie / serializeVariantCookie
// ---------------------------------------------------------------------------

describe("parseVariantCookie", () => {
  it("extracts the variant from a cookie header", () => {
    const header = "exp_homepage-hero=variant-a; other=value";
    expect(parseVariantCookie(header, "homepage-hero")).toBe("variant-a");
  });

  it("returns undefined when cookie is missing", () => {
    expect(parseVariantCookie("other=value", "homepage-hero")).toBeUndefined();
  });

  it("returns undefined for empty header", () => {
    expect(parseVariantCookie("", "homepage-hero")).toBeUndefined();
  });

  it("handles cookie with no spaces after semicolons", () => {
    const header = "a=1;exp_test=control;b=2";
    expect(parseVariantCookie(header, "test")).toBe("control");
  });
});

describe("serializeVariantCookie", () => {
  it("produces a Set-Cookie string", () => {
    const result = serializeVariantCookie("homepage-hero", "variant-a");
    expect(result).toContain("exp_homepage-hero=variant-a");
    expect(result).toContain("Path=/");
    expect(result).toContain("SameSite=Lax");
  });

  it("sets HttpOnly and Secure flags", () => {
    const result = serializeVariantCookie("test", "control");
    expect(result).toContain("HttpOnly");
    expect(result).toContain("Secure");
  });
});

// ---------------------------------------------------------------------------
// Variant pages
// ---------------------------------------------------------------------------

describe("resolveVariantPath", () => {
  it("is the directory URL Astro builds the variant page to", () => {
    expect(resolveVariantPath("homepage-hero", "variant-a")).toBe(
      "/ab/homepage-hero/variant-a/",
    );
  });

  it("does not depend on the page under test", () => {
    expect(resolveVariantPath("pricing-cta", "variant-b")).toBe(
      "/ab/pricing-cta/variant-b/",
    );
  });
});

describe("variantSourcePath", () => {
  it("is the source file that builds to resolveVariantPath", () => {
    expect(variantSourcePath("homepage-hero", "variant-a")).toBe(
      "src/pages/ab/homepage-hero/variant-a.astro",
    );
  });
});

// ---------------------------------------------------------------------------
// validateExperiments
// ---------------------------------------------------------------------------

describe("validateExperiments", () => {
  const valid = {
    id: "homepage-hero",
    page: "/",
    variants: ["control", "variant-a"],
    weights: [0.5, 0.5],
    metric: "contact-form-submit",
    active: true,
  };

  it("accepts a well-formed definition and keeps extra fields", () => {
    const { experiments, errors } = validateExperiments([{ ...valid, name: "Hero" }]);
    expect(errors).toEqual([]);
    expect(experiments[0].name).toBe("Hero");
  });

  it("accepts an empty array", () => {
    expect(validateExperiments([])).toEqual({ experiments: [], errors: [] });
  });

  it("rejects a non-array (the KV value must be an array)", () => {
    expect(validateExperiments({ "homepage-hero": valid }).errors[0]).toMatch(/JSON array/);
  });

  it.each([
    [{ id: "Homepage Hero" }, /id must use only lowercase/],
    [{ page: "pricing" }, /page must be a path/],
    [{ page: "/pricing/" }, /must not end with/],
    [{ variants: ["variant-a", "control"] }, /"control" first/],
    [{ variants: ["control"], weights: [1] }, /at least one variant/],
    [{ variants: ["control", "Variant A"] }, /variant names must use/],
    [{ weights: [0.5] }, /one positive number per variant/],
    [{ weights: [0.5, 0.6] }, /add up to 1/],
    [{ weights: [1, 0] }, /one positive number per variant/],
    [{ metric: "Contact Form" }, /metric must be/],
    [{ metric: "impression" }, /reserved for counting visitors/],
    [{ active: "yes" }, /active must be true or false/],
  ])("rejects %j", (override, message) => {
    const { experiments, errors } = validateExperiments([{ ...valid, ...override }]);
    expect(errors.join("\n")).toMatch(message);
    expect(experiments).toEqual([]);
  });

  it("rejects duplicate ids and two active experiments on one page", () => {
    expect(validateExperiments([valid, valid]).errors.join("\n")).toMatch(/used more than once/);
    const errors = validateExperiments([valid, { ...valid, id: "other" }]).errors;
    expect(errors.join("\n")).toMatch(/already uses \//);
  });

  it("allows a second experiment on the same page once the first is inactive", () => {
    const { errors } = validateExperiments([
      { ...valid, active: false },
      { ...valid, id: "homepage-cta" },
    ]);
    expect(errors).toEqual([]);
  });
});
