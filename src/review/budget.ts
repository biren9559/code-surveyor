/**
 * Shares one spending limit between agents that run at the same time. Each gets a
 * cap up front and returns what it didn't use, so together they can't pass the limit.
 * (An agent may finish the step it is on, so the total can end a few cents over.)
 */
export class Budget {
  readonly limit: number;
  private readonly slots: number;
  private spentUsd = 0;
  private held = 0;
  private active = 0;
  private waiting: (() => void)[] = [];

  constructor(limit: number, slots: number) {
    this.limit = limit;
    this.slots = slots;
  }

  get spent(): number {
    return this.spentUsd;
  }

  /** Waits for a useful share. Returns null when the money is gone. */
  async take(): Promise<number | null> {
    const enough = Math.min(0.5, this.limit / this.slots);
    for (;;) {
      const free = this.limit - this.spentUsd - this.held;
      const part = free / Math.max(1, this.slots - this.active);
      // With nobody else running, no more money will come back, so take all that is left.
      const share = part >= enough - 1e-9 ? part : this.active === 0 && free >= 0.05 ? free : null;
      if (share !== null) {
        this.held += share;
        this.active++;
        return share;
      }
      if (this.active === 0) return null;
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    }
  }

  giveBack(share: number, spent: number): void {
    this.held -= share;
    this.spentUsd += spent;
    this.active--;
    for (const wake of this.waiting.splice(0)) wake();
  }
}
