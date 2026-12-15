/** Order work per session, serialize registry updates and protect Chrome's shared input focus. */

/** Reserve a FIFO slot. An expired waiter must not let its successor overtake the running task. */
async function enqueue(queue, key, task, budget) {
  const previous = queue.get(key);
  let release;
  const slot = new Promise((resolve) => { release = resolve; });
  const tail = previous ? previous.then(() => slot) : slot;
  queue.set(key, tail);
  try {
    if (previous) {
      if (budget) await budget.run("queue wait", () => previous);
      else await previous;
    }
    budget?.check();
    return await task();
  } finally {
    release();
    void tail.then(() => {
      if (queue.get(key) === tail) queue.delete(key);
    });
  }
}

/** Create an independent set of queues for the worker. Session work never owns the registry lock. */
export function createTaskScheduler() {
  const sessions = new Map();
  const locks = new Map();
  return {
    /** Include queued requests when selecting idle tabs for eviction. */
    busy(key) {
      return sessions.has(key);
    },
    /** Do not start an old request after the bridge reconnects on the same port. */
    session(state, name, task) {
      const key = `${state.port}:${String(name || "default")}`;
      const socket = state.socket;
      const queuedAt = performance.now();
      return enqueue(sessions, key, () => {
        if (state.socket !== socket || socket?.readyState !== WebSocket.OPEN) return;
        return task(queuedAt);
      }, state.budget);
    },
    /** Hold the registry only for ownership changes, never for navigation or rendering. */
    registry(task, budget) {
      return enqueue(locks, "registry", task, budget);
    },
    /** Only trusted input competes for focus. Page observation stays outside this queue. */
    input(task, budget) {
      return enqueue(locks, "input", task, budget);
    },
  };
}
