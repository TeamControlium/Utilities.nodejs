import { Detokeniser } from "../detokeniser/detokeniser.js";
import { JsonUtils } from "../jsonUtils/jsonUtils.js";
import { Utils } from "../utils/utils.js";
import { XmlUtils } from "../xmlUtils/xmlUtils.js";
import type { XmlDocument } from "../xmlUtils/xmlUtils.js";
import { isCastVerb, ValueExpression } from "./valueExpression.js";

describe("ValueExpression.parse", () => {

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ─── Inline, no recognised verb — the literal, unstructured case ────────────

  it("returns a plain inline string verbatim, with no verbs at all", async () => {
    await expect(ValueExpression.parse("Bearer abc123")).resolves.toBe("Bearer abc123");
  });

  it("treats an unrecognised word before a colon as incidental — the whole thing stays literal", async () => {
    await expect(ValueExpression.parse("SomeScheme:abc123")).resolves.toBe("SomeScheme:abc123");
  });

  it("a URL survives untouched — 'http' is not a recognised verb", async () => {
    await expect(ValueExpression.parse("http://example.com")).resolves.toBe("http://example.com");
  });

  // ─── number: ──────────────────────────────────────────────────────────────

  it("number: casts to a finite number", async () => {
    await expect(ValueExpression.parse("number:42")).resolves.toBe(42);
  });

  it("number: trims surrounding whitespace before parsing", async () => {
    await expect(ValueExpression.parse("number: 42 ")).resolves.toBe(42);
  });

  it("number: rejects an empty value (not 0 — Number('') is a known JS gotcha)", async () => {
    await expect(ValueExpression.parse("number:")).rejects.toThrow(/not a valid finite number/);
  });

  it("number: rejects a non-numeric value", async () => {
    await expect(ValueExpression.parse("number:notanumber")).rejects.toThrow(/not a valid finite number/);
  });

  // ─── boolean: ─────────────────────────────────────────────────────────────

  it("boolean: casts 'true'/'false' exactly", async () => {
    await expect(ValueExpression.parse("boolean:true")).resolves.toBe(true);
    await expect(ValueExpression.parse("boolean:false")).resolves.toBe(false);
  });

  it("boolean: rejects anything other than an exact lowercase 'true'/'false'", async () => {
    await expect(ValueExpression.parse("boolean:TRUE")).rejects.toThrow(/must be exactly 'true' or 'false'/);
    await expect(ValueExpression.parse("boolean:1")).rejects.toThrow(/must be exactly 'true' or 'false'/);
    await expect(ValueExpression.parse("boolean:yes")).rejects.toThrow(/must be exactly 'true' or 'false'/);
  });

  // ─── json: ────────────────────────────────────────────────────────────────

  it("json: parses a JSON object", async () => {
    await expect(ValueExpression.parse('json:{"a":1}')).resolves.toEqual({ a: 1 });
  });

  it("json: tolerates its own colons and commas inside the value — only the first colon is a delimiter", async () => {
    await expect(ValueExpression.parse('json:{"a":"x,y:z"}')).resolves.toEqual({ a: "x,y:z" });
  });

  it("json: rejects invalid JSON", async () => {
    await expect(ValueExpression.parse("json:{not valid")).rejects.toThrow(/not valid JSON/);
  });

  it("json: still rejects JSON5-only syntax (unquoted key) when useJson5 is omitted — defaults to strict", async () => {
    await expect(ValueExpression.parse("json:{a:1}")).rejects.toThrow(/not valid JSON/);
  });

  it("json: with useJson5 true, accepts unquoted keys/single-quoted strings/trailing commas", async () => {
    await expect(ValueExpression.parse("json:{a:1,}", { useJson5: true })).resolves.toEqual({ a: 1 });
    await expect(ValueExpression.parse("json:{'a':'x'}", { useJson5: true })).resolves.toEqual({ a: "x" });
  });

  it("json: with useJson5 true, still parses plain strict JSON the same as always", async () => {
    await expect(ValueExpression.parse('json:{"a":1}', { useJson5: true })).resolves.toEqual({ a: 1 });
  });

  it("json: with useJson5 true, still rejects genuinely malformed input, and the error says JSON5", async () => {
    await expect(ValueExpression.parse("json:{not valid", { useJson5: true })).rejects.toThrow(/not valid JSON5/);
  });

  // ─── xml: ─────────────────────────────────────────────────────────────────

  it("xml: parses a well-formed XML fragment into an XmlDocument", async () => {
    const result = await ValueExpression.parse('xml:<c wibble="wobble">more bye</c>') as XmlDocument;
    expect(XmlUtils.serialize(result)).toBe('<c wibble="wobble">more bye</c>');
  });

  it("xml: tolerates its own colons inside an attribute value — only the first colon is a delimiter", async () => {
    const result = await ValueExpression.parse('xml:<a ref="x:y"/>') as XmlDocument;
    expect(XmlUtils.serialize(result)).toBe('<a ref="x:y"/>');
  });

  it("xml: rejects malformed XML", async () => {
    await expect(ValueExpression.parse("xml:<a><b>")).rejects.toThrow(/not well-formed XML/);
  });

  it("xml: rejects text with more than one root element", async () => {
    await expect(ValueExpression.parse("xml:<a/><b/>")).rejects.toThrow(/not well-formed XML/);
  });

  // ─── file: (mocked filesystem) ────────────────────────────────────────────

  describe("file: source", () => {

    beforeEach(() => {
      vi.spyOn(Utils, "resolveTestDataPath").mockImplementation((relativePath) => `/resolved/${relativePath}`);
    });

    it("loads and trims file contents, returned as a plain string when no cast is given", async () => {
      vi.spyOn(Utils, "getFileContents").mockReturnValue("  hello from file  \n");
      await expect(ValueExpression.parse("file:xyzzy.txt")).resolves.toBe("hello from file");
      expect(Utils.resolveTestDataPath).toHaveBeenCalledWith("xyzzy.txt");
    });

    it("file,number: loads file contents and casts them to a number", async () => {
      vi.spyOn(Utils, "getFileContents").mockReturnValue("42\n");
      await expect(ValueExpression.parse("file,number:xyzzy.num")).resolves.toBe(42);
    });

    it("file,boolean: loads file contents and casts them to a boolean", async () => {
      vi.spyOn(Utils, "getFileContents").mockReturnValue("true\n");
      await expect(ValueExpression.parse("file,boolean:flag.txt")).resolves.toBe(true);
    });

    it("file,json: loads file contents and casts them to parsed JSON", async () => {
      vi.spyOn(Utils, "getFileContents").mockReturnValue('{"a":1}');
      await expect(ValueExpression.parse("file,json:payload.json")).resolves.toEqual({ a: 1 });
    });

    it("file,json: with useJson5 true, accepts JSON5 file contents (unquoted key)", async () => {
      vi.spyOn(Utils, "getFileContents").mockReturnValue("{a:1}");
      await expect(ValueExpression.parse("file,json:payload.json", { useJson5: true })).resolves.toEqual({ a: 1 });
    });

    it("file,xml: loads file contents and casts them to a parsed XmlDocument fragment", async () => {
      vi.spyOn(Utils, "getFileContents").mockReturnValue('<c wibble="wobble">more bye</c>');
      const result = await ValueExpression.parse("file,xml:fragment.xml") as XmlDocument;
      expect(XmlUtils.serialize(result)).toBe('<c wibble="wobble">more bye</c>');
    });

  });

  // ─── detokenise: ──────────────────────────────────────────────────────────

  describe("detokenise: verb", () => {

    afterEach(() => {
      Detokeniser.resetCallbacks();
    });

    it("without 'detokenise', a token in the inline text is left exactly as written", async () => {
      await expect(ValueExpression.parse("<%random|digits|3%>")).resolves.toBe("<%random|digits|3%>");
    });

    it("'detokenise' alone resolves a token in the inline text before returning it as a string", async () => {
      await expect(ValueExpression.parse("detokenise:<%random|digits|3%>")).resolves.toMatch(/^\d{3}$/);
    });

    it("'detokenise,number:' resolves the token first, then casts the result to a number", async () => {
      Detokeniser.addCallback("fixed", () => "42");
      await expect(ValueExpression.parse("detokenise,number:<%fixed%>")).resolves.toBe(42);
    });

    it("verb order doesn't matter — 'number,detokenise:' behaves identically to 'detokenise,number:'", async () => {
      Detokeniser.addCallback("fixed", () => "42");
      await expect(ValueExpression.parse("number,detokenise:<%fixed%>")).resolves.toBe(42);
    });

    it("composes with 'json:' — detokenise resolves the embedded token into valid JSON text before json: parses it", async () => {
      Detokeniser.addCallback("fixed", () => "1");
      await expect(ValueExpression.parse("detokenise,json:[[3,<%fixed%>],[5,6]]")).resolves.toEqual([[3, 1], [5, 6]]);
    });

    it("composes with 'xml:' — detokenise resolves the embedded token into well-formed XML text before xml: parses it", async () => {
      Detokeniser.addCallback("fixed", () => "wobble");
      const result = await ValueExpression.parse('detokenise,xml:<c wibble="<%fixed%>">bye</c>') as XmlDocument;
      expect(XmlUtils.serialize(result)).toBe('<c wibble="wobble">bye</c>');
    });

    it("rejects the detokenise verb repeated", async () => {
      await expect(ValueExpression.parse("detokenise,detokenise:x")).rejects.toThrow(/repeats the 'detokenise' verb/);
    });

    it("stays recognised even when allowCastVerbs is false — an independent capability, not a cast", async () => {
      Detokeniser.addCallback("fixed", () => "42");
      await expect(ValueExpression.parse("detokenise:<%fixed%>", { allowCastVerbs: false })).resolves.toBe("42");
    });

    describe("with a 'file:' source", () => {

      beforeEach(() => {
        vi.spyOn(Utils, "resolveTestDataPath").mockImplementation((relativePath) => `/resolved/${relativePath}`);
      });

      it("the path/filename is always detokenised, regardless of whether 'detokenise' is present", async () => {
        Detokeniser.addCallback("fixed", () => "name");
        vi.spyOn(Utils, "getFileContents").mockReturnValue("file content, no token here");
        await ValueExpression.parse("file:hello/<%fixed%>.txt");
        expect(Utils.resolveTestDataPath).toHaveBeenCalledWith("hello/name.txt");
      });

      it("without 'detokenise', the loaded file content is returned exactly as read — only the path was detokenised", async () => {
        vi.spyOn(Utils, "getFileContents").mockReturnValue("<%random|digits|3%>");
        await expect(ValueExpression.parse("file:xyzzy.txt")).resolves.toBe("<%random|digits|3%>");
      });

      it("with 'detokenise', the loaded file content is resolved too, after reading, before any cast", async () => {
        Detokeniser.addCallback("fixed", () => "42");
        vi.spyOn(Utils, "getFileContents").mockReturnValue("<%fixed%>");
        await expect(ValueExpression.parse("file,detokenise,number:xyzzy.num")).resolves.toBe(42);
      });

    });

  });

  // ─── Quote-stripping ──────────────────────────────────────────────────────

  describe("quote-stripping", () => {

    it("a quoted string starting with a verb-list-shaped stray quote is never read as a real verb", async () => {
      await expect(ValueExpression.parse('"file:wibble"')).resolves.toBe("file:wibble");
    });

    it("mismatched quotes are left completely untouched", async () => {
      await expect(ValueExpression.parse(`"file:wibble'`)).resolves.toBe(`"file:wibble'`);
    });

    it("json:'s own inline text is never stripped — json:\"hello\" resolves directly, no doubled quotes needed", async () => {
      await expect(ValueExpression.parse('json:"hello"')).resolves.toBe("hello");
    });

    it("json: with useJson5 true, a single-quoted string also resolves directly, unstripped", async () => {
      await expect(ValueExpression.parse("json:'hello'", { useJson5: true })).resolves.toBe("hello");
    });

    it("doubling the quotes for json: is no longer valid JSON on its own — nothing strips it anymore", async () => {
      await expect(ValueExpression.parse('json:""hello""')).rejects.toThrow(/not valid JSON/);
    });

    it("detokenise,json: composes a token into a real JSON string with no doubled quotes needed either", async () => {
      Detokeniser.addCallback("fixed", () => "hello");
      await expect(ValueExpression.parse('detokenise,json:"<%fixed%>"')).resolves.toBe("hello");
      Detokeniser.resetCallbacks();
    });

    it("json:'s own skip doesn't reach a 'file:' path — file,json:'s path still gets the disambiguation strip", async () => {
      vi.spyOn(Utils, "resolveTestDataPath").mockImplementation((relativePath) => `/resolved/${relativePath}`);
      vi.spyOn(Utils, "getFileContents").mockReturnValue('{"a":1}');
      await ValueExpression.parse('file,json:"payload.json"');
      expect(Utils.resolveTestDataPath).toHaveBeenCalledWith("payload.json");
    });

    describe("composed with a 'file:' source", () => {

      beforeEach(() => {
        vi.spyOn(Utils, "resolveTestDataPath").mockImplementation((relativePath) => `/resolved/${relativePath}`);
        vi.spyOn(Utils, "getFileContents").mockReturnValue("file content");
      });

      it("file:\"\"hello.txt\"\" loads a file literally named \"hello.txt\" — quote characters as real filename characters", async () => {
        await ValueExpression.parse('file:""hello.txt""');
        expect(Utils.resolveTestDataPath).toHaveBeenCalledWith('"hello.txt"');
      });

      it("file:\"asdf.txt' (mismatched) loads a file literally named \"asdf.txt', verbatim", async () => {
        await ValueExpression.parse(`file:"asdf.txt'`);
        expect(Utils.resolveTestDataPath).toHaveBeenCalledWith(`"asdf.txt'`);
      });

    });

  });

  // ─── Verb-combination validation ──────────────────────────────────────────

  it("rejects the source verb repeated", async () => {
    await expect(ValueExpression.parse("file,file:xyzzy.txt")).rejects.toThrow(/repeats the 'file' verb/);
  });

  it("rejects two conflicting cast verbs", async () => {
    await expect(ValueExpression.parse("number,boolean:42")).rejects.toThrow(/conflicting cast verbs/);
  });

  it("rejects a non-string expression", async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await expect(ValueExpression.parse(42 as any)).rejects.toThrow(/\[expression\] not 'string' type/);
  });

  // ─── Mixed recognised + unrecognised verb list — throws, never silently literal ────

  describe("a verb list with at least one recognised item throws on any unrecognised one", () => {

    it("'file,yaml:' throws naming 'yaml' — never silently sends the literal string instead of loading the file", async () => {
      await expect(ValueExpression.parse("file,yaml:request-body/base.yaml")).rejects.toThrow(/\[yaml\] is not a recognised verb/);
    });

    it("'number,bogus:' throws naming 'bogus'", async () => {
      await expect(ValueExpression.parse("number,bogus:1")).rejects.toThrow(/\[bogus\] is not a recognised verb/);
    });

    it("a real cast verb combined with 'file' while allowCastVerbs is false throws its own, more specific message", async () => {
      await expect(ValueExpression.parse("file,json:xyzzy.txt", { allowCastVerbs: false })).rejects.toThrow(/\[json\] is a cast verb, but allowCastVerbs is false/);
    });

    it("a lone cast verb with allowCastVerbs false still falls back to literal, unchanged — no other item to signal verb-list intent", async () => {
      await expect(ValueExpression.parse("json:hello", { allowCastVerbs: false })).resolves.toBe("json:hello");
    });

    it("a wholly unrecognised list (zero matches) still falls back to literal, unchanged", async () => {
      await expect(ValueExpression.parse("SomeScheme:abc123")).resolves.toBe("SomeScheme:abc123");
      await expect(ValueExpression.parse("http://example.com")).resolves.toBe("http://example.com");
    });

  });

  // ─── recogniseSentinels — off by default, every existing caller unaffected ────────

  describe("recogniseSentinels", () => {

    it("defaults to off — a bare '_undefined'/'_null' is just the plain string, same as every other value", async () => {
      await expect(ValueExpression.parse("_undefined")).resolves.toBe("_undefined");
      await expect(ValueExpression.parse("_null")).resolves.toBe("_null");
    });

    it("off by default even when explicitly omitted alongside other options", async () => {
      await expect(ValueExpression.parse("_undefined", { useJson5: true })).resolves.toBe("_undefined");
    });

    describe("on — bare value", () => {

      it("exact bare '_undefined'/'_null' return the branded markers", async () => {
        await expect(ValueExpression.parse("_undefined", { recogniseSentinels: true })).resolves.toBe(JsonUtils.DELETE_MARKER);
        await expect(ValueExpression.parse("_null", { recogniseSentinels: true })).resolves.toBe(JsonUtils.NULL_MARKER);
      });

      it("is exact, not trimmed — padded whitespace is just a literal string, unlike the json: case below", async () => {
        await expect(ValueExpression.parse(" _undefined ", { recogniseSentinels: true })).resolves.toBe(" _undefined ");
      });

      it("composes with 'detokenise' — a token resolving to exactly '_undefined' still returns the marker", async () => {
        Detokeniser.addCallback("fixed", () => "_undefined");
        await expect(ValueExpression.parse("detokenise:<%fixed%>", { recogniseSentinels: true })).resolves.toBe(JsonUtils.DELETE_MARKER);
        Detokeniser.resetCallbacks();
      });

      it("any other bare text is returned unchanged, same as always", async () => {
        await expect(ValueExpression.parse("hello", { recogniseSentinels: true })).resolves.toBe("hello");
      });
    });

    describe("on — json: cast", () => {

      it("unquoted 'json:_undefined'/'json:_null' return the branded markers, without attempting to parse as JSON", async () => {
        await expect(ValueExpression.parse("json:_undefined", { recogniseSentinels: true })).resolves.toBe(JsonUtils.DELETE_MARKER);
        await expect(ValueExpression.parse("json:_null", { recogniseSentinels: true })).resolves.toBe(JsonUtils.NULL_MARKER);
      });

      it("is trimmed, unlike the bare case — padded whitespace still matches ('needs to work from a tester's perspective')", async () => {
        await expect(ValueExpression.parse("json:   _undefined   ", { recogniseSentinels: true })).resolves.toBe(JsonUtils.DELETE_MARKER);
      });

      it("quoted 'json:\"_undefined\"'/'json:\"_null\"' never match — they parse normally into the literal string, never a marker", async () => {
        await expect(ValueExpression.parse('json:"_undefined"', { recogniseSentinels: true })).resolves.toBe("_undefined");
        await expect(ValueExpression.parse('json:"_null"', { recogniseSentinels: true })).resolves.toBe("_null");
      });

      it("composes with 'file,'/'detokenise,' — the fully resolved text is what's checked, not the original cell", async () => {
        Detokeniser.addCallback("fixed", () => "_null");
        await expect(ValueExpression.parse("detokenise,json:<%fixed%>", { recogniseSentinels: true })).resolves.toBe(JsonUtils.NULL_MARKER);
        Detokeniser.resetCallbacks();
      });

      it("without recogniseSentinels, 'json:_undefined' just throws as invalid JSON, exactly as before this option existed", async () => {
        await expect(ValueExpression.parse("json:_undefined")).rejects.toThrow(/not valid JSON/);
      });

      it("ordinary json: values are completely unaffected", async () => {
        await expect(ValueExpression.parse('json:{"a":1}', { recogniseSentinels: true })).resolves.toEqual({ a: 1 });
      });
    });

    describe("on — number:/boolean: explicitly out of scope", () => {

      it("'number:_undefined' still throws — sentinel recognition never applies to number:/boolean:", async () => {
        await expect(ValueExpression.parse("number:_undefined", { recogniseSentinels: true })).rejects.toThrow(/not a valid finite number/);
      });

      it("'boolean:_null' still throws, same reason", async () => {
        await expect(ValueExpression.parse("boolean:_null", { recogniseSentinels: true })).rejects.toThrow(/must be exactly 'true' or 'false'/);
      });
    });
  });
});

// ─── isCastVerb — the runtime guard splitVerbs uses instead of an unchecked type assertion
//
// Unreachable through ValueExpression.parse's own public surface by design (see that
// function's own doc comment) — tested directly here since that's the only way to exercise
// it at all.
describe("isCastVerb", () => {

  it("returns true for each real cast verb", () => {
    expect(isCastVerb("number")).toBe(true);
    expect(isCastVerb("boolean")).toBe(true);
    expect(isCastVerb("json")).toBe(true);
  });

  it("returns false for the source verb — 'file' is not a cast verb", () => {
    expect(isCastVerb("file")).toBe(false);
  });

  it("returns false for an unrecognised string", () => {
    expect(isCastVerb("yaml")).toBe(false);
    expect(isCastVerb("")).toBe(false);
  });
});
