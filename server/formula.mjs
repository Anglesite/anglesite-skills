// A MathML formula in an .astro template, as one piece of source text. Nothing here reads or changes
// what is in it: a page keeps the formula that its author wrote, byte for byte, until an editor that
// knows MathML writes another one.
import { scanTagOpen } from "./component-structure-edit.mjs";

/** The character that stands for a formula in the text of a run: Unicode's sign for an object in a text.
 *  A reader that doesn't know formulas still keeps the words on its two sides apart. */
export const FORMULA_TEXT = "\ufffc";

/** The elements of MathML: those that a browser draws, and those that say what the formula means
 *  (https://www.w3.org/TR/MathML3/appendixi.html). An HTML or SVG element can stand in a formula too, as in
 *  `<mtext><img></mtext>`, but it can load or run something, so such a formula stays read-only.
 *  `<image>` isn't here, because a browser makes an `<img>` of it. */
const ELEMENTS = new Set(
  `math annotation annotation-xml semantics maction maligngroup malignmark menclose merror mfenced mfrac mglyph mi mlabeledtr mlongdiv
  mmultiscripts mn mo mover mpadded mphantom mprescripts mroot mrow ms mscarries mscarry msgroup msline mspace msqrt msrow mstack
  mstyle msub msubsup msup mtable mtd mtext mtr munder munderover none
  abs and apply approx arccos arccosh arccot arccoth arccsc arccsch arcsec arcsech arcsin arcsinh arctan arctanh arg bind bvar card
  cartesianproduct cbytes ceiling cerror ci cn codomain complexes compose condition conjugate cos cosh cot coth cs csc csch csymbol curl
  declare degree determinant diff divergence divide domain domainofapplication emptyset eq equivalent eulergamma exists exp
  exponentiale factorial factorof false floor fn forall gcd geq grad gt ident imaginary imaginaryi implies in infinity int integers
  intersect interval inverse lambda laplacian lcm leq limit list ln log logbase lowlimit lt matrix matrixrow max mean median min minus
  mode moment momentabout naturalnumbers neq not notanumber notin notprsubset notsubset or otherwise outerproduct partialdiff pi piece
  piecewise plus power primes product prsubset quotient rationals real reals reln rem root scalarproduct sdev sec sech selector sep
  set setdiff share sin sinh subset sum tan tanh tendsto times transpose true union uplimit variance vector vectorproduct xor`.split(/\s+/),
);

/** A start or an end tag, strictly: what this doesn't match, a browser may read in another way. A name with
 *  a colon is one of XML's own, because the others are Astro's, such as `set:html`. */
const TAG = /^<\/?[a-zA-Z][\w-]*((?:\s+(?:(?:xmlns|xlink|xml):)?[a-zA-Z_][\w.-]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`{}]+))?)*)\s*\/?>$/;
const ATTRIBUTE = /([\w:.-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`{}]+)))?/g;

/** Whether the tag is one of MathML, with nothing in it that runs: no `onclick` and no `javascript:` link. */
function isPlainTag(name, tag) {
  const attributes = ELEMENTS.has(name) ? TAG.exec(tag)?.[1] : undefined;
  if (attributes === undefined) return false;
  return Array.from(attributes.matchAll(ATTRIBUTE)).every(([, attribute, ...values]) => {
    if (/^on/i.test(attribute)) return false;
    if (!/(?:^|:)(?:href|src|action)$/i.test(attribute)) return true;
    const value = values.find((v) => v !== undefined) ?? "";
    // `&amp;` is the one escape that a web address needs, and others can hide the start of it.
    return /^(?:https?:|mailto:|[#/?.]|[\w-]*(?:[/?#.]|$))/i.test(value.trim()) && !/&(?!amp;)/i.test(value);
  });
}

/** The source of the `<math>` that starts at `start`, or null when there is none, or not one that can be
 *  moved as it is: without an end, with another `<math>` in it, with an Astro `{expression}`, or with
 *  anything that isn't plain MathML (`isPlainTag`). Braces in a quoted attribute are only text, such as in the `alttext` that
 *  Wikipedia writes, and so are those in a comment. */
export function formulaAt(source, start) {
  if (!/^<math[\s>]/.test(source.slice(start, start + 6))) return null;
  let i = start;
  while (i < source.length) {
    const lt = source.indexOf("<", i);
    if (lt === -1 || /[{}]/.test(source.slice(i, lt))) return null;
    if (source.startsWith("<!--", lt)) {
      const end = source.indexOf("-->", lt + 4);
      // A browser ends these two sooner.
      if (end === -1 || /^-?>|--!>/.test(source.slice(lt + 4, end))) return null;
      i = end + 3;
      continue;
    }
    const name = /^<\/?([a-zA-Z][\w:-]*)/.exec(source.slice(lt, lt + 80))?.[1].toLowerCase();
    const tag = name && scanTagOpen(source, lt);
    if (!tag || (name === "math" && lt > start && source[lt + 1] !== "/") || !isPlainTag(name, source.slice(lt, tag.end))) return null;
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
