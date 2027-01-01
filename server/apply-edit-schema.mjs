/**
 * Zod schema for the `apply_edit` MCP tool — the wire format the Anglesite-app WKWebView edit
 * overlay sends. Decided in Anglesite/Anglesite-app#18 (selector strategy = server-side
 * resolution via this `ElementInfo` payload) and finalized here. Mirrors the `ElementInfo`
 * typedef in `selector.mjs` so `buildSelector(info)` can consume the payload directly.
 *
 * Reconciled vs. the original #296 proposal:
 *   - `selector: ElementInfo` (drops `element/tagName/textFingerprint/domPath`; matches
 *     selector.mjs's existing typedef).
 *   - `path` (drops `url`; the app already uses `path` on its side).
 *   - `op` is the closed enum {replace-text, replace-attr, replace-image-src, edit-style, apply-instruction}
 *     plus the four Component Editor style ops (`COMPONENT_STYLE_OPS`): set-style-property,
 *     remove-style-property, add-style-rule, set-rule-selector — see `componentEditSchema`.
 *   - No `site` field — the MCP server already knows its `projectRoot`.
 *   - `type` is accepted-and-ignored — the app uses it as a WKWebView-side boundary tag.
 */
import { z } from "zod";
import { MARKS } from "./text-run-edit.mjs";

const ancestorInfoSchema = z.object({
  tag: z.string(),
  id: z.string().optional(),
  classes: z.array(z.string()).optional(),
  nthChild: z.number().int().optional(),
  role: z.string().optional(),
  ariaLabel: z.string().optional(),
});

export const elementInfoSchema = z.object({
  tag: z.string(),
  id: z.string().optional(),
  classes: z.array(z.string()),
  nthChild: z.number().int(),
  ancestors: z.array(ancestorInfoSchema).optional(),
  dataAnglesiteId: z.string().optional(),
  dataTestId: z.string().optional(),
  role: z.string().optional(),
  ariaLabel: z.string().optional(),
  textContent: z.string().optional(),
});

/** Edit operations the server accepts. The patcher resolves the first four; `apply-instruction`
 *  is an NL-forwarding op the app's Foundation Models chat path sends — the server returns a
 *  structured `needs-agent` refusal so the app can route it to its agent. The last four are the
 *  Component Editor's component-style ops (see `componentEditSchema` / `COMPONENT_STYLE_OPS`). */
export const editOps = [
  "replace-text",
  "replace-attr",
  "replace-image-src",
  "insert-image",
  "edit-style",
  "apply-instruction",
  "set-style-property",
  "remove-style-property",
  "add-style-rule",
  "set-rule-selector",
  "insert-node",
  "move-node",
  "remove-node",
  "set-attr",
  "insertBlock",
  "moveBlock",
  "deleteBlock",
  "setProp",
  "duplicateBlock",
  "replaceBlocks",
  "editText",
  "setDesignToken",
  "set-props-interface",
  "set-script-zone",
  "extract-component",
];

/** The subset of `editOps` that operate on a component's scoped `<style>` via `component`
 *  rather than on a page element via `selector`. Reused by `patcher.mjs` and
 *  `apply-edit-dispatcher.mjs` to branch dispatch without repeating the op-name list. */
export const COMPONENT_STYLE_OPS = new Set([
  "set-style-property",
  "remove-style-property",
  "add-style-rule",
  "set-rule-selector",
]);

/** The subset of `editOps` that operate on a component's template structure (DOM nodes)
 *  via `component` rather than on a page element via `selector`. `insertBlock`/`moveBlock`/
 *  `deleteBlock`/`setProp` are protocol-facing aliases for the identical insert-node/move-node/
 *  remove-node/set-attr dispatch (see `resolveComponentStructure` in
 *  component-structure-edit.mjs) — the WYSIWYG ops-protocol vocabulary (spec
 *  2026-08-03-modern-wysiwyg-editor-design.md §3.2) targeting the exact same span-resolution
 *  machinery, now with a computed inverse attached. `duplicateBlock` has no Component Editor
 *  twin: it copies an existing node's whole subtree (by `nodeId`) in again as its next sibling. */
export const COMPONENT_STRUCTURE_OPS = new Set([
  "insert-node", "move-node", "remove-node", "set-attr",
  "insertBlock", "moveBlock", "deleteBlock", "setProp", "duplicateBlock",
]);

/** The subset of `editOps` that codegen/replace a component's frontmatter or client-script
 *  zone via `component` — the Props form and STTextView code-pane saves. */
export const COMPONENT_FRONTMATTER_OPS = new Set(["set-props-interface", "set-script-zone"]);

/** The subset of `editOps` that extracts an outline subtree into a brand-new component file —
 *  currently just `extract-component` (Component Editor slice 5). Its own Set (rather than
 *  folding it into COMPONENT_STRUCTURE_OPS) because it's dispatched differently: every other
 *  component op resolves to a single-file `{file, range, replacement}` splice, while this one
 *  resolves to a two-file write (see `component-extract-edit.mjs` and the dispatcher's
 *  `resolution.extract` branch). */
export const COMPONENT_EXTRACT_OPS = new Set(["extract-component"]);

/** The subset of `editOps` that replaces an element's inner content with re-serialized
 *  rich-text runs via `component` — currently just `editText` (the WYSIWYG block editor's
 *  in-canvas text editing, see `text-run-edit.mjs`). Its own Set (rather than folding into
 *  COMPONENT_STRUCTURE_OPS) because it's dispatched to a different resolver module, same
 *  reasoning as COMPONENT_EXTRACT_OPS above. */
export const COMPONENT_TEXT_OPS = new Set(["editText"]);

/** `replaceBlocks`: replaces consecutive sibling blocks with new ones in one edit — the block
 *  editor's split, join, convert and paste (see `block-replace-edit.mjs`, a module of its own like
 *  the two above). */
export const COMPONENT_REPLACE_OPS = new Set(["replaceBlocks"]);

/** `setDesignToken` alone — it edits the theme's global stylesheet via `component`, not a
 *  specific .astro component's template/style/frontmatter, so it's deliberately its own Set
 *  rather than folded into COMPONENT_OPS below (it gets no post-apply `model` refetch — there's
 *  no single component to refetch a model for). Kept as a named Set (matching every sibling op
 *  group's dispatch-by-Set pattern above) rather than a bare `edit.op === "setDesignToken"`
 *  string check in patcher.mjs, purely for consistency — no behavior change. */
export const DESIGN_TOKEN_OPS = new Set(["setDesignToken"]);

/** Union of style, structure, frontmatter, extract, and text-run component ops — used by the
 *  dispatcher's shared checks (payload presence, baseVersion re-check, model refetch). */
export const COMPONENT_OPS = new Set([
  ...COMPONENT_STYLE_OPS,
  ...COMPONENT_STRUCTURE_OPS,
  ...COMPONENT_FRONTMATTER_OPS,
  ...COMPONENT_EXTRACT_OPS,
  ...COMPONENT_TEXT_OPS,
  ...COMPONENT_REPLACE_OPS,
]);

/** Rich-text runs. A run with `br` is a line break; its `text` is "\n" when the server writes one. One
 *  with `wbr` is a `<wbr>`, and one with `math` is the formula of that source, `<math>` and all. `time` is
 *  the `datetime` of a `<time>`, or "" for none, and `ruby` is the reading over the text. `rubyStart` and
 *  `rp` are for a `<ruby>` with several readings, or with brackets around them (`serializeRuns`). */
const runsSchema = z.array(
  z.object({
    text: z.string(),
    marks: z.array(z.enum(MARKS)).default([]),
    href: z.string().optional(),
    time: z.string().optional(),
    ruby: z.string().optional(),
    rubyStart: z.enum(["pair", "ruby"]).optional(),
    rp: z.tuple([z.string(), z.string()]).optional(),
    br: z.boolean().optional(),
    wbr: z.boolean().optional(),
    math: z.string().optional(),
  }),
);

const importsSchema = z.array(
  z.object({
    localName: z.string().describe("The component's local name in the markup, e.g. \"Callout\""),
    componentPath: z.string().optional().describe("Project-relative .astro path; the import specifier is computed relative to the edited file"),
    specifier: z.string().optional().describe("A non-relative import specifier used verbatim (alias or package); exactly one of componentPath/specifier"),
  }),
);

/** Structured payload for the four component-style ops. Identifies the target rule by its exact
 *  byte span (from `get_component_model`'s `styles[].span`) plus a `baseVersion` content-hash
 *  guard so a stale client-side model is refused rather than silently mis-patching. */
export const componentEditSchema = z.object({
  path: z.string().describe("Component path relative to the project root, e.g. src/components/Card.astro"),
  baseVersion: z.string().describe("Content-hash version (sha256:...) the edit was computed against; a mismatch is refused as stale"),
  ruleSpan: z
    .tuple([z.number().int().nullable(), z.number().int().nullable()])
    .optional()
    .describe("Identifies an existing rule by its exact byte span from get_component_model's styles[].span. Required for set-style-property, remove-style-property, set-rule-selector. Omitted for add-style-rule."),
  property: z.string().optional().describe("Declaration property name; required for set-style-property and remove-style-property"),
  value: z.string().nullable().optional().describe("Declaration value; required for set-style-property. For set-attr, a null value means remove the attribute."),
  declarationSpan: z
    .tuple([z.number(), z.number()])
    .optional()
    .describe("Optional for set-style-property and remove-style-property: the exact declaration, by its span from styles[].declarations[].span, when the rule has the property more than once. Omitted means the one that the browser uses."),
  important: z
    .boolean()
    .optional()
    .describe("Optional for set-style-property: true adds !important, false removes it, omitted keeps what the declaration has"),
  selector: z.string().optional().describe("New rule's selector for add-style-rule, or the renamed selector for set-rule-selector"),
  media: z.string().nullable().optional().describe("@media condition for add-style-rule; absent/null means no wrapping media query"),
  atRules: z
    .array(z.object({ name: z.string(), prelude: z.string() }).strict())
    .optional()
    .describe("The at-rules around the new rule for add-style-rule, outermost first: media, supports, container or layer, as in styles[].atRules. Used in place of media."),
  declarations: z
    .array(z.object({ property: z.string(), value: z.string(), important: z.boolean().optional() }))
    .optional()
    .describe("Initial declarations for add-style-rule"),
  nodeId: z.string().optional().describe("Identifies an existing template node by its get_component_model id. Required for set-attr, remove-node, move-node's source node, and duplicateBlock's original."),
  name: z.string().optional().describe("Attribute name for set-attr"),
  parentId: z.string().optional().describe("Parent node id for insert-node (the fragment root's id for a top-level insert)"),
  index: z.number().int().optional().describe("Child index to insert at, for insert-node"),
  newParentId: z.string().optional().describe("Destination parent node id for move-node"),
  newIndex: z.number().int().optional().describe("Destination child index for move-node"),
  node: z
    .object({
      kind: z.enum(["element", "component", "slot", "raw"]),
      tag: z.string().optional().describe("HTML tag name (element) or component name (component); omitted for slot/raw"),
      componentPath: z.string().optional().describe("Project-relative .astro path to import, required when kind=component"),
      slotName: z.string().optional().describe("Named slot, for kind=slot; omitted means the default slot"),
      markup: z.string().optional().describe("Verbatim source markup to splice in as-is, required when kind=raw — used by deleteBlock's computed inverse to reconstruct an exact removed subtree"),
      imports: importsSchema
        .optional()
        .describe("For kind=raw: the component imports the markup needs, added to the edited file's frontmatter if missing. deleteBlock's inverse fills this in for the components in the removed subtree"),
    })
    .optional()
    .describe("New node spec for insert-node/insertBlock"),
  manifestBlock: z
    .string()
    .optional()
    .describe("Owner-facing block-manifest name for insertBlock (e.g. \"Business Card\") — resolved server-side to {tag, componentPath} via blocks.manifest.json instead of the caller supplying them directly. Mutually exclusive with node.tag/node.componentPath."),
  nodeIds: z
    .array(z.string())
    .optional()
    .describe("For replaceBlocks: the blocks to replace, consecutive children of one parent, in order. In the inverse of an applied replaceBlocks, the ids of the new blocks."),
  nodes: z
    .array(
      z.object({
        kind: z.enum(["element", "component", "existing", "raw"]),
        tag: z.string().optional().describe("HTML tag name (element) or component name (component)"),
        componentPath: z.string().optional().describe("Project-relative .astro path to import, for kind=component without manifestBlock"),
        manifestBlock: z.string().optional().describe("For kind=component: a blocks.manifest.json name, in place of tag and componentPath"),
        nodeId: z.string().optional().describe("For kind=existing: one of nodeIds, or a node inside one, written as it is"),
        attrs: z.record(z.string(), z.string().nullable()).optional().describe("Attributes to write; null leaves out one that attrsFrom would copy"),
        attrsFrom: z.string().optional().describe("Copies the attributes of this replaced node; its id only the first time"),
        runs: runsSchema.optional().describe("The text of the block, as in editText"),
        children: z.array(z.record(z.string(), z.unknown())).optional().describe("Child nodes after the text, each with the same shape as an entry of nodes"),
        markup: z.string().optional().describe("For kind=raw: source markup of one or more whole sibling blocks"),
        imports: importsSchema.optional().describe("For kind=raw: the component imports the markup needs, as in insertBlock"),
      }),
    )
    .optional()
    .describe("For replaceBlocks: what to write in place of nodeIds — see block-replace-edit.mjs"),
  textNodeId: z.string().optional().describe("Target node id for editText — must be an element/component node (get_page_model's block-annotated tree)"),
  runs: runsSchema
    .optional()
    .describe("Replacement rich-text runs for editText — see text-run-edit.mjs"),
  token: z.string().optional().describe("CSS custom-property name for setDesignToken, e.g. --color-primary (no --var()/calc() wrapping)"),
  tokenValue: z.string().optional().describe("New value for setDesignToken"),
  props: z
    .array(
      z.object({
        name: z.string(),
        type: z.string(),
        optional: z.boolean(),
        default: z.string().nullable().optional(),
      }),
    )
    .optional()
    .describe(
      "Full Props array for set-props-interface — codegens/replaces the frontmatter's `interface Props {...}` and its `Astro.props` destructure. An empty array removes both.",
    ),
  zone: z.enum(["frontmatter", "client"]).optional().describe("Script zone for set-script-zone: the frontmatter TS or the client <script>"),
  source: z.string().optional().describe("Replacement source text for set-script-zone's target zone"),
  newName: z
    .string()
    .optional()
    .describe(
      "New component's PascalCase base name for extract-component (no extension, no path) — the extracted subtree lands at src/components/<newName>.astro and the source file gets an instance of it (<newName ... />) plus a matching import.",
    ),
});

/** The MCP tool's input shape, as passed to `server.tool(name, description, shape, handler)`. */
export const applyEditInputShape = {
  id: z
    .string()
    .describe("Correlation ID echoed back in edit-applied/edit-failed"),
  type: z
    .string()
    .optional()
    .describe(
      "Boundary tag from the WKWebView side (e.g. 'anglesite:apply-edit') — accepted and ignored; the MCP tool name is authoritative",
    ),
  path: z
    .string()
    .describe("Page or component path"),
  selector: elementInfoSchema
    .optional()
    .describe(
      "Structured element metadata for page-level ops; resolved server-side via selector.mjs.buildSelector",
    ),
  component: componentEditSchema
    .optional()
    .describe(
      "Structured payload for every op that targets a component/page template or its scoped style rather than a page element via `selector`: set-style-property/remove-style-property/add-style-rule/set-rule-selector (component-style ops), insert-node/move-node/remove-node/set-attr and their WYSIWYG block-editor aliases insertBlock/moveBlock/deleteBlock/setProp/duplicateBlock (component-structure ops — see node/parentId/index/nodeId/newParentId/newIndex/name/value/manifestBlock), replaceBlocks (split, join, convert or paste blocks in one edit via nodeIds/nodes), editText (rich-text run editing via textNodeId/runs), setDesignToken (global CSS custom-property editing via token/tokenValue), set-props-interface/set-script-zone (component-frontmatter ops), and extract-component (nodeId + newName)",
    ),
  op: z
    .enum(editOps)
    .describe(
      "Edit operation: replace-text (innerText), replace-attr (value is {name, value}), replace-image-src (value is {filename, mimeType, dataURL}), insert-image (value is {filename, mimeType, dataURL, alt?}, where alt null leaves the attribute out; inserts a brand-new <img> into the page identified by path — no selector, no existing image required), edit-style (value is {property, value}; merges a rule into the owning component's scoped <style>), apply-instruction (reserved: sent only by the Anglesite-app Foundation Models chat path; always returns edit-failed/needs-agent — do not use from external callers), set-style-property/remove-style-property/add-style-rule/set-rule-selector (component-style ops), insert-node/move-node/remove-node/set-attr (component-structure ops), set-props-interface/set-script-zone (component-frontmatter ops), extract-component (nodeId + newName — writes a new src/components/<newName>.astro from the selected subtree, hoists obvious literal props, and replaces the selection in the source file with an instance + import — see componentEditSchema), and the WYSIWYG block-editor ops (same component-structure/text/style-token machinery, protocol-facing vocabulary, each returning a computed `inverse` for host-side undo): insertBlock (component.node or component.manifestBlock + parentId/index — insert a new element/component/slot/raw-markup node, or a blocks.manifest.json-registered block, as a child), moveBlock (component.nodeId + newParentId/newIndex — reparent/reorder an existing node), deleteBlock (component.nodeId — remove a node and its subtree), duplicateBlock (component.nodeId — copy a node and its whole subtree in again as its next sibling; the inverse is a deleteBlock of the copy), setProp (component.nodeId/name/value — set or, with value null, remove an attribute), editText (component.textNodeId/runs — replace an element/component/slot's inner content with re-serialized rich-text runs; refused as unsupported-content when that content holds anything runs cannot represent, so it is never deleted), setDesignToken (component.token/tokenValue — edit a global CSS custom property)",
    ),
  value: z
    .unknown()
    .optional()
    .describe(
      "Operation payload; varies by op (string for replace-text, {name, value} for replace-attr, {filename, mimeType, dataURL} for replace-image-src, {filename, mimeType, dataURL, alt?} for insert-image, {property, value} for edit-style, string for apply-instruction — the NL instruction text). Omitted for the component ops, whose payload is `component`.",
    ),
  dry_run: z
    .boolean()
    .optional()
    .describe(
      "When true, compute the would-be change and return an edit-preview {before, after} WITHOUT writing to disk or recording history",
    ),
};

/** Build the MCP `content` entry for an edit-failed response. The handler wraps this in
 *  `{content: [...], isError: true}`. */
export function createEditFailedContent(id, reason, detail) {
  const body = { type: "anglesite:edit-failed", id, reason };
  if (detail !== undefined) body.detail = detail;
  return { type: "text", text: JSON.stringify(body) };
}

/** Build the MCP `content` entry for an edit-applied response. `range` is `{start, end}` byte
 *  offsets in `file`; `commit` is the SHA the patch was committed to on the hidden
 *  `anglesite/edits` branch (added by #298). `result` is optional, op-scoped metadata that the
 *  overlay can apply directly: e.g. `replace-image-src` returns `{ src, srcset? }` so the
 *  overlay swaps both attributes on success without re-deriving them from the patch text.
 *  `model` is a fresh `buildComponentModel` result piggybacked on component-style-op success so
 *  the app never needs a second round-trip to `get_component_model` after a write. `newFile` is
 *  additive (extract-component only): the project-relative path of the brand-new component file
 *  the op created, alongside `file`/`range` which still describe the SOURCE file's own edit —
 *  every other op's reply shape is unchanged by this field's addition. `inverse` is the
 *  computed `{op, component}` counter-edit some component-structure ops (insertBlock/moveBlock/
 *  deleteBlock/setProp) attach — `component.baseVersion` is stamped with the POST-write content
 *  hash by the dispatcher (it can't be known until the write actually happens), so this field is
 *  ready to send straight back through `apply_edit` unmodified for undo. */
export function createEditAppliedContent(id, file, range, commit, result, model, newFile, inverse) {
  const body = { type: "anglesite:edit-applied", id, file, range };
  if (commit !== undefined) body.commit = commit;
  if (result !== undefined) body.result = result;
  if (model !== undefined) body.model = model;
  if (newFile !== undefined) body.newFile = newFile;
  if (inverse !== undefined) body.inverse = inverse;
  return { type: "text", text: JSON.stringify(body) };
}

/** Build the MCP `content` entry for an edit-preview (dry-run) response. `before`/`after` are the
 *  windowed source fragments around the change — see dispatcher `windowAround`. */
export function createEditPreviewContent(id, file, range, op, before, after) {
  const body = { type: "anglesite:edit-preview", id, file, range, op, before, after };
  return { type: "text", text: JSON.stringify(body) };
}
