import { describe, it, expect, vi, beforeEach } from "vitest";

// Use vi.hoisted so mock references are available inside vi.mock factories
const { mockSatori, mockRender, MockResvg, FAKE_FONT_PATH, FAKE_WOFF2 } =
  vi.hoisted(() => {
    const mockRender = vi.fn();
    return {
      mockSatori: vi.fn(),
      mockRender,
      MockResvg: vi.fn(function () {
        return { render: mockRender };
      }),
      FAKE_FONT_PATH: "/__mocked__/inter-latin-400-normal.woff2",
      // WOFF2 signature ("wOF2") — satori is mocked, so the rest doesn't matter
      FAKE_WOFF2: Buffer.from([0x77, 0x4f, 0x46, 0x32]),
    };
  });

vi.mock("satori", () => ({ default: mockSatori }));
vi.mock("@resvg/resvg-js", () => ({ Resvg: MockResvg }));
vi.mock("sharp", () => ({ default: vi.fn() }));

// Intercept the @fontsource/inter require.resolve + readFileSync chain so the
// loadFont code path runs without needing the npm package installed locally.
vi.mock("node:module", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:module")>();
  return {
    ...actual,
    createRequire: () => ({
      resolve: (id: string) => {
        if (id.includes("inter-latin-400-normal.woff2")) return FAKE_FONT_PATH;
        throw new Error(`createRequire mock: unhandled id ${id}`);
      },
    }),
  };
});

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    readFileSync: vi.fn((path: unknown, ...rest: unknown[]) => {
      if (path === FAKE_FONT_PATH) return FAKE_WOFF2;
      // @ts-expect-error — pass through to the real implementation
      return actual.readFileSync(path, ...rest);
    }),
  };
});

import { renderOgImage } from "../template/scripts/satori-og.js";
import { OG_WIDTH, OG_HEIGHT, type OgColors } from "../template/scripts/og-templates.js";

const colors: OgColors = { primary: "#2563eb", bg: "#ffffff", text: "#1a1a1a" };
const fakeSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630"></svg>';
const fakePng = Buffer.from("fake-png-data");

beforeEach(() => {
  vi.clearAllMocks();
  mockSatori.mockResolvedValue(fakeSvg);
  mockRender.mockReturnValue({ asPng: () => new Uint8Array(fakePng) });
});

// ---------------------------------------------------------------------------
// renderOgImage
// ---------------------------------------------------------------------------

describe("renderOgImage", () => {
  it("calls satori with correct dimensions and returns a Buffer", async () => {
    const result = await renderOgImage({
      title: "Hello",
      siteName: "Test Site",
      colors,
      template: "text-only",
      fontData: Buffer.from("fake-font"),
    });

    expect(mockSatori).toHaveBeenCalledTimes(1);
    const [, options] = mockSatori.mock.calls[0];
    expect(options.width).toBe(OG_WIDTH);
    expect(options.height).toBe(OG_HEIGHT);
    expect(Buffer.isBuffer(result)).toBe(true);
  });

  it("passes the SVG output to Resvg for rasterization", async () => {
    await renderOgImage({
      title: "Page",
      siteName: "Site",
      colors,
      template: "text-only",
      fontData: Buffer.from("fake-font"),
    });

    expect(MockResvg).toHaveBeenCalledWith(fakeSvg);
    expect(mockRender).toHaveBeenCalledTimes(1);
  });

  it("uses text-logo template when specified with a logo", async () => {
    const logoSvg = '<svg><circle r="10"/></svg>';
    await renderOgImage({
      title: "About",
      siteName: "Biz",
      colors,
      template: "text-logo",
      logoSvg,
      fontData: Buffer.from("fake-font"),
    });

    expect(mockSatori).toHaveBeenCalledTimes(1);
    // The element tree passed to satori should include an img for the logo
    const [element] = mockSatori.mock.calls[0];
    const hasImg = JSON.stringify(element).includes("data:image/svg+xml");
    expect(hasImg).toBe(true);
  });

  it("falls back to text-only when template is text-logo but no logo provided", async () => {
    await renderOgImage({
      title: "About",
      siteName: "Biz",
      colors,
      template: "text-logo",
      logoSvg: "",
      fontData: Buffer.from("fake-font"),
    });

    expect(mockSatori).toHaveBeenCalledTimes(1);
    // Should still work — no img element in tree
    const [element] = mockSatori.mock.calls[0];
    const hasImg = JSON.stringify(element).includes("data:image/svg+xml");
    expect(hasImg).toBe(false);
  });

  it("includes at least one font in satori options", async () => {
    await renderOgImage({
      title: "Fonts",
      siteName: "Site",
      colors,
      template: "text-only",
      fontData: Buffer.from("fake-font"),
    });

    const [, options] = mockSatori.mock.calls[0];
    expect(options.fonts).toBeDefined();
    expect(options.fonts.length).toBeGreaterThanOrEqual(1);
    expect(options.fonts[0].name).toBe("Inter");
  });

  it("passes the bundled WOFF2 straight to satori when no fontData is provided", async () => {
    // Satori >= 0.55 reads WOFF2 natively, so the @fontsource/inter file is
    // handed over unchanged — no WOFF2 → TTF decompression step.
    await renderOgImage({
      title: "Bundled",
      siteName: "Site",
      colors,
      template: "text-only",
    });

    const [, options] = mockSatori.mock.calls[0];
    expect(options.fonts[0].data).toEqual(FAKE_WOFF2);
  });
});

// ---------------------------------------------------------------------------
// loadFont
// ---------------------------------------------------------------------------

describe("loadFont", () => {
  it("returns the bundled @fontsource/inter WOFF2 bytes", async () => {
    // Reset so the module-level cache doesn't hide the read when this test
    // runs after renderOgImage tests that already warmed the cache.
    vi.resetModules();
    const fresh = await import("../template/scripts/satori-og.js");
    const font = await fresh.loadFont();
    expect(Buffer.isBuffer(font)).toBe(true);
    expect(font).toEqual(FAKE_WOFF2);
  });

  it("caches the font across calls", async () => {
    vi.resetModules();
    const fs = await import("node:fs");
    const readFileSync = vi.mocked(fs.readFileSync);
    readFileSync.mockClear();
    const fresh = await import("../template/scripts/satori-og.js");
    await fresh.loadFont();
    await fresh.loadFont();
    const fontReads = readFileSync.mock.calls.filter(([p]) => p === FAKE_FONT_PATH);
    expect(fontReads).toHaveLength(1);
  });
});
