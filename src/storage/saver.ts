// When a game in play is written to storage: at once after a decision, a moment after a slider stops moving (and no
// later than a few seconds after the first move, however long the fiddling goes on), and on demand. Writes go one
// at a time, in the order asked for. Free of the DOM, so the timing can be tested headless.

export interface Saver<T> {
  /** Writes one item; resolves false if it may no longer be played here (moved on in another tab). Set by the app. */
  write: (x: T) => Promise<boolean>;
  /** Save `x` after `ms` with no further change, and no later than `max` after its first unsaved change. */
  soon(x: T, ms?: number): void;
  /** Save `x` at once (whatever was waiting for it goes too). Resolves once written. */
  now(x: T): Promise<boolean>;
  /** Save at once whatever is waiting, and settle every write under way (the page is hidden or closed, the player leaves). */
  flush(): Promise<boolean>;
  /** A change too small to save on its own (a tutorial tick): it goes with the next save of `x`. */
  touch(x: T): void;
}

export function saver<T>(key: (x: T) => string, wait = 700, max = 2500): Saver<T> {
  let pending: T | null = null; // changed since its last save began
  let first = 0; // when that first change was made
  let timer: ReturnType<typeof setTimeout> | undefined;
  let chain: Promise<unknown> = Promise.resolve();
  const s: Saver<T> = {
    write: () => Promise.resolve(true),
    soon(x, ms = wait) {
      due(x);
      clearTimeout(timer);
      timer = setTimeout(() => void (pending !== null && run(pending)), Math.max(0, Math.min(ms, first + max - Date.now())));
    },
    now: (x) => run(x),
    flush: () => (pending !== null ? run(pending) : chain.then(() => true)),
    touch: due,
  };
  function due(x: T) {
    // another game's changes (one just left) are saved before this one's start to wait
    if (pending !== null && key(pending) !== key(x)) void run(pending);
    if (pending === null) first = Date.now();
    pending = x;
  }
  function run(x: T): Promise<boolean> {
    // a newer state of the same game replaces the one waiting (after a quarter or a rewind, the old object is stale)
    if (pending !== null && key(pending) === key(x)) {
      pending = null;
      clearTimeout(timer);
    }
    const p = chain.then(() => s.write(x));
    chain = p.catch(() => undefined);
    return p;
  }
  return s;
}
