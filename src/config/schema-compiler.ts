import { z, type ZodType } from "zod";
import { ConfigError } from "../core/errors.js";
import { looksUnsafeRegex } from "../util/safe-regex.js";
import type { PropSchema } from "./manifest-schema.js";

export const DEFAULT_MAX_STRING = 1024;

function compileProp(p: PropSchema, path: string): ZodType {
  switch (p.type) {
    case "string": {
      let s = z.string().max(p.maxLength ?? DEFAULT_MAX_STRING);
      if (p.minLength !== undefined) s = s.min(p.minLength);
      if (p.pattern !== undefined) {
        if (looksUnsafeRegex(p.pattern)) throw new ConfigError(`${path}.pattern`, "regular expression rejected as potentially unsafe");
        try {
          s = s.regex(new RegExp(p.pattern));
        } catch {
          throw new ConfigError(`${path}.pattern`, "invalid regular expression");
        }
      }
      return s;
    }
    case "integer":
    case "number": {
      let n = p.type === "integer" ? z.number().int() : z.number();
      if (p.minimum !== undefined) n = n.min(p.minimum);
      if (p.maximum !== undefined) n = n.max(p.maximum);
      return n;
    }
    case "boolean":
      return z.boolean();
    case "enum": {
      if (!p.enum || p.enum.length === 0) throw new ConfigError(`${path}.enum`, "enum type requires a non-empty enum list");
      return z.union(p.enum.map((v) => z.literal(v)) as unknown as [ZodType, ZodType, ...ZodType[]]);
    }
    case "array": {
      if (!p.items) throw new ConfigError(`${path}.items`, "array type requires items");
      return z.array(compileProp(p.items, `${path}.items`)).max(p.maxItems ?? 100);
    }
    case "object": {
      if (!p.properties) throw new ConfigError(`${path}.properties`, "object type requires properties");
      return compileObject(p.properties, path);
    }
  }
}

/** Manifest inputSchema (a closed subset) -> strict Zod object. Optional unless `required: true`. */
export function compileObject(props: Record<string, PropSchema>, path: string): z.ZodObject {
  const shape: Record<string, ZodType> = {};
  for (const [name, prop] of Object.entries(props)) {
    const compiled = compileProp(prop, `${path}.${name}`);
    shape[name] = prop.required ? compiled : compiled.optional();
    if (prop.description) shape[name] = (shape[name] as ZodType).describe(prop.description);
  }
  return z.strictObject(shape);
}
