import { describe, expect, it } from "vitest";
import { Redactor, REDACTED } from "../src/policies/pii-redactor.js";
import { TRUNCATION_NOTICE, sanitizeOutput } from "../src/policies/output-limiter.js";
import { parseXml, redactXmlElements, XmlParseError } from "../src/policies/xml-lite.js";
import { ConfigError } from "../src/core/errors.js";

const opts = (over: Partial<Parameters<typeof sanitizeOutput>[1]> = {}) => ({
  redactor: new Redactor({ jsonFields: ["ssn"] }),
  maxOutputChars: 10_000,
  ...over,
});

describe("Redactor (AC-4, AC-5, SDR-003)", () => {
  it("masks configured and built-in keys at any depth, case- and separator-insensitively", () => {
    const r = new Redactor({ jsonFields: ["ssn"] });
    const out = r.redactValue({ a: { SSN: "123", list: [{ Api_Key: "k", ok: "fine" }] }, Password: "p" });
    expect(out).toEqual({ a: { SSN: REDACTED, list: [{ Api_Key: REDACTED, ok: "fine" }] }, Password: REDACTED });
  });

  it("masks built-in patterns inside strings", () => {
    const r = new Redactor();
    const out = r.redactText("nric S1234567D ssn 123-45-6789 card 4111 1111 1111 1111 auth Bearer abcdefgh12345678");
    expect(out).not.toMatch(/S1234567D|123-45-6789|4111|abcdefgh/);
    expect(out.match(/\[REDACTED\]/g)?.length).toBe(4);
  });

  it("does not mask digit runs that fail the Luhn check", () => {
    expect(new Redactor().redactText("order 1234 5678 9012 3456")).toContain("1234 5678 9012 3456");
  });

  it("rejects user regexes with nested quantifiers", () => {
    expect(() => new Redactor({ patterns: [{ name: "bad", regex: /(a+)+$/ }] })).toThrow(ConfigError);
  });

  it("fails closed when a user pattern exceeds its time budget", () => {
    const r = new Redactor({ patterns: [{ name: "slow", regex: /x*x*x*x*x*x*x*x*x*x*y/ }] });
    const started = Date.now();
    expect(r.redactText("x".repeat(80))).toBe(REDACTED);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("applies user patterns with a custom replacement", () => {
    const r = new Redactor({ patterns: [{ name: "emp", regex: /EMP-\d{4}/, replacement: "[EMP]" }] });
    expect(r.redactText("id EMP-1234")).toBe("id [EMP]");
  });

  it("is a no-op when disabled", () => {
    const r = new Redactor({ enabled: false });
    expect(r.redactValue({ password: "x" })).toEqual({ password: "x" });
  });

  it("masks elements in XML that cannot be parsed", () => {
    const r = new Redactor({ jsonFields: ["ssn"] });
    expect(r.redactText("<x:SSN>123</x:SSN> <broken")).toContain("<x:SSN>[REDACTED]</x:SSN>");
  });
});

describe("sanitizeOutput", () => {
  it("redacts JSON responses and exposes structuredContent", () => {
    const out = sanitizeOutput('{"name":"A","ssn":"123"}', opts());
    expect(JSON.parse(out.text)).toEqual({ name: "A", ssn: REDACTED });
    expect(out.structured).toEqual({ name: "A", ssn: REDACTED });
  });

  it("converts SOAP XML to JSON, unwraps the envelope and redacts keys", () => {
    const xml = `<?xml version="1.0"?><soap:Envelope xmlns:soap="x"><soap:Body><r:GetInvoiceResponse xmlns:r="y"><InvoiceId>INV-1</InvoiceId><SSN>999</SSN></r:GetInvoiceResponse></soap:Body></soap:Envelope>`;
    const out = sanitizeOutput(xml, opts());
    expect(JSON.parse(out.text)).toEqual({ GetInvoiceResponse: { InvoiceId: "INV-1", SSN: REDACTED } });
  });

  it("projects outputFields at any depth and drops everything else", () => {
    const xml = `<Envelope><Body><R><InvoiceId>1</InvoiceId><Internal>secret-ish</Internal><Amount>5</Amount></R></Body></Envelope>`;
    const out = sanitizeOutput(xml, opts({ outputFields: ["InvoiceId", "Amount"] }));
    expect(JSON.parse(out.text)).toEqual({ R: { InvoiceId: "1", Amount: "5" } });
    expect(out.text).not.toContain("Internal");
  });

  it("redacts before truncating so a match at the cut point cannot leak (AC-5)", () => {
    const text = `${"a".repeat(95)} S1234567D tail`;
    const out = sanitizeOutput(text, opts({ maxOutputChars: 100 }));
    expect(out.truncated).toBe(true);
    expect(out.text.endsWith(TRUNCATION_NOTICE)).toBe(true);
    expect(out.text).not.toMatch(/S1234|S123456/);
    expect(out.structured).toBeUndefined();
  });

  it("strips control and invisible characters but keeps newlines", () => {
    const out = sanitizeOutput("a\u0000b\u200Bc\nd\u202Ee", opts());
    expect(out.text).toBe("abc\nde");
  });

  it("falls back to text for malformed JSON and malformed XML", () => {
    expect(sanitizeOutput("{not json", opts()).text).toBe("{not json");
    expect(sanitizeOutput("<a><b></a>", opts()).text).toBe("<a><b></a>");
  });

  it("handles non-string backend values", () => {
    expect(sanitizeOutput({ n: 1 }, opts()).structured).toEqual({ n: 1 });
    expect(sanitizeOutput(undefined, opts()).text).toBe("null");
    expect(sanitizeOutput([1, 2], opts()).structured).toBeUndefined();
  });
});

describe("redactXmlElements", () => {
  const keys = new Set(["ssn", "password"]);
  const legacy = (text: string) =>
    text.replace(/<((?:[\w.-]+:)?([\w.-]+))((?:\s[^>]*)?)>([^<]*)<\/\1\s*>/g, (full, qname: string, local: string, attrs: string) =>
      keys.has(local.toLowerCase()) ? `<${qname}${attrs}>X</${qname}>` : full,
    );

  it("masks matching elements with the same result as the previous regex implementation", () => {
    const samples = [
      "<a><ssn>123</ssn></a>",
      '<n:SSN id="1" x="<">123</n:SSN ><password>p</password>',
      "<ssn>1</ssn><ssn>2</ssn> <<ssn>3</ssn> <ssn>4</Ssn> <ssn>5</ssn",
      "<ssn\t>1</ssn>",
      "<ssn/><x:ssn>2</y:ssn><p:password>pw</p:password>",
      "<a-b>x</a-b><ssn a=b>q</ssn>trailing",
      "no xml at all",
      "<<<>>>",
    ];
    for (const sample of samples) expect(redactXmlElements(sample, keys, "X")).toBe(legacy(sample));
  });

  it("runs in linear time on hostile input that made the regex backtrack quadratically", () => {
    for (const unit of ["<- ", "<a ", '<a x="']) {
      const hostile = unit.repeat(60_000);
      const started = Date.now();
      expect(redactXmlElements(hostile, keys, "X")).toBe(hostile);
      expect(Date.now() - started).toBeLessThan(500);
    }
  });
});

describe("xml-lite", () => {
  it("rejects DTDs and entity declarations", () => {
    expect(() => parseXml('<!DOCTYPE a [<!ENTITY x "y">]><a>&x;</a>')).toThrow(XmlParseError);
  });

  it("decodes basic and numeric entities, CDATA, repeated elements", () => {
    const v = parseXml("<r><i>a&amp;b</i><i><![CDATA[<c>]]></i><n>&#65;</n></r>") as any;
    expect(v.r.i).toEqual(["a&b", "<c>"]);
    expect(v.r.n).toBe("A");
  });

  it("rejects mismatched and unclosed tags and deep nesting", () => {
    expect(() => parseXml("<a><b></a>")).toThrow(XmlParseError);
    expect(() => parseXml("<a><b>")).toThrow(XmlParseError);
    expect(() => parseXml("<a>".repeat(200) + "</a>".repeat(200))).toThrow(XmlParseError);
  });
});
