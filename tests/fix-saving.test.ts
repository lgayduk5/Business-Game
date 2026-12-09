// Saving (review H3): decisions reach storage at once, not after the player pauses; an outcome is saved before it
// shows; and a second tab of the same game can neither overwrite nor rewind it. The browser check (answer a card,
// reload at once, the answer is kept) is in scripts/ui-smoke.mjs.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { newGame, toSaveFile, type GameState } from '../engine/src/index';
import { opts, play } from './helpers';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/**
 * Enough of IndexedDB for the storage module, shared by every "tab" given it. As in browsers, transactions run one at a
 * time in the order they were opened, a transaction commits once no request is left unanswered, and with `fail()` a
 * write's request succeeds but its transaction aborts (storage full).
 */
function fakeIndexedDB(fail: () => boolean = () => false) {
  const data = new Map<string, { slot: string; rev?: number; turn: number; state: GameState }>();
  const later = (f: () => void) => setTimeout(f, 0);
  let last: Promise<unknown> = Promise.resolve();
  const db = {
    transaction(_store: string, mode: string) {
      const t: Record<string, unknown> = {};
      const staged: (() => void)[] = [];
      let open = 0;
      let done = false;
      let finished!: () => void;
      const turn = last.then(() => new Promise<void>(later));
      last = turn.then(() => new Promise<void>((r) => (finished = r)));
      const call = (k: string) => (t[k] as (() => void) | undefined)?.();
      const settle = () => later(() => {
        if (open || done) return;
        done = true;
        if (mode === 'readwrite' && fail()) call('onabort');
        else {
          for (const c of staged) c();
          call('oncomplete');
        }
        finished();
      });
      const req = (result: () => unknown, commit?: () => void) => {
        const r: Record<string, unknown> = {};
        open++;
        void turn.then(() => later(() => {
          r.result = result();
          if (commit) staged.push(commit);
          (r.onsuccess as (() => void) | undefined)?.();
          if (!--open) settle();
        }));
        return r;
      };
      t.objectStore = () => ({
        put: (rec: { slot: string }) => { const c = structuredClone(rec); return req(() => rec.slot, () => data.set(rec.slot, c as never)); },
        get: (k: string) => req(() => structuredClone(data.get(k))),
        getAll: () => req(() => [...data.values()].map((x) => structuredClone(x))),
        delete: (k: string) => req(() => undefined, () => data.delete(k)),
      });
      void turn.then(settle); // one with no requests at all
      return t;
    },
  };
  return {
    data,
    open() {
      const r: Record<string, unknown> = { result: db };
      later(() => (r.onsuccess as () => void)());
      return r;
    },
  };
}

/** A browser tab: the storage module afresh (it keeps its database handle, memory and revisions at module level). */
async function tab(idb?: unknown, broadcast = false) {
  vi.resetModules();
  vi.stubGlobal('indexedDB', idb);
  if (!broadcast) vi.stubGlobal('BroadcastChannel', undefined); // the plain revision check, without the other tab's word
  const S = await import('../src/storage/saves');
  const told: string[] = [];
  S.onMoved((id) => told.push(id));
  return Object.assign(S, { told });
}
const auto = (g: GameState) => 'auto:' + g.id;

describe('two tabs of one game', () => {
  it('every save raises the revision, and a tab left behind cannot write over (or rewind) the game played on elsewhere', async () => {
    const idb = fakeIndexedDB();
    const A = await tab(idb);
    const B = await tab(idb);
    const g = newGame(opts({ seed: 'two-tabs', ironman: true }));
    expect(await A.autosave(g)).toBe(true);
    expect(await A.autosave(g)).toBe(true);
    expect(idb.data.get(auto(g))!.rev).toBe(2);
    // the second tab continues the game and answers on
    const b = (await B.loadFrom(auto(g)))!;
    play(b, 2);
    expect(await B.autosave(b)).toBe(true);
    expect(idb.data.get(auto(g))!.rev).toBe(3);
    // the first, still on its own copy, is refused, and told
    play(g, 1);
    expect(await A.autosave(g)).toBe('moved');
    expect(A.told).toEqual([g.id]);
    expect(idb.data.get(auto(g))!.turn).toBe(2);
    // nor does it write its version of the quarter as a rewind point
    await A.snapshot(g, 4);
    expect([...idb.data.keys()].some((k) => k.startsWith('rw:'))).toBe(false);
    // the tab that played on carries on saving
    play(b, 1);
    expect(await B.autosave(b)).toBe(true);
    expect(B.told).toEqual([]);
    // and the first can take the game up again by opening it afresh
    const a2 = (await A.loadFrom(auto(g)))!;
    expect(a2.turn).toBe(3);
    expect(await A.autosave(a2)).toBe(true);
    expect(await B.autosave(b)).toBe('moved');
  });

  it('two tabs saving the same revision at the same moment: one is kept, the other is told', async () => {
    const idb = fakeIndexedDB();
    const A = await tab(idb);
    const B = await tab(idb);
    const g = newGame(opts({ seed: 'race' }));
    await A.autosave(g);
    const b = (await B.loadFrom(auto(g)))!;
    play(g, 1);
    play(b, 2);
    const r = await Promise.all([A.autosave(g), B.autosave(b)]);
    expect(r.filter((x) => x === true)).toHaveLength(1);
    expect(r.filter((x) => x === 'moved')).toHaveLength(1);
    expect(idb.data.get(auto(g))!.turn).toBe(r[0] === true ? 1 : 2);
  });

  it('a tab brought back to the front finds out the game moved on while it was hidden', async () => {
    const idb = fakeIndexedDB();
    const A = await tab(idb);
    const B = await tab(idb);
    const g = newGame(opts({ seed: 'shown-again' }));
    await A.autosave(g);
    expect(await A.check(g.id)).toBe(true);
    const b = (await B.loadFrom(auto(g)))!;
    expect(await A.check(g.id)).toBe(true); // only opened there, not played: both may still go on
    await B.autosave(play(b, 1));
    expect(await A.check(g.id)).toBe(false);
    expect(A.told).toEqual([g.id]);
    expect(await B.check(g.id)).toBe(true);
  });

  it('with BroadcastChannel, a tab is told as soon as another saves the game', async () => {
    if (typeof BroadcastChannel !== 'function') return;
    const idb = fakeIndexedDB();
    const A = await tab(idb, true);
    const B = await tab(idb, true);
    const g = newGame(opts({ seed: 'broadcast' }));
    await A.autosave(g);
    const b = (await B.loadFrom(auto(g)))!;
    await B.autosave(play(b, 1));
    await vi.waitFor(() => expect(A.told).toEqual([g.id]));
    expect(await A.autosave(g)).toBe('moved');
    expect(B.told).toEqual([]);
  });

  it('a save file imported replaces the game in every tab: the player asked for that version', async () => {
    const idb = fakeIndexedDB();
    const A = await tab(idb);
    const B = await tab(idb);
    const g = newGame(opts({ seed: 'import' }));
    const file = JSON.stringify(toSaveFile(g));
    await A.autosave(play(g, 2));
    const imported = await B.importSave({ text: async () => file });
    expect(imported.id).toBe(g.id);
    expect(await B.autosave(imported)).toBe(true);
    expect(idb.data.get(auto(g))!.turn).toBe(0);
    expect(await A.autosave(g)).toBe('moved');
  });

  it('a save the browser fails to keep does not count as the newest: another tab still cannot be overwritten', async () => {
    let full = false;
    const idb = fakeIndexedDB(() => full);
    const A = await tab(idb);
    const B = await tab(idb);
    const g = newGame(opts({ seed: 'full' }));
    await A.autosave(g);
    const b = (await B.loadFrom(auto(g)))!;
    full = true;
    expect(await A.autosave(play(g, 1))).toBe(false);
    full = false;
    await B.autosave(play(b, 2));
    expect(await A.autosave(g)).toBe('moved');
    expect(idb.data.get(auto(g))!.turn).toBe(2);
  });

  it('without IndexedDB each tab keeps its games in memory, as before, and is never refused', async () => {
    const M = await tab(undefined);
    const N = await tab(undefined);
    const g = newGame(opts({ seed: 'memory' }));
    expect(await M.autosave(g)).toBe(false); // not kept past the page
    expect(await N.autosave(play(newGame(opts({ seed: 'memory' })), 3))).toBe(false);
    play(g, 2);
    expect(await M.autosave(g)).toBe(false);
    expect((await M.loadFrom(auto(g)))!.turn).toBe(2);
    expect(await M.check(g.id)).toBe(true);
    expect(M.told).toEqual([]);
    expect((await M.listSaves()).map((s) => s.turn)).toEqual([2]);
  });
});

describe('what a save keeps', () => {
  it('a seventh game clears out the oldest autosave, but never an unfinished Ironman game\'s only save', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const S = await tab(fakeIndexedDB());
    const iron = newGame(opts({ seed: 'iron-0', ironman: true }));
    const games = [iron, ...[1, 2, 3, 4, 5, 6, 7].map((i) => newGame(opts({ seed: 'game-' + i })))];
    for (const [i, g] of games.entries()) {
      vi.setSystemTime(1_000_000 + i * 60_000);
      await S.autosave(g);
    }
    const kept = (await S.listSaves()).map((s) => s.gameId);
    expect(kept).toContain(iron.id);
    expect(kept).not.toContain(games[1].id); // the oldest of the others
    expect(kept).toHaveLength(7); // six games, and the Ironman one besides
    // a finished Ironman game is cleared out like any other
    iron.status = 'lost';
    vi.setSystemTime(2_000_000);
    await S.autosave(iron);
    for (const i of [8, 9, 10, 11, 12, 13]) {
      vi.setSystemTime(2_000_000 + i * 60_000);
      await S.autosave(newGame(opts({ seed: 'game-' + i })));
    }
    expect((await S.listSaves()).map((s) => s.gameId)).not.toContain(iron.id);
  });

  it('loading an older slot and playing on keeps the game\'s latest autosave', async () => {
    const S = await tab(fakeIndexedDB());
    const g = play(newGame(opts({ seed: 'slot' })), 2);
    await S.saveTo('slot1', g);
    await S.autosave(play(g, 3));
    const back = (await S.loadGame('slot1'))!;
    expect(back.turn).toBe(2);
    expect(back.id).not.toBe(g.id); // a game of its own from here
    await S.autosave(play(back, 1));
    expect((await S.loadFrom(auto(g)))!.turn).toBe(5);
    expect((await S.loadFrom(auto(back)))!.turn).toBe(3);
    // an autosave opens as the same game
    expect((await S.loadGame(auto(g)))!.id).toBe(g.id);
  });
});

describe('when the game is saved', () => {
  type Item = { id: string; v: number };
  async function timed() {
    vi.useFakeTimers();
    vi.resetModules();
    const { saver } = await import('../src/storage/saver');
    const s = saver<Item>((x) => x.id);
    const wrote: string[] = [];
    s.write = async (x) => {
      wrote.push(`${x.id}${x.v}`);
      return true;
    };
    return { s, wrote, wait: (ms: number) => vi.advanceTimersByTimeAsync(ms) };
  }

  it('a slider is saved a moment after it stops, and every few seconds however long it keeps moving', async () => {
    const { s, wrote, wait } = await timed();
    const a = { id: 'a', v: 1 };
    s.soon(a);
    await wait(600);
    s.soon(a);
    await wait(600);
    expect(wrote).toEqual([]);
    await wait(100);
    expect(wrote).toEqual(['a1']);
    // moved every half second for ten seconds: never waits on the player going still
    for (let i = 0; i < 20; i++) {
      a.v = i;
      s.soon(a);
      await wait(500);
    }
    expect(wrote.length).toBeGreaterThanOrEqual(1 + 4);
  });

  it('a decision is saved at once; a newer state of the game replaces the one waiting; another game\'s waits for nothing', async () => {
    const { s, wrote, wait } = await timed();
    s.soon({ id: 'a', v: 1 }, 0);
    await wait(0);
    expect(wrote).toEqual(['a1']);
    s.soon({ id: 'a', v: 2 });
    await s.now({ id: 'a', v: 3 }); // the quarter's result: the state waiting is stale
    await wait(3000);
    expect(wrote).toEqual(['a1', 'a3']);
    s.soon({ id: 'a', v: 4 });
    s.soon({ id: 'b', v: 1 }); // another game opened: the first one's change is saved now, not lost
    await wait(0);
    expect(wrote).toEqual(['a1', 'a3', 'a4']);
    await wait(700);
    expect(wrote).toEqual(['a1', 'a3', 'a4', 'b1']);
  });

  it('a flush saves what is waiting, and settles once every write under way is done', async () => {
    const { s, wrote } = await timed();
    let release!: () => void;
    s.write = (x) => new Promise((r) => (release = () => r(!!wrote.push(`${x.id}${x.v}`))));
    const first = s.now({ id: 'a', v: 1 });
    s.touch({ id: 'a', v: 2 }); // a tutorial tick: goes with the next save
    let flushed = false;
    void s.flush().then(() => (flushed = true));
    await vi.advanceTimersByTimeAsync(10);
    release();
    await first;
    await vi.advanceTimersByTimeAsync(10);
    expect(flushed).toBe(false);
    release();
    await vi.advanceTimersByTimeAsync(10);
    expect(flushed).toBe(true);
    expect(wrote).toEqual(['a1', 'a2']);
    expect(await s.flush()).toBe(true); // nothing waiting
  });
});

/** Just enough of a page for the app's event handling: clicks and changes are fed in by name. */
function page() {
  const listen: Record<string, (e: unknown) => void> = {};
  const toasts: string[] = [];
  const node = (): Record<string, unknown> => ({
    style: {}, dataset: {}, classList: { contains: () => false }, setAttribute() {}, remove() {}, appendChild() {},
    querySelector: () => null, querySelectorAll: () => [], contains: () => false, closest: () => null, innerHTML: '', textContent: '',
  });
  const app = node();
  vi.stubGlobal('HTMLInputElement', class {});
  vi.stubGlobal('document', {
    addEventListener: (k: string, f: (e: unknown) => void) => (listen[k] = f), querySelector: () => null, getElementById: () => app,
    createElement: node, body: { ...node(), appendChild: (el: { textContent: string }) => toasts.push(el.textContent) }, activeElement: null,
  });
  vi.stubGlobal('window', {
    addEventListener() {}, scrollY: 0, scrollTo() {}, innerWidth: 800, innerHeight: 600,
    setTimeout: (f: () => void, ms: number) => setTimeout(f, ms), clearTimeout: (t: ReturnType<typeof setTimeout>) => clearTimeout(t),
  });
  const click = (a: string) => {
    const b: Record<string, unknown> = { ...node(), dataset: { a }, disabled: false };
    b.closest = (sel: string) => (sel === '[data-a]' ? b : null);
    listen.click({ target: b, preventDefault() {} });
  };
  const change = (c: string, value: string) => listen.change({ target: { dataset: { c }, value, type: 'range' } });
  return { click, change, toasts };
}

describe('the game screen saves', () => {
  async function game() {
    vi.useFakeTimers();
    vi.resetModules();
    const p = page();
    const store = await import('../src/ui/store');
    store.initEvents();
    store.ui.g = newGame(opts({ seed: 'screen', ironman: true }));
    store.ui.screen = 'game';
    const wrote: number[] = [];
    let answer: (ok: boolean) => void = () => undefined;
    let slow = false;
    store.persist.write = () => {
      wrote.push(Date.now());
      return slow ? new Promise((r) => (answer = r)) : Promise.resolve(true);
    };
    store.on('tab', () => undefined);
    store.on('price', () => void (store.ui.g!.counters.price = 1));
    store.on('build', () => void (store.ui.g!.counters.build = 1));
    store.on('poach', () => {
      store.ui.g!.rng = (store.ui.g!.rng + 1) >>> 0; // the dice are rolled
      store.act({ ok: true, msg: 'They said yes.' });
    });
    const t0 = Date.now();
    return { ...p, store, wrote: () => wrote.map((t) => t - t0), wait: (ms: number) => vi.advanceTimersByTimeAsync(ms), slow: () => (slow = true), answer: (ok: boolean) => answer(ok) };
  }

  it('looking around does not put off a save that is due, and a decision is saved at once', async () => {
    const s = await game();
    s.change('price', '1.05');
    for (let i = 0; i < 9; i++) {
      await s.wait(300);
      s.click('tab'); // switching tabs every 0.3 s used to restart the wait every time: nothing was saved
    }
    expect(s.wrote()).toEqual([700]);
    s.click('build');
    await s.wait(0);
    expect(s.wrote()).toEqual([700, 2700]);
  });

  it('an outcome the dice decided shows only once it is saved, and input waits meanwhile', async () => {
    const s = await game();
    s.slow();
    s.click('poach');
    await s.wait(50);
    expect(s.wrote()).toHaveLength(1);
    expect(s.toasts).toEqual([]); // not yet: a reload now would find the game as before the roll, outcome unseen
    s.click('build');
    await s.wait(50);
    expect(s.store.ui.g!.counters.build).toBeUndefined();
    s.answer(true);
    await s.wait(0);
    expect(s.toasts).toEqual(['They said yes.']);
    await s.wait(1000);
    expect(s.wrote()).toHaveLength(1); // saved once, not again after the handler
    // played on in another tab meanwhile: the outcome is never shown here
    s.click('poach');
    await s.wait(0);
    s.answer(false);
    await s.wait(10);
    expect(s.toasts).toEqual(['They said yes.']);
  });
});
