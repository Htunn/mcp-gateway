import { constants as fsc } from "node:fs";
import { mkdir, open, rename, rm, stat, truncate, chmod } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { dirname } from "node:path";
import type { AuditInput, AuditRecord, AuditSink } from "../core/types.js";
import { GENESIS_HASH, canonicalJson, sha256Hex } from "../util/canonical.js";
import { log } from "../util/log.js";

export interface FileAuditOptions {
  /** Default 100 MiB. */
  maxFileBytes?: number;
  /** Rotated files kept next to the active file. Default 10. */
  maxFiles?: number;
}

const DEFAULT_MAX_BYTES = 100 * 1024 * 1024;
const DEFAULT_MAX_FILES = 10;
const TAIL_BYTES = 256 * 1024;
const MAX_FIELD_CHARS = 8 * 1024;
const FLUSH_INTERVAL_MS = 100;

export function hashRecord(rec: Omit<AuditRecord, "hash">): string {
  return sha256Hex(canonicalJson(rec));
}

export class NullAuditSink implements AuditSink {
  readonly durable = false;
  async write(): Promise<void> {}
  healthy(): boolean {
    return true;
  }
  async close(): Promise<void> {}
}

/**
 * Append-only, hash-chained JSONL (ADR-004). Each record's hash covers its content and the
 * previous record's hash, so edits, deletions and reordering are detectable by verifyAuditLog().
 */
export class FileAuditSink implements AuditSink {
  readonly durable = true;
  private readonly maxBytes: number;
  private readonly maxFiles: number;
  private fh: FileHandle | undefined;
  private size = 0;
  private seq = 0;
  private prevHash = GENESIS_HASH;
  private ready: Promise<void> | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private ok = true;
  private syncedSeq = 0;
  private syncing: Promise<void> | undefined;
  private timer: NodeJS.Timeout | undefined;
  private closed = false;

  constructor(
    private readonly path: string,
    opts: FileAuditOptions = {},
  ) {
    this.maxBytes = opts.maxFileBytes ?? DEFAULT_MAX_BYTES;
    this.maxFiles = Math.max(1, opts.maxFiles ?? DEFAULT_MAX_FILES);
  }

  /** Opens the file and recovers the chain head. Called lazily; call it at startup to fail fast. */
  init(): Promise<void> {
    this.ready ??= this.open().catch((err: unknown) => {
      this.ready = undefined;
      throw err;
    });
    return this.ready;
  }

  healthy(): boolean {
    return this.ok && !this.closed;
  }

  write(input: AuditInput, opts: { sync: boolean }): Promise<void> {
    const task = this.queue.then(() => this.append(input));
    this.queue = task.catch(() => undefined);
    return task.then((seq) => (opts.sync ? this.syncUpTo(seq) : undefined));
  }

  /**
   * Group commit: concurrent callers that need durability share one fsync, and a caller resolves
   * only after an fsync that started after its record was written.
   */
  private async syncUpTo(seq: number): Promise<void> {
    while (this.syncedSeq < seq) {
      if (!this.syncing) {
        const fh = this.fh;
        const target = this.seq;
        this.syncing = (async () => {
          try {
            if (!fh) throw new Error("audit file is not open");
            await fh.sync();
            this.syncedSeq = Math.max(this.syncedSeq, target);
          } finally {
            this.syncing = undefined;
          }
        })();
      }
      await this.syncing;
    }
  }

  async close(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await this.queue.catch(() => undefined);
    await this.syncing?.catch(() => undefined);
    if (this.fh) {
      try {
        await this.fh.sync();
      } catch {
        // best effort on shutdown
      }
      await this.fh.close().catch(() => undefined);
      this.fh = undefined;
    }
    this.closed = true;
  }

  private async open(): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    await this.recoverTail();
    this.fh = await open(this.path, fsc.O_WRONLY | fsc.O_APPEND | fsc.O_CREAT, 0o600);
    await chmod(this.path, 0o600).catch(() => undefined);
    this.size = (await this.fh.stat()).size;
    this.syncedSeq = this.seq;
    if (!this.timer) {
      this.timer = setInterval(() => {
        if (this.syncedSeq < this.seq) void this.syncUpTo(this.seq).catch(() => undefined);
      }, FLUSH_INTERVAL_MS);
      this.timer.unref();
    }
  }

  /** Continues the existing chain; drops a trailing partial line left by a crash. */
  private async recoverTail(): Promise<void> {
    let size: number;
    try {
      size = (await stat(this.path)).size;
    } catch {
      return;
    }
    if (size === 0) return;
    const start = Math.max(0, size - TAIL_BYTES);
    const fh = await open(this.path, "r");
    let tail: string;
    try {
      const buf = Buffer.alloc(size - start);
      await fh.read(buf, 0, buf.length, start);
      tail = buf.toString("utf8");
    } finally {
      await fh.close();
    }
    if (!tail.endsWith("\n")) {
      const lastNl = tail.lastIndexOf("\n");
      const keep = lastNl === -1 ? start : start + Buffer.byteLength(tail.slice(0, lastNl + 1));
      await truncate(this.path, keep);
      tail = lastNl === -1 ? "" : tail.slice(0, lastNl + 1);
      log("warn", "audit: dropped a partial trailing record", { path: this.path });
    }
    const lines = tail.split("\n").filter(Boolean);
    const last = lines[lines.length - 1];
    if (!last) return;
    try {
      const rec = JSON.parse(last) as AuditRecord;
      if (typeof rec.seq !== "number" || typeof rec.hash !== "string") throw new Error("bad record");
      this.seq = rec.seq;
      this.prevHash = rec.hash;
    } catch {
      const moved = `${this.path}.corrupt-${Date.now()}`;
      await rename(this.path, moved);
      log("error", "audit: unreadable last record; moved aside and started a new chain", { moved });
    }
  }

  private async append(input: AuditInput): Promise<number> {
    try {
      await this.init();
      if (!this.fh) await this.reopen();
      const base: Omit<AuditRecord, "hash"> = {
        schema: 1,
        seq: this.seq + 1,
        ts: new Date().toISOString(),
        ...bound(input),
        prevHash: this.prevHash,
      };
      const rec: AuditRecord = { ...base, hash: hashRecord(base) };
      const line = `${JSON.stringify(rec)}\n`;
      const bytes = Buffer.byteLength(line);
      if (this.size > 0 && this.size + bytes > this.maxBytes) await this.rotate();
      const fh = this.fh as FileHandle;
      await fh.write(line);
      this.size += bytes;
      this.seq = rec.seq;
      this.prevHash = rec.hash;
      this.ok = true;
      return rec.seq;
    } catch (err) {
      this.ok = false;
      await this.fh?.close().catch(() => undefined);
      this.fh = undefined;
      this.ready = undefined;
      throw err;
    }
  }

  private async reopen(): Promise<void> {
    this.ready = undefined;
    await this.init();
  }

  private async rotate(): Promise<void> {
    await this.fh?.sync();
    this.syncedSeq = this.seq;
    await this.fh?.close();
    this.fh = undefined;
    await rm(`${this.path}.${this.maxFiles}`, { force: true });
    for (let i = this.maxFiles - 1; i >= 1; i--) {
      await rename(`${this.path}.${i}`, `${this.path}.${i + 1}`).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== "ENOENT") throw e;
      });
    }
    await rename(this.path, `${this.path}.1`);
    this.fh = await open(this.path, fsc.O_WRONLY | fsc.O_APPEND | fsc.O_CREAT, 0o600);
    this.size = 0;
  }
}

function bound(input: AuditInput): AuditInput {
  const out = { ...input };
  if (out.detail && out.detail.length > 500) out.detail = `${out.detail.slice(0, 500)}…`;
  if (out.args !== undefined) {
    const s = JSON.stringify(out.args) ?? "";
    if (s.length > MAX_FIELD_CHARS) out.args = { _truncated: true };
  }
  return out;
}
