import { Detokeniser, JsonUtils, Log, StringUtils, Utils, XmlUtils } from "../index.js";
import type { XmlDocument } from "../index.js";

const SOURCE_VERB = "file";
const DETOKENISE_VERB = "detokenise";
const CAST_VERBS = ["number", "boolean", "json", "xml"] as const;
type CastVerb = typeof CAST_VERBS[number];
const ALL_VERBS = new Set<string>([SOURCE_VERB, DETOKENISE_VERB, ...CAST_VERBS]);

/**
 * Real runtime type guard for `CastVerb` — used instead of a bare `as CastVerb` assertion
 * at the one place a candidate verb string becomes a `castVerb` (see `splitVerbs`). Without
 * this, that assignment was "safe" only by coincidence: it relied on `ALL_VERBS` always
 * being built as exactly `{SOURCE_VERB} ∪ CAST_VERBS`, with nothing locally enforcing that
 * relationship — if it ever drifted, a bogus `castVerb` would sail straight through
 * `applyCast`'s switch (which TypeScript considers exhaustive *because* of that same
 * trusted-but-unchecked assertion) and silently return `undefined` instead of throwing.
 */
// Exported (file-local, not re-exported from this package's public index.ts barrel) purely
// so the spec file can test this guard directly — the behaviour it protects is otherwise
// unreachable through ValueExpression.parse's own public surface, by design.
export function isCastVerb(verb: string): verb is CastVerb {
  return (CAST_VERBS as readonly string[]).includes(verb);
}

/**
 * Parses a single "value expression" string — the convention this package uses anywhere a
 * tabular/textual source needs typed values from plain text (a table cell's `Value` column,
 * a header value, anywhere else with the same need) — into its resolved, correctly-typed
 * value.
 *
 * Three independent choices, comma-composed, all appearing — always — before a single
 * colon, with the actual argument (inline text, or a file path) coming once, after it:
 * - **Source**: where the raw text comes from. Default is inline (the expression's own
 *   text, verbatim). `file:<path>` instead loads the named file's contents (resolved via
 *   {@link Utils.resolveTestDataPath} — always relative to the configured test-data root,
 *   never absolute) as the raw text.
 * - **Detokenise**: whether `<%...%>` tokens in the raw text are resolved via
 *   {@link Detokeniser.doAsync} before casting. Off by default — a bare `detokenise` verb
 *   turns it on, same comma-list position as `file`/a cast verb. Recognised even when
 *   `allowCastVerbs` is `false`, same as `file` — detokenising is an independent capability,
 *   not a cast. Runs on the inline argument text immediately when there's no `file` source;
 *   on the *loaded file content*, after reading, when there is. Either way, always before
 *   any cast. **The `file:` path/filename itself is always detokenised, regardless of
 *   whether `detokenise` is present** — a deliberate behaviour change from this method's own
 *   earlier version: file paths are always detokenised now, matching how driver-side code
 *   already handled this by hand before this method existed.
 * - **Cast**: what type to interpret that raw text as. Default is string (no interpretation
 *   at all). `number:`/`boolean:`/`json:`/`xml:` instead parse it as that type. `json:`
 *   itself defaults to strict JSON, but accepts JSON5 instead (unquoted keys, single-quoted
 *   strings, trailing commas, comments) via the `useJson5` option, below — the test
 *   author's own step wording never changes either way, only the calling code's choice.
 *   `xml:` parses the text as a single well-formed XML fragment (one root element) via
 *   {@link XmlUtils.parse} — a caller that understands `XmlDocument` values (today, only
 *   XPath-addressed request-body modifications) uses it to insert/replace a whole element;
 *   a caller with no use for that shape (a header value, a query-string parameter) simply
 *   never requests it.
 *
 * `file,number:xyzzy.num` composes source and cast; `detokenise,number:<%random|digits|3%>`
 * composes detokenise and cast — resolve the token first, then cast the result. No implicit
 * type-sniffing anywhere — an unrecognised (or absent) verb list is always the literal
 * string, verbatim. Getting a number/boolean/JSON value requires saying so explicitly; this
 * is **not forgiving** of a value that merely *looks* like a number, to avoid surprising a
 * test author with a silent wrong-type coercion.
 *
 * The first colon is what matters, not any colon — whatever follows it is never split
 * again, so `json:{"a":"x,y:z"}` is safe: the text before the *first* colon won't be a
 * recognised verb list, so the whole thing falls through to "literal, unstructured"
 * automatically, with no special-casing needed.
 *
 * **Quote-stripping — disambiguation only, never applied to `json:`'s own inline text.**
 * A `file:` path, and inline text for every cast except `json:`, gets exactly one outer
 * matching pair of `'...'`/`"..."` quotes stripped — via {@link StringUtils.trimQuotes} —
 * before anything else happens to it (detokenise, file load, cast), but only when
 * `expression` contains a colon at all. Mismatched or absent quotes are left completely
 * untouched either way. This exists purely to disambiguate verb-shaped text from a literal
 * string that merely looks like it: `"file:wibble"` survives as the literal text
 * `file:wibble` instead of accidentally being misread as a `file:` source — `splitVerbs`
 * doesn't recognise a verb list starting with a stray quote character, so the whole quoted
 * string becomes the argument, and this strip then removes just the outer quotes, with no
 * verb ever applied. **A colon is what creates that ambiguity in the first place** — a
 * fully bare value with no colon anywhere (e.g. a plain DataTable `Value` cell with no verb
 * at all) has nothing verb-shaped to disambiguate, so this strip never touches it; any
 * quoting there is either the DataTable cell's own, separately-stripped layer, or content
 * the tester wrote on purpose, and is left exactly as given.
 *
 * `json:`'s own inline text (no `file:` source) is the one deliberate exception: it never
 * goes through this strip, full stop, regardless of whether `expression` contains a colon.
 * A leading/trailing quote there is JSON's own string-literal syntax, not a disambiguation
 * artifact — stripping it would silently turn `json:"hello"` into the invalid `json:hello`.
 * The entire text after the first colon reaches the JSON parser exactly as written; a
 * tester who writes `json:"hello"` gets the JSON string `"hello"` directly, no doubled
 * quotes needed. This exception is scoped to inline text only — `file,json:"path.json"`'s
 * *path* still gets the disambiguation strip exactly like any other `file:` path (the path
 * is never JSON text itself; only the file's loaded *contents*, resolved separately, go
 * through the `json:` cast).
 *
 * @param expression - The raw text to parse.
 * @param options - Optional settings:
 *   - `useJson5` — when `true`, `json:` parses using JSON5 rules (unquoted keys,
 *     single-quoted strings, trailing commas, comments, etc.) instead of strict JSON.
 *     Defaults to `false` (strict JSON) — this is the same choice, and the same default,
 *     as {@link JsonUtils.parse}'s own `useJson5` parameter, just threaded through from
 *     here. The *caller* (the "using code") decides, not this method — a test-framework
 *     caller whose `json:` cast only ever produces an in-memory object that gets
 *     `JSON.stringify`-ed again before going anywhere (e.g. a request body, a header map)
 *     has nothing to lose from passing `true`; a caller that treats the parsed value's
 *     *shape* as evidence the original text really was strict JSON should leave it `false`.
 *   - `allowCastVerbs` — when `false`, `number`/`boolean`/`json`/`xml` are not recognised as
 *     verbs at all, only `file` is — so e.g. `json:hello` is no longer intercepted as a cast
 *     attempt; it's just the literal text `json:hello`. Defaults to `true`. For a caller
 *     whose destination can only ever be text anyway (a header value, a query-string
 *     parameter) — where every cast verb either buys nothing (`number:42` and plain `42`
 *     produce identical wire text) or actively restricts what's expressible (`json:` can
 *     resolve to a shape, like a plain object, with no valid wire representation at all) —
 *     disabling cast verbs removes a footgun with no corresponding capability loss: a value
 *     that happens to start with a recognised verb's name is no longer misread as a cast
 *     attempt instead of being sent as the literal text it was meant to be. `file:` stays
 *     available regardless, since sourcing text from a file is an independent capability
 *     with nothing to do with casting to a type.
 *   - `recogniseSentinels` — when `true`, a resolved value that's *exactly*
 *     {@link JsonUtils.SENTINEL_UNDEFINED}/{@link JsonUtils.SENTINEL_NULL} (bare, no cast —
 *     including after `detokenise` resolves to that exact text) returns
 *     {@link JsonUtils.DELETE_MARKER}/{@link JsonUtils.NULL_MARKER} instead of the plain
 *     string; a `json:` cast whose raw text, *trimmed*, matches either sentinel returns the
 *     same marker instead of attempting to parse it as JSON (which would otherwise just
 *     throw — neither sentinel is valid JSON syntax). A **quoted** `json:"_undefined"`/
 *     `json:"_null"` never matches this check (the quote characters are part of the
 *     trimmed text), so it parses normally into the plain string — this is the whole point:
 *     a marker can only ever come from a deliberate, unquoted sentinel, never from ordinary
 *     data that merely happens to equal that text, which a plain string could never
 *     distinguish after the fact. `number:`/`boolean:` are untouched — an invalid sentinel
 *     there still just throws, same as any other non-numeric/non-boolean text. Defaults to
 *     `false` — every caller except request-body `DataTable` modifications is unaffected.
 * @returns The resolved value: a `string`, `number`, `boolean`, or (via `json:`) any
 *   JSON-compatible shape, including an object or array; (via `xml:`) an {@link XmlDocument}
 *   wrapping a single parsed root element; or, with `recogniseSentinels: true`,
 *   {@link JsonUtils.DELETE_MARKER}/{@link JsonUtils.NULL_MARKER} for a deliberate bare
 *   sentinel. A caller with narrower requirements (e.g. a header value, which can never be
 *   an object or an `XmlDocument`) must validate the result itself — this has no idea what
 *   the value is *for*.
 * @throws {Error} If the same source, detokenise, or cast category is repeated (e.g.
 *   `file,file:x`, `detokenise,detokenise:x`, `number,boolean:x`); if `file:`'s path is
 *   blank or cannot be read; if `number:`'s value isn't a valid finite number; if
 *   `boolean:`'s value isn't exactly `true` or `false` (case-sensitive, no `"1"`/`"yes"`/
 *   etc.); if `json:`'s value isn't valid JSON (or, with `useJson5: true`, valid JSON5); if
 *   `xml:`'s value isn't well-formed XML with exactly one root element; or if `detokenise`
 *   resolution itself throws (an unterminated token, an unrecognised verb).
 *
 * @example
 * await ValueExpression.parse('Bearer abc123');            // => 'Bearer abc123'  (inline, string)
 * await ValueExpression.parse('number:42');                // => 42
 * await ValueExpression.parse('boolean:true');              // => true
 * await ValueExpression.parse('json:{"a":1}');              // => { a: 1 }
 * await ValueExpression.parse('xml:<c wibble="wobble">bye</c>'); // => XmlDocument wrapping <c wibble="wobble">bye</c>
 * await ValueExpression.parse('json:{a:1}', { useJson5: true }); // => { a: 1 }  (JSON5 — unquoted key)
 * await ValueExpression.parse('file:token.txt');            // => <file contents, trimmed, as a string>
 * await ValueExpression.parse('file,boolean:flag.txt');     // => true/false, cast from file contents
 * await ValueExpression.parse('detokenise,number:<%random|digits|3%>'); // => e.g. 482  (token resolved, then cast)
 * await ValueExpression.parse('number,file:hello/name<%random|digits|1%>.txt'); // path always detokenised, regardless of 'detokenise'
 * await ValueExpression.parse('"file:wibble"');            // => 'file:wibble'  (quoted literal — never read as a 'file:' source)
 * await ValueExpression.parse('json:"hello"');             // => 'hello'  (json: never strips its own inline quotes)
 * await ValueExpression.parse('json:hello', { allowCastVerbs: false }); // => 'json:hello'  (cast verbs off — literal text, not a cast attempt)
 * await ValueExpression.parse('file:token.txt', { allowCastVerbs: false }); // => <file contents, trimmed, as a string>  ('file:' still works)
 * await ValueExpression.parse('_undefined', { recogniseSentinels: true });      // => JsonUtils.DELETE_MARKER
 * await ValueExpression.parse('json:   _null   ', { recogniseSentinels: true }); // => JsonUtils.NULL_MARKER  (trimmed)
 * await ValueExpression.parse('json:"_undefined"', { recogniseSentinels: true }); // => '_undefined'  (quoted — the literal string, not a marker)
 */
export class ValueExpression {
  static async parse(expression: string, options?: { useJson5?: boolean; allowCastVerbs?: boolean; recogniseSentinels?: boolean }): Promise<unknown> {

    ////////////////////////////////////////////////////
    //
    // Resolves a value-expression string end to end: work out which verbs (if any) the
    // expression uses, resolve a file source (always detokenising its path) if given,
    // detokenise the raw text if requested, then apply whichever cast verb (if any) was
    // given to the result. The disambiguation quote-strip (see stripDisambiguationQuotes)
    // is applied separately in each branch below, rather than once up front, because a
    // 'file:' path and inline text play two different roles and 'json:' inline text is
    // the one case that must skip the strip entirely — see this method's own doc comment,
    // "Quote-stripping", for the full reasoning.

    // expression must actually be a string — fail fast and clearly if not.
    Utils.assertType(expression, "string", "ValueExpression.parse", "expression");

    // Work out the source verb / detokenise flag / cast verb / remaining argument text.
    const { sourceVerb, castVerb, detokenise, argument: rawArgument } = ValueExpression.splitVerbs(expression, options?.allowCastVerbs ?? true);

    let rawText: string;
    if (sourceVerb === SOURCE_VERB) {
      // 'file' source verb given. rawArgument here is a path/filename — never JSON text
      // itself, regardless of castVerb, so it always gets the disambiguation strip (only
      // the file's loaded *contents*, below, ever go through a 'json:' cast). The path is
      // then always detokenised before being resolved, regardless of whether 'detokenise'
      // itself was requested — see this method's own doc comment for why that's a
      // deliberate behaviour change, not an oversight. Resolve the (now-real) path
      // relative to the configured test-data root, load its contents, trim whitespace.
      const path = ValueExpression.stripDisambiguationQuotes(expression, rawArgument);
      const detokenisedPath = await Detokeniser.doAsync(path);
      const resolvedPath = Utils.resolveTestDataPath(detokenisedPath);
      let fileContent = Utils.getFileContents(resolvedPath).trim();
      // 'detokenise' requested — resolve tokens in the loaded file content too, after
      // reading it, before any cast runs.
      if (detokenise) {
        fileContent = await Detokeniser.doAsync(fileContent);
      }
      rawText = fileContent;
    } else {
      // No source verb — rawArgument is the inline text itself. 'json:' is the one cast
      // that never gets the disambiguation strip — its own leading/trailing quote (if any)
      // is JSON's own string-literal syntax, not a disambiguation artifact, so the entire
      // post-colon text reaches the JSON parser exactly as written. Every other case (no
      // cast, number:, boolean:) keeps the disambiguation strip.
      rawText = castVerb === "json" ? rawArgument : ValueExpression.stripDisambiguationQuotes(expression, rawArgument);
      // 'detokenise' requested — resolve tokens in this raw text immediately, before any
      // cast runs.
      if (detokenise) {
        rawText = await Detokeniser.doAsync(rawText);
      }
    }

    // Apply whichever cast verb (if any) was given to the resolved raw text, and return
    // the result.
    return ValueExpression.applyCast(expression, rawText, castVerb, options?.useJson5 ?? false, options?.recogniseSentinels ?? false);
  }

  /**
   * Strips exactly one outer matching quote pair from `argument` — but only when
   * `expression` contains a colon at all. See {@link ValueExpression.parse}'s own doc
   * comment, "Quote-stripping", for the full reasoning: this disambiguates verb-shaped
   * text from a literal string that merely looks like it, and a colon is what creates
   * that ambiguity in the first place — a fully bare value with no colon anywhere has
   * nothing to disambiguate, so it's returned completely untouched.
   * {@link StringUtils.trimQuotes} itself leaves mismatched/absent quotes untouched
   * regardless. Never called for `json:`'s own inline argument — see `parse`'s one call
   * site that skips this entirely instead of calling in with `argument` unmodified.
   */
  private static stripDisambiguationQuotes(expression: string, argument: string): string {
    return expression.includes(":") ? StringUtils.trimQuotes(argument) : argument;
  }

  /**
   * Splits `expression` into its (optional) source/detokenise/cast verbs and the remaining
   * argument, on the *first* colon only.
   *
   * **No colon at all, or not even one recognised verb before it** (e.g. `SomeScheme:
   * abc123`, `http://example.com`, a lone `json:hello` when `allowCastVerbs` disables that
   * name) — the whole original `expression` is treated as the argument, with no verbs at
   * all: the literal, unstructured case. This has to stay permissive, not throw — there is
   * no comma, no verb-shaped structure, nothing to signal the test author meant this as a
   * verb list rather than plain text that happens to contain a colon.
   *
   * **At least one recognised verb before the colon** — this *does* signal verb-list
   * intent, so every comma-delimited item is now validated, not just the recognised ones:
   * an item that isn't `file`/`detokenise`/a cast verb name at all throws (a typo, or an
   * invented verb that was never going to work — see this method's own doc comment,
   * "Quote-stripping" section's sibling commentary on why a *mixed* list must never fall
   * back to silent literal text the way a *wholly* unrecognised one does: `file,xml:path`
   * silently sending the literal string `"file,xml:path"` instead of loading the file,
   * with zero error, is exactly the failure mode this guards against). A cast verb name
   * that *is* real but disabled by `allowCastVerbs: false` throws its own, more specific
   * message, distinguishing "not a verb" from "a verb, just not here."
   */
  private static splitVerbs(expression: string, allowCastVerbs: boolean): { sourceVerb?: string; castVerb?: CastVerb; detokenise: boolean; argument: string } {

    ////////////////////////////////////////////////////
    //
    // Identify whether the passed-in string has verb-list intent at all. If the string has
    // no colon, or not one single comma-delimited item before the first colon matches a
    // verb recognised in the current mode, there's nothing to signal verb-list intent — the
    // whole string passed in is handed straight back as the argument, with sourceVerb and
    // castVerb both left undefined, same as always. Otherwise, every item gets validated
    // below, not just checked for a reason to bail out early.

    // Find the first colon in the string passed in.
    const firstColon = expression.indexOf(":");
    // No colon at all — return the whole string as 'argument' (leaving sourceVerb/castVerb
    // undefined and detokenise false).
    if (firstColon === -1) {
      return { detokenise: false, argument: expression };
    }
    // recognisedVerbs is what's actually usable right now — ALL_VERBS normally, or just
    // {file, detokenise} when allowCastVerbs is false (detokenise stays recognised either
    // way — an independent capability, not a cast, same treatment as 'file'). candidateVerbs
    // is every comma-delimited item before the first colon, trimmed.
    const recognisedVerbs = allowCastVerbs ? ALL_VERBS : new Set([SOURCE_VERB, DETOKENISE_VERB]);
    const candidateVerbsText = expression.slice(0, firstColon);
    const candidateVerbs = candidateVerbsText.split(",").map((verb) => verb.trim());
    // Verb-list intent requires at least one item to match something usable right now — not
    // every item, unlike the validation loop below. A list with zero matches (candidateVerbsText
    // empty counts as zero) has no verb-shaped structure to signal intent at all, so it falls
    // back to the literal, unstructured case exactly as if there were no colon.
    const anyRecognised = candidateVerbsText.length > 0 && candidateVerbs.some((verb) => recognisedVerbs.has(verb));
    if (!anyRecognised) {
      return { detokenise: false, argument: expression };
    }

    // At least one item signalled verb-list intent. Walk every candidateVerbs item and
    // classify it as the source verb ('file'), the detokenise verb, or a cast verb
    // ('number'/'boolean'/'json'/'xml') — throwing for anything that isn't one of those, rather
    // than silently falling back to literal text now that intent is established. Populates:
    //   - sourceVerb: 'file', if 'file' appears anywhere in the list (always valid at most once).
    //   - detokenise: true, if 'detokenise' appears anywhere in the list (also valid at most once).
    //   - castVerb: whichever cast verb appears in the list (also valid at most once) — or
    //     undefined if the list contained no cast verb.
    // Order never matters — each comma-delimited item is classified independently of position
    // (verified: 'file,boolean:x' and 'boolean,file:x' resolve identically).
    let sourceVerb: string | undefined;
    let castVerb: CastVerb | undefined;
    let detokenise = false;
    // Loop through every comma-delimited verb found before the expression's first colon.
    for (const verb of candidateVerbs) {
      // This item is the source verb ('file').
      if (verb === SOURCE_VERB) {
        // 'file' already seen earlier in this same list (e.g. 'file,file:...') — reject it: only
        // one source verb is allowed.
        if (!Utils.isUndefined(sourceVerb)) {
          Log.logErrorAndThrow(`ValueExpression.parse: [${expression}] repeats the '${SOURCE_VERB}' verb — only one source verb is allowed`);
        }
        // First time seeing 'file' in this list — record it.
        sourceVerb = verb;
      } else if (verb === DETOKENISE_VERB) {
        // 'detokenise' already seen earlier in this same list (e.g. 'detokenise,detokenise:...')
        // — reject it: only one is allowed, same rule as the source/cast verbs.
        if (detokenise) {
          Log.logErrorAndThrow(`ValueExpression.parse: [${expression}] repeats the '${DETOKENISE_VERB}' verb — only one '${DETOKENISE_VERB}' verb is allowed`);
        }
        // First time seeing 'detokenise' in this list — record it.
        detokenise = true;
      } else if (isCastVerb(verb)) {
        // This item is a real cast verb name — but allowCastVerbs may have disabled cast
        // verbs entirely for this call. A disabled-but-real verb gets its own, more specific
        // message than "not a recognised verb at all" — the test author used a real word,
        // just not one usable in this caller's mode (e.g. a header/query-string value, which
        // can never be an object/array/boolean/number anyway).
        if (!allowCastVerbs) {
          Log.logErrorAndThrow(`ValueExpression.parse: [${expression}] — [${verb}] is a cast verb, but allowCastVerbs is false for this call — only 'file'/'detokenise' are usable here.`);
        }
        // A cast verb already seen earlier in this same list (e.g. 'boolean,number:...') —
        // reject it: only one cast verb is allowed.
        if (!Utils.isUndefined(castVerb)) {
          Log.logErrorAndThrow(`ValueExpression.parse: [${expression}] combines conflicting cast verbs ['${castVerb}', '${verb}'] — only one cast verb is allowed`);
        }
        // First cast verb seen in this list — record it.
        castVerb = verb;
      } else {
        // Not 'file', not 'detokenise', not a real cast verb name at all — a typo, or a
        // verb that was never going to exist (e.g. 'xml', which this package never needed
        // as its own verb — plain 'file:' with no cast already returns raw file text). Now
        // that at least one other item in this same list established verb-list intent, this
        // must throw rather than silently falling the whole expression back to literal text
        // — see this method's own doc comment for why that silent fallback is the dangerous
        // case this branch exists to close.
        Log.logErrorAndThrow(`ValueExpression.parse: [${expression}] — [${verb}] is not a recognised verb (expected one of: ${[...ALL_VERBS].join(", ")}).`);
      }
    }

    // sourceVerb is 'file' if the verb list contained 'file' (in any position, paired with
    // anything else or alone), otherwise undefined. detokenise is true under the same rule.
    // castVerb is whichever cast verb the verb list contained (in any position), otherwise
    // undefined. argument is always everything after that first colon, unchanged.
    return { sourceVerb, castVerb, detokenise, argument: expression.slice(firstColon + 1) };
  }

  /** Applies the resolved cast verb (if any) to the already-source-resolved raw text. */
  private static applyCast(originalExpression: string, rawText: string, castVerb: CastVerb | undefined, useJson5: boolean, recogniseSentinels: boolean): unknown {

    ////////////////////////////////////////////////////
    //
    // Applies whichever cast verb (if any) was resolved by splitVerbs to the already
    // source-resolved raw text, and returns the cast value. No cast verb at all just
    // returns the raw text unchanged, as a plain string — every other branch either
    // returns a successfully-cast value or throws a clear error, never both "sort of
    // worked" and silent. recogniseSentinels (see parse's own doc comment) intercepts a
    // deliberate bare/json: sentinel before the 'undefined'/'json' branches' own ordinary
    // handling — number:/boolean: never check for it at all, per this method's own doc
    // comment on why that's deliberately out of scope.

    if (recogniseSentinels && (castVerb === undefined || castVerb === "json")) {
      // Bare: exact match on the untouched rawText, same strictness this grammar already
      // uses for a bare value (see parse's own "Quote-stripping" doc comment). json:: the
      // same two sentinel strings, but trimmed — deliberately looser than the bare case,
      // since a tester composing 'json:   _undefined   ' in a
      // DataTable cell needs incidental whitespace to still match. Checked before any
      // JSON parsing is attempted: neither sentinel is valid JSON syntax on its own, so
      // without this check 'json:_undefined' would just throw instead of behaving like
      // the bare case. A quoted 'json:"_undefined"' never reaches this check at all —
      // the quote characters are part of rawText, so trimming alone can't strip them;
      // it falls straight through to the ordinary json: parse below, exactly as the
      // tester who deliberately quoted it intended.
      const sentinelText = castVerb === "json" ? rawText.trim() : rawText;
      if (sentinelText === JsonUtils.SENTINEL_UNDEFINED) return JsonUtils.DELETE_MARKER;
      if (sentinelText === JsonUtils.SENTINEL_NULL) return JsonUtils.NULL_MARKER;
    }

    switch (castVerb) {
      // No cast verb given — return the raw text unchanged, as a plain string.
      case undefined:
        return rawText;
      case "number": {
        // Trim surrounding whitespace, then try to parse as a number.
        const trimmed = rawText.trim();
        const parsed = Number(trimmed);
        // Number('') is 0, not NaN — a known JS gotcha — so an empty value has to be
        // checked for explicitly, separately from the finite check below it.
        if (trimmed.length === 0 || !Number.isFinite(parsed)) {
          Log.logErrorAndThrow(`ValueExpression.parse: [${originalExpression}] — [number:] value [${rawText}] is not a valid finite number`);
        }
        return parsed;
      }
      case "boolean": {
        // Trim surrounding whitespace, then accept only an exact, lowercase 'true'/'false'
        // — no "1"/"yes"/"TRUE"/etc — never guess at what the test author meant.
        const trimmed = rawText.trim();
        if (trimmed !== "true" && trimmed !== "false") {
          Log.logErrorAndThrow(`ValueExpression.parse: [${originalExpression}] — [boolean:] value [${rawText}] must be exactly 'true' or 'false'`);
        }
        return trimmed === "true";
      }
      case "json": {
        // Parse as JSON (or, if useJson5 was given, JSON5) — JsonUtils.parse does the
        // actual parsing; this just adds the ValueExpression-specific error wrapping.
        try {
          return JsonUtils.parse(rawText, useJson5);
        } catch (err) {
          Log.logErrorAndThrow(`ValueExpression.parse: [${originalExpression}] — [json:] value is not valid JSON${useJson5 ? "5" : ""}: ${Utils.errorMessage(err)}\nValue: ${rawText}`);
        }
      }
      case "xml": {
        // Parse rawText as a whole XML fragment — XmlUtils.parse already requires exactly
        // one well-formed root element, which is exactly the shape a fragment needs (e.g.
        // '<c wibble="wobble">more bye</c>' is itself a tiny valid document). The returned
        // XmlDocument is the signal downstream code (XmlUtils.updateXMLDocument) uses to
        // splice a whole element in, rather than set a matched node's plain text.
        try {
          return XmlUtils.parse(rawText);
        } catch (err) {
          Log.logErrorAndThrow(`ValueExpression.parse: [${originalExpression}] — [xml:] value is not well-formed XML: ${Utils.errorMessage(err)}\nValue: ${rawText}`);
        }
      }
      // False positive: the "json"/"xml" cases above never fall through at runtime, since
      // Log.logErrorAndThrow's `never` return type guarantees its catch block always
      // throws — a guarantee ESLint's purely syntactic fallthrough check can't see, only
      // TypeScript's own checker can (and does: typecheck passes clean).
      // eslint-disable-next-line no-fallthrough
      default: {
        // Unreachable given splitVerbs' own isCastVerb guard — kept as a second,
        // independent backstop (defence in depth, not redundancy): if this function is
        // ever called some other way, or splitVerbs' guard is ever removed/weakened, this
        // is what stops castVerb from silently falling through to an implicit
        // `return undefined` instead of a clear, loud error.
        Log.logErrorAndThrow(`ValueExpression.parse: [${originalExpression}] — internal error: unrecognised cast verb [${String(castVerb)}]. This should be unreachable.`);
      }
    }
  }
}
