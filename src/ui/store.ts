// App state, render loop, event delegation and the bridge to the engine worker.
import { pruneStale, runQuarters, type ActionResult, type Difficulty, type FounderId, type GameState, type IndustryId, type RegionId } from '@engine';
import { fmtLive, getTip, resetTips } from './kit';
import { saver } from '../storage/saver';
import { sfx } from '../audio';

export type Tab = 'hq' | 'map' | 'ops' | 'corp' | 'intel';
export interface Modal { kind: string; data?: any }
export interface Wizard { step: number; industry: IndustryId | ''; city: string; founder: FounderId; difficulty: Difficulty; name: string; seed: string; mode: 'standard' | 'sandbox' | 'scenario'; scenario?: string; sprint?: boolean; ironman?: boolean; /** the difficulty cards list every victory bar */ bars?: boolean }

export const ui = {
  g: null as GameState | null,
  screen: 'title' as 'title' | 'new' | 'game',
  tab: 'hq' as Tab,
  sub: {} as Record<string, string>,
  sel: {} as { office?: string; city?: string; region?: RegionId; rival?: number; stmt?: string },
  modal: null as Modal | null,
  wizard: null as Wizard | null,
  busy: '' as string,
  saves: [] as { slot: string; name: string; turn: number; when: number; label: string; industry: string; gameId: string }[],
};

/**
 * Close the open dialog. A dialog opened from another (a glossary entry from an event card's result, say) remembers
 * it in `data.back` and goes back to it, so a card that ended the game, or the next card waiting, is not lost.
 */
export function closeModal() {
  ui.modal = (ui.modal?.data?.back as Modal | undefined) ?? null;
}

type Handler = (d: DOMStringMap, el: HTMLElement) => void | Promise<void>;
/** Called when the player does something for the first time in a game (the tutorial ticks its checklist). */
export const markHooks: (() => void)[] = [];
/** Record that the player has done something (drives the tutorial checklist; saved with the game). */
export function mark(key: string) {
  if (ui.g && !ui.g.counters['tut:' + key]) {
    ui.g.counters['tut:' + key] = 1;
    if (ui.screen === 'game') persist.touch(ui.g); // goes with the next save
    for (const h of markHooks) h();
  }
}
const handlers: Record<string, Handler> = {};
/**
 * Saving the game in play (the saves screen supplies the write). A decision is saved at once, a slider a moment after
 * it stops moving (within a few seconds however long it moves), and whatever is waiting when the app is hidden or
 * closed: a reload, or a phone that kills the tab, loses nothing the player has seen.
 */
export const persist = saver<GameState>((g) => g.id);
// After these there is nothing to save. They only look (tabs, dialogs, the glossary, sound), and must not put off a
// save that is due; or they save the game themselves (a quarter before its report shows, a new or imported game).
const NO_SAVE = new Set([
  'tab', 'sub', 'corpGroup', 'stmt', 'chartLine', 'office', 'city', 'rival', 'menu', 'close', 'howTo', 'term', 'postmortem',
  'showOver', 'openEvent', 'reportDone', 'eventDone', 'askQuit', 'askBid', 'askClose', 'askLayoff', 'layoffN', 'layoffAll',
  'askFire', 'askDivision', 'loadMenu', 'saveMenu', 'delSlot', 'doDelSlot', 'saveSlot', 'export', 'loadSlot', 'sounds',
  'soundLevel', 'sfxTry', 'music', 'copyCode', 'gq', 'loanAmt', 'eqPct', 'buildAmt', 'scenarios', 'scenario', 'campaign',
  'chapterBrief', 'daily', 'movedOk',
  'endTurn', 'fastForward', 'import', 'quit', 'wzNext', 'dailyStart', 'startScenario', 'chapter',
]);
/** The game's dice (its rng state) as the handler running now began. */
let rolled: number | undefined;
/** The handler running now has saved the game with its outcome already (see reveal). */
let revealed = false;
/** Outcomes waiting for their save: input waits too (a few milliseconds). */
let holding = 0;
function dispatch(name: string, fn: Handler, d: DOMStringMap, el: HTMLElement, slider = false) {
  rolled = ui.g?.rng;
  revealed = false;
  void Promise.resolve(fn(d, el)).finally(() => {
    const g = ui.g;
    if (!g || ui.screen !== 'game' || revealed || NO_SAVE.has(name)) return;
    // a slider can wait for the player to stop moving it, unless it rolled the dice; anything else is saved now
    // (on the next tick: the screen updates first)
    persist.soon(g, slider && g.rng === rolled ? undefined : 0);
  });
}
/**
 * Show what the dice (or a card) decided once the game is saved with it, so that reloading the page cannot take it
 * back and try again: in Ironman above all. Nothing is shown if another tab has played the game on meanwhile.
 */
export function reveal(show: () => void): Promise<void> {
  const g = ui.g;
  if (!g) return Promise.resolve(show());
  revealed = true;
  holding++;
  // a write takes milliseconds; one the browser never finishes must not freeze the game
  const late = new Promise<boolean>((r) => setTimeout(() => r(true), 4000));
  return Promise.race([persist.now(g), late]).then((ok) => void (ok && show()), () => show()).finally(() => void holding--);
}
export const on = (name: string, fn: Handler) => (handlers[name] = fn);

let view: () => string = () => '';
export const setView = (v: () => string) => (view = v);
const hooks: (() => void)[] = [];
export const afterRender = (f: () => void) => hooks.push(f);

/**
 * A selector that finds "the same" control after a re-render: its tag plus every data-* attribute and
 * id, and its position among elements that match. Rendering replaces the whole app's HTML, so without
 * this a slider moved with the keyboard would lose focus after every step.
 */
function focusKey(el: HTMLElement, root: HTMLElement): { sel: string; idx: number } | null {
  if (el === document.body || !root.contains(el)) return null;
  const attrs = [...el.attributes].filter((a) => a.name.startsWith('data-') || a.name === 'id' || a.name === 'type');
  if (!attrs.length) return null;
  const sel = el.tagName.toLowerCase() + attrs.map((a) => `[${a.name}="${CSS.escape(a.value)}"]`).join('');
  const idx = [...root.querySelectorAll(sel)].indexOf(el);
  return idx < 0 ? null : { sel, idx };
}

export function render(keepScroll = true) {
  const root = document.getElementById('app')!;
  const y = window.scrollY;
  const modalEl = root.querySelector('.modal');
  const my = modalEl?.scrollTop ?? 0;
  const active = document.activeElement as HTMLElement | null;
  const fk = active ? focusKey(active, root) : null;
  const sel = active instanceof HTMLInputElement && active.type === 'text' ? [active.selectionStart, active.selectionEnd] : null;
  resetTips();
  hideTip();
  root.innerHTML = view();
  document.body.style.overflow = ui.modal ? 'hidden' : '';
  window.scrollTo(0, keepScroll ? y : 0);
  const m2 = root.querySelector('.modal');
  if (m2 && keepScroll) m2.scrollTop = my;
  if (fk) {
    const el = root.querySelectorAll<HTMLElement>(fk.sel)[fk.idx];
    if (el) {
      el.focus({ preventScroll: true });
      if (sel && el instanceof HTMLInputElement) el.setSelectionRange(sel[0], sel[1]);
    }
  }
  for (const h of hooks) h();
}

// ── toast
let toastTimer = 0;
export function toast(msg: string, bad = false) {
  // a red message always means "that did not go through": say so by ear too, softly
  if (bad) sfx.deny();
  document.querySelector('.toast')?.remove();
  const el = document.createElement('div');
  el.className = 'toast' + (bad ? ' bad' : '');
  el.setAttribute('role', 'status');
  el.textContent = msg;
  document.body.appendChild(el);
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => el.remove(), bad ? 4200 : 2800);
}
/** Run an engine action, tell the player what happened, re-render. An outcome the dice decided shows once saved. */
export function act(r: ActionResult, sound?: () => void) {
  if (ui.g) pruneStale(ui.g); // a card about an office just closed, or a rival just bought, no longer applies
  const show = () => {
    toast(r.msg, !r.ok);
    if (r.ok) sound?.();
    render();
  };
  if (ui.g && ui.g.rng !== rolled) void reveal(show);
  else show();
  return r.ok;
}

// ── tooltip popover (tap to open, tap anywhere to close)
let tipEl: HTMLElement | null = null;
export function hideTip() {
  tipEl?.remove();
  tipEl = null;
}
function showTip(target: HTMLElement) {
  hideTip();
  const el = document.createElement('div');
  el.className = 'tipbox';
  el.setAttribute('role', 'tooltip');
  el.innerHTML = getTip(Number(target.dataset.tip));
  document.body.appendChild(el);
  const r = target.getBoundingClientRect();
  const w = el.offsetWidth, h = el.offsetHeight;
  const left = Math.max(10, Math.min(window.innerWidth - w - 10, r.left + r.width / 2 - w / 2));
  const above = r.top - h - 8;
  el.style.left = left + 'px';
  el.style.top = (above > 8 ? above : Math.min(window.innerHeight - h - 8, r.bottom + 8)) + 'px';
  tipEl = el;
}

export function initEvents() {
  document.addEventListener('click', (e) => {
    const t = e.target as HTMLElement;
    const inTip = t.closest('.tipbox');
    const a = t.closest<HTMLElement>('[data-a]');
    if (inTip && !a) return;
    const tp = t.closest<HTMLElement>('[data-tip]');
    if (tp) {
      e.preventDefault();
      showTip(tp);
      sfx.tap();
      mark('tip');
      return;
    }
    hideTip();
    if (a && !(a as HTMLButtonElement).disabled) {
      // While a quarter resolves, and behind an open dialog, nothing can be pressed. The mouse cannot reach those
      // controls, but the keyboard can: focus stays on End quarter, so Enter played another quarter under the report.
      const modal = document.querySelector('#app .modal');
      if (ui.busy || holding || (modal && !modal.contains(a) && !inTip)) return;
      const fn = handlers[a.dataset.a!];
      mark('act:' + a.dataset.a);
      if (a.dataset.a === 'tab') mark('tab:' + a.dataset.v);
      if (a.dataset.a === 'sub') mark(`sub:${a.dataset.k}:${a.dataset.v}`);
      if (fn) dispatch(a.dataset.a!, fn, a.dataset, a);
      return;
    }
    if (t.classList.contains('scrim') && ui.modal && !ui.modal.data?.sticky) {
      closeModal();
      render();
    }
  });
  document.addEventListener('change', (e) => {
    const t = e.target as HTMLInputElement;
    const name = t.dataset?.c;
    if (ui.busy || holding) return; // the quarter's result replaces the game, so a change made now would be silently lost
    // nor behind a dialog: a slider keeps keyboard focus under it (and a tab stopped for another one must not play on)
    const modal = document.querySelector('#app .modal');
    if (modal && !modal.contains(t)) return;
    if (name) mark('act:' + name);
    if (name && handlers[name]) dispatch(name, handlers[name], { ...t.dataset, value: t.value } as DOMStringMap, t, true);
  });
  document.addEventListener('input', (e) => {
    const t = e.target as HTMLInputElement;
    if (t.type === 'range' && !ui.busy) sfx.slide(t); // no notches for a change the quarter's result will discard
    if (t.type === 'range' && t.dataset.fmt) {
      const out = t.parentElement?.querySelector('output');
      if (out) out.textContent = fmtLive(t.dataset.fmt, Number(t.value));
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      hideTip();
      if (ui.modal && !ui.modal.data?.sticky) {
        closeModal();
        render();
      }
    }
  });
  window.addEventListener('scroll', hideTip, { passive: true });
}

// ── engine worker: turns resolve off the main thread so the UI never stalls on a phone.
let worker: Worker | null = null;
let seq = 0;
type Run = ReturnType<typeof runQuarters>;
const pending = new Map<number, (r: Run) => void>();
function getWorker(): Worker | null {
  if (worker || typeof Worker === 'undefined') return worker;
  try {
    worker = new Worker(new URL('../worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = (e) => {
      pending.get(e.data.id)?.(e.data);
      pending.delete(e.data.id);
    };
    worker.onerror = () => {
      worker = null;
      for (const [, res] of pending) res({ state: ui.g!, n: -1, reason: 'error', starts: [] });
      pending.clear();
    };
  } catch {
    worker = null;
  }
  return worker;
}
/** Resolve quarters (in the worker when there is one). Rejects if the engine fails, leaving `g` as it was. */
export function runTurns(g: GameState, turns: number): Promise<Run> {
  const w = getWorker();
  // on a copy, as the worker does, so a quarter that fails part-way does not leave a half-played game to be saved
  const local = () => runQuarters(JSON.parse(JSON.stringify(g)) as GameState, turns);
  if (!w) return new Promise((resolve) => resolve(local()));
  return new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, (r) => {
      try {
        resolve(r.n < 0 ? local() : r);
      } catch (e) {
        reject(e);
      }
    });
    w.postMessage({ id, state: g, turns });
  });
}
