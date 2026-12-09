/** Sliding-window limiter keyed by actor id (or client address for failed authentication). */
export class RateLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly perMinute: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** Returns true when the request is allowed and records it. */
  take(key: string): boolean {
    const t = this.now();
    const windowStart = t - 60_000;
    const list = (this.hits.get(key) ?? []).filter((x) => x > windowStart);
    if (list.length >= this.perMinute) {
      this.hits.set(key, list);
      return false;
    }
    list.push(t);
    this.hits.set(key, list);
    if (this.hits.size > 10_000) this.prune(windowStart);
    return true;
  }

  private prune(windowStart: number): void {
    for (const [k, list] of this.hits) {
      if (list.every((x) => x <= windowStart)) this.hits.delete(k);
    }
  }
}
