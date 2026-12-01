import { describe, it, expect } from "vitest";
import {
  parseArgs,
  expandPlaceholders,
  pickPath,
  upsertEnvLine,
  isFailure,
  formatStatus,
  isJson,
} from "../template/scripts/cf-api.js";

describe("parseArgs", () => {
  it("parses method and path", () => {
    expect(parseArgs(["get", "/zones"])).toEqual({
      method: "GET",
      path: "/zones",
      body: undefined,
      save: undefined,
    });
  });

  it("parses a body and --save in any position", () => {
    const args = parseArgs(["--save", "CF_ZONE_ID=result.0.id", "POST", "/graphql", "{}"]);
    expect(args.body).toBe("{}");
    expect(args.save).toEqual({ key: "CF_ZONE_ID", path: "result.0.id" });
  });

  it("rejects unknown methods, relative paths, and extra arguments", () => {
    expect(() => parseArgs(["FETCH", "/zones"])).toThrow(/Usage/);
    expect(() => parseArgs(["GET", "zones"])).toThrow(/Usage/);
    expect(() => parseArgs(["GET", "/zones", "{}", "extra"])).toThrow(/Usage/);
  });

  it("rejects malformed --save and refuses to overwrite the token", () => {
    expect(() => parseArgs(["GET", "/zones", "--save", "nope"])).toThrow(/KEY=dot\.path/);
    expect(() => parseArgs(["GET", "/zones", "--save", "lower=a.b"])).toThrow(/KEY=dot\.path/);
    expect(() => parseArgs(["GET", "/zones", "--save", "CF_API_TOKEN=result.id"])).toThrow(
      /CF_API_TOKEN/,
    );
  });
});

describe("expandPlaceholders", () => {
  const env = "CF_API_TOKEN=secret\nCF_ZONE_ID=zone123\nEMPTY=";
  const siteConfig = "SITE_DOMAIN=example.com\nCF_ZONE_ID=stale";

  it("fills placeholders, preferring earlier sources", () => {
    expect(expandPlaceholders("/zones/{CF_ZONE_ID}?name={SITE_DOMAIN}", [env, siteConfig])).toBe(
      "/zones/zone123?name=example.com",
    );
  });

  it("leaves JSON braces and lowercase tokens alone", () => {
    const body = '{"query":"{ viewer { zones } }","name":"{SITE_DOMAIN}"}';
    expect(expandPlaceholders(body, [siteConfig])).toBe(
      '{"query":"{ viewer { zones } }","name":"example.com"}',
    );
  });

  it("names the missing key", () => {
    expect(() => expandPlaceholders("/accounts/{CF_ACCOUNT_ID}", [env])).toThrow(
      "CF_ACCOUNT_ID is not set in .env or .site-config",
    );
  });

  it("never expands the API token", () => {
    expect(() => expandPlaceholders("/x?t={CF_API_TOKEN}", [env])).toThrow(/placeholder/);
  });
});

describe("pickPath", () => {
  const json = { result: [{ id: "abc" }], count: 0 };

  it("walks objects and arrays", () => {
    expect(pickPath(json, "result.0.id")).toBe("abc");
    expect(pickPath(json, "count")).toBe(0);
  });

  it("returns undefined when the path is absent", () => {
    expect(pickPath(json, "result.1.id")).toBeUndefined();
    expect(pickPath(json, "count.x")).toBeUndefined();
  });
});

describe("upsertEnvLine", () => {
  it("replaces an existing line, including an empty one", () => {
    expect(upsertEnvLine("A=1\nCF_ZONE_ID=\nB=2\n", "CF_ZONE_ID", "z")).toBe(
      "A=1\nCF_ZONE_ID=z\nB=2\n",
    );
  });

  it("appends with exactly one separating newline", () => {
    expect(upsertEnvLine("A=1", "B", "2")).toBe("A=1\nB=2\n");
    expect(upsertEnvLine("A=1\n", "B", "2")).toBe("A=1\nB=2\n");
    expect(upsertEnvLine("", "B", "2")).toBe("B=2\n");
  });

  it("writes $-patterns in the value literally", () => {
    expect(upsertEnvLine("A=old\n", "A", "x$&y$1$$z$`$'")).toBe("A=x$&y$1$$z$`$'\n");
  });

  it("rejects values containing newlines or other control characters", () => {
    for (const value of ["a\nB=evil", "a\rB=evil", "a\r\nB=evil", "a\0b", "a b", "a\x7fb"]) {
      expect(() => upsertEnvLine("A=1\n", "CF_ZONE_ID", value)).toThrow(/control character/);
    }
  });

  it("rejects keys that are not env var names", () => {
    for (const key of ["", "1A", "A-B", "A.*", "A=B", "A\nB"]) {
      expect(() => upsertEnvLine("A=1\n", key, "v")).toThrow(/env var name/);
    }
  });

  it("does not treat the key as a regex", () => {
    expect(upsertEnvLine("AXB=1\n", "A_B", "2")).toBe("AXB=1\nA_B=2\n");
  });
});

describe("isFailure", () => {
  it("treats non-2xx, success:false, and GraphQL errors as failures", () => {
    expect(isFailure(403, { success: true })).toBe(true);
    expect(isFailure(200, { success: false })).toBe(true);
    expect(isFailure(200, { data: null, errors: [{ message: "x" }] })).toBe(true);
  });

  it("accepts REST and GraphQL successes", () => {
    expect(isFailure(200, { success: true, errors: [] })).toBe(false);
    expect(isFailure(200, { data: {}, errors: null })).toBe(false);
  });
});

describe("formatStatus", () => {
  it("reports set and missing keys without revealing values", () => {
    const status = formatStatus("CF_API_TOKEN=secret-value\nCF_ZONE_ID=\n");
    expect(status).toContain("CF_API_TOKEN: set");
    expect(status).toContain("CF_ZONE_ID: missing");
    expect(status).toContain("CF_ACCOUNT_ID: missing");
    expect(status).not.toContain("secret-value");
  });
});

describe("isJson", () => {
  it("distinguishes JSON bodies from raw SQL", () => {
    expect(isJson('{"query":"{ viewer { zones } }"}')).toBe(true);
    expect(isJson("SELECT 1 FORMAT JSON")).toBe(false);
  });
});
