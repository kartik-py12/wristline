/** Per-IP handshake failure tracking: 5 failures in 10 minutes blocks the IP for 10 minutes. */
export class RateLimiter {
  private fails = new Map<string, number[]>();
  private blocked = new Map<string, number>();
  constructor(private maxFails = 5, private windowMs = 10 * 60_000, private blockMs = 10 * 60_000) {}

  isBlocked(ip: string): boolean {
    const until = this.blocked.get(ip);
    if (!until) return false;
    if (Date.now() > until) {
      this.blocked.delete(ip);
      return false;
    }
    return true;
  }

  fail(ip: string): void {
    const now = Date.now();
    const arr = (this.fails.get(ip) ?? []).filter((t) => now - t < this.windowMs);
    arr.push(now);
    this.fails.set(ip, arr);
    if (arr.length >= this.maxFails) {
      this.blocked.set(ip, now + this.blockMs);
      this.fails.delete(ip);
    }
    if (this.fails.size > 10_000) this.fails.clear();
  }
}
