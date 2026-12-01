import { parseXmlDocument, XMLDocument, XMLSerializer } from "slimdom";
import type { Attr as RawXmlAttr, Document as RawXmlDocument, Element as RawXmlElement, Node as RawXmlNode, Text as RawXmlText } from "slimdom";
import fontoxpath from "fontoxpath";
import { XMLValidator } from "fast-xml-parser";
import xmlFormatterImport from "xml-formatter";
import type { XMLFormatterOptions } from "xml-formatter";

/**
 * `xml-formatter`'s own `.d.ts` (a CJS package with no `package.json` `"type"`/`"exports"`
 * field) resolves its default export to the module namespace type, not the function it
 * actually is at runtime, under this project's `NodeNext` module resolution — confirmed
 * live: `typeof (await import("xml-formatter")).default === "function"` at runtime, every
 * time, regardless of what the type checker infers. One isolated cast here, rather than
 * scattered through the rest of this file.
 */
const xmlFormatter = xmlFormatterImport as unknown as (xml: string, options?: XMLFormatterOptions) => string;

import { JsonUtils, Log, LogLevels, Utils } from "../index.js";

/**
 * A parsed XML document, as returned by {@link XmlUtils.parse} and accepted/returned by
 * every other {@link XmlUtils} method that operates on a whole document. A thin alias
 * over `slimdom`'s own `Document` type, so a caller never needs to import that package
 * directly just to hold a value this class gives them.
 */
export type XmlDocument = RawXmlDocument;

const ELEMENT_NODE = 1;
const ATTRIBUTE_NODE = 2;
const TEXT_NODE = 3;
const DOCUMENT_NODE = 9;

/**
 * A bare name, permissive about a single namespace prefix (`a:foo`) — this package never
 * resolves namespace URIs *itself*; see {@link XmlUtils}'s own class doc for what that
 * means in practice now that queries run through a real, namespace-aware XPath engine.
 */
const NAME_PATTERN = "[A-Za-z_][A-Za-z0-9_.-]*(?::[A-Za-z_][A-Za-z0-9_.-]*)?";
const PLAIN_ELEMENT_STEP = new RegExp(`^${NAME_PATTERN}$`);
const ATTRIBUTE_STEP = new RegExp(`^@(${NAME_PATTERN})$`);
const SIBLING_STEP = new RegExp(`^(preceding-sibling|following-sibling)::(${NAME_PATTERN})$`);

/**
 * XML utility methods for querying, manipulating, and parsing XML documents — the XML
 * counterpart to {@link JsonUtils}, mirroring its naming and shape as closely as the two
 * domains allow. All methods are static — no instantiation required.
 *
 * Deliberately built from three separate, purpose-built tools rather than one do-it-all
 * library — the same split {@link JsonUtils} gets for free from native `JSON.parse`/
 * `JSON.stringify` plus a real JSONPath engine for the one job that actually needs a
 * document model:
 * - **Validate** (`isXml`) — `fast-xml-parser`'s `XMLValidator.validate`: a pure
 *   string-in/boolean-or-reason-out check, no DOM built, no console output under any
 *   input (verified live, including on malformed/truncated/non-XML input).
 * - **Format** (`serialize`'s `{ pretty: true }`) — `xml-formatter`: a pure
 *   string-in/string-out pretty-printer, synchronous, zero console output, indent
 *   configurable. Run with `strictMode: true` as a defensive backstop — unreachable in
 *   practice, since `serialize` only ever formats a string this class itself just
 *   produced from an already-parsed document, but costs nothing to assert.
 * - **Query/update by path** (`getNodesMatchingPath`/`updateXMLDocument`) — the only job
 *   that genuinely needs a mutable document model: `slimdom` (a spec-compliant, pure-JS
 *   DOM4 implementation with zero console calls anywhere in its source) paired with
 *   `fontoxpath` (a spec-compliant, pure-JS XPath 3.1 engine — a superset of XPath 1.0 —
 *   whose only `console.log` lives in its own unused `trace()` debugging helper, which
 *   this class never calls).
 *
 * All three are pure JS (no native bindings) and fully synchronous throughout.
 *
 * ## Namespace prefixes are resolved against the document being queried
 *
 * A prefix used in a path (e.g. `pfx:foo`, or `@pfx:attr`) is resolved to whatever
 * `xmlns:pfx="..."` declaration exists anywhere in the document being queried (the first
 * one found, depth-first) — real, spec-standard XPath namespace resolution, not a literal
 * string match. A prefix that isn't declared anywhere in the document throws clearly,
 * rather than silently matching nothing. This is a deliberate simplification versus full
 * lexical scoping (a declaration found elsewhere in the tree is treated as if it were
 * in scope everywhere) — correct for the overwhelmingly common case of a document
 * declaring its namespaces once, near the root, and never rebinding a prefix partway
 * through. One consequence worth knowing: two *different* prefixes that happen to be
 * declared against the *same* namespace URI are, correctly per the XPath spec, treated as
 * the same element/attribute name — namespace equivalence is defined by URI, not by
 * which prefix string happens to spell it.
 */
export class XmlUtils {
  /**
   * Sentinel value recognised by {@link updateXMLDocument}: when a node's new value is
   * exactly this string, the matched element (and its subtree) or attribute is removed
   * entirely rather than set to the literal text. The exact same string/meaning as
   * {@link JsonUtils.SENTINEL_UNDEFINED} — one convention, shared across the framework,
   * not redefined here.
   *
   * A getter, not a static field initializer — {@link JsonUtils} and {@link XmlUtils}
   * import each other's siblings via the shared `index.ts` barrel, and a field
   * initializer reads its value synchronously at class-definition time, which can run
   * mid-way through that circular load, before `JsonUtils` itself is defined. Deferring
   * the read to first access (here, well after module loading completes) avoids that
   * entirely.
   */
  public static get SENTINEL_UNDEFINED(): string {
    return JsonUtils.SENTINEL_UNDEFINED;
  }

  /**
   * Checks whether the given item is valid XML — specifically, that it parses (or
   * already is) a document with a real root element. Mirrors {@link JsonUtils.isJson}'s
   * role, adapted to XML: there is no equivalent to JSON's "valid but a bare primitive"
   * case, since every well-formed XML document has exactly one root element by
   * definition.
   *
   * @param item - The string to check, or an already-parsed {@link XmlDocument}.
   * @returns `true` if `item` is (or parses as) a well-formed XML document.
   *
   * @example
   * XmlUtils.isXml("<a/>");     // true
   * XmlUtils.isXml("<a><b>");   // false (not well-formed — unclosed tag)
   * XmlUtils.isXml("");         // false
   * XmlUtils.isXml(undefined);  // false
   */
  static isXml(item: string | XmlDocument | undefined | null): boolean {

    ////////////////////////////////////////////////////
    //
    // Dispatches on item's own shape: null/undefined is never XML; an already-parsed
    // document is valid iff it actually has a root element; a string is checked via
    // fast-xml-parser's own validator (parses nothing into a DOM, just checks well-formedness).

    // null/undefined is never valid XML.
    if (Utils.isNullOrUndefined(item)) {
      return false;
    }
    // Already a parsed document — valid iff it actually has a root element.
    //
    // Bug fixed during this readability pass: this used Utils.isNull (which only checks for
    // a literal `null`), not Utils.isNullOrUndefined — so a caller passing something that
    // merely LOOKS like an XmlDocument at the type level but isn't one at runtime (e.g. a
    // plain `{}`, where `.documentElement` reads back as `undefined`, not `null`) was
    // wrongly reported as valid XML, since `!Utils.isNull(undefined)` is `true`. A real
    // slimdom XmlDocument with no root element (which DOM defines as `null`, not
    // `undefined`) is still correctly rejected either way.
    if (typeof item !== "string") {
      return !Utils.isNullOrUndefined(item.documentElement);
    }
    // A string — delegate to fast-xml-parser's own well-formedness check.
    return XMLValidator.validate(item) === true;
  }

  /**
   * Parses an XML string into a {@link XmlDocument}.
   *
   * Unlike {@link JsonUtils.parse}, there is no sensible default for a missing/null
   * input — JSON has an unambiguous empty value (`{}`); XML has no equivalent "empty but
   * valid" document, since every well-formed document needs exactly one real root
   * element. `xml` is therefore required, not defaulted.
   *
   * @param xml - The XML string to parse.
   * @returns The parsed document.
   * @throws {Error} If `xml` is not a string, or is not well-formed XML.
   *
   * @example
   * XmlUtils.parse("<root><a>1</a></root>");
   */
  static parse(xml: string): XmlDocument {

    ////////////////////////////////////////////////////
    //
    // Parses the string via slimdom, then explicitly checks the result actually has a root
    // element — slimdom's own parser can succeed while producing a documentElement-less
    // result for some malformed input, so this is a second, explicit well-formedness check
    // rather than trusting "didn't throw" alone. Any failure (parse error, or missing root)
    // is wrapped in a clearer, item-specific error.

    // xml must actually be a string — fail fast and clearly if not.
    Utils.assertType(xml, "string", "XmlUtils.parse", "xml");
    try {
      // Parse the string into a document.
      const doc = parseXmlDocument(xml);
      // A well-formed document must have a real root element — treat a missing one as a
      // parse failure, same as slimdom throwing outright.
      if (Utils.isNull(doc.documentElement)) {
        throw new Error("parsed document has no root element");
      }
      return doc;
    } catch (err) {
      // Parsing failed — log and throw a clearer error, including the xml itself (or just
      // its length, if it's long enough that dumping it in full wouldn't be useful).
      const errTxt = `Cannot parse item [${xml.length < 50 ? xml : `Length ${xml.length}`}] as XML: ${Utils.errorMessage(err)}`;
      Log.logErrorAndThrow(errTxt);
    }
  }

  /**
   * Serialises a {@link XmlDocument} back to an XML string. The XML equivalent of
   * `JSON.stringify` — {@link JsonUtils} never needed its own wrapper for this since
   * `JSON.stringify` is already a native global; XML has no such built-in.
   *
   * @param document - The document to serialise.
   * @param options.pretty - When `true`, indents nested elements for readability (e.g. a
   *   log line), not round-tripping, via `xml-formatter`. A single text-only child is
   *   kept inline with its element (`<b>1</b>`, not spread over three lines).
   *   Best-effort for genuinely mixed content (an element with both text *and* child
   *   elements — or comments/CDATA — as siblings): the whole subtree collapses onto one
   *   line rather than being split one-per-line, same honest limit the old hand-rolled
   *   version of this method documented. Default `false` (the original compact form).
   * @param options.indent - Number of spaces per nesting level when `pretty` is `true`.
   *   Default `2`. Ignored when `pretty` is not `true`.
   * @returns The serialised XML string.
   *
   * @example
   * XmlUtils.serialize(XmlUtils.parse("<a/>")); // => "<a/>"
   * XmlUtils.serialize(XmlUtils.parse("<a><b>1</b></a>"), { pretty: true });
   * // => "<a>\n  <b>1</b>\n</a>"
   * XmlUtils.serialize(XmlUtils.parse("<a><b>1</b></a>"), { pretty: true, indent: 4 });
   * // => "<a>\n    <b>1</b>\n</a>"
   */
  static serialize(document: XmlDocument, options?: { pretty?: boolean; indent?: number }): string {

    ////////////////////////////////////////////////////
    //
    // Always serialises to compact form first (slimdom's own XMLSerializer); if pretty
    // printing wasn't asked for, that's the whole answer. Otherwise, validate the indent
    // size and re-run the compact string through xml-formatter to indent it.

    // document must actually be a non-null object — fail fast and clearly if not.
    Utils.assertShape(document, "nonNullObject", "XmlUtils.serialize", "document");
    // Always produce the compact form first — it's both the default return value and the
    // input xml-formatter needs if pretty-printing was asked for.
    const compact = new XMLSerializer().serializeToString(document);
    if (!options?.pretty) {
      // No pretty-printing requested — the compact form is the whole answer.
      return compact;
    }
    // Pretty-printing requested — validate the indent size before using it.
    const indent = options.indent ?? 2;
    Utils.assertType(indent, "number", "XmlUtils.serialize", "options.indent");
    if (!Number.isInteger(indent) || indent < 1) {
      Log.logErrorAndThrow(`XmlUtils.serialize: [options.indent] must be a positive integer — received [${indent}]`);
    }
    // Re-run the compact string through xml-formatter to produce the indented form.
    return xmlFormatter(compact, {
      indentation: " ".repeat(indent),
      lineSeparator: "\n",
      collapseContent: true,
      strictMode: true,
    });
  }

  /**
   * Returns every node within `document` that matches the given XPath expression.
   * Mirrors {@link JsonUtils.getPropertiesMatchingPath}'s role, adapted to XML: each
   * result carries the matched node itself (an element or attribute node, from
   * `slimdom`), its parent node, and its current text/attribute value as a convenience.
   *
   * @param document - The document to query.
   * @param pathString - A valid XPath expression.
   * @returns An array of matches. Empty if nothing matches.
   * @throws {Error} If `pathString` is not a string, or the XPath expression is invalid.
   *
   * @example
   * XmlUtils.getNodesMatchingPath(XmlUtils.parse("<a><b>1</b></a>"), "/a/b");
   * // => [{ node: <b> element, parent: <a> element, value: "1" }]
   */
  static getNodesMatchingPath(
    document: XmlDocument,
    pathString: string
  ): Array<{ node: RawXmlNode; parent: RawXmlNode | null; value: string }> {

    ////////////////////////////////////////////////////
    //
    // Runs the XPath query (namespace-prefix-aware, via selectNodes), logs the match count,
    // then maps each raw matched node into the richer { node, parent, value } shape this
    // method promises. Any failure anywhere is caught, logged, and re-thrown with
    // path-specific context.

    // pathString must actually be a string — fail fast and clearly if not.
    Utils.assertType(pathString, "string", "XmlUtils.getNodesMatchingPath", "pathString");
    try {
      // Run the query itself.
      const nodes = selectNodes(pathString, document);
      Log.writeLine(LogLevels.TestDebug, `For path [${pathString}], got ${nodes.length} matches`);
      // Enrich each raw matched node with its parent and current text/attribute value.
      return nodes.map((node) => ({ node, parent: node.parentNode, value: nodeValue(node) }));
    } catch (err) {
      // Something went wrong (invalid document, malformed XPath, etc.) — log it and
      // re-throw with path-specific context rather than a bare library error.
      const errText = `Error getting XML nodes with path [${pathString}]:\n${Utils.errorMessage(err)}`;
      Log.writeLine(LogLevels.Error, errText);
      throw new Error(errText);
    }
  }

  /**
   * Returns the number of nodes within `document` that match the given XPath expression.
   * Mirrors {@link JsonUtils.getMatchingJSONPropertyCount}.
   *
   * @param document - The document to query.
   * @param pathString - A valid XPath expression.
   * @returns The number of matching nodes, or `0` if none match.
   *
   * @example
   * XmlUtils.getMatchingXMLNodeCount(XmlUtils.parse("<a><b/><b/></a>"), "/a/b"); // => 2
   */
  static getMatchingXMLNodeCount(document: XmlDocument, pathString: string): number {
    return this.getNodesMatchingPath(document, pathString).length;
  }

  /**
   * Sets, adds, deletes, or (via a parsed {@link XmlDocument} value) splices in a whole
   * element within an XML document identified by an XPath expression. Mirrors
   * {@link JsonUtils.updateJSONObject}'s role and shape as closely as the two domains
   * allow.
   *
   * Operates on a deep clone of `currentDocument` — the original is not mutated.
   *
   * `currentDocument` may be `undefined` — unlike {@link JsonUtils.updateJSONObject}, which
   * takes a caller-supplied starting object (an empty `{}` for "start fresh" is just an
   * ordinary, already-valid argument there), XML has no equivalent empty-but-valid document
   * a caller could construct and pass in themselves — see {@link XmlUtils.parse}'s own doc
   * comment. Passing `undefined` here is the one way to start genuinely empty: this method
   * builds a rootless document internally and lets the path's own first step create the
   * root element, the same "first zero-match step creates" cascade described below, just
   * with the root itself as that first created step instead of being refused.
   *
   * - The XPath must match zero or one node — **multiple matches always throw**,
   *   regardless of whether this is a set, an add, a delete, or a splice.
   * - `value` is either plain text (a `string`) or an already-parsed `XmlDocument`
   *   fragment — see {@link ValueExpression}'s `xml:` cast verb, which produces the
   *   latter from well-formed text like `<c wibble="wobble">more bye</c>`.
   * - If exactly **one** node matches:
   *   - `value` a string — its value is set (element text content, or attribute
   *     value) — or, if `value` is `"_undefined"`, the matched element (and its
   *     subtree) or attribute is removed. Unchanged from before fragment values
   *     existed.
   *   - `value` an `XmlDocument` fragment — the matched node must be an **element**;
   *     an attribute is always text-only, so targeting one with a fragment throws.
   *     The fragment's own root element *replaces* the matched element wholesale, tag
   *     name and all — same as `json:` freely replacing a JSON value's shape at an
   *     existing path. Works for the document's own root element too.
   * - If **zero** nodes match and `value` is `"_undefined"`: a no-op — "ensure it is not
   *   there", not an error, same as {@link JsonUtils.updateJSONObject}.
   * - If **zero** nodes match and `value` is anything else, the path is walked step by
   *   step from the document's root. When `currentDocument` was given, that root must
   *   already exist and match the path's first step — this never *replaces* an existing,
   *   mismatched root with a fabricated one (a typo'd path must throw, not silently build
   *   an unrelated document). When `currentDocument` was `undefined`, there is no existing
   *   root to mismatch against, so the first step creates it instead. Any step — predicate-bearing
   *   or not — that resolves against *existing* data to exactly one node is fine to
   *   descend through; a predicate evaluated against real data is just an ordinary
   *   query. The **first** step that comes back zero-match must be one of:
   *     - a plain element name (the default `child::` axis) — creates a new child
   *       element, appended as the current node's last child;
   *     - `@name` — creates a new attribute, but only directly onto an element that
   *       itself already resolved to exactly one existing node (this never triggers
   *       element-creation to build a missing ancestor just to hang an attribute off
   *       it). `value` must be a string here — a fragment throws, same text-only rule
   *       as the one-match case above;
   *     - a plain name on the `preceding-sibling::`/`following-sibling::` axis, relative
   *       to an anchor that already resolved to exactly one existing node — creates the
   *       new element immediately before/after that anchor. This is what lets a caller
   *       control sibling ordering without any extra mechanism — e.g.
   *       `/root/role/preceding-sibling::dept` with zero matches inserts `<dept>`
   *       immediately before `<role>`, wherever `<role>` currently sits.
   *   Anything else (any other predicate or axis) at that first zero-match step throws —
   *   a predicate describes a *test* against existing nodes, not a construction recipe,
   *   and "zero matches" doesn't say *why*, so there is no single correct node to build
   *   (see this package's own design note for the worked example). Every step *below*
   *   the first created one cascades the same way — plain element names only, each
   *   appended as the new child of the one just created, always empty/structural
   *   (never a fragment — only the final leaf can be one). The **final leaf** gets
   *   `value`:
   *     - a string — as its text content, unchanged from before.
   *     - an `XmlDocument` fragment — the leaf step's own intended element name must
   *       equal the fragment's root tag name, or this throws naming both (no silent
   *       rename — the path and the fragment must agree on what's being created). The
   *       fragment's root element, imported into this document, becomes the new node
   *       directly, in place of creating an empty placeholder first.
   *
   * @param currentDocument - The source document to update (not mutated), or `undefined` to
   *   start from a genuinely empty document and let the path's first step create the root.
   * @param pathString - A valid XPath expression identifying the node to set/add/delete/splice.
   * @param value - The value to set, as text, or an already-parsed {@link XmlDocument}
   *   fragment to splice in as a whole element. Pass `"_undefined"` (or
   *   {@link SENTINEL_UNDEFINED}) to delete. XML has no native non-string scalar leaf
   *   type (unlike JSON) — element/attribute *text* is always a plain string; an
   *   `XmlDocument` value is never text, always a whole-element splice.
   * @returns A new, deep-cloned document with the change applied.
   * @throws {Error} If `currentDocument`/`pathString`/`value` are the wrong type, if the
   *   XPath matches more than one node (at any step, for any operation), if a zero-match
   *   create needs a step this class cannot auto-create, if a fragment value targets (or
   *   would create) an attribute, or if a fragment's root tag name disagrees with the
   *   element name a zero-match create step would otherwise use.
   *
   * @example
   * XmlUtils.updateXMLDocument(XmlUtils.parse("<a><b>1</b></a>"), "/a/b", "2");
   * // => document serialising to "<a><b>2</b></a>"
   * XmlUtils.updateXMLDocument(XmlUtils.parse("<a/>"), "/a/b", "new");
   * // => document serialising to "<a><b>new</b></a>"  (b created)
   * XmlUtils.updateXMLDocument(XmlUtils.parse("<a><b>1</b></a>"), "/a/b", "_undefined");
   * // => document serialising to "<a/>"
   * XmlUtils.updateXMLDocument(XmlUtils.parse("<a><b>1</b></a>"), "/a/b", XmlUtils.parse('<b wibble="wobble">new</b>'));
   * // => document serialising to '<a><b wibble="wobble">new</b></a>'  (b replaced, attribute and all)
   * XmlUtils.updateXMLDocument(XmlUtils.parse("<a/>"), "/a/c", XmlUtils.parse('<c wibble="wobble">more bye</c>'));
   * // => document serialising to '<a><c wibble="wobble">more bye</c></a>'  (c created from the fragment)
   * XmlUtils.updateXMLDocument(undefined, "/a", "updated");
   * // => document serialising to "<a>updated</a>"  (root created from nothing)
   */
  static updateXMLDocument(currentDocument: XmlDocument | undefined, pathString: string, value: string | XmlDocument): XmlDocument {

    ////////////////////////////////////////////////////
    //
    // Starts from either a deep clone of currentDocument, or (currentDocument undefined) a
    // brand-new, genuinely rootless document. Resolves pathString to zero or one matching
    // node on that working document, then either sets/deletes/splices that one matching
    // node, or — if nothing matched and this isn't a no-op delete — walks the path step by
    // step from the root, creating whatever's missing, including the root itself when there
    // wasn't one to begin with (see this method's own doc comment for the full creation rule
    // set). Any failure anywhere is caught, logged, and re-thrown with path-specific context.

    // currentDocument, when given, must be the expected shape; pathString always must be a
    // string. value is either a string or an already-parsed XmlDocument fragment — isXml's
    // own shape check (a real documentElement present) is what tells the two apart at
    // runtime, not just a type-level assumption.
    if (!Utils.isUndefined(currentDocument)) {
      Utils.assertShape(currentDocument, "nonNullObject", "XmlUtils.updateXMLDocument", "currentDocument");
    }
    Utils.assertType(pathString, "string", "XmlUtils.updateXMLDocument", "pathString");
    const isFragment = typeof value !== "string" && this.isXml(value);
    if (typeof value !== "string" && !isFragment) {
      Log.logErrorAndThrow(`Cannot XmlUtils.updateXMLDocument as [value] not 'string' or a parsed XmlDocument. Is [${Utils.describeValue(value)}]`);
    }

    // Loggable form: a fragment's own serialised text, since template-interpolating the
    // XmlDocument object directly would print nothing useful.
    Log.writeLine(LogLevels.TestDebug, `Setting [${pathString}] of XML document to [${isFragment ? this.serialize(value as XmlDocument) : value}]`);

    try {
      // Deep-clone currentDocument when given — everything from here on operates on the
      // clone only, so the caller's own document is never mutated. With no currentDocument
      // at all, start from a fresh, genuinely rootless document instead — there's nothing to
      // clone, and nowhere else in this package that can hand back an "empty but valid" XML
      // document the way JSON's {} already is one (see this method's own doc comment).
      const workingDocument = Utils.isUndefined(currentDocument) ? new XMLDocument() : (currentDocument.cloneNode(true) as XmlDocument);
      // Resolve how many nodes the path currently matches — zero (no-op delete, or create),
      // one (update or delete), or more than one (ambiguous, refuse).
      const matches = this.getNodesMatchingPath(workingDocument, pathString);

      if (matches.length > 1) {
        // Path matched more than one node — ambiguous, so refuse rather than guess which one.
        throw new Error(`XPath [${pathString}] matched [${matches.length}]! Expected zero or one match.`);
      }

      if (matches.length === 1) {
        // Exactly one match — delete it (SENTINEL_UNDEFINED), splice a fragment in, or set
        // its plain-text value.
        if (value === this.SENTINEL_UNDEFINED) {
          Log.writeLine(LogLevels.TestDebug, `value is _undefined so will delete node [${pathString}]`);
          deleteNode(matches[0].node);
        } else if (isFragment) {
          Log.writeLine(LogLevels.TestDebug, `value is an XML fragment so will replace node [${pathString}]`);
          replaceWithFragment(workingDocument, matches[0].node, value as XmlDocument);
        } else {
          Log.writeLine(LogLevels.TestDebug, `Updating node [${pathString}] with value: ${value}`);
          setNodeValue(matches[0].node, value as string);
        }
        return workingDocument;
      }

      // Zero matches.
      if (value === this.SENTINEL_UNDEFINED) {
        // Deleting something already absent is "ensure it is not there", not an error —
        // idempotent, same as the node never having existed in the first place.
        Log.writeLine(LogLevels.TestDebug, `[${pathString}] already absent — nothing to delete`);
        return workingDocument;
      }
      // Not a delete, and nothing matched — walk the path from the root, creating whatever's
      // missing along the way.
      Log.writeLine(LogLevels.TestDebug, "no matching nodes found - will ADD node");
      createAlongPath(workingDocument, pathString, value);
      return workingDocument;
    } catch (err) {
      // Something went wrong (ambiguous match, uncreatable step, etc.) — log it and
      // re-throw with path-specific context rather than a bare error.
      const errText = `Error adding/updating/deleting node [${pathString}]: ${Utils.errorMessage(err)}`;
      Log.writeLine(LogLevels.Error, errText);
      throw new Error(errText);
    }
  }

  /**
   * Walks every attribute value and text-node value in `document`, replacing each with
   * whatever `transform` returns for it. The XML counterpart to walking a plain JSON
   * object's string leaves — XML has no such plain-object shape (`document` is a real DOM
   * tree), so this walks `childNodes`/`attributes` directly rather than `Object.entries`.
   *
   * Deliberately generic: this class knows nothing about *why* a caller wants every value
   * rewritten (it is never called from anywhere else in this package) — `transform` is
   * supplied entirely by the caller, so this stays exactly as policy-free as every other
   * `XmlUtils` method, usable for detokenisation or any other whole-document value rewrite
   * a future caller might need.
   *
   * Operates on individual text-node `data`, not an element's aggregate `textContent` — an
   * element with mixed content (text and child elements as siblings) therefore has only its
   * actual text runs rewritten, each child element still walked independently; this is more
   * precise than rewriting a whole subtree's concatenated text as one unit.
   *
   * Mutates `document` in place and returns it — unlike {@link updateXMLDocument}, which
   * clones defensively because it's rewriting a document a caller may still hold a
   * reference to elsewhere. Safe here because a caller passes in a document it owns
   * exclusively and temporarily — typically one just parsed for this one walk, with nothing
   * else referencing it.
   *
   * @param document - The document to walk.
   * @param transform - Called once per attribute value and once per text-node value;
   *   its return value replaces the original.
   * @returns `document`, mutated in place.
   * @throws {Error} If `document` is not a non-null object, or `transform` is not a function.
   *
   * @example
   * await XmlUtils.transformAllValues(XmlUtils.parse("<a b='1'>2</a>"), async (v) => `[${v}]`);
   * // => document serialising to "<a b='[1]'>[2]</a>"
   */
  static async transformAllValues(document: XmlDocument, transform: (value: string) => Promise<string>): Promise<XmlDocument> {
    Utils.assertShape(document, "nonNullObject", "XmlUtils.transformAllValues", "document");
    Utils.assertType(transform, "function", "XmlUtils.transformAllValues", "transform");
    await transformNodeValues(document, transform);
    return document;
  }
}

/** The node whose `xmlns:*` declarations are searched to resolve a prefix — see {@link selectNodes}. */
function documentOf(node: RawXmlNode): RawXmlNode {
  const owner = (node as { ownerDocument?: RawXmlNode | null }).ownerDocument;
  return Utils.isNull(owner) ? node : (owner as RawXmlNode);
}

/**
 * Finds the first `xmlns:{prefix}` declaration anywhere under `root` (depth-first) and
 * returns its value, or `null` if the prefix isn't declared anywhere in the document. See
 * {@link XmlUtils}'s own class doc for the scoping simplification this implies.
 */
function findNamespaceURI(root: RawXmlNode, prefix: string): string | null {

  ////////////////////////////////////////////////////
  //
  // Depth-first stack-based walk of the tree under root, stopping at the first element
  // carrying an `xmlns:{prefix}` attribute. An explicit stack (not recursion) so this never
  // blows the call stack on a pathologically deep document.

  const attrName = `xmlns:${prefix}`;
  const stack: RawXmlNode[] = [root];
  while (stack.length > 0) {
    // Pop the next node to examine.
    const node = stack.pop() as RawXmlNode;
    if (node.nodeType === ELEMENT_NODE) {
      // Only elements can carry attributes — check for the namespace declaration here.
      const attr = (node as RawXmlElement).getAttributeNode(attrName);
      if (!Utils.isNull(attr)) {
        // Found it — this is the declared namespace URI for this prefix.
        return attr.value;
      }
    }
    // Not found on this node — push its children so they get visited too. Pushed in
    // reverse order so the stack still pops them in original document order (depth-first,
    // left-to-right).
    const children = node.childNodes;
    for (let i = children.length - 1; i >= 0; i--) {
      stack.push(children[i]);
    }
  }
  // Walked the whole tree without finding a matching declaration — the prefix isn't
  // declared anywhere in this document.
  return null;
}

/**
 * Evaluates `expression` relative to `contextNode`, resolving any namespace prefix
 * against the owning document — see {@link XmlUtils}'s own class doc for what that means.
 */
function selectNodes(expression: string, contextNode: RawXmlNode): RawXmlNode[] {
  const root = documentOf(contextNode);
  return fontoxpath.evaluateXPathToNodes<RawXmlNode>(expression, contextNode, null, null, {
    namespaceResolver: (prefix: string) => findNamespaceURI(root, prefix),
  });
}

/** The matched node's current value — an attribute's value, or an element's text content. */
function nodeValue(node: RawXmlNode): string {
  return node.nodeType === ATTRIBUTE_NODE ? (node as RawXmlAttr).value : (node.textContent ?? "");
}

/** Sets the matched node's value — an attribute's value, or an element's text content. */
function setNodeValue(node: RawXmlNode, value: string): void {
  if (node.nodeType === ATTRIBUTE_NODE) {
    (node as RawXmlAttr).value = value;
  } else {
    node.textContent = value;
  }
}

/**
 * Recursively rewrites every attribute value and text-node value under (and including)
 * `node` via `transform` — see {@link XmlUtils.transformAllValues}'s own doc comment for
 * the full rationale. Depth-first: an element's own attributes are rewritten before its
 * children are visited; sibling/child order otherwise follows document order.
 */
async function transformNodeValues(node: RawXmlNode, transform: (value: string) => Promise<string>): Promise<void> {
  if (node.nodeType === ELEMENT_NODE) {
    const element = node as RawXmlElement;
    for (const attr of element.attributes) {
      attr.value = await transform(attr.value);
    }
  } else if (node.nodeType === TEXT_NODE) {
    const text = node as RawXmlText;
    text.data = await transform(text.data);
  }
  for (const child of Array.from(node.childNodes)) {
    await transformNodeValues(child, transform);
  }
}

/** Removes the matched node — an attribute from its owning element, or an element (and its subtree) from its parent. */
function deleteNode(node: RawXmlNode): void {
  if (node.nodeType === ATTRIBUTE_NODE) {
    const attr = node as RawXmlAttr;
    if (!Utils.isNull(attr.ownerElement)) {
      attr.ownerElement.removeAttribute(attr.name);
    }
  } else if (!Utils.isNull(node.parentNode)) {
    node.parentNode.removeChild(node);
  }
}

/**
 * Replaces `matchedNode` wholesale with `fragment`'s own root element, grafted into
 * `document` — the one-match half of `xml:`'s "splice a whole element in" behaviour.
 * `matchedNode` must be an element (never an attribute — attributes are always text,
 * so there's nothing a whole-element fragment could sensibly replace there). Works
 * identically whether `matchedNode` is the document's own root element or a descendant:
 * `parentNode` is the owning element either way, or the `Document` itself for a root
 * element — both support `replaceChild` the same way (verified directly against
 * `slimdom`, not assumed).
 */
function replaceWithFragment(document: XmlDocument, matchedNode: RawXmlNode, fragment: XmlDocument): void {
  if (matchedNode.nodeType === ATTRIBUTE_NODE) {
    throw new Error("An XML fragment (xml:) can only replace an element — the matched node is an attribute, which can only ever hold text.");
  }
  const parent = matchedNode.parentNode;
  if (Utils.isNull(parent)) {
    throw new Error("Cannot splice an XML fragment in — the matched node has no parent.");
  }
  const imported = document.importNode(rootElementOf(fragment), true);
  parent.replaceChild(imported, matchedNode);
}

/**
 * Splits an XPath expression into its `/`-separated top-level steps, ignoring any `/`
 * that appears inside a `[...]` predicate. A leading `/` (absolute path) produces a
 * leading empty segment, which is dropped — it marks "from the root", it is not itself a
 * step.
 */
function splitTopLevelSteps(pathString: string): string[] {

  ////////////////////////////////////////////////////
  //
  // Scans pathString one character at a time, tracking bracket-nesting depth so a '/'
  // inside a '[...]' predicate is never mistaken for a step separator, only one at depth 0.

  const steps: string[] = [];
  let depth = 0;
  let current = "";
  for (const char of pathString) {
    // Track predicate bracket nesting — a '/' only counts as a step separator outside any
    // '[...]' predicate.
    if (char === "[") depth++;
    if (char === "]") depth--;
    if (char === "/" && depth === 0) {
      // A top-level separator — end the current step and start a new one.
      steps.push(current);
      current = "";
    } else {
      // Part of the current step's text — keep accumulating.
      current += char;
    }
  }
  // Push whatever's left after the loop as the final step.
  steps.push(current);
  // A leading '/' (absolute path) produces an empty first segment — that's "from the root",
  // not a step in its own right, so drop it if present.
  return steps[0] === "" ? steps.slice(1) : steps;
}

/**
 * Walks `pathString` step by step from `document`'s root, creating from the first
 * zero-match step onward, and sets the final leaf to `value` — plain text, or (an
 * `XmlDocument`) splices that fragment's own root element in directly, in place of
 * creating an empty placeholder first. See {@link XmlUtils.updateXMLDocument}'s own doc
 * comment for the full rule set this implements.
 */
function createAlongPath(document: XmlDocument, pathString: string, value: string | XmlDocument): void {

  ////////////////////////////////////////////////////
  //
  // Walks pathString's steps one at a time from the document root, descending through any
  // step that already resolves to exactly one existing node (an ordinary query, even if it
  // carries a predicate). The first step that resolves to zero matches is where creation
  // begins — from there, every remaining step (including that first one) is created in
  // turn via createOneStep, cascading downward, with the final leaf's value set at the end.

  // Break the path into its top-level steps (predicate-aware — a '/' inside '[...]' is not
  // a step separator).
  const steps = splitTopLevelSteps(pathString);
  if (steps.length === 0) {
    throw new Error(`XPath [${pathString}] has no steps to create.`);
  }

  // Start walking from the document itself.
  let context: RawXmlNode = document;

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    // Try resolving this step against the current context — an ordinary query, predicate
    // or not.
    const found = selectNodes(step, context);
    if (found.length > 1) {
      // This step matched more than one node — ambiguous, so refuse rather than guess which
      // one to descend into.
      throw new Error(`XPath step [${step}] (within [${pathString}]) matched [${found.length}]! Expected zero or one match.`);
    }
    if (found.length === 1) {
      // Exactly one match — descend into it and move on to the next step.
      context = found[0];
      continue;
    }

    // Zero matches at this step — this is where creation starts.
    if (i === 0 && !Utils.isNull(document.documentElement)) {
      // The document already has a root — just not one matching this path's first step.
      // Never silently replace it with a fabricated one; a typo'd path must throw, not
      // build an unrelated document in its place.
      throw new Error(
        `XPath [${pathString}] — the document's root ([${step}]) does not exist; auto-creation never fabricates a document root.`
      );
    }
    // i === 0 here with document.documentElement already null falls through to the cascade
    // below — updateXMLDocument was called with no currentDocument, so there's no existing
    // root to mismatch against, and this step creates the root itself.
    // Create every remaining step in turn, cascading downward from the current context —
    // each newly-created node becomes the parent context for the next one.
    for (let j = i; j < steps.length; j++) {
      const isFinalLeaf = j === steps.length - 1;
      if (isFinalLeaf && typeof value !== "string") {
        // Final leaf, and value is an XML fragment — splice the fragment's own root
        // element in directly, instead of creating an empty placeholder and overwriting
        // it (every intermediate created node above this is always a plain, empty,
        // structural element, regardless of what the leaf turns out to be).
        context = createFragmentLeaf(document, context, steps[j], j === i, value);
      } else {
        context = createOneStep(document, context, steps[j], j === i);
        if (isFinalLeaf) {
          // The final leaf gets value as its actual text content — every intermediate
          // created node stays empty/structural.
          setNodeValue(context, value as string);
        }
      }
    }
    return;
  }

  // Every step resolved individually — contradicts updateXMLDocument's own check that the
  // whole expression was zero-match. Should be unreachable; fail loudly rather than
  // silently returning without having created or set anything.
  throw new Error(`XPath [${pathString}] — internal error: every step resolved individually, but the whole expression was reported as zero-match.`);
}

/**
 * Creates one step of a create-cascade. `isFirstCreatedStep` gates which step shapes are
 * allowed — see {@link XmlUtils.updateXMLDocument}'s own doc comment.
 */
function createOneStep(document: XmlDocument, context: RawXmlNode, step: string, isFirstCreatedStep: boolean): RawXmlNode {

  ////////////////////////////////////////////////////
  //
  // Decides what kind of node a single step shape creates: a plain element name is always
  // creatable, at any depth in the cascade; an attribute or sibling-axis step is only
  // creatable as the FIRST created step (isFirstCreatedStep) — see updateXMLDocument's own
  // doc comment for why. Anything else throws — there's no sensible construction recipe
  // for an arbitrary predicate or axis.

  // A plain element name is always creatable — append it as a new child of context.
  if (PLAIN_ELEMENT_STEP.test(step)) {
    return appendNewElement(document, context, step);
  }
  if (!isFirstCreatedStep) {
    // Only a plain element name is creatable below the first missing step — an attribute or
    // sibling step only makes sense anchored directly against already-existing data.
    throw new Error(`Cannot auto-create step [${step}] — only a plain element name is creatable below the first missing step.`);
  }
  // An attribute step (@name) — only reachable here because isFirstCreatedStep is true.
  const attrMatch = step.match(ATTRIBUTE_STEP);
  if (attrMatch) {
    return createAttribute(context, attrMatch[1]);
  }
  // A preceding-sibling::/following-sibling:: step — same "first created step only" rule.
  const siblingMatch = step.match(SIBLING_STEP);
  if (siblingMatch) {
    return insertSibling(document, context, siblingMatch[1] as "preceding-sibling" | "following-sibling", siblingMatch[2]);
  }
  // Not a plain element, attribute, or sibling step — no sensible construction recipe for
  // this shape (e.g. an arbitrary predicate or axis).
  throw new Error(
    `Cannot auto-create step [${step}] — not a plain element name, an attribute (@name), or a preceding-sibling::/following-sibling:: step.`
  );
}

/**
 * Creates a new element named `name`, appended as `context`'s last child — `context` must
 * be an element, or (creating a document's own root) the document itself when it has no
 * root element yet — see {@link XmlUtils.updateXMLDocument}'s own doc comment on starting
 * from nothing.
 */
function appendNewElement(document: XmlDocument, context: RawXmlNode, name: string): RawXmlNode {
  // An element can always have element children. The only other legitimate parent is the
  // document itself, and only when it genuinely has no root yet — appending there is what
  // creates that root.
  const isRootlessDocument = context.nodeType === DOCUMENT_NODE && Utils.isNull((context as XmlDocument).documentElement);
  if (context.nodeType !== ELEMENT_NODE && !isRootlessDocument) {
    throw new Error(`Cannot create element [${name}] — its intended parent is not an element.`);
  }
  const element = document.createElement(name);
  context.appendChild(element);
  return element;
}

/** Creates a new, empty attribute named `name` directly on `context` — `context` must itself be an element. */
function createAttribute(context: RawXmlNode, name: string): RawXmlNode {
  // Only an element can carry attributes — refuse otherwise.
  if (context.nodeType !== ELEMENT_NODE) {
    throw new Error(`Cannot create attribute [@${name}] — its intended parent is not an element.`);
  }
  const element = context as RawXmlElement;
  // Create the attribute with an empty value, then read the actual attribute node straight
  // back — setNodeValue (called next by the caller) needs the node itself, not just the
  // fact that setAttribute succeeded.
  element.setAttribute(name, "");
  const attr = element.getAttributeNode(name);
  if (Utils.isNull(attr)) {
    throw new Error(`Failed to create attribute [@${name}] — not found immediately after creation.`);
  }
  return attr;
}

/** Creates a new element named `name`, inserted immediately before/after `anchor` (per `axis`) among `anchor`'s own siblings. */
function insertSibling(
  document: XmlDocument,
  anchor: RawXmlNode,
  axis: "preceding-sibling" | "following-sibling",
  name: string
): RawXmlNode {
  // anchor must have a parent to insert a sibling into.
  const parent = anchor.parentNode;
  if (Utils.isNull(parent)) {
    throw new Error(`Cannot create [${axis}::${name}] — its anchor node has no parent.`);
  }
  const element = document.createElement(name);
  // insertBefore(..., anchor) places it immediately before anchor (preceding-sibling);
  // insertBefore(..., anchor.nextSibling) places it immediately after (following-sibling) —
  // inserting before "the node after anchor" (or at the end, if nextSibling is null).
  parent.insertBefore(element, axis === "preceding-sibling" ? anchor : anchor.nextSibling);
  return element;
}

/** `fragment`'s real root element — every `XmlDocument` reaching here came from `XmlUtils.parse`, which already guarantees one. */
function rootElementOf(fragment: XmlDocument): RawXmlElement {
  const rootElement = fragment.documentElement;
  if (Utils.isNull(rootElement)) {
    // Unreachable in practice, but this value crosses a public API boundary
    // (ValueExpression's xml: cast) this file has no control over — guarded rather than
    // asserted past.
    throw new Error("XML fragment has no root element.");
  }
  return rootElement;
}

/**
 * Throws unless `intendedName` (the leaf step's own element name — the plain name itself,
 * or a sibling step's own name argument) equals `fragment`'s root tag — the "path and
 * fragment must agree on what's being created" rule (see
 * {@link XmlUtils.updateXMLDocument}'s own doc comment for why this throws rather than
 * silently preferring one name over the other).
 */
function assertFragmentNameMatches(intendedName: string, fragment: XmlDocument): void {
  const rootElement = rootElementOf(fragment);
  if (rootElement.nodeName !== intendedName) {
    throw new Error(
      `Cannot create [${intendedName}] from an XML fragment whose own root element is [${rootElement.nodeName}] — ` +
      "the path's intended element name and the fragment's own root tag must match exactly."
    );
  }
}

/**
 * The fragment-splicing counterpart to {@link createOneStep}, used only for the final
 * leaf of a create-cascade when `value` is an `XmlDocument` — see
 * {@link XmlUtils.updateXMLDocument}'s own doc comment for the full rule set. Shares
 * `createOneStep`'s own "attribute/sibling steps only as the first created step" and
 * "plain element name always creatable" structure, but imports+inserts the fragment's
 * own root element instead of creating an empty one.
 */
function createFragmentLeaf(document: XmlDocument, context: RawXmlNode, step: string, isFirstCreatedStep: boolean, fragment: XmlDocument): RawXmlNode {
  // An attribute step can never receive a fragment, first created step or not —
  // attributes are always text-only, same rule as the one-match replace case.
  if (ATTRIBUTE_STEP.test(step)) {
    throw new Error(`Cannot splice an XML fragment onto step [${step}] — attributes can only ever hold text.`);
  }
  if (PLAIN_ELEMENT_STEP.test(step)) {
    // A plain element name is always creatable, at any depth — same as createOneStep's
    // own unconditional first branch.
    assertFragmentNameMatches(step, fragment);
    // Same rootless-document allowance as createOneStep/appendNewElement — splicing a
    // fragment in as the document's own root, when it has none yet.
    const isRootlessDocument = context.nodeType === DOCUMENT_NODE && Utils.isNull((context as XmlDocument).documentElement);
    if (context.nodeType !== ELEMENT_NODE && !isRootlessDocument) {
      throw new Error(`Cannot create element [${step}] — its intended parent is not an element.`);
    }
    const imported = document.importNode(rootElementOf(fragment), true);
    context.appendChild(imported);
    return imported;
  }
  const siblingMatch = isFirstCreatedStep ? step.match(SIBLING_STEP) : null;
  if (siblingMatch) {
    // A preceding-sibling::/following-sibling:: step — only reachable here because
    // isFirstCreatedStep is true, same "first created step only" rule as createOneStep.
    const intendedName = siblingMatch[2];
    assertFragmentNameMatches(intendedName, fragment);
    const anchor = context;
    const parent = anchor.parentNode;
    if (Utils.isNull(parent)) {
      throw new Error(`Cannot create [${siblingMatch[1]}::${intendedName}] — its anchor node has no parent.`);
    }
    const imported = document.importNode(rootElementOf(fragment), true);
    parent.insertBefore(imported, siblingMatch[1] === "preceding-sibling" ? anchor : anchor.nextSibling);
    return imported;
  }
  // Not a plain element name, or (first created step only) a sibling step — no sensible
  // construction recipe for splicing a fragment onto this shape.
  throw new Error(
    `Cannot splice an XML fragment onto step [${step}] — not a plain element name` +
    (isFirstCreatedStep ? ", or a preceding-sibling::/following-sibling:: step" : "") +
    "."
  );
}
