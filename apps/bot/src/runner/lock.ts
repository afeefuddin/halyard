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

const flagTails = new Map<string, Promise<unknown>>();

/**
 * Serialises "decide whether a flag is free, then act" between rollout start and approved Flagsmith writes,
 * so a write can't slip in between start's checks and its row being recorded (and vice versa).
 */
export function withFlagLock<T>(flag: string, fn: () => Promise<T>): Promise<T> {
  const key = flag.toLowerCase();
  const prev = flagTails.get(key) ?? Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  const tail = run.catch(() => {});
  flagTails.set(key, tail);
  void tail.then(() => {
    if (flagTails.get(key) === tail) flagTails.delete(key);
  });
  return run;
}
