/** Share one absolute deadline across queues, Chrome calls and site adapters. */

/** Bound an already started operation. Detach, release and rollback use their own short limits. */
export async function boundedChrome(operation, ms, label, signal) {
  let cancel;
  let timer;
  try {
    return await Promise.race([
      operation,
      new Promise((_, reject) => {
        if (signal) {
          cancel = () => reject(signal.reason);
          if (signal.aborted) return cancel();
          signal.addEventListener("abort", cancel, { once: true });
        }
        if (Number.isFinite(ms)) {
          timer = setTimeout(() => {
            reject(new DOMException(`${label} timed out`, "TimeoutError"));
          }, Math.max(0, ms));
        }
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (cancel) signal.removeEventListener("abort", cancel);
  }
}

/** A request may end early on socket loss. Local limits never extend its original deadline. */
export class OperationBudget {
  /** Accept the Python bridge's epoch timestamp, including time already spent waiting. */
  constructor(deadline = Infinity, signal) {
    this.deadline = deadline;
    this.signal = signal;
  }

  /** Leave room for downstream work such as screenshots and serialization. */
  remaining(limit = Infinity, reserve = 0) {
    if (this.signal?.aborted) return 0;
    return Math.max(0, Math.min(limit, this.deadline - Date.now() - reserve));
  }

  /** Check immediately before irreversible steps, even after waiting for another session. */
  check() {
    this.signal?.throwIfAborted();
    if (this.remaining() <= 0) {
      throw new DOMException("browser interaction expired while waiting; take a fresh snapshot", "TimeoutError");
    }
  }

  /** Start work only while valid. Never use this to release a lock around a late native mutation. */
  async run(label, start, limit = Infinity) {
    this.check();
    return boundedChrome(start(), this.remaining(limit), label, this.signal);
  }

  /** Sleep only for the time still available and remove cancellation listeners when done. */
  async delay(ms) {
    this.check();
    const duration = this.remaining(ms);
    let timer;
    let cancel;
    try {
      await new Promise((resolve, reject) => {
        timer = setTimeout(resolve, duration);
        cancel = () => reject(this.signal.reason);
        this.signal?.addEventListener("abort", cancel, { once: true });
      });
    } finally {
      clearTimeout(timer);
      this.signal?.removeEventListener("abort", cancel);
    }
    this.check();
  }
}

/** Keep cancellation local to one socket. A replacement connection cannot cancel an old request. */
export function createRequestBudgets() {
  const active = new Map();
  let closed = false;
  return {
    /** Start the clock before entering any worker queue, including on older bridge builds. */
    async run(message, dispatch) {
      if (closed || !message.id || active.has(message.id)) return;
      const fallback = Math.max(65_000, (Number(message.args?.budgetMs) || 0) + 15_000);
      const deadline = Number.isFinite(message.deadline_ms) ? message.deadline_ms : Date.now() + fallback;
      const controller = new AbortController();
      active.set(message.id, controller);
      try {
        await dispatch(new OperationBudget(deadline, controller.signal));
      } finally {
        active.delete(message.id);
      }
    },
    /** Only cancel requests for which the bridge is no longer waiting. */
    cancel(id) {
      active.get(id)?.abort(new Error("Browser MCP request canceled"));
    },
    /** Release outstanding waits before another socket uses this port. */
    close() {
      closed = true;
      for (const controller of active.values()) {
        controller.abort(new Error("Browser MCP bridge disconnected"));
      }
      active.clear();
    },
  };
}
