/**
 * Minimal, non-validating XML reader used only to turn legacy SOAP/XML responses into plain
 * objects for projection and redaction. It never resolves entities, DTDs or external references:
 * any DOCTYPE/ENTITY declaration makes the document unparseable (callers fall back to text).
 */

const MAX_DEPTH = 100;
const MAX_NODES = 100_000;

interface XmlNode {
  name: string;
  children: XmlNode[];
  text: string;
}

const TOKEN =
  /<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<\/([^\s>]+)\s*>|<([^\s/>!?]+)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/gy;

export class XmlParseError extends Error {}

function localName(qname: string): string {
  const idx = qname.indexOf(":");
  return idx === -1 ? qname : qname.slice(idx + 1);
}

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|lt|gt|amp|quot|apos);/g, (_m, ent: string) => {
    switch (ent) {
      case "lt": return "<";
      case "gt": return ">";
      case "amp": return "&";
      case "quot": return '"';
      case "apos": return "'";
      default: {
        const code = ent.startsWith("#x") ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10);
        return Number.isFinite(code) && code > 8 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
      }
    }
  });
}

export function looksLikeXml(text: string): boolean {
  return /^\s*(<\?xml[\s\S]*?\?>\s*)?<[A-Za-z_]/.test(text);
}

function buildTree(xml: string): XmlNode {
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new XmlParseError("DTD not allowed");
  const root: XmlNode = { name: "#root", children: [], text: "" };
  const stack: XmlNode[] = [root];
  let nodes = 0;
  TOKEN.lastIndex = 0;
  let pos = 0;
  while (pos < xml.length) {
    TOKEN.lastIndex = pos;
    const m = TOKEN.exec(xml);
    if (!m) throw new XmlParseError("Unexpected token");
    pos = TOKEN.lastIndex;
    const [, cdata, closeName, openName, , selfClose, text] = m;
    const top = stack[stack.length - 1] as XmlNode;
    if (cdata !== undefined) {
      top.text += cdata;
    } else if (text !== undefined) {
      top.text += decodeEntities(text);
    } else if (closeName !== undefined) {
      if (stack.length === 1 || top.name !== closeName) throw new XmlParseError("Mismatched tag");
      stack.pop();
    } else if (openName !== undefined) {
      if (++nodes > MAX_NODES || stack.length > MAX_DEPTH) throw new XmlParseError("Document too large");
      const node: XmlNode = { name: openName, children: [], text: "" };
      top.children.push(node);
      if (selfClose !== "/") stack.push(node);
    }
  }
  if (stack.length !== 1) throw new XmlParseError("Unclosed tag");
  if (root.children.length !== 1) throw new XmlParseError("Expected a single root element");
  return root.children[0] as XmlNode;
}

function toValue(node: XmlNode): unknown {
  if (node.children.length === 0) return node.text.trim();
  const out: Record<string, unknown> = {};
  for (const child of node.children) {
    const key = localName(child.name);
    const value = toValue(child);
    if (key in out) {
      const prev = out[key];
      out[key] = Array.isArray(prev) ? [...prev, value] : [prev, value];
    } else {
      out[key] = value;
    }
  }
  return out;
}

/** Parses XML to `{ RootName: value }`; a SOAP Envelope/Body wrapper is unwrapped. Throws XmlParseError. */
export function parseXml(xml: string): unknown {
  const root = buildTree(xml);
  const value = toValue(root);
  if (localName(root.name).toLowerCase() === "envelope" && value && typeof value === "object") {
    const body = Object.entries(value as Record<string, unknown>).find(([k]) => k.toLowerCase() === "body");
    if (body) return body[1];
  }
  return { [localName(root.name)]: value };
}

const NAME_CHAR = /[\w.-]/;

function nameEnd(text: string, from: number): number {
  let i = from;
  while (i < text.length && NAME_CHAR.test(text[i]!)) i++;
  return i;
}

/**
 * Best-effort masking of named elements (`<q:name attrs>text</q:name>`) in XML that could not be parsed.
 * Single linear pass: a regex here backtracks quadratically on hostile input such as `<- <- <- ...`.
 */
export function redactXmlElements(text: string, keys: ReadonlySet<string>, replacement: string): string {
  let out = "";
  let pos = 0; // start of text not yet copied
  let i = text.indexOf("<");
  let gt = -2; // cached index of the next ">" at or after the current "<" (-1: none)
  let lt = -1; // cached index of the next "<" after gt
  while (i !== -1) {
    const next = tryElement(i);
    if (next) {
      out += text.slice(pos, i) + next.replaced;
      pos = next.end;
      i = text.indexOf("<", pos);
    } else {
      i = text.indexOf("<", i + 1);
    }
  }
  return pos === 0 ? text : out + text.slice(pos);

  function tryElement(start: number): { replaced: string; end: number } | undefined {
    let q = nameEnd(text, start + 1);
    if (q === start + 1) return undefined;
    let localStart = start + 1;
    if (text[q] === ":") {
      localStart = q + 1;
      q = nameEnd(text, localStart);
      if (q === localStart) return undefined;
    }
    const qname = text.slice(start + 1, q);
    const local = text.slice(localStart, q);
    if (q < text.length && text[q] !== ">" && !/\s/.test(text[q]!)) return undefined;
    if (gt !== -1 && gt < q) {
      gt = text.indexOf(">", q);
      lt = gt === -1 ? -1 : text.indexOf("<", gt + 1);
    }
    if (gt === -1 || lt === -1) return undefined;
    const close = `</${qname}`;
    if (!text.startsWith(close, lt)) return undefined;
    let e = lt + close.length;
    while (e < text.length && /\s/.test(text[e]!)) e++;
    if (text[e] !== ">") return undefined;
    if (!keys.has(normalizeKey(local))) return undefined;
    const attrs = text.slice(q, gt);
    return { replaced: `<${qname}${attrs}>${replacement}</${qname}>`, end: e + 1 };
  }
}

export function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[_\-\s]/g, "");
}
