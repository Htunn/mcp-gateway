import type { Redactor } from "./pii-redactor.js";
import { looksLikeXml, parseXml } from "./xml-lite.js";

export const TRUNCATION_NOTICE = "[TRUNCATED: apply narrower filter parameters]";

// Control characters (except \n and \t) and invisible/bidi characters that can hide instructions.
// eslint-disable-next-line no-control-regex
const INVISIBLE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200F\u2028-\u202E\u2060-\u2064\uFEFF]/g;

export interface SanitizedOutput {
  text: string;
  structured?: Record<string, unknown>;
  truncated: boolean;
}

export interface SanitizeOptions {
  redactor: Redactor;
  maxOutputChars: number;
  outputFields?: readonly string[];
}

type Parsed = { kind: "object"; value: unknown } | { kind: "text"; value: string };

function parseBackend(raw: unknown): Parsed {
  if (typeof raw !== "string") return { kind: "object", value: raw ?? null };
  const trimmed = raw.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return { kind: "object", value: JSON.parse(trimmed) };
    } catch {
      return { kind: "text", value: raw };
    }
  }
  if (looksLikeXml(trimmed)) {
    try {
      return { kind: "object", value: parseXml(trimmed) };
    } catch {
      return { kind: "text", value: raw };
    }
  }
  return { kind: "text", value: raw };
}

function isEmpty(v: unknown): boolean {
  if (v === undefined) return true;
  if (Array.isArray(v)) return v.length === 0;
  if (v && typeof v === "object") return Object.keys(v).length === 0;
  return false;
}

/** Keeps only the named keys (at any depth), preserving their ancestors. */
export function project(value: unknown, fields: ReadonlySet<string>): unknown {
  if (Array.isArray(value)) {
    const items = value.map((v) => project(v, fields)).filter((v) => !isEmpty(v));
    return items;
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (fields.has(k)) {
        out[k] = v;
      } else {
        const sub = project(v, fields);
        if (!isEmpty(sub) && typeof sub === "object") out[k] = sub;
      }
    }
    return out;
  }
  return undefined;
}

/**
 * Response pipeline (SDR-003): parse -> project -> redact -> strip control characters -> truncate.
 * Redaction runs before truncation so a cut can never leave part of a sensitive value behind.
 */
export function sanitizeOutput(raw: unknown, opts: SanitizeOptions): SanitizedOutput {
  const parsed = parseBackend(raw);
  let text: string;
  let structured: Record<string, unknown> | undefined;

  if (parsed.kind === "object") {
    let value = parsed.value;
    if (opts.outputFields && opts.outputFields.length > 0) {
      value = project(value, new Set(opts.outputFields)) ?? {};
    }
    value = opts.redactor.redactValue(value);
    text = JSON.stringify(value) ?? "null";
    if (value && typeof value === "object" && !Array.isArray(value)) {
      structured = value as Record<string, unknown>;
    }
  } else {
    text = opts.redactor.redactText(parsed.value);
  }

  text = text.replace(INVISIBLE, "");
  let truncated = false;
  if (text.length > opts.maxOutputChars) {
    text = `${text.slice(0, opts.maxOutputChars)}\n${TRUNCATION_NOTICE}`;
    truncated = true;
  }
  const out: SanitizedOutput = { text, truncated };
  if (structured && !truncated) out.structured = JSON.parse(text) as Record<string, unknown>;
  return out;
}
