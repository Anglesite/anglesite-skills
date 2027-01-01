import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, cpSync, readFileSync, rmSync, chmodSync, statSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { execSync, execFileSync } from "node:child_process";
import sharp from "sharp";
import { applyEdit } from "../server/apply-edit-dispatcher.mjs";
import { recordEdit } from "../server/edit-history.mjs";

const FIXTURE = resolvePath(import.meta.dirname, "fixtures/patcher");
let root;

function makeEdit(overrides = {}) {
  return {
    id: "e-1",
    path: "/",
    selector: { tag: "H1", classes: [], nthChild: 1, textContent: "Welcome to Our Shop" },
    op: "replace-text",
    value: "Welcome to Our New Shop",
    ...overrides,
  };
}

function parseContent(response) {
  return JSON.parse(response.content[0].text);
}

// Mirrors server/index-tools.mjs's production `onApplied` wiring: single-file ops record
// `{file, range}`, multi-file ops (extract-component, and image ops per #1422) record `{files}`.
function wireOnApplied(projectRoot) {
  return ({ file, range, files, message, before }) =>
    files
      ? recordEdit(projectRoot, { files, message, before })
      : recordEdit(projectRoot, { file, range, message: `anglesite: edit ${file}`, before });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "dispatcher-"));
  cpSync(FIXTURE, root, { recursive: true });
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("applyEdit — happy path", () => {
  it("patches the file at the resolved range and returns edit-applied", async () => {
    const indexPath = join(root, "src/pages/index.astro");
    const before = readFileSync(indexPath, "utf-8");

    const response = await applyEdit(root, makeEdit());
    expect(response.isError).toBeFalsy();
    const body = parseContent(response);
    expect(body.type).toBe("anglesite:edit-applied");
    expect(body.id).toBe("e-1");
    expect(body.file).toBe("src/pages/index.astro");
    expect(body.range).toEqual(expect.objectContaining({ start: expect.any(Number), end: expect.any(Number) }));

    const after = readFileSync(indexPath, "utf-8");
    // Byte-precise splice: prefix + replacement + suffix.
    const expected = before.slice(0, body.range.start) + "Welcome to Our New Shop" + before.slice(body.range.end);
    expect(after).toBe(expected);
    // And it actually contains the new text.
    expect(after).toContain("Welcome to Our New Shop");
    expect(after).not.toContain("Welcome to Our Shop</h1>");
  });

  it("invokes the onApplied hook and threads its return value into commit", async () => {
    let captured = null;
    const original = readFileSync(join(root, "src/pages/index.astro"), "utf-8");
    const response = await applyEdit(root, makeEdit(), {
      onApplied: async ({ file, range, before }) => {
        captured = { file, range, before };
        return "deadbeef";
      },
    });
    expect(captured?.before).toEqual({ "src/pages/index.astro": original });
    expect(captured?.file).toBe("src/pages/index.astro");
    expect(captured?.range.start).toBeTypeOf("number");
    const body = parseContent(response);
    expect(body.commit).toBe("deadbeef");
  });

  it("omits commit when no onApplied hook is provided (Phase-5 history not wired yet)", async () => {
    const response = await applyEdit(root, makeEdit());
    const body = parseContent(response);
    expect(body.commit).toBeUndefined();
  });
});

describe("applyEdit — refusal mapping", () => {
  it("returns edit-failed when the resolver refuses (no-match)", async () => {
    const response = await applyEdit(
      root,
      makeEdit({ selector: { tag: "P", classes: [], nthChild: 1, textContent: "no such text anywhere" } }),
    );
    expect(response.isError).toBe(true);
    const body = parseContent(response);
    expect(body.type).toBe("anglesite:edit-failed");
    expect(body.id).toBe("e-1");
    expect(body.reason).toBe("no-match");
  });

  it("passes through dynamic-expression refusals from the resolver", async () => {
    const response = await applyEdit(
      root,
      makeEdit({
        path: "/about/",
        selector: { tag: "P", classes: [], nthChild: 1, textContent: "Our team of 12 experts is here to help you." },
      }),
    );
    expect(response.isError).toBe(true);
    const body = parseContent(response);
    expect(body.reason).toBe("dynamic-expression");
  });
});

describe("applyEdit — write-failed surface", () => {
  // Atomic write goes through write-tmp + rename, which under POSIX only needs write access on
  // the *parent directory* — chmod'ing the file 0444 isn't enough to fail the write. We chmod
  // the directory instead, which is what an actually-locked filesystem looks like.
  it("returns edit-failed reason: write-failed when the target directory isn't writable", async () => {
    const pagesDir = join(root, "src/pages");
    const originalMode = statSync(pagesDir).mode;
    chmodSync(pagesDir, 0o555);
    try {
      const response = await applyEdit(root, makeEdit());
      expect(response.isError).toBe(true);
      const body = parseContent(response);
      expect(body.type).toBe("anglesite:edit-failed");
      expect(body.reason).toBe("write-failed");
      expect(body.detail).toBeTruthy();
    } finally {
      chmodSync(pagesDir, originalMode);
    }
  });

  it("does not invoke onApplied when the write fails", async () => {
    const pagesDir = join(root, "src/pages");
    const originalMode = statSync(pagesDir).mode;
    chmodSync(pagesDir, 0o555);
    let called = false;
    try {
      const response = await applyEdit(root, makeEdit(), {
        onApplied: async () => { called = true; return "should-not-appear"; },
      });
      expect(called).toBe(false);
      const body = parseContent(response);
      expect(body.reason).toBe("write-failed");
    } finally {
      chmodSync(pagesDir, originalMode);
    }
  });
});

describe("applyEdit — apply-instruction (needs-agent refusal)", () => {
  it("returns edit-failed with reason needs-agent instead of crashing", async () => {
    const response = await applyEdit(root, makeEdit({
      op: "apply-instruction",
      value: "Make the heading more welcoming",
    }));
    expect(response.isError).toBe(true);
    const body = parseContent(response);
    expect(body.type).toBe("anglesite:edit-failed");
    expect(body.id).toBe("e-1");
    expect(body.reason).toBe("needs-agent");
    expect(body.detail).toBeTruthy();
  });

  it("does not touch the filesystem", async () => {
    const indexPath = join(root, "src/pages/index.astro");
    const before = readFileSync(indexPath, "utf-8");
    await applyEdit(root, makeEdit({
      op: "apply-instruction",
      value: "Change the hero text",
    }));
    const after = readFileSync(indexPath, "utf-8");
    expect(after).toBe(before);
  });
});

describe("replace-image-src", () => {
  let projectRoot;

  beforeEach(() => {
    // Set up a tmpdir as a git repo so applyEdit's onApplied (recordEdit) hook can commit.
    projectRoot = mkdtempSync(join(tmpdir(), "anglesite-img-drop-"));
    execSync("git init -q -b main", { cwd: projectRoot });
    execSync("git config user.email test@example.com", { cwd: projectRoot });
    execSync("git config user.name Test", { cwd: projectRoot });
  });

  afterEach(() => {
    rmSync(projectRoot, { recursive: true, force: true });
  });

  it("writes bytes, optimizes, patches <img>, and returns result.src+srcset", async () => {
    mkdirSync(join(projectRoot, "src/pages"), { recursive: true });
    mkdirSync(join(projectRoot, "public/images"), { recursive: true });
    writeFileSync(
      join(projectRoot, "src/pages/about.astro"),
      `<img src="/images/hero.jpg" alt="Hero" />`,
    );
    await sharp({ create: { width: 100, height: 100, channels: 3, background: { r: 0, g: 0, b: 255 } } })
      .jpeg()
      .toFile(join(projectRoot, "public/images/hero.jpg"));
    execSync("git add .", { cwd: projectRoot });
    execSync("git commit -q -m fixture", { cwd: projectRoot });

    const dropped = await sharp({ create: { width: 2000, height: 1500, channels: 3, background: { r: 255, g: 128, b: 0 } } })
      .jpeg()
      .toBuffer();
    const dataURL = `data:image/jpeg;base64,${dropped.toString("base64")}`;

    const result = await applyEdit(projectRoot, {
      id: "e-img-1",
      path: "/about/",
      selector: { tag: "IMG", classes: [], nthChild: 1, textContent: "/images/hero.jpg" },
      op: "replace-image-src",
      value: { filename: "vacation.jpg", mimeType: "image/jpeg", dataURL },
    });

    expect(result.isError).toBeUndefined();
    const reply = JSON.parse(result.content[0].text);
    expect(reply.type).toBe("anglesite:edit-applied");
    expect(reply.result.src).toBe("/images/hero.webp");
    expect(reply.result.srcset).toContain("/images/hero-480w.webp 480w");

    const astro = readFileSync(join(projectRoot, "src/pages/about.astro"), "utf-8");
    expect(astro).toContain('src="/images/hero.webp"');
    expect(astro).toContain('srcset="/images/hero-480w.webp');

    expect(existsSync(join(projectRoot, "public/images/hero.webp"))).toBe(true);
    expect(existsSync(join(projectRoot, "public/images/hero-480w.webp"))).toBe(true);
    expect(existsSync(join(projectRoot, "public/images/originals/hero.jpg"))).toBe(true);

    // Verify originals/hero.jpg contains the OLD (blue 100x100) bytes, not the
    // new (orange 2000x1500) bytes. This guards against a regression where
    // the optimize call's preserveOriginalsDir overwrites the preserved file.
    const preserved = await sharp(join(projectRoot, "public/images/originals/hero.jpg")).metadata();
    expect(preserved.width).toBe(100);
  });

  it("commits the optimized image assets alongside the source patch, not just the source patch (#1422)", async () => {
    mkdirSync(join(projectRoot, "src/pages"), { recursive: true });
    mkdirSync(join(projectRoot, "public/images"), { recursive: true });
    writeFileSync(
      join(projectRoot, "src/pages/about.astro"),
      `<img src="/images/hero.jpg" alt="Hero" />`,
    );
    await sharp({ create: { width: 100, height: 100, channels: 3, background: { r: 0, g: 0, b: 255 } } })
      .jpeg()
      .toFile(join(projectRoot, "public/images/hero.jpg"));
    execSync("git add .", { cwd: projectRoot });
    execSync("git commit -q -m fixture", { cwd: projectRoot });

    const dropped = await sharp({ create: { width: 2000, height: 1500, channels: 3, background: { r: 255, g: 128, b: 0 } } })
      .jpeg()
      .toBuffer();
    const dataURL = `data:image/jpeg;base64,${dropped.toString("base64")}`;

    let captured;
    const result = await applyEdit(
      projectRoot,
      {
        id: "e-img-commit",
        path: "/about/",
        selector: { tag: "IMG", classes: [], nthChild: 1, textContent: "/images/hero.jpg" },
        op: "replace-image-src",
        value: { filename: "vacation.jpg", mimeType: "image/jpeg", dataURL },
      },
      {
        onApplied: (info) => {
          captured = info;
          return wireOnApplied(projectRoot)(info);
        },
      },
    );

    // onApplied got the multi-file shape, not the single-file {file, range} shape — that's the
    // bug: passing {file, range} silently drops the asset bytes from the commit.
    expect(captured.file).toBeUndefined();
    expect(captured.files).toEqual(
      expect.arrayContaining(["src/pages/about.astro", "public/images/hero.webp", "public/images/hero-480w.webp"]),
    );

    const reply = JSON.parse(result.content[0].text);
    expect(reply.commit).toBeTruthy();

    // The commit's tree actually carries the asset bytes, not just the source patch — verifying
    // via `git show`, not just the in-memory `files` array, in case recordEdit's tree-building
    // silently dropped one.
    const committedFiles = execFileSync("git", ["ls-tree", "-r", "--name-only", reply.commit], {
      cwd: projectRoot,
      encoding: "utf-8",
    }).split("\n");
    expect(committedFiles).toEqual(
      expect.arrayContaining(["src/pages/about.astro", "public/images/hero.webp", "public/images/hero-480w.webp"]),
    );
  });

  it("falls back to dropped filename when target src is external", async () => {
    mkdirSync(join(projectRoot, "src/pages"), { recursive: true });
    mkdirSync(join(projectRoot, "public/images"), { recursive: true });
    writeFileSync(
      join(projectRoot, "src/pages/about.astro"),
      `<img src="https://cdn.example.com/photo.jpg" alt="External" />`,
    );
    execSync("git add .", { cwd: projectRoot });
    execSync("git commit -q -m fixture", { cwd: projectRoot });

    const dropped = await sharp({ create: { width: 1500, height: 1000, channels: 3, background: { r: 0, g: 200, b: 50 } } })
      .jpeg()
      .toBuffer();
    const dataURL = `data:image/jpeg;base64,${dropped.toString("base64")}`;

    const result = await applyEdit(projectRoot, {
      id: "e-img-ext",
      path: "/about/",
      selector: { tag: "IMG", classes: [], nthChild: 1, textContent: "https://cdn.example.com/photo.jpg" },
      op: "replace-image-src",
      value: { filename: "trip-sunset.jpg", mimeType: "image/jpeg", dataURL },
    });

    expect(result.isError).toBeUndefined();
    const reply = JSON.parse(result.content[0].text);
    expect(reply.result.src).toBe("/images/trip-sunset.webp");
  });

  it("returns image-optimize-failed when the dataURL bytes are corrupt", async () => {
    mkdirSync(join(projectRoot, "src/pages"), { recursive: true });
    mkdirSync(join(projectRoot, "public/images"), { recursive: true });
    writeFileSync(join(projectRoot, "src/pages/about.astro"), `<img src="/images/hero.jpg" />`);
    execSync("git add .", { cwd: projectRoot });
    execSync("git commit -q -m fixture", { cwd: projectRoot });

    const result = await applyEdit(projectRoot, {
      id: "e-img-bad",
      path: "/about/",
      selector: { tag: "IMG", classes: [], nthChild: 1, textContent: "/images/hero.jpg" },
      op: "replace-image-src",
      value: {
        filename: "broken.jpg",
        mimeType: "image/jpeg",
        dataURL: "data:image/jpeg;base64,bm90LWFuLWltYWdl",
      },
    });

    expect(result.isError).toBe(true);
    const reply = JSON.parse(result.content[0].text);
    expect(reply.reason).toBe("image-optimize-failed");
  });
});

describe("insert-image", () => {
  let projectRoot;

  beforeEach(() => {
    projectRoot = mkdtempSync(join(tmpdir(), "anglesite-img-insert-"));
    mkdirSync(join(projectRoot, "src/pages"), { recursive: true });
    mkdirSync(join(projectRoot, "src/layouts"), { recursive: true });
    writeFileSync(
      join(projectRoot, "src/layouts/BaseLayout.astro"),
      `---\ninterface Props { title: string }\nconst { title } = Astro.props;\n---\n<html><head><title>{title}</title></head><body><slot /></body></html>\n`,
    );
  });

  afterEach(() => {
    rmSync(projectRoot, { recursive: true, force: true });
  });

  it("writes bytes, optimizes, inserts a new <img> inside the page's Layout, and returns result.src+srcset", async () => {
    writeFileSync(
      join(projectRoot, "src/pages/index.astro"),
      `---\nimport BaseLayout from "../layouts/BaseLayout.astro";\n---\n\n<BaseLayout title="Home">\n  <h1>Welcome</h1>\n</BaseLayout>\n`,
    );

    const dropped = await sharp({ create: { width: 2000, height: 1500, channels: 3, background: { r: 10, g: 200, b: 10 } } })
      .jpeg()
      .toBuffer();
    const dataURL = `data:image/jpeg;base64,${dropped.toString("base64")}`;

    const result = await applyEdit(projectRoot, {
      id: "e-1",
      path: "/",
      op: "insert-image",
      value: { filename: "garden.jpg", mimeType: "image/jpeg", dataURL },
    });

    expect(result.isError).toBeUndefined();
    const reply = JSON.parse(result.content[0].text);
    expect(reply.type).toBe("anglesite:edit-applied");
    expect(reply.result.src).toBe("/images/garden.webp");
    expect(reply.result.srcset).toContain("480w");

    const astro = readFileSync(join(projectRoot, "src/pages/index.astro"), "utf-8");
    expect(astro).toContain('<img src="/images/garden.webp"');
    // Lands inside BaseLayout, after the existing <h1>, not after </BaseLayout>.
    const h1End = astro.indexOf("</h1>");
    const imgStart = astro.indexOf("<img");
    const layoutEnd = astro.indexOf("</BaseLayout>");
    expect(imgStart).toBeGreaterThan(h1End);
    expect(imgStart).toBeLessThan(layoutEnd);

    expect(existsSync(join(projectRoot, "public/images/garden.webp"))).toBe(true);
  });

  it("writes the alt it gets, an empty one without any, and none for null", async () => {
    const page = join(projectRoot, "src/pages/index.astro");
    const bytes = await sharp({ create: { width: 20, height: 20, channels: 3, background: { r: 10, g: 200, b: 10 } } }).png().toBuffer();
    const dataURL = `data:image/png;base64,${bytes.toString("base64")}`;
    for (const [alt, expected] of [["A \"red\" barn", /\salt="A &quot;red&quot; barn"/], ["", /\salt=""/], [undefined, /\salt=""/], [null, null]]) {
      writeFileSync(page, `---\nimport BaseLayout from "../layouts/BaseLayout.astro";\n---\n\n<BaseLayout title="Home">\n  <h1>Welcome</h1>\n</BaseLayout>\n`);
      const result = await applyEdit(projectRoot, {
        id: "e-alt",
        path: "/",
        op: "insert-image",
        value: { filename: "barn.png", mimeType: "image/png", dataURL, alt },
      });
      expect(result.isError).toBeUndefined();
      const img = readFileSync(page, "utf-8").match(/<img[^>]*>/)[0];
      if (expected) expect(img).toMatch(expected);
      else expect(img).not.toMatch(/\salt/);
    }
  });

  it("commits the optimized image assets alongside the source patch, not just the source patch (#1422)", async () => {
    writeFileSync(
      join(projectRoot, "src/pages/index.astro"),
      `---\nimport BaseLayout from "../layouts/BaseLayout.astro";\n---\n\n<BaseLayout title="Home">\n  <h1>Welcome</h1>\n</BaseLayout>\n`,
    );
    execSync("git init -q -b main", { cwd: projectRoot });
    execSync("git config user.email test@example.com", { cwd: projectRoot });
    execSync("git config user.name Test", { cwd: projectRoot });
    execSync("git add .", { cwd: projectRoot });
    execSync("git commit -q -m fixture", { cwd: projectRoot });

    const dropped = await sharp({ create: { width: 2000, height: 1500, channels: 3, background: { r: 10, g: 200, b: 10 } } })
      .jpeg()
      .toBuffer();
    const dataURL = `data:image/jpeg;base64,${dropped.toString("base64")}`;

    let captured;
    const result = await applyEdit(
      projectRoot,
      {
        id: "e-insert-commit",
        path: "/",
        op: "insert-image",
        value: { filename: "garden.jpg", mimeType: "image/jpeg", dataURL },
      },
      {
        onApplied: (info) => {
          captured = info;
          return wireOnApplied(projectRoot)(info);
        },
      },
    );

    expect(captured.file).toBeUndefined();
    expect(captured.files).toEqual(
      expect.arrayContaining(["src/pages/index.astro", "public/images/garden.webp", "public/images/garden-480w.webp"]),
    );

    const reply = JSON.parse(result.content[0].text);
    expect(reply.commit).toBeTruthy();

    const committedFiles = execFileSync("git", ["ls-tree", "-r", "--name-only", reply.commit], {
      cwd: projectRoot,
      encoding: "utf-8",
    }).split("\n");
    expect(committedFiles).toEqual(
      expect.arrayContaining(["src/pages/index.astro", "public/images/garden.webp", "public/images/garden-480w.webp"]),
    );
  });

  it("uses the dropped filename's stem — there is no existing image to derive one from", async () => {
    writeFileSync(
      join(projectRoot, "src/pages/index.astro"),
      `---\nimport BaseLayout from "../layouts/BaseLayout.astro";\n---\n\n<BaseLayout title="Home">\n  <h1>Welcome</h1>\n</BaseLayout>\n`,
    );
    const dropped = await sharp({ create: { width: 800, height: 600, channels: 3, background: { r: 0, g: 0, b: 0 } } })
      .png()
      .toBuffer();
    const dataURL = `data:image/png;base64,${dropped.toString("base64")}`;

    const result = await applyEdit(projectRoot, {
      id: "e-2",
      path: "/",
      op: "insert-image",
      value: { filename: "team-photo.png", mimeType: "image/png", dataURL },
    });

    const reply = JSON.parse(result.content[0].text);
    expect(reply.result.src).toBe("/images/team-photo.webp");
  });

  it("refuses with no-match when no .astro file exists for the path", async () => {
    const result = await applyEdit(projectRoot, {
      id: "e-3",
      path: "/nowhere/",
      op: "insert-image",
      value: { filename: "x.jpg", mimeType: "image/jpeg", dataURL: "data:image/jpeg;base64,AA==" },
    });

    expect(result.isError).toBe(true);
    const reply = JSON.parse(result.content[0].text);
    expect(reply.type).toBe("anglesite:edit-failed");
    expect(reply.reason).toBe("no-match");
  });

  it("returns image-optimize-failed when the dataURL bytes are corrupt", async () => {
    writeFileSync(
      join(projectRoot, "src/pages/index.astro"),
      `---\nimport BaseLayout from "../layouts/BaseLayout.astro";\n---\n\n<BaseLayout title="Home">\n  <h1>Welcome</h1>\n</BaseLayout>\n`,
    );

    const result = await applyEdit(projectRoot, {
      id: "e-4",
      path: "/",
      op: "insert-image",
      value: { filename: "x.jpg", mimeType: "image/jpeg", dataURL: "data:image/jpeg;base64,not-valid-base64!!!" },
    });

    expect(result.isError).toBe(true);
    const reply = JSON.parse(result.content[0].text);
    expect(reply.reason).toBe("image-optimize-failed");
  });

  it("refuses dry_run with not-implemented and writes nothing to public/images/", async () => {
    writeFileSync(
      join(projectRoot, "src/pages/index.astro"),
      `---\nimport BaseLayout from "../layouts/BaseLayout.astro";\n---\n\n<BaseLayout title="Home">\n  <h1>Welcome</h1>\n</BaseLayout>\n`,
    );
    const dropped = await sharp({ create: { width: 800, height: 600, channels: 3, background: { r: 0, g: 0, b: 0 } } })
      .jpeg()
      .toBuffer();
    const dataURL = `data:image/jpeg;base64,${dropped.toString("base64")}`;

    const result = await applyEdit(projectRoot, {
      id: "e-5",
      path: "/",
      op: "insert-image",
      dry_run: true,
      value: { filename: "preview.jpg", mimeType: "image/jpeg", dataURL },
    });

    expect(result.isError).toBe(true);
    const reply = JSON.parse(result.content[0].text);
    expect(reply.reason).toBe("not-implemented");
    expect(existsSync(join(projectRoot, "public/images"))).toBe(false);
  });
});
