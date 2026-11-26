/**
 * Serialises every action on one rollout (runner tick, Slack buttons, agent tools, approvals).
 * Halyard is a single process, so an in-process queue per rollout id is enough.
 * Not re-entrant: code already holding the lock must call the *Locked variants directly.
 */
const tails = new Map<number, Promise<unknown>>();

export function withRolloutLock<T>(id: number, fn: () => Promise<T>): Promise<T> {
  const prev = tails.get(id) ?? Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  const tail = run.catch(() => {});
  tails.set(id, tail);
  void tail.then(() => {
    if (tails.get(id) === tail) tails.delete(id);
  });
  return run;
}
