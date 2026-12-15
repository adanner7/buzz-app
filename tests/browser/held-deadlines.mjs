// A journey that deliberately holds reads must own their deadlines too. Start
// their normal durations on release, without pausing presence or other clocks.
export async function holdReadDeadlines(page) {
  // Node owns the broker's 20s upstream abort; the page owns the caller's
  // abort signal and reader timer at 10s. Cancellation must survive release.
  const timeout = AbortSignal.timeout;
  let upstream = [];
  AbortSignal.timeout = (ms) => {
    if (!upstream || ms !== 20_000) return timeout.call(AbortSignal, ms);
    const deadline = new AbortController();
    upstream.push(deadline);
    return deadline.signal;
  };
  const releaseNode = () => {
    for (const deadline of upstream ?? [])
      timeout
        .call(AbortSignal, 20_000)
        .addEventListener("abort", (event) =>
          deadline.abort(event.target.reason),
        );
    upstream = undefined;
  };
  try {
    await page.addInitScript(() => {
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      const schedule = window.setTimeout.bind(window);
      const clear = window.clearTimeout.bind(window);
      let deferred = new Map();
      const started = new Map();
      let next = -1;
      AbortSignal.timeout = (ms) => {
        if (!deferred || ms !== 10_000) return timeout(ms);
        const deadline = new AbortController();
        deferred.set(next--, () =>
          timeout(ms).addEventListener("abort", (event) =>
            deadline.abort(event.target.reason),
          ),
        );
        return deadline.signal;
      };
      window.setTimeout = (callback, ms, ...args) => {
        if (!deferred || ms !== 10_000) return schedule(callback, ms, ...args);
        const id = next--;
        deferred.set(id, () =>
          started.set(id, schedule(callback, ms, ...args)),
        );
        return id;
      };
      window.clearTimeout = (id) => {
        if (deferred?.delete(id)) return;
        clear(started.get(id) ?? id);
        started.delete(id);
      };
      window.__releaseReadDeadlines = () => {
        const held = deferred;
        deferred = undefined;
        for (const start of held?.values() ?? []) start();
      };
    });
  } catch (error) {
    releaseNode();
    AbortSignal.timeout = timeout;
    throw error;
  }
  return {
    async release() {
      releaseNode();
      if (!page.isClosed())
        await page.evaluate(() => window.__releaseReadDeadlines?.());
    },
    async restore() {
      try {
        await this.release();
      } finally {
        AbortSignal.timeout = timeout;
      }
    },
  };
}
