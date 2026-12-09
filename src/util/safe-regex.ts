import vm from "node:vm";

/**
 * Heuristic screen for catastrophic-backtracking shapes: a quantified group that itself contains
 * a quantifier, e.g. (a+)+, (.*)*, (a|aa)+. Not a proof of safety, so user patterns are also
 * executed under a wall-clock budget (see runWithBudget).
 */
export function looksUnsafeRegex(source: string): boolean {
  if (source.length > 500) return true;
  const nestedQuantifier = /\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)[+*]|\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)\{\d*,\d*\}/;
  if (nestedQuantifier.test(source)) return true;
  const repeatedAlternation = /\((?:[^()\\|]|\\.)+\|(?:[^()\\]|\\.)*\)[+*]/;
  return repeatedAlternation.test(source);
}

export const REGEX_BUDGET_MS = 50;

const scriptCache = new WeakMap<RegExp, vm.Script>();

/**
 * Runs `text.replace(re, replacement)` inside a vm context so a runaway regex is interrupted
 * after REGEX_BUDGET_MS. Returns null on timeout or error.
 */
export function replaceWithBudget(text: string, re: RegExp, replacement: string): string | null {
  try {
    let script = scriptCache.get(re);
    if (!script) {
      script = new vm.Script("text.replace(new RegExp(source, flags), replacement)");
      scriptCache.set(re, script);
    }
    const flags = re.flags.includes("g") ? re.flags : `${re.flags}g`;
    const ctx = vm.createContext({ text, source: re.source, flags, replacement });
    return script.runInContext(ctx, { timeout: REGEX_BUDGET_MS }) as string;
  } catch {
    return null;
  }
}
