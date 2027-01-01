import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";
import {
  addAnnotation,
  listAnnotations,
  resolveAnnotation,
} from "./annotations.mjs";
import { applyEditInputShape } from "./apply-edit-schema.mjs";
import { applyEdit } from "./apply-edit-dispatcher.mjs";
import { recordEdit } from "./edit-history.mjs";
import { undoEdit } from "./undo-edit.mjs";
import { listContent } from "./list-content.mjs";
import { createPage, createPost, createTyped } from "./create-content.mjs";
import { creatableContentTypeIds } from "./content-types.mjs";
import { buildComponentModel, ComponentModelError } from "./component-model.mjs";
import { buildPageModel, PageModelError } from "./page-model.mjs";
import { INLINE } from "./text-run-edit.mjs";
import { readFileVersion, FileVersionError } from "./file-version.mjs";
import { readNodeSource } from "./component-structure-edit.mjs";

/**
 * The plugin version is the single source of truth (`bin/release.ts` keeps the
 * three manifests in lockstep). Read it from the manifest at startup so the MCP
 * `initialize` handshake never drifts from the bundled plugin the host copied.
 */
function pluginVersion() {
  try {
    const manifestUrl = new URL(
      "../.claude-plugin/plugin.json",
      import.meta.url,
    );
    const manifest = JSON.parse(readFileSync(fileURLToPath(manifestUrl), "utf8"));
    return manifest.version ?? "0.0.0";
  } catch (err) {
    // Surface the problem (bad install path, stale bundled copy) without breaking
    // startup — the app-host may read this version for compatibility checks.
    console.warn("[anglesite] could not read plugin version:", err.message);
    return "0.0.0";
  }
}

/**
 * Build the Anglesite MCP server with every tool registered against `projectRoot`.
 * Transport-agnostic — the caller connects it to stdio or HTTP.
 */
export function buildServer(projectRoot) {
  const server = new McpServer({
    name: "anglesite",
    version: pluginVersion(),
  });

  server.registerTool(
    "add_annotation",
    {
      description: "Pin a feedback note to a page element",
      inputSchema: z.object({
        path: z.string().describe("Page path, e.g. /about"),
        selector: z.string().describe("CSS selector of the target element"),
        text: z.string().describe("The feedback note text"),
        sourceFile: z
          .string()
          .optional()
          .describe("Source file path, e.g. src/pages/about.astro"),
      }),
    },
    ({ path, selector, text, sourceFile }) => {
      const annotation = addAnnotation(projectRoot, {
        path,
        selector,
        text,
        sourceFile,
      });
      return { content: [{ type: "text", text: JSON.stringify(annotation) }] };
    },
  );

  server.registerTool(
    "list_annotations",
    {
      description: "List unresolved feedback annotations",
      inputSchema: z.object({
        path: z.string().optional().describe("Filter by page path"),
        resolved: z
          .boolean()
          .optional()
          .describe("Include resolved annotations too. Default false (unresolved only)."),
        limit: z.number().int().positive().optional().describe("Max annotations to return"),
        offset: z.number().int().nonnegative().optional().describe("Skip this many before applying limit"),
      }),
    },
    ({ path, resolved, limit, offset }) => {
      const annotations = listAnnotations(projectRoot, path, { resolved, limit, offset });
      return { content: [{ type: "text", text: JSON.stringify(annotations) }] };
    },
  );

  server.registerTool(
    "resolve_annotation",
    {
      description: "Mark a feedback annotation as resolved",
      inputSchema: z.object({
        id: z.string().describe("Annotation ID to resolve"),
      }),
    },
    ({ id }) => {
      try {
        const annotation = resolveAnnotation(projectRoot, id);
        return { content: [{ type: "text", text: JSON.stringify(annotation) }] };
      } catch (error) {
        return {
          content: [{ type: "text", text: error.message }],
          isError: true,
        };
      }
    },
  );

  // Phase 5 edit pipeline. The schema lives in `apply-edit-schema.mjs` (#296); the resolver in
  // `patcher.mjs` (#295); the apply/refusal logic in `apply-edit-dispatcher.mjs` (#297); the
  // hidden-branch history that backs per-edit undo in `edit-history.mjs` (#298). The dispatcher
  // invokes `onApplied` after a successful patch — `recordEdit` commits onto refs/heads/anglesite/edits
  // without touching HEAD/index/working-tree and returns the SHA, which the dispatcher threads
  // back as `commit` on the edit-applied response. `onApplied` is called with `{file, range}` for
  // every single-file op, or `{files, message}` for ops that touch more than one path on disk:
  // extract-component's two-file write (Component Editor slice 5, Anglesite-app#495), and
  // insert-image/replace-image-src's source patch + optimized asset bytes (Anglesite-app#1422)
  // — `recordEdit`'s `files` mode commits every listed path onto ONE commit. Both forms carry
  // `before`, each patched file's content just before the edit.
  server.registerTool(
    "apply_edit",
    {
      description:
        "Apply an edit to the underlying source for a previewed page element. The selector is the structured ElementInfo payload built by the WKWebView overlay; the server resolves it via selector.mjs and patches the matching source file. Successful edits are also committed onto the hidden anglesite/edits branch for per-edit undo.",
      inputSchema: z.object(applyEditInputShape),
    },
    async (input) =>
      applyEdit(projectRoot, input, {
        onApplied: ({ file, range, files, message, before }) =>
          files
            ? recordEdit(projectRoot, { files, message, before })
            : recordEdit(projectRoot, { file, range, message: `anglesite: edit ${file}`, before }),
      }),
  );

  server.registerTool(
    "undo_edit",
    {
      description:
        "Undo the most-recent commit on the hidden anglesite/edits branch by writing the parent commit's blobs back to disk. HEAD-only in v1: an optional `commit` argument must equal current HEAD (or be omitted). `force: true` skips the working-tree-modification check and overwrites any external changes to the touched files.",
      inputSchema: z.object({
        commit: z.string().optional().describe("SHA to undo. Must equal current HEAD of refs/heads/anglesite/edits if provided."),
        force: z.boolean().optional().describe("Skip the working-tree-modification check and overwrite any external changes. Default false."),
      }),
    },
    async ({ commit, force }) => {
      const result = await undoEdit(projectRoot, { commit, force });
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        isError: result.status === "refused",
      };
    },
  );

  server.registerTool(
    "get_component_model",
    {
      description:
        "Parse an .astro component into a structured, read-only model: template node tree with source spans, frontmatter Props interface, scoped style rules, and client script zone. Used by the app's Component Editor.",
      inputSchema: z.object({
        path: z.string().describe("Component path relative to the project root, e.g. src/components/Card.astro"),
      }),
    },
    async ({ path }) => {
      try {
        const model = await buildComponentModel(projectRoot, path);
        return { content: [{ type: "text", text: JSON.stringify(model) }] };
      } catch (err) {
        // Distinguish real syntax problems (ComponentModelError.parse-failed)
        // from bugs in this tool — the app should not tell the user their
        // component is invalid because we threw a TypeError.
        const reason = err instanceof ComponentModelError ? err.reason : "internal-error";
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                type: "anglesite:component-model-failed",
                reason,
                detail: String(err?.message ?? err),
              }),
            },
          ],
          isError: true,
        };
      }
    },
  );

  server.registerTool(
    "get_page_model",
    {
      description:
        "Parse a page .astro file into a block-annotated template tree: the same node shape get_component_model returns, with each component instance that resolves to a theme block-manifest entry carrying owner-facing name/description/icon/propEditors/slots. An element/component/slot whose whole content is text, with links (a href) and inline elements without attributes (strong, em, code, u, s, sub, sup, small, mark, kbd, samp, var, cite, q, dfn, abbr, ins, del), carries `runs` ([{text, marks, href?, time?, ruby?, rubyStart?, rp?, br?, wbr?, math?}], untruncated) — pass them to apply_edit's editText unchanged and the file stays byte-identical; one with its own text plus content editText would refuse (a component, an {expression}, a <span>, …) carries `textEditable: false`. Used by the WYSIWYG block editor. A list item with text and then lists in it carries that text as `ownRuns`, which editText rewrites without touching the lists. A node with an HTML comment between it and the sibling before it has `commentBefore: true`, and one with a comment beside its children has `commentInside: true`: an edit that would delete the comment is refused.",
      inputSchema: z.object({
        path: z.string().describe("Page path relative to the project root, e.g. src/pages/index.astro"),
        marks: z
          .array(z.string())
          .optional()
          .describe(`The inline elements you can read and write back: ${INLINE.join(", ")}. A text with one that you don't name is read-only (textEditable: false), so it can't be lost. ruby-pairs is for a <ruby> with a reading over each part of its text (rubyStart: "pair" on the run that starts the next part), and for the brackets of <rp>. math is for MathML: a formula in a text is one run with its source in "math", and a <math> that is a node of its own has its source in "math" and no children. Leave marks out for those in the description.`),
      }),
    },
    async ({ path, marks }) => {
      try {
        const model = await buildPageModel(projectRoot, path, marks);
        return { content: [{ type: "text", text: JSON.stringify(model) }] };
      } catch (err) {
        const reason = err instanceof PageModelError ? err.reason : "internal-error";
        return {
          content: [
            { type: "text", text: JSON.stringify({ type: "anglesite:page-model-failed", reason, detail: String(err?.message ?? err) }) },
          ],
          isError: true,
        };
      }
    },
  );

  // #443: files with no model tool of their own (global.css for setDesignToken) still need a
  // `baseVersion`. Returns only the content hash — never file content — confined to projectRoot.
  server.registerTool(
    "get_file_version",
    {
      description:
        "Return the content-hash version (sha256:...) of a project file, for use as apply_edit's component.baseVersion on files with no model tool — e.g. src/styles/global.css for setDesignToken. Read-only; returns {path, version}, never the file content.",
      inputSchema: z.object({
        path: z.string().describe("File path relative to the project root, e.g. src/styles/global.css"),
      }),
    },
    ({ path }) => {
      try {
        const result = readFileVersion(projectRoot, path);
        return { content: [{ type: "text", text: JSON.stringify({ type: "anglesite:file-version", ...result }) }] };
      } catch (err) {
        const reason = err instanceof FileVersionError ? err.reason : "internal-error";
        return {
          content: [
            { type: "text", text: JSON.stringify({ type: "anglesite:file-version-failed", reason, detail: String(err?.message ?? err) }) },
          ],
          isError: true,
        };
      }
    },
  );

  // #2316: Copy of a whole node or block. Read-only; the same `{markup, imports?}` a remove-node
  // inverse carries, so the app pastes a copied node exactly like a cut one.
  server.registerTool(
    "get_node_source",
    {
      description:
        "Return one template node's own source markup and the component imports it needs, without changing the file — for copying a node or block. Works on components and pages (ids from get_component_model / get_page_model). baseVersion is required: ids are positional, so it proves nodeId still names the same node. Returns {path, nodeId, version, markup, imports?}; each import is {localName, componentPath} (project-relative) or {localName, specifier}, the shape apply_edit's raw insertBlock node.imports takes.",
      inputSchema: z.object({
        path: z.string().describe("Component or page path relative to the project root, e.g. src/components/Card.astro"),
        nodeId: z.string().describe("The node's id from get_component_model / get_page_model"),
        baseVersion: z.string().describe("The model's version; refused as stale if the file has changed since"),
      }),
    },
    async ({ path, nodeId, baseVersion }) => {
      const result = await readNodeSource(projectRoot, { path, nodeId, baseVersion });
      if (result.refused) {
        return {
          content: [
            { type: "text", text: JSON.stringify({ type: "anglesite:node-source-failed", reason: result.reason, detail: result.detail }) },
          ],
          isError: true,
        };
      }
      return { content: [{ type: "text", text: JSON.stringify({ type: "anglesite:node-source", ...result }) }] };
    },
  );

  // Siri AI Phase A content tools (#140 / A.6). `list_content` feeds the Anglesite-app's
  // SiteContentGraph (#142); `create_page`/`create_post` back the Add-Page/Add-Post intents (A.5).
  server.registerTool(
    "list_content",
    {
      description:
        "List the site's pages, article-like content-collection entries (posts, notes, episodes, experiments), and images under public/images, as structured JSON. Read-only; the filesystem is the source of truth.",
      inputSchema: z.object({
        type: z
          .enum(["pages", "posts", "images"])
          .optional()
          .describe("Return only this bucket; the other two come back empty. Default: all three."),
        limit: z.number().int().positive().optional().describe("Max entries to return per bucket"),
        offset: z.number().int().nonnegative().optional().describe("Skip this many entries per bucket before applying limit"),
        fields: z
          .array(z.string())
          .optional()
          .describe("Project each entry down to only these field names, e.g. [\"title\", \"filePath\"]"),
      }),
    },
    ({ type, limit, offset, fields }) => {
      const listing = listContent(projectRoot, { type, limit, offset, fields });
      return { content: [{ type: "text", text: JSON.stringify(listing) }] };
    },
  );

  server.registerTool(
    "create_page",
    {
      description:
        "Scaffold a new Astro page under src/pages/ from a BaseLayout template and commit it. Does not overwrite an existing page.",
      inputSchema: z.object({
        name: z.string().describe("Human-readable page name, e.g. 'About Us'. Used as the title."),
        route: z
          .string()
          .optional()
          .describe("URL route, e.g. /about or /services/web. Derived from name when omitted."),
      }),
    },
    ({ name, route }) => {
      try {
        const result = createPage(projectRoot, { name, route });
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text", text: error.message }], isError: true };
      }
    },
  );

  server.registerTool(
    "create_post",
    {
      description:
        "Scaffold a new content-collection entry (default collection: posts) as a draft from a template and commit it. Does not overwrite an existing entry.",
      inputSchema: z.object({
        title: z.string().describe("Post title. Used as the slug source when slug is omitted."),
        collection: z
          .string()
          .optional()
          .describe("Content collection name, e.g. posts (default) or notes."),
        slug: z.string().optional().describe("URL slug. Derived from title when omitted."),
      }),
    },
    ({ title, collection, slug }) => {
      try {
        const result = createPost(projectRoot, { title, collection, slug });
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text", text: error.message }], isError: true };
      }
    },
  );

  // Typed content objects (#377 / V-1). Scaffolds an h-entry-family or business entry from the
  // shared content-type registry, byte-faithful to the app's native createTyped path.
  server.registerTool(
    "create_content",
    {
      description:
        "Scaffold a typed content entry (e.g. note, article, photo, event, review) as a draft from the shared content-type registry and commit it. Collection-stored types only; does not overwrite an existing entry.",
      inputSchema: z.object({
        type: z
          .enum(creatableContentTypeIds)
          .describe("Content type id, e.g. note, article, event. Determines the collection and frontmatter."),
        title: z
          .string()
          .optional()
          .describe("Entry title. Used for the title/name field (when the type has one) and as the slug source."),
      }),
    },
    ({ type, title }) => {
      try {
        const result = createTyped(projectRoot, { type, title });
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text", text: error.message }], isError: true };
      }
    },
  );

  return server;
}

/** Connect a freshly built server to stdio. The default transport. */
export async function startStdioServer({ projectRoot }) {
  const server = buildServer(projectRoot);
  await server.connect(new StdioServerTransport());
}
