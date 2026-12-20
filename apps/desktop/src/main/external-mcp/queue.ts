// A cancelled waiter never reserves a slot. Release hands the slot to the oldest waiter.
export class Slots {
  private pending = new Set<() => void>();
  constructor(private free: number) {}
  acquire(signal: AbortSignal): Promise<() => void> {
    return new Promise((resolve, reject) => {
      const abort = () => {
        this.pending.delete(grant);
        reject(signal.reason);
      };
      const grant = () => {
        signal.removeEventListener("abort", abort);
        this.pending.delete(grant);
        this.free--;
        let released = false;
        resolve(() => {
          if (released) return;
          released = true;
          this.free++;
          this.pending.values().next().value?.();
        });
      };
      if (signal.aborted) return abort();
      if (this.free > 0) return grant();
      this.pending.add(grant);
      signal.addEventListener("abort", abort, { once: true });
    });
  }
  get idle() {
    return !this.pending.size;
  }
}
