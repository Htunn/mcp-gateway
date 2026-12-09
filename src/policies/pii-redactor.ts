import type { RedactionConfig, RedactionPattern } from "../core/types.js";
import { ConfigError } from "../core/errors.js";
import { looksUnsafeRegex, replaceWithBudget } from "../util/safe-regex.js";
import { normalizeKey, redactXmlElements } from "./xml-lite.js";

export const REDACTED = "[REDACTED]";

const BUILTIN_KEYS = [
  "password", "passwd", "secret", "token", "apiKey", "authorization", "ssn", "nric", "creditCard",
];

interface Compiled {
  name: string;
  regex: RegExp;
  replacement: string;
  user: boolean;
  validate?: (match: string) => boolean;
}

function luhn(digits: string): boolean {
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48;
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

const BUILTIN_PATTERNS: Compiled[] = [
  { name: "bearer", regex: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/g, replacement: `Bearer ${REDACTED}`, user: false },
  { name: "nric", regex: /\b[STFGM]\d{7}[A-Z]\b/g, replacement: REDACTED, user: false },
  { name: "ssn", regex: /\b\d{3}-\d{2}-\d{4}\b/g, replacement: REDACTED, user: false },
  {
    name: "card",
    regex: /\b(?:\d[ -]?){12,18}\d\b/g,
    replacement: REDACTED,
    user: false,
    validate: (m) => {
      const digits = m.replace(/[ -]/g, "");
      return digits.length >= 13 && digits.length <= 19 && luhn(digits);
    },
  },
];

export class Redactor {
  readonly enabled: boolean;
  private readonly keys: Set<string>;
  private readonly patterns: Compiled[];

  constructor(cfg: RedactionConfig = {}) {
    this.enabled = cfg.enabled !== false;
    this.keys = new Set([...BUILTIN_KEYS, ...(cfg.jsonFields ?? [])].map(normalizeKey));
    const user = (cfg.patterns ?? []).map((p) => compileUserPattern(p));
    this.patterns = [...BUILTIN_PATTERNS, ...user];
  }

  /** Deep-copies `value`, masking sensitive keys at any depth and pattern matches in every string. */
  redactValue<T>(value: T): T {
    if (!this.enabled) return value;
    return this.walk(value, 0) as T;
  }

  redactText(text: string): string {
    if (!this.enabled) return text;
    const withKeys = redactXmlElements(text, this.keys, REDACTED);
    return this.applyPatterns(withKeys);
  }

  private walk(value: unknown, depth: number): unknown {
    if (depth > 64) return REDACTED;
    if (typeof value === "string") return this.applyPatterns(value);
    if (Array.isArray(value)) return value.map((v) => this.walk(v, depth + 1));
    if (value && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        out[k] = this.keys.has(normalizeKey(k)) ? REDACTED : this.walk(v, depth + 1);
      }
      return out;
    }
    return value;
  }

  private applyPatterns(input: string): string {
    let text = input;
    for (const p of this.patterns) {
      if (p.user) {
        const res = replaceWithBudget(text, p.regex, p.replacement);
        // Fail closed: a pattern that cannot finish in budget masks the whole value.
        if (res === null) return REDACTED;
        text = res;
      } else if (p.validate) {
        const validate = p.validate;
        text = text.replace(p.regex, (m) => (validate(m) ? p.replacement : m));
      } else {
        text = text.replace(p.regex, p.replacement);
      }
    }
    return text;
  }
}

function compileUserPattern(p: RedactionPattern): Compiled {
  if (looksUnsafeRegex(p.regex.source)) {
    throw new ConfigError(`redaction.patterns.${p.name}`, "regular expression rejected as potentially unsafe (nested quantifiers)");
  }
  const flags = p.regex.flags.includes("g") ? p.regex.flags : `${p.regex.flags}g`;
  return { name: p.name, regex: new RegExp(p.regex.source, flags), replacement: p.replacement ?? REDACTED, user: true };
}
