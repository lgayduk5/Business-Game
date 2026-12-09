// M4: options that set a flag nothing read carried only their downside. Every flag now does what its card says.
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import {
  CITY, EVENT, EVENTS, FLAGS, INV, INVESTMENTS, applyFx, drawEvents, endTurn, evalCond, flagLine, fxSummary, hasFlag, invSum, newGame,
  optionEV, queueEvent, refreshLoanOffers, resolveEvent, scaleS, setFlag, tempMod, type Cond, type GameState, type Office,
} from '../engine/src/index';
import { opts, play } from './helpers';

const clone = (g: GameState): GameState => JSON.parse(JSON.stringify(g));
const game = (over: Parameters<typeof opts>[0] = {}) => {
  const g = newGame(opts({ founder: 'heir', ...over }));
  g.settings.sandbox.noEvents = true; // only the cards a test queues
  return g;
};
const ctxOf = (o: Office) => ({ office: o.id, city: o.city, region: CITY[o.city].region, ind: o.ind });
const answer = (g: GameState, id: string, label: string, ctx = ctxOf(g.company.offices[0])) => {
  expect(queueEvent(g, id, ctx), id).toBe(true);
  const pe = g.queue.find((e) => e.id === id)!;
  const i = EVENT[id].opts.findIndex((o) => o.label === label);
  expect(i, `${id}: ${label}`).toBeGreaterThanOrEqual(0);
  return resolveEvent(g, pe.uid, i)!;
};
const modsOf = (g: GameState, kind: string) => g.mods.filter((m) => m.kind === kind && m.src === 'event').map((m) => m.pct);

// ── every flag set is read

/** `hasFlag(g, 'name')` in engine and UI code. */
const codeReads = (dir: string, out = new Set<string>()) => {
  for (const f of readdirSync(dir)) {
    const p = `${dir}/${f}`;
    if (statSync(p).isDirectory()) codeReads(p, out);
    else if (p.endsWith('.ts')) for (const m of readFileSync(p, 'utf8').matchAll(/hasFlag\(\w+, '(\w+)'\)/g)) out.add(m[1]);
  }
  return out;
};
// Investment flags that mark the investment for code reading the investment itself (its fx, risk or hook), not an event:
// nothing asks the flag, and nothing needs to.
const MARKERS = new Set(['green', 'intel', 'offshore', 'succession', 'taxScheme']);

describe('event flags', () => {
  const sets = new Map<string, string>();
  for (const e of EVENTS) for (const o of e.opts) for (const out of o.out) for (const f of out.fx ?? []) if (f[0] === 'flag') sets.set(f[1], e.id);
  for (const i of INVESTMENTS) if (i.flag) sets.set(i.flag, `investment ${i.id}`);
  const reads = new Set<string>();
  const cond = (c?: Cond) => [c?.flag, c?.notFlag].forEach((f) => f && reads.add(f));
  for (const e of EVENTS) {
    cond(e.cond);
    e.soften?.forEach((f) => reads.add(f));
    for (const o of e.opts) {
      cond(o.req);
      for (const out of o.out) if (out.boost?.[0] === 'flag') reads.add(String(out.boost[1]));
    }
  }
  for (const [name, d] of Object.entries(FLAGS)) if (d.fx) reads.add(name);
  for (const dir of ['engine/src', 'src']) codeReads(new URL(`../${dir}`, import.meta.url).pathname, reads);

  it('every flag an event or investment sets is read by a card, the engine or its standing effects', () => {
    const unread = [...sets].filter(([f]) => !reads.has(f) && !MARKERS.has(f)).map(([f, by]) => `${f} (set by ${by})`);
    expect(unread).toEqual([]);
  });
  it('every flag read is set somewhere, and the marker list holds only unread investment flags', () => {
    expect([...reads].filter((f) => !sets.has(f))).toEqual([]);
    for (const f of MARKERS) expect(sets.get(f), f).toMatch(/^investment /);
    for (const f of MARKERS) expect(reads.has(f), f).toBe(false);
  });
  it('every flag in the table is one something sets, and soften names only flags with an absorber', () => {
    for (const f of Object.keys(FLAGS)) expect(sets.has(f), f).toBe(true);
    for (const e of EVENTS) for (const f of e.soften ?? []) expect(FLAGS[f]?.absorbs, `${e.id} softens by ${f}`).toBeTruthy();
  });
  it('setting a flag tells the player what it does', () => {
    expect(flagLine('lean', 8)).toBe('−15% head-office costs for 8 quarters');
    expect(flagLine('university', 40)).toMatch(/hiring.*for 40 quarters/);
    expect(flagLine('controls')).toBe('Fraud cannot recur; a misstatement is less likely, and less likely to blow up from now on');
    expect(flagLine('bribed')).toBeNull(); // a mark on the record, not a benefit
    const g = game();
    expect(answer(g, 'energy_ppa', 'Bid a slice of your output', { ...ctxOf(g.company.offices[0]), ind: 'energy' }).effects).toContain('−0.5 pts on the spread of new loans for 24 quarters');
  });
});

// ── standing effects

describe('flags with standing effects', () => {
  it('cutting early in a recession trims head office 15% for two years', () => {
    const g = game();
    answer(g, 'recession_warning', 'Cut early');
    expect(invSum(g, 'overhead')).toBe(-15);
    g.turn += 7;
    expect(invSum(g, 'overhead')).toBe(-15);
    g.turn += 1;
    expect(invSum(g, 'overhead')).toBe(0);
  });
  it('a lean head office costs less, quarter by quarter', () => {
    const a = play(game(), 4);
    const b = clone(a);
    setFlag(b, 'lean', 8);
    endTurn(a);
    endTurn(b);
    const ga = (g: GameState) => g.company.quarters[g.company.quarters.length - 1].pnl.ga;
    expect(ga(b)).toBeLessThan(ga(a));
  });
  it('the university centre makes R&D and hiring 10% more effective', () => {
    const g = game({ industry: 'saas' });
    const o = g.company.offices[0];
    const before = { rd: invSum(g, 'rdEff'), hire: invSum(g, 'hirePool', o) };
    answer(g, 'university', 'Fund the centre');
    expect(invSum(g, 'rdEff') - before.rd).toBe(10);
    expect(invSum(g, 'hirePool', o) - before.hire).toBe(10);
    expect(hasFlag(g, 'university')).toBe(true);
  });
  it('migrating legacy systems makes the company 2% more productive for five years', () => {
    const g = game();
    answer(g, 'legacy_systems', 'Migrate now');
    expect(invSum(g, 'prod', g.company.offices[0])).toBe(2);
    g.turn += 20;
    expect(invSum(g, 'prod', g.company.offices[0])).toBe(0);
  });
  it('power-purchase contracts lower the spread lenders offer', () => {
    const a = play(game({ industry: 'energy' }), 4);
    const b = clone(a);
    setFlag(b, 'ppa', 24);
    refreshLoanOffers(a);
    refreshLoanOffers(b);
    const bank = (g: GameState) => g.loanOffers.filter((x) => x.spread > 0).map((x) => x.spread); // not the fixed-price lenders
    expect(bank(a).length).toBeGreaterThan(0);
    bank(b).forEach((s, i) => expect(s).toBeCloseTo(bank(a)[i] - 0.5, 6));
  });
});

// ── softened shocks

describe('soften: prepared companies take half the shock', () => {
  it('second sources halve a global supply shock, and the card says so', () => {
    const g = game({ industry: 'mfg' });
    const free = clone(g);
    setFlag(g, 'resilient', 40);
    const r = answer(g, 'global_supply', 'Buy whatever is available');
    answer(free, 'global_supply', 'Buy whatever is available');
    expect(modsOf(g, 'inputs')).toEqual([7.5]);
    expect(modsOf(free, 'inputs')).toEqual([15]);
    expect(r.effects).toContain('Second sources absorbed half the shock');
    expect(g.macro.commodity).toBe(free.macro.commodity); // a market-wide price move is not a shock to your supply
  });
  it('the dual-sourcing investment softens a broken machine', () => {
    const g = game({ industry: 'mfg' });
    g.company.investments.push({ def: 'dual_sourcing', state: 'active', age: 4, scope: 'corp' } as never);
    expect(hasFlag(g, 'resilient')).toBe(true);
    const free = clone(g);
    free.company.investments = [];
    const lost = (h: GameState) => modsOf(h, 'capacity').concat(modsOf(h, 'prod'));
    for (const h of [g, free]) answer(h, 'mfg_breakdown', EVENT.mfg_breakdown.opts[0].label);
    const [a, b] = [lost(g), lost(free)];
    expect(b.some((x) => x < 0)).toBe(true);
    expect(a).toEqual(b.map((x) => (x < 0 ? x / 2 : x)));
  });
  it('local supply halves a tariff, and qualifying a second manufacturer pays off at the next contamination', () => {
    const g = game({ industry: 'mfg' });
    setFlag(g, 'localised', 16);
    answer(g, 'tariff_war', 'Absorb it');
    expect(modsOf(g, 'inputs')).toEqual([5]);
    const b = game({ industry: 'biotech' });
    answer(b, 'bio_cmo', 'Qualify a second manufacturer');
    expect(modsOf(b, 'capacity')).toEqual([-20]); // the first time, you pay full price
    b.mods = [];
    const r = answer(b, 'bio_cmo', 'Wait for them to fix it');
    expect(modsOf(b, 'capacity')).toEqual([-20]);
    expect(r.effects).toContain('Second sources absorbed half the shock');
  });
  it('the bots count a softened shock as smaller', () => {
    const g = game({ industry: 'mfg' });
    queueEvent(g, 'global_supply', ctxOf(g.company.offices[0]));
    const pe = g.queue[0];
    const bare = optionEV(g, pe, 0);
    setFlag(g, 'resilient', 40);
    expect(optionEV(g, pe, 0)).toBeGreaterThan(bare);
  });
  it('dual sourcing says on its card what it does', () => {
    expect(fxSummary(INV.dual_sourcing).join(' · ')).toMatch(/supply shocks halved/);
    expect(fxSummary(INV.hedging).join(' · ')).toMatch(/price and currency shocks halved/);
  });
});

// ── contracts hold customers

describe('lock-in holds customers', () => {
  it('customers under contract leave half as fast when a newcomer floods the market', () => {
    const a = play(game(), 6);
    const o = a.company.offices[0];
    const b = clone(a);
    applyFx(a, [['special', 'fringeUp', 400]], ctxOf(o));
    applyFx(b, [['special', 'fringeUp', 400], ['hold', -50, 8, 'office']], ctxOf(o));
    expect(tempMod(b, 'hold', b.company.offices[0])).toBe(0.5);
    const s0 = o.share;
    endTurn(a);
    endTurn(b);
    const [la, lb] = [s0 - a.company.offices[0].share, s0 - b.company.offices[0].share];
    expect(la).toBeGreaterThan(0);
    expect(lb).toBeGreaterThan(0);
    expect(lb).toBeLessThan(la * 0.6);
  });
  it('the lock-in options show what they do', () => {
    const g = game();
    const r = answer(g, 'new_entrant', 'Lock customers in');
    expect(r.effects.some((e) => /share losses halved for 8 quarters/.test(e))).toBe(true);
    expect(modsOf(g, 'hold')).toEqual([-50]);
    expect(g.flags.lockin).toBeUndefined();
  });
});

// ── flags that change the cards you see

describe('flags that change later cards', () => {
  it('a certificate is not offered again while it holds, and helps close enterprise deals', () => {
    const g = game({ industry: 'saas' });
    g.turn = 10;
    expect(evalCond(g, EVENT.saas_cert.cond)).toBe(true);
    answer(g, 'saas_cert', 'Get certified');
    expect(evalCond(g, EVENT.saas_cert.cond)).toBe(false);
    const signs = EVENT.saas_enterprise.opts.flatMap((o) => o.out).filter((o) => o.boost?.[0] === 'flag' && o.boost[1] === 'certified');
    expect(signs.length).toBeGreaterThan(0);
  });
  it('cloud credits are not offered again while locked in; migrating off frees you', () => {
    const g = game({ industry: 'saas' });
    g.turn = 10;
    answer(g, 'saas_cloud_credits', 'Take the credits');
    expect(evalCond(g, EVENT.saas_cloud_credits.cond)).toBe(false);
    answer(g, 'saas_cloud_renewal', 'Migrate');
    expect(evalCond(g, EVENT.saas_cloud_credits.cond)).toBe(true);
    answer(g, 'saas_cloud_renewal', 'Pay it');
    expect(hasFlag(g, 'cloudLock')).toBe(true);
  });
  it('tightened controls end the fraud card and make the regulator likelier to believe you', () => {
    const g = game();
    g.turn = 12;
    g.company.offices[0].staff.ops.n += 40;
    expect(evalCond(g, EVENT.fraud.cond)).toBe(true);
    expect(EVENT.fraud.once).toBeUndefined(); // fraud can strike twice where nothing changed
    answer(g, 'fraud', 'Tighten controls everywhere');
    expect(hasFlag(g, 'controls')).toBe(true);
    expect(evalCond(g, EVENT.fraud.cond)).toBe(false);
  });
  it('a bribe can come back twice; a settled case does not reopen', () => {
    const g = game();
    setFlag(g, 'bribed');
    g.scheduled.push({ id: 'bribery_probe', turn: g.turn, ctx: {} }, { id: 'bribery_probe', turn: g.turn + 1, ctx: {} });
    drawEvents(g);
    expect(g.queue.map((e) => e.id)).toEqual(['bribery_probe']);
    resolveEvent(g, g.queue[0].uid, EVENT.bribery_probe.opts.findIndex((o) => o.label === 'Self-report and settle'));
    expect(hasFlag(g, 'bribed')).toBe(false);
    g.turn += 1;
    drawEvents(g);
    expect(g.queue).toEqual([]);
    expect(g.scheduled).toEqual([]);
  });
  it('a cartel you confessed to is not probed again; one still running is', () => {
    const g = game();
    setFlag(g, 'cartel');
    g.scheduled.push({ id: 'cartel_probe', turn: g.turn, ctx: {} });
    drawEvents(g);
    expect(g.queue.map((e) => e.id)).toEqual(['cartel_probe']);
    const h = game();
    h.scheduled.push({ id: 'cartel_probe', turn: h.turn, ctx: {} });
    drawEvents(h);
    expect(h.queue).toEqual([]);
  });
  it('bots see the bill behind a bribe and refuse it', () => {
    const g = play(game(), 4);
    queueEvent(g, 'bribe', ctxOf(g.company.offices[0]));
    const pe = g.queue.find((e) => e.id === 'bribe')!;
    const ix = (l: string) => EVENT.bribe.opts.findIndex((o) => o.label === l);
    // one card deep the probe costs more than the slow permit; ignoring it, paying looked cheapest
    expect(optionEV(g, pe, ix('Pay it'))).toBeLessThan(optionEV(g, pe, ix('Refuse')));
    expect(optionEV(g, pe, ix('Pay it'), 0)).toBeGreaterThan(optionEV(g, pe, ix('Refuse'), 0));
    expect(Math.abs(optionEV(g, pe, ix('Pay it')))).toBeLessThan(scaleS(g));
  });
});
