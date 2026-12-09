// Saving, loading, importing and exporting games; title-screen entries for scenarios and saves.
import { INDUSTRIES, CITIES, FOUNDERS, IND_LIST, hashSeed, turnLabel, type GameState } from '@engine';
import { esc } from '../kit';
import { act, on, persist, render, toast, ui } from '../store';
import { modals } from '../shell';
import { afterTurn, menuExtras } from './modals';
import { startHooks, titleExtras } from './title';
import { autosave, check, deleteSave, exportSave, importSave, listSaves, loadFrom, loadGame, metaOf, onMoved, saveTo } from '../../storage/saves';
import { sfx } from '../../audio';

const ago = (t: number) => {
  const m = Math.round((Date.now() - t) / 60000);
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
};
export async function refreshSaves() {
  ui.saves = await listSaves();
}

// The browser can refuse a save (storage full, or turned off in private browsing): say so, once, rather than
// let the player find the game gone when the page next opens. A moment late, not to hide what was just done.
const UNSAVED = 'This game could not be saved: the browser\'s storage is full or turned off. It will be lost when this page closes.';
let warned = false;
function kept(ok: boolean) {
  if (!ok && !warned) window.setTimeout(() => toast(UNSAVED, true), 1500);
  warned = !ok;
}

// The game in play is saved through persist (src/ui/store.ts): at once after a decision, a moment after a slider,
// every quarter before its report shows, when a game starts, and whatever is waiting when the app is hidden.
persist.write = async (g) => {
  const r = await autosave(g);
  if (r === 'moved') return false;
  kept(r);
  // the saves list keeps up without reading every save again: Continue offers the game as it now stands
  const m = metaOf('auto:' + g.id, g);
  ui.saves = [m, ...ui.saves.filter((s) => s.slot !== m.slot)];
  return true;
};
afterTurn.push(async (g) => void (await persist.now(g)));
startHooks.push(() => {
  if (ui.g) void persist.now(ui.g);
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') void persist.flush();
  else if (ui.g && ui.screen === 'game') void check(ui.g.id);
});
window.addEventListener('pagehide', () => void persist.flush());
// back from the browser's page cache: the game may have been played on elsewhere meanwhile
window.addEventListener('pageshow', (e) => {
  if (e.persisted && ui.g && ui.screen === 'game') void check(ui.g.id);
});
// Another tab has saved this game since this one did. Stop here rather than play on a copy that can no longer be
// saved (or, in Ironman, take back what was decided there).
onMoved((id) => {
  if (ui.g?.id !== id || ui.screen !== 'game' || ui.modal?.kind === 'moved') return;
  ui.modal = { kind: 'moved', data: { sticky: true } };
  render();
});
modals.moved = () => `<h2>This game was continued in another tab</h2>
  <p>This tab has stopped, so that the game goes on in one place only. Carry on in the other tab, or go back to the title to open the game here as it now stands.</p>
  <div class="row end"><button class="btn go" data-a="movedOk">Back to title</button></div>`;
on('movedOk', async () => {
  ui.modal = null;
  ui.screen = 'title';
  await refreshSaves();
  render(false);
});

titleExtras.push(() => {
  const last = ui.saves[0];
  return `${last ? `<button class="btn" data-a="loadSlot" data-slot="${esc(last.slot)}">Continue ${esc(last.name)}, ${esc(last.label)}</button>` : ''}
    ${ui.saves.length ? `<button class="btn" data-a="loadMenu">Load a game</button>` : ''}`;
});
// Ironman games keep one autosave and nothing else: no slots and no save files to restore from.
menuExtras.push((g) => (g && !g.rules.ironman ? `<button class="btn" data-a="saveMenu">Save to a slot</button><button class="btn" data-a="export">Export save file</button>` : '')
  + (g?.rules.ironman ? '<p class="small muted" style="margin:0">Ironman: this game saves itself, and only once.</p>' : '')
  + `<button class="btn" data-a="loadMenu">Load a game</button><label class="btn" style="cursor:pointer">Import save file<input type="file" accept=".json,application/json" data-c="import" hidden></label>`);

modals.load = () => `<div class="spread"><h2>Load a game</h2><button class="btn sm" data-a="close">Close</button></div>
  ${ui.saves.length ? `<div class="choices" style="grid-template-columns:1fr">${ui.saves.map((s) => `<div class="choice" style="display:flex;gap:10px;align-items:center;justify-content:space-between">
    <button class="linkish" style="text-align:left;text-decoration:none;flex:1" data-a="loadSlot" data-slot="${esc(s.slot)}"><b>${esc(s.name)}</b><span class="muted">${INDUSTRIES[s.industry as keyof typeof INDUSTRIES]?.name ?? ''}, ${esc(s.label)}. ${s.slot.startsWith('auto:') ? 'Autosave' : `Slot ${esc(s.slot.replace('slot', ''))}`}, ${ago(s.when)}.</span></button>
    <button class="btn sm danger" data-a="delSlot" data-slot="${esc(s.slot)}" aria-label="Delete ${esc(s.name)}">Delete</button></div>`).join('')}</div>` : '<p class="muted">No saved games yet. Games save themselves at the end of every quarter.</p>'}
  <p class="small muted" style="margin-top:12px">Saves live in this browser on this device. Export a save file to move a game to another device.</p>
  <label class="btn" style="cursor:pointer">Import save file<input type="file" accept=".json,application/json" data-c="import" hidden></label>`;

modals.saveSlots = (g) => `<div class="spread"><h2>Save to a slot</h2><button class="btn sm" data-a="close">Close</button></div>
  <p class="muted">The game also saves itself every quarter. Slots are for keeping a moment you might want to come back to.</p>
  <div class="choices" style="grid-template-columns:1fr">${[1, 2, 3].map((n) => {
    const s = ui.saves.find((x) => x.slot === 'slot' + n);
    return `<button class="choice" data-a="saveSlot" data-slot="slot${n}"><b>Slot ${n}</b><span class="muted">${s ? `${esc(s.name)}, ${esc(s.label)} — will be replaced` : 'Empty'}</span></button>`;
  }).join('')}</div>${g ? `<p class="small muted">Saving ${esc(g.company.name)} at ${turnLabel(g.turn)}.</p>` : ''}`;

/** Open a game: the HQ of a fresh or loaded company. */
export function enter(g: GameState) {
  ui.g = g;
  ui.screen = 'game';
  ui.tab = 'hq';
  ui.sub = {};
  ui.sel = {};
  ui.modal = null;
  render(false);
}
on('loadMenu', async () => {
  await refreshSaves();
  ui.modal = { kind: 'load' };
  render();
});
on('loadSlot', async (d) => {
  await persist.flush(); // the game being left keeps its last changes
  const g = await loadGame(d.slot!);
  if (!g) return toast('That save could not be read.', true);
  sfx.page();
  enter(g);
  toast(`Loaded ${g.company.name}, ${turnLabel(g.turn)}.`);
});
// one tap deleted a game for good, without asking (an Ironman game's only save among them)
on('delSlot', (d) => {
  const s = ui.saves.find((x) => x.slot === d.slot);
  ui.modal = { kind: 'confirm', data: { title: `Delete ${s ? s.name : 'this save'}?`, text: `${s ? `The ${s.slot.startsWith('auto:') ? 'autosave' : 'save'} at ${s.label}` : 'It'} is removed from this device for good.`, yes: 'Delete', act: 'doDelSlot', arg: d.slot } };
  render();
});
on('doDelSlot', async (d) => {
  await deleteSave(d.arg!);
  await refreshSaves();
  ui.modal = { kind: 'load' }; // back to the list: its pencil tap is the sound (a second one here doubled it)
  render();
});
on('saveMenu', async () => {
  await refreshSaves();
  ui.modal = { kind: 'saveSlots' };
  render();
});
on('saveSlot', async (d) => {
  if (ui.g!.rules.ironman) return;
  const ok = await saveTo(d.slot!, ui.g!);
  await refreshSaves();
  ui.modal = null;
  act(ok ? { ok, msg: `Saved to slot ${d.slot!.replace('slot', '')}.` } : { ok, msg: UNSAVED }, sfx.stamp);
});
on('export', () => {
  if (ui.g!.rules.ironman) return;
  exportSave(ui.g!);
  sfx.stamp();
  toast('Save file downloaded.');
});
on('import', async (_d, el) => {
  const file = (el as HTMLInputElement).files?.[0];
  if (!file) return;
  try {
    const g = await importSave(file);
    await persist.now(g);
    await refreshSaves();
    sfx.page();
    enter(g);
    toast(`Imported ${g.company.name}, ${turnLabel(g.turn)}.`);
  } catch (e) {
    toast((e as Error).message, true);
  }
});
// Seeded random start: industry, city and founder drawn from the seed.
on('surprise', () => {
  const w = ui.wizard!;
  const seed = Math.random().toString(36).slice(2, 8);
  let h = hashSeed(seed);
  const next = () => ((h = Math.imul(h ^ (h >>> 15), 2246822519) >>> 0), h / 4294967296);
  const ind = IND_LIST[Math.floor(next() * IND_LIST.length)];
  const cities = CITIES.filter((c) => c.ind[ind.id] >= 0.9);
  Object.assign(w, { industry: ind.id, city: cities[Math.floor(next() * cities.length)].id, founder: FOUNDERS[Math.floor(next() * FOUNDERS.length)].id, seed, step: 4 });
  sfx.dice();
  render(false);
});
// After an app update the page reloads; carry on with the game that was open.
void refreshSaves().then(async () => {
  let resume: string | null = null;
  try {
    resume = sessionStorage.getItem('gc:resume');
    sessionStorage.removeItem('gc:resume');
  } catch {
    resume = null;
  }
  const g = resume ? await loadFrom(resume) : null;
  if (g) {
    enter(g);
    toast('Updated to the latest version.');
  } else if (ui.screen === 'title') render(false);
});
