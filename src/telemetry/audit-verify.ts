import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import type { AuditRecord } from "../core/types.js";
import { GENESIS_HASH } from "../util/canonical.js";
import { hashRecord } from "./audit-logger.js";

export type VerifyResult =
  | {
      ok: true;
      records: number;
      firstPrevHash: string;
      lastHash: string;
      lastSeq: number;
      /** traceIds with an intent record and no result record (crash or lost result). */
      orphans: string[];
    }
  | { ok: false; seq: number; line: number; reason: string };

export interface VerifyOptions {
  /** When set, the first record's prevHash must equal this (used to chain rotated files). */
  expectedPrevHash?: string;
  expectedFirstSeq?: number;
}

/** Recomputes the hash chain of one audit file. Reports the first bad record. */
export async function verifyAuditLog(path: string, opts: VerifyOptions = {}): Promise<VerifyResult> {
  const rl = createInterface({ input: createReadStream(path, { encoding: "utf8" }), crlfDelay: Infinity });
  let prev: string | undefined = opts.expectedPrevHash;
  let seq: number | undefined = opts.expectedFirstSeq === undefined ? undefined : opts.expectedFirstSeq - 1;
  let firstPrevHash = GENESIS_HASH;
  let count = 0;
  let line = 0;
  const pending = new Set<string>();
  try {
    for await (const text of rl) {
      line++;
      if (text.trim() === "") return { ok: false, seq: seq === undefined ? 0 : seq + 1, line, reason: "blank line" };
      let rec: AuditRecord;
      try {
        rec = JSON.parse(text) as AuditRecord;
      } catch {
        return { ok: false, seq: seq === undefined ? 0 : seq + 1, line, reason: "unparseable record" };
      }
      if (typeof rec.seq !== "number" || typeof rec.hash !== "string" || typeof rec.prevHash !== "string") {
        return { ok: false, seq: rec.seq ?? 0, line, reason: "malformed record" };
      }
      if (count === 0) firstPrevHash = rec.prevHash;
      if (seq !== undefined && rec.seq !== seq + 1) {
        return { ok: false, seq: rec.seq, line, reason: `sequence gap (expected ${seq + 1})` };
      }
      if (prev !== undefined && rec.prevHash !== prev) {
        return { ok: false, seq: rec.seq, line, reason: "prevHash does not match previous record" };
      }
      const { hash, ...rest } = rec;
      if (hashRecord(rest) !== hash) return { ok: false, seq: rec.seq, line, reason: "hash mismatch (record altered)" };
      if (rec.phase === "intent") pending.add(rec.traceId);
      else pending.delete(rec.traceId);
      prev = hash;
      seq = rec.seq;
      count++;
    }
  } finally {
    rl.close();
  }
  return { ok: true, records: count, firstPrevHash, lastHash: prev ?? GENESIS_HASH, lastSeq: seq ?? 0, orphans: [...pending] };
}

/** Verifies rotated files given oldest to newest, checking continuity across them. */
export async function verifyAuditChain(paths: string[]): Promise<VerifyResult> {
  let expected: string | undefined;
  let expectedSeq: number | undefined;
  let total = 0;
  let last: Extract<VerifyResult, { ok: true }> | undefined;
  const orphans = new Set<string>();
  for (const p of paths) {
    const opts: VerifyOptions = {};
    if (expected !== undefined) opts.expectedPrevHash = expected;
    if (expectedSeq !== undefined) opts.expectedFirstSeq = expectedSeq;
    const res = await verifyAuditLog(p, opts);
    if (!res.ok) return res;
    total += res.records;
    res.orphans.forEach((o) => orphans.add(o));
    if (res.records > 0) {
      expected = res.lastHash;
      expectedSeq = res.lastSeq + 1;
      last = res;
    }
  }
  return {
    ok: true,
    records: total,
    firstPrevHash: GENESIS_HASH,
    lastHash: last?.lastHash ?? GENESIS_HASH,
    lastSeq: last?.lastSeq ?? 0,
    orphans: [...orphans],
  };
}
