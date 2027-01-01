// A MathML formula in an .astro template, as one piece of source text. Nothing here reads or changes
// what is in it: a page keeps the formula that its author wrote, byte for byte, until an editor that
// knows MathML writes another one.
import { scanTagOpen } from "./component-structure-edit.mjs";

/** The character that stands for a formula in the text of a run: Unicode's sign for an object in a text.
 *  A reader that doesn't know formulas still keeps the words on its two sides apart. */
export const FORMULA_TEXT = "\ufffc";

/** The source of the `<math>` that starts at `start`, or null when there is none, or not one that can be
 *  moved as it is: without an end, with another `<math>`, a script or a style in it, or with an
 *  Astro `{expression}`. Braces in a quoted attribute are only text, such as in the `alttext` that
 *  Wikipedia writes, and so are those in a comment. */
export function formulaAt(source, start) {
  if (!/^<math[\s>]/.test(source.slice(start, start + 6))) return null;
  let i = start;
  while (i < source.length) {
    const lt = source.indexOf("<", i);
    if (lt === -1 || /[{}]/.test(source.slice(i, lt))) return null;
    if (source.startsWith("<!--", lt)) {
      const end = source.indexOf("-->", lt + 4);
      if (end === -1) return null;
      i = end + 3;
      continue;
    }
    const name = /^<\/?([a-zA-Z][\w:-]*)/.exec(source.slice(lt, lt + 80))?.[1].toLowerCase();
    const tag = name && scanTagOpen(source, lt);
    if (!tag || (name === "math" && lt > start && source[lt + 1] !== "/") || name === "script" || name === "style") return null;
    if (/[{}`]/.test(source.slice(lt, tag.end).replace(/"[^"]*"|'[^']*'/g, ""))) return null;
    i = tag.end;
    if (name === "math" && (lt > start || tag.selfClosing)) return tag.selfClosing ? null : source.slice(start, i);
  }
  return null;
}

/** Whether `markup` is one whole formula and nothing else, so that it can be written into a text. */
export function isFormula(markup) {
  return typeof markup === "string" && formulaAt(markup, 0) === markup;
}

/** `markup` with each of its formulas taken out. */
export function withoutFormulas(markup) {
  let out = "";
  let i = 0;
  for (let at; (at = markup.indexOf("<math", i)) !== -1; ) {
    const formula = formulaAt(markup, at);
    out += markup.slice(i, at) + (formula === null ? "<math" : "");
    i = at + (formula ?? "<math").length;
  }
  return out + markup.slice(i);
}
