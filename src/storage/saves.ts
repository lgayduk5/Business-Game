// Save games in IndexedDB: one autosave per game, written as the player decides, plus three manual slots.
// Falls back to memory if IndexedDB is unavailable (private browsing on some devices).
//
// Two tabs can hold the same game. Every record carries a revision that only goes up, and a tab writes a game's
// autosave only over the revision it last read or wrote, so a tab left behind can neither overwrite nor rewind a game
// played on elsewhere (an Ironman game with it). The tab learns at once from the other one (BroadcastChannel), else
// when it is shown again (check), else at its next save; it is then told and stops (onMoved).
import { fromSaveFile, migrate, toSaveFile, turnLabel, type GameState } from '@engine';

export interface SaveMeta {
  slot: string; name: string; turn: number; when: number; label: string; industry: string; gameId: string;
  /** Goes up by one with every write of the record. */
  rev?: number;
  /** An Ironman game still in play: its autosave is its only save, so it is never cleared out for room. */
  keep?: boolean;
}
interface Rec extends SaveMeta { state: GameState }

const DB = 'going-concern';
const STORE = 'saves';
const AUTO_KEEP = 6;
let dbp: Promise<IDBDatabase | null> | null = null;
const memory = new Map<string, Rec>();
/** The revision of each game's autosave as this tab last read or wrote it. */
const revs = new Map<string, number>();
/** Games this tab has fallen behind on: saved since by another tab. */
const behind = new Set<string>();
const movedHooks: ((gameId: string) => void)[] = [];
/** Called with a game's id when another tab is found to have saved it since this one did (or loaded it). */
export const onMoved = (f: (gameId: string) => void) => movedHooks.push(f);
function moved(id: string) {
  if (behind.has(id)) return; // told once
  behind.add(id);
  for (const f of movedHooks) f(id);
}
// Other tabs of the game announce each autosave they write. Missing in a few older browsers: the revision check
// on every write still holds, the warning just comes later.
let channel: BroadcastChannel | null = null;
try {
  channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('going-concern:saves') : null;
  channel?.addEventListener('message', (e: MessageEvent<{ id?: string; rev?: number }>) => {
    const { id, rev } = e.data ?? {};
    if (id && typeof rev === 'number' && revs.has(id) && rev > revs.get(id)!) moved(id);
  });
  (channel as unknown as { unref?: () => void } | null)?.unref?.(); // Node (tests): do not hold the process open
} catch {
  channel = null;
}

function open(): Promise<IDBDatabase | null> {
  if (dbp) return dbp;
  dbp = new Promise((resolve) => {
    try {
      if (typeof indexedDB === 'undefined') return resolve(null);
      const req = indexedDB.open(DB, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'slot' });
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbp;
}
function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T | undefined> {
  return open().then((db) => new Promise((resolve) => {
    if (!db) return resolve(undefined);
    try {
      const t = db.transaction(STORE, mode);
      const r = fn(t.objectStore(STORE));
      // done once committed: a full disk fails the commit after the request itself has succeeded
      t.oncomplete = () => resolve(r.result);
      t.onabort = t.onerror = () => resolve(undefined);
    } catch {
      resolve(undefined);
    }
  }));
}

interface Wrote { kept: boolean; moved: boolean; rev: number; fresh: boolean }
/**
 * Write a record at one revision above the one it replaces, in a single transaction. With `base`, only over that
 * revision or an older one: a newer one was written by another tab, and nothing is written (`moved`). `kept` is false
 * if the browser did not keep it (storage full, or no IndexedDB: it then lives in memory until the page closes).
 */
function write(rec: Rec, base?: number): Promise<Wrote> {
  const inMemory = (): Wrote => {
    const was = memory.get(rec.slot);
    rec.rev = Math.max(was?.rev ?? 0, base ?? 0) + 1;
    memory.set(rec.slot, rec);
    return { kept: false, moved: false, rev: rec.rev, fresh: !was };
  };
  return open().then((db) => new Promise<Wrote>((resolve) => {
    if (!db) return resolve(inMemory());
    let failed = false;
    const fail = () => {
      if (!failed) resolve({ ...inMemory(), rev: 0 });
      failed = true;
    };
    try {
      const t = db.transaction(STORE, 'readwrite');
      const s = t.objectStore(STORE);
      const out: Wrote = { kept: true, moved: false, rev: 0, fresh: false };
      const get = s.get(rec.slot) as IDBRequest<Rec | undefined>;
      get.onsuccess = () => {
        const have = get.result?.rev ?? 0;
        out.fresh = !get.result;
        if (base !== undefined && have > base) {
          out.moved = true;
          return;
        }
        rec.rev = out.rev = Math.max(have, base ?? 0) + 1;
        s.put(rec);
        // commit now rather than when the browser gets round to it: the page may be about to close
        (t as IDBTransaction & { commit?: () => void }).commit?.();
      };
      t.oncomplete = () => {
        if (!out.moved) memory.set(rec.slot, rec);
        resolve(out);
      };
      t.onabort = t.onerror = fail;
    } catch {
      fail();
    }
  }));
}

/** What the saves list shows for a game kept in `slot`. */
export const metaOf = (slot: string, g: GameState): SaveMeta => ({
  slot, name: g.company.name, turn: g.turn, when: Date.now(), label: turnLabel(g.turn), industry: g.company.primary, gameId: g.id,
  keep: !!g.rules.ironman && (g.status === 'playing' || !!g.continued),
});
const meta = (slot: string, g: GameState): Rec => ({ ...metaOf(slot, g), state: JSON.parse(JSON.stringify(g)) as GameState });

/** False if the browser did not keep the save (storage full or unavailable): it then lasts only until the page closes. */
export async function saveTo(slot: string, g: GameState): Promise<boolean> {
  return (await write(meta(slot, g))).kept;
}
/**
 * Save the game in play: false if the browser did not keep it, 'moved' if another tab has saved this game since this
 * one last did (or loaded it). Nothing is written then: this tab has fallen behind and must stop playing it.
 */
export async function autosave(g: GameState): Promise<boolean | 'moved'> {
  if (behind.has(g.id)) return 'moved';
  const w = await write(meta('auto:' + g.id, g), revs.get(g.id));
  if (w.moved) {
    moved(g.id);
    return 'moved';
  }
  if (w.kept) {
    revs.set(g.id, w.rev);
    channel?.postMessage({ id: g.id, rev: w.rev });
  }
  // a game's first autosave makes room: the oldest games beyond the newest few go (rarely, so not on every save)
  if (w.fresh) {
    const autos = (await listSaves()).filter((x) => x.slot.startsWith('auto:') && !x.keep);
    for (const old of autos.slice(AUTO_KEEP)) await deleteSave(old.slot);
  }
  return w.kept;
}
/** False if another tab has saved this game since this one last did (onMoved is told too). */
export async function check(gameId: string): Promise<boolean> {
  if (!revs.has(gameId) || behind.has(gameId)) return !behind.has(gameId);
  const rec = await tx<Rec>('readonly', (s) => s.get('auto:' + gameId) as IDBRequest<Rec>);
  if (behind.has(gameId)) return false;
  if ((rec?.rev ?? 0) <= (revs.get(gameId) ?? 0)) return true;
  moved(gameId);
  return false;
}
async function listAll(): Promise<SaveMeta[]> {
  const all = ((await tx<Rec[]>('readonly', (s) => s.getAll() as IDBRequest<Rec[]>)) ?? [...memory.values()]) as Rec[];
  // records from before `keep` was kept: read it from the game
  return all.map(({ state, ...m }) => ({ ...m, keep: m.keep ?? (!!state?.rules?.ironman && (state.status === 'playing' || !!state.continued)) }))
    .sort((a, b) => b.when - a.when);
}
/** Saved games the player can load (rewind points are kept apart). */
export async function listSaves(): Promise<SaveMeta[]> {
  return (await listAll()).filter((x) => !x.slot.startsWith(RW));
}

// Rewind points: the game as it stood at the start of each of its last few quarters.
const RW = 'rw:';
/** Keep the start of this quarter for rewinding, and drop points too old (or, after a rewind, too new) to use. */
export async function snapshot(g: GameState, keep: number): Promise<void> {
  if (g.status !== 'playing' || behind.has(g.id)) return; // a tab left behind must not write its version of a quarter
  await saveTo(`${RW}${g.id}:${g.turn}`, g);
  for (const s of (await listAll()).filter((x) => x.slot.startsWith(RW))) {
    const [, id, turn] = s.slot.split(':');
    if (id === g.id ? Number(turn) <= g.turn - keep || Number(turn) > g.turn : Date.now() - s.when > 30 * 864e5) await deleteSave(s.slot);
  }
}
/** Rewind points for a game, newest first. */
export async function snapshots(gameId: string): Promise<{ slot: string; turn: number }[]> {
  return (await listAll()).filter((x) => x.slot.startsWith(`${RW}${gameId}:`)).map((x) => ({ slot: x.slot, turn: x.turn })).sort((a, b) => b.turn - a.turn);
}
export async function dropSnapshots(gameId: string): Promise<void> {
  for (const s of await snapshots(gameId)) await deleteSave(s.slot);
}
/** A copy of the saved game, or null if there is none or it cannot be read (damaged, or from a newer version). */
export async function loadFrom(slot: string): Promise<GameState | null> {
  const rec = (await tx<Rec>('readonly', (s) => s.get(slot) as IDBRequest<Rec>)) ?? memory.get(slot);
  try {
    // a copy: the record kept in memory (no IndexedDB) must not change as the loaded game is played
    const g = rec ? migrate(JSON.parse(JSON.stringify(rec.state)) as GameState) : null;
    // opening a game's autosave makes this tab the one that plays it on, from that revision
    if (g && slot === 'auto:' + g.id) {
      revs.set(g.id, rec!.rev ?? 0);
      behind.delete(g.id);
    }
    return g;
  } catch {
    return null;
  }
}
/**
 * Open a saved game to play. A slot is a moment kept to come back to: played on, it becomes a game of its own with an
 * autosave of its own, so the game's latest autosave is not replaced by an older one.
 */
export async function loadGame(slot: string): Promise<GameState | null> {
  const g = await loadFrom(slot);
  if (g && slot !== 'auto:' + g.id) g.id = newId();
  return g;
}
const newId = () => 'g' + Date.now().toString(36) + Math.floor(Math.random() * 1e6).toString(36);
export async function deleteSave(slot: string): Promise<void> {
  memory.delete(slot);
  await tx('readwrite', (s) => s.delete(slot));
}

/** Download the game as a .json save file. */
export function exportSave(g: GameState) {
  const blob = new Blob([JSON.stringify(toSaveFile(g))], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${g.company.name.replace(/[^\w-]+/g, '_')}-${turnLabel(g.turn).replace(' ', '')}.goingconcern.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}
/**
 * Read a save file chosen by the player. Throws a readable error if it is not one. The file replaces any autosave of
 * the same game here when it is next saved, even one written since in another tab: the player asked for this version.
 */
export async function importSave(file: Pick<File, 'text'>): Promise<GameState> {
  const g = fromSaveFile(await file.text());
  revs.delete(g.id);
  behind.delete(g.id);
  return g;
}
