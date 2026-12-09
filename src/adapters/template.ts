import { GatewayError } from "../core/errors.js";

export type BodyEncoding = "xml" | "json" | "form" | "none";
export type SlotValues = Record<string, unknown>;

const SLOT = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001F\u007F]/;

export function extractSlots(template: string): string[] {
  return [...template.matchAll(SLOT)].map((m) => m[1] as string);
}

/** Slot values must be scalars without control characters (SDR-002). */
function scalar(name: string, value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
    throw new GatewayError("INVALID_ARGUMENTS", `slot ${name} must be a scalar`);
  }
  const s = String(value);
  if (CONTROL.test(s)) throw new GatewayError("INVALID_ARGUMENTS", `slot ${name} contains control characters`);
  return s;
}

function substitute(template: string, values: SlotValues, encode: (s: string) => string): string {
  return template.replace(SLOT, (_m, name: string) => {
    const s = scalar(name, values[name]);
    return s === undefined ? "" : encode(s);
  });
}

export function escapeXml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

/**
 * The scheme/host/port of a URL template must be static. Slots in path or query are
 * percent-encoded, and the rendered URL must keep the same origin.
 */
export function renderUrl(template: string, values: SlotValues): URL {
  const rendered = substitute(template, values, (s) => {
    if (s === "." || s === "..") throw new GatewayError("INVALID_ARGUMENTS", "path traversal value");
    return encodeURIComponent(s);
  });
  const url = new URL(rendered);
  const base = new URL(template.replace(SLOT, "x"));
  if (url.origin !== base.origin) throw new GatewayError("INVALID_ARGUMENTS", "rendered URL changed origin");
  return url;
}

function renderJson(node: unknown, values: SlotValues): unknown {
  if (typeof node === "string") {
    const whole = /^\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}$/.exec(node);
    if (whole) {
      const name = whole[1] as string;
      const v = values[name];
      if (typeof v === "string") scalar(name, v);
      return v === undefined ? null : v;
    }
    return substitute(node, values, (s) => s);
  }
  if (Array.isArray(node)) return node.map((n) => renderJson(n, values));
  if (node && typeof node === "object") {
    return Object.fromEntries(Object.entries(node as Record<string, unknown>).map(([k, v]) => [k, renderJson(v, values)]));
  }
  return node;
}

/** JSON bodies are built from a parsed template and serialised, never spliced as text. */
export function renderBody(template: string | undefined, values: SlotValues, encoding: BodyEncoding): string | undefined {
  if (template === undefined || encoding === "none") return undefined;
  switch (encoding) {
    case "xml":
      return substitute(template, values, escapeXml);
    case "form":
      return substitute(template, values, encodeURIComponent);
    case "json":
      return JSON.stringify(renderJson(JSON.parse(template), values));
  }
}

/**
 * Each argv element is built independently so a value can never become a second argument.
 * A value that would put a leading "-" at the start of an element the template did not
 * begin with "-" is rejected unless the slot allows it.
 */
export function renderArgs(templates: readonly string[], values: SlotValues, allowLeadingDash: ReadonlySet<string>): string[] {
  const out: string[] = [];
  for (const t of templates) {
    const slots = extractSlots(t);
    if (slots.some((n) => values[n] === undefined || values[n] === null)) continue;
    const rendered = substitute(t, values, (s) => s);
    if (rendered.startsWith("-") && !t.startsWith("-") && !slots.every((n) => allowLeadingDash.has(n))) {
      throw new GatewayError("INVALID_ARGUMENTS", "argument starts with '-'");
    }
    out.push(rendered);
  }
  return out;
}
