// Four items the bug audit left open and the December review found still open (REVIEW_2026-12.md, M6): the staffing
// hint after a hiring wave, a fund's stake in a rival bought into its plant, bought revenue read as growth by the
// valuation, and the lenders' fee left out of what an office or a financed build was said to cost you.
import { beforeAll, describe, expect, it, vi } from 'vitest';
import {
  ASSET_LOAN_FEE, CITIES, INDUSTRIES, PLANT_STAKE, SPECIALS, absorbIntoPlayer, acquireTarget, bidForRival, bidFunds, bidPrice, bidCash, endTurn,
  equityOf, expandCapacity, expandFunding, fundsShare, growthOf, likeForLike, localPrice, marketUnits, money, netIncome, newGame, openOffice,
  openOfficeCost, openOfficeFinancing, openOfficeOwnCash, opsNeed, outcomeCash, plantFairValue, spawnTarget, staffingHint, totalAssets,
  totalLiabilities, type GameState, type IndustryId, type Office, type Rival,
} from '../engine/src/index';
import { opts, play } from './helpers';

const cityFor = (ind: IndustryId) => CITIES.filter((c) => c.ind[ind] >= 1).sort((a, b) => a.id.localeCompare(b.id))[0].id;
/** Assets less liabilities less equity, with this quarter's profit not yet closed into retained earnings. */
const imbalance = (g: GameState) => totalAssets(g.company.books) - totalLiabilities(g.company.books) - equityOf(g.company.books) - netIncome(g.company.pnl);
/** Fresh capital, booked so the quarter's statements still tie out. */
function fund(g: GameState, add: number) {
  for (const b of [g.company.books, g.company.open]) {
    b.cash += add;
    b.paidIn += add;
  }
}
const quiet = (g: GameState) => {
  g.queue = [];
  endTurn(g);
  g.queue = [];
};

describe('the staffing hint asks for a settled team', () => {
  /** An office whose last quarter had half its operations team new, with no one hired since. */
  function afterHiringWave(ind: IndustryId = 'mfg') {
    const g = play(newGame(opts({ industry: ind, city: cityFor(ind), seed: 'hint-wave' })), 8);
    const o = g.company.offices[0];
    const ops = o.staff.ops;
    for (const s of Object.values(o.staff)) s.reqs = 0;
    o.autoBackfill = false;
    ops.fresh = Math.floor(ops.n / 2);
    quiet(g);
    return { g, o };
  }

  it('after a hiring wave it leaves out the new-hire slowdown that is already over', () => {
    // the audit's case: mfg asked for 16 operators where 12 were needed, because last quarter's productivity still
    // carried the slowdown of people who joined the quarter before
    const { g, o } = afterHiringWave();
    const l = o.last!;
    expect(l.prodParts['New-hire ramp']).toBeLessThan(0.8);
    expect(o.staff.ops.fresh).toBe(0);
    const { units, perHead } = opsNeed(g, o);
    const old = Math.ceil(units / (perHead * l.prodMult));
    const settled = Math.ceil(units / ((perHead * l.prodMult) / l.prodParts['New-hire ramp']));
    const hint = staffingHint(g, o).ops;
    expect(Math.abs(hint - settled)).toBeLessThanOrEqual(1);
    expect(hint).toBeLessThan(old * 0.85);
  });

  it('is read-only: asking for it changes nothing and draws no random numbers', () => {
    const { g, o } = afterHiringWave();
    const before = JSON.stringify(g);
    staffingHint(g, o);
    opsNeed(g, o);
    expect(JSON.stringify(g)).toBe(before);
  });

  it('a dip that is over before a new hire is up to speed does not ask for more people; a lasting one does', () => {
    const { g, o } = afterHiringWave();
    const base = opsNeed(g, o);
    // two quarters of a strike-like dip: gone by the time anyone hired now works at full speed
    g.mods.push({ kind: 'prod', pct: -20, until: g.turn + 1, office: o.id, src: 'test' });
    const dip = opsNeed(g, o);
    expect(dip.prod.now).toBeCloseTo(base.prod.now * 0.8, 9);
    expect(dip.prod.settled).toBeCloseTo(base.prod.settled, 9);
    expect(dip.ops).toBe(base.ops);
    // three years of it is how the office will work
    g.mods.push({ kind: 'prod', pct: -20, until: g.turn + 11, office: o.id, src: 'test' });
    const lasting = opsNeed(g, o);
    expect(lasting.prod.settled).toBeCloseTo(base.prod.settled * 0.8, 9);
    expect(lasting.ops).toBeGreaterThan(base.ops);
  });

  it('integration that ends within two quarters is left out, a longer one is not', () => {
    const { g, o } = afterHiringWave();
    const base = opsNeed(g, o).prod.settled;
    o.integration = 2;
    expect(opsNeed(g, o).prod.settled).toBeCloseTo(base, 9);
    o.integration = 4;
    expect(opsNeed(g, o).prod.settled).toBeCloseTo(base * 0.9, 9);
  });
});

describe('the lenders’ fee counts in what you can afford', () => {
  it('opening an office with the plant financed: the fee is part of your own money, so it never leaves you overdrawn', () => {
    const g = play(newGame(opts({ industry: 'energy', city: cityFor('energy'), seed: 'fee-open' })), 2);
    const c = g.company;
    const city = CITIES.find((x) => x.ind.energy >= 1 && x.id !== c.home && (g.discovered[x.id] ?? 0) >= 1)!.id;
    const cost = openOfficeCost(g, city, 'energy');
    const lent = openOfficeFinancing(g, city, 'energy');
    const own = openOfficeOwnCash(g, city, 'energy', true);
    expect(own).toBeCloseTo(cost.total - lent + lent * ASSET_LOAN_FEE, 6);
    expect(openOfficeOwnCash(g, city, 'energy')).toBeCloseTo(cost.total, 6);
    // the old check: the cost less the loan, which the fee then overdrew
    fund(g, cost.total - lent - c.books.cash);
    const r = openOffice(g, city, 'energy', true);
    expect(r.ok).toBe(false);
    expect(r.msg).toContain(money(own));
    fund(g, own - c.books.cash);
    expect(openOffice(g, city, 'energy', true).ok).toBe(true);
    expect(c.books.cash).toBeGreaterThanOrEqual(-1e-6);
  });

  it('a financed build: the same', () => {
    const g = play(newGame(opts({ industry: 'energy', city: cityFor('energy'), seed: 'fee-build' })), 2);
    const c = g.company;
    const o = c.offices[0];
    const f = expandFunding(g, o, 200, true);
    expect(f.fee).toBeCloseTo(f.lent * ASSET_LOAN_FEE, 6);
    expect(f.own).toBeCloseTo(f.cost - f.lent + f.fee, 6);
    fund(g, f.cost - f.lent - c.books.cash);
    const r = expandCapacity(g, o.id, 200, true);
    expect(r.ok).toBe(false);
    expect(r.msg).toContain(money(f.own));
    fund(g, f.own - c.books.cash);
    expect(expandCapacity(g, o.id, 200, true).ok).toBe(true);
    expect(c.books.cash).toBeGreaterThanOrEqual(-1e-6);
  });
});

describe('a fund that part-owns your plant pays its share of a rival office bought into it', () => {
  /** An energy company whose home plant is 49% fund-owned, with a rival that runs a plant in the same city. */
  function setup(seed: string) {
    const g = play(newGame(opts({ industry: 'energy', city: cityFor('energy'), seed })), 3);
    const c = g.company;
    const o = c.offices[0];
    o.minority = PLANT_STAKE;
    const r = g.rivals.find((x) => x.alive && x.offices.some((ro) => ro.ind === 'energy'))!;
    const ro = r.offices.find((x) => x.ind === 'energy' && x.city === o.city) ?? r.offices.find((x) => x.ind === 'energy')!;
    ro.city = o.city;
    ro.share = Math.max(ro.share, 0.05);
    return { g, c, o, r, ro };
  }

  it('the distressed-rival card: the fund pays 49% of the price, and the card shows it', () => {
    // the audit's probe: the fund's payouts rose from $0.82M to $1.06M over 8 quarters after a $0.69M purchase it paid nothing towards
    const { g, c, o, r, ro } = setup('fund-card');
    fund(g, 50e6);
    const ctx = { rival: r.id, city: ro.city };
    const price = Math.min(c.books.cash * 0.8, ro.share * marketUnits(g, ro.city, ro.ind) * localPrice(g, ro.city, ro.ind) * 2.5);
    const shown = outcomeCash(g, ctx, { text: '', fx: [['special', 'buyRivalOffice']] });
    expect(-shown.spend).toBeCloseTo(price, 0);
    expect(shown.finance).toBeCloseTo(price * PLANT_STAKE, 0);
    const cash = c.books.cash, eqIn = c.cfTags.eqIn, off = imbalance(g);
    const text = SPECIALS.buyRivalOffice(g, ctx, 0);
    expect(text).toContain('paid by the plant’s fund');
    expect(cash - c.books.cash).toBeCloseTo(price * (1 - PLANT_STAKE), 0);
    expect(c.cfTags.eqIn - eqIn).toBeCloseTo(price * PLANT_STAKE, 0);
    expect(o.minority).toBe(PLANT_STAKE);
    expect(Math.abs(imbalance(g) - off)).toBeLessThan(1);
    endTurn(g);
    expect(Math.abs(c.quarters[c.quarters.length - 1].check.bs)).toBeLessThan(1);
  });

  it('a bid: the funds pay their share of the offices joining their plants, split by sales, and the cash check counts it', () => {
    const { g, c, r, ro } = setup('fund-bid-1'); // a seed on which the friendly bid goes through
    r.relation = 100;
    r.distress = 2;
    const price = bidPrice(g, r, false);
    const paid = price + Math.max(0, r.debt) * 0.5;
    const funds = bidFunds(g, r, price);
    const sales = (x: Rival['offices'][number]) => x.share * marketUnits(g, x.city, x.ind) * localPrice(g, x.city, x.ind);
    const all = r.offices.reduce((s, x) => s + sales(x), 0);
    expect(funds).toBeCloseTo(PLANT_STAKE * paid * (sales(ro) / all), 0);
    expect(funds).toBeGreaterThan(0);
    // exactly enough cash for your part: the old check asked for all of it
    fund(g, bidCash(g, price) - funds + price * 0.01 - c.books.cash);
    const eqIn = c.cfTags.eqIn;
    const res = bidForRival(g, r.id, false);
    expect(res.ok, res.msg).toBe(true);
    expect(c.cfTags.eqIn - eqIn).toBeCloseTo(funds, 0);
    expect(c.books.cash).toBeGreaterThanOrEqual(-1);
    endTurn(g);
    expect(Math.abs(c.quarters[c.quarters.length - 1].check.bs)).toBeLessThan(1);
  });

  it('a merger paid in shares: the fund pays its share in cash, and the card says so', () => {
    const { g, c, r } = setup('fund-merge');
    const paid = Math.max(r.valuation, plantFairValue(r.offices));
    const funds = fundsShare(g, r.offices, paid);
    expect(funds).toBeGreaterThan(0);
    expect(outcomeCash(g, { rival: r.id }, { text: '', fx: [['special', 'mergeRival']] }).finance).toBeCloseTo(funds, 0);
    const cash = c.books.cash, off = imbalance(g);
    SPECIALS.mergeRival(g, { rival: r.id }, 0);
    expect(c.books.cash - cash).toBeCloseTo(funds, 0);
    expect(Math.abs(imbalance(g) - off)).toBeLessThan(1);
  });

  it('nothing changes where no fund owns part of the plant', () => {
    const { g, o, r } = setup('fund-none');
    o.minority = undefined;
    expect(bidFunds(g, r, bidPrice(g, r, false))).toBe(0);
    const eqIn = g.company.cfTags.eqIn;
    absorbIntoPlayer(g, r, r.offices.slice(), 1e6);
    expect(g.company.cfTags.eqIn).toBe(eqIn);
  });
});

describe('a business bought is not growth', () => {
  /** A deal target as big as the company, at the going multiple, in its home city. */
  function bigTarget(g: GameState) {
    const ind = g.company.primary;
    const mine = g.company.quarters[g.company.quarters.length - 1].pnl.revenue;
    const t = spawnTarget(g, g.company.home)!;
    Object.assign(t, { ind, revenue: mine, share: mine / (marketUnits(g, t.city, ind) * localPrice(g, t.city, ind)), price: mine * 4 * INDUSTRIES[ind].revMult, hidden: 0, synergy: 0 });
    t.staff = Math.ceil(mine / localPrice(g, t.city, ind) / (INDUSTRIES[ind].opsOut * 0.8) / 0.7);
    return t;
  }

  it('the reported case: buying a business the size of the company no longer lifts the valuation 2–3× within a year', () => {
    // the probe, kept: a SaaS company buys a business as big as itself in its fifth year and plays on. Without the deal it
    // was worth $30M; with it, $22M the quarter after, $70M a year later (2.3× the price above the same game without the
    // deal), and back to $23M at two years, when the bought sales counted in both years compared
    const a = play(newGame(opts({ industry: 'saas', city: cityFor('saas'), seed: 'bought-1' })), 16);
    const b: GameState = structuredClone(a);
    const t = bigTarget(b);
    fund(a, t.price);
    fund(b, t.price);
    expect(acquireTarget(b, t.id).ok).toBe(true);
    const gap: number[] = [];
    for (let q = 0; q < 8; q++) {
      play(a, 1);
      play(b, 1);
      gap.push((b.company.valuation - a.company.valuation) / t.price);
    }
    // carried near the price: no lift above the same game without the deal, and no drop by the whole price at once
    expect(Math.max(...gap)).toBeLessThan(0.25);
    expect(gap[0]).toBeGreaterThan(-0.3);
  });

  it('is carried at the price paid until a year of its sales is in the accounts, and its sales stay out of growth for two', () => {
    const g = play(newGame(opts({ industry: 'consulting', city: cityFor('consulting'), seed: 'bought-carry' })), 12);
    const t = bigTarget(g);
    fund(g, t.price);
    const o = g.company.offices[0];
    const shareBefore = o.share;
    expect(acquireTarget(g, t.id).ok).toBe(true);
    const rec = o.ramp!.find((r) => r.bought)!;
    expect(rec.cost).toBeCloseTo(t.price, 6);
    expect(rec.part).toBeCloseTo((o.share - shareBefore) / o.share, 9);
    const carried: number[] = [];
    for (let q = 0; q < 9; q++) {
      quiet(g);
      const v = g.company.valParts;
      carried.push(v.bought / t.price);
      const recs = g.company.offices.flatMap((x) => x.ramp ?? []);
      expect(v.growth).toBeCloseTo(growthOf(likeForLike(g.company.quarters.map((x) => x.pnl.revenue), recs)), 9);
      if (q < 7) {
        expect(rec.rev).toHaveLength(q + 1);
        expect(rec.rev![q]).toBeCloseTo(o.last!.revenue * rec.part!, 6);
        expect(v.growth).toBeLessThan(v.growthAll);
      }
    }
    expect(carried.slice(0, 5).map((x) => +x.toFixed(6))).toEqual([0.75, 0.5, 0.25, 0, 0]);
    // two full years of its sales: like-for-like from now on, and the record goes
    expect(o.ramp?.some((r) => r.bought) ?? false).toBe(false);
  });

  it('a rival bought outright is carried at its part of the price, office by office', () => {
    const g = play(newGame(opts({ industry: 'saas', city: cityFor('saas'), seed: 'bought-rival' })), 6);
    const r = g.rivals.find((x) => x.alive && x.offices.length >= 2)!;
    const offices = r.offices.slice();
    const had = new Set(g.company.offices.map((o) => o.id));
    const paid = 50e6;
    absorbIntoPlayer(g, r, offices, paid);
    const recs = g.company.offices.flatMap((o) => (o.ramp ?? []).filter((x) => x.bought).map((x) => ({ o, x })));
    expect(recs).toHaveLength(offices.length);
    expect(recs.reduce((s, { x }) => s + x.cost, 0)).toBeCloseTo(paid, 0);
    // an office of theirs in a city where you had none is all bought; one merged into yours is the customers it brought
    for (const { o, x } of recs) if (!had.has(o.id)) expect(x.part).toBe(1);
    expect(recs.some(({ o }) => !had.has(o.id))).toBe(true);
  });

  it('bought into an office that already sold, the office’s earlier records follow only its own customers', () => {
    const g = play(newGame(opts({ industry: 'energy', city: cityFor('energy'), seed: 'bought-part' })), 3);
    const o: Office = g.company.offices[0];
    o.ramp = [{ cost: 1e6, done: g.turn - 2, rev: [1, 1] }];
    const t = bigTarget(g);
    fund(g, t.price);
    expect(acquireTarget(g, t.id).ok).toBe(true);
    const bought = o.ramp.find((x) => x.bought)!;
    expect(o.ramp[0].part! + bought.part!).toBeCloseTo(1, 9);
  });
});

// The screens say what the engine does.
const H = vi.hoisted(() => ({ handlers: {} as Record<string, (d: DOMStringMap) => unknown> }));
vi.mock('../src/ui/store', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../src/ui/store')>();
  return { ...mod, on: (name: string, fn: (d: DOMStringMap) => unknown) => (H.handlers[name] = fn), render: () => undefined, act: (r: { ok: boolean }) => r.ok };
});
let ui: typeof import('../src/ui/store').ui;
let screens: typeof import('../src/ui/shell').screens;
let modals: typeof import('../src/ui/shell').modals;
let opsViews: Record<string, (g: GameState) => string>;
beforeAll(async () => {
  (globalThis as { window?: unknown }).window ??= { innerWidth: 1200 };
  for (const s of ['hq', 'map', 'ops', 'rivals', 'invest']) await import(`../src/ui/screens/${s}.ts`);
  ({ ui } = await import('../src/ui/store'));
  ({ screens, modals } = await import('../src/ui/shell'));
  opsViews = (await import('../src/ui/screens/ops')).opsViews;
});
const show = (g: GameState, sel: Record<string, unknown> = {}) => {
  ui.g = g;
  ui.sel = sel as typeof ui.sel;
  ui.sub = {};
};
/** The text of the tooltips a piece of a screen refers to, joined. */
const tipsOf = async (html: string) => {
  const { getTip } = await import('../src/ui/kit');
  return [...html.matchAll(/data-tip="(\d+)"/g)].map((m) => getTip(Number(m[1]))).join('\n');
};

describe('the screens', () => {
  it('the map’s financed-opening button names your own money, fee included', () => {
    const g = play(newGame(opts({ industry: 'energy', city: cityFor('energy'), seed: 'fee-map' })), 2);
    const city = CITIES.find((x) => x.ind.energy >= 1 && x.id !== g.company.home && (g.discovered[x.id] ?? 0) >= 1)!.id;
    show(g, { city });
    expect(screens.map!(g)).toContain(`Finance the plant: ${money(openOfficeOwnCash(g, city, 'energy', true))} of your own`);
  });

  it('the office screen explains the hint’s sum, and the financed build its fee', async () => {
    const g = play(newGame(opts({ industry: 'energy', city: cityFor('energy'), seed: 'hint-tip' })), 4);
    const o = g.company.offices[0];
    o.staff.ops.n = 1;
    o.staff.ops.reqs = 0;
    show(g, { office: o.id });
    const t = await tipsOf(opsViews.office(g));
    expect(t).toContain('needed');
    expect(t).toContain('Customers you can expect next quarter');
    expect(t).toContain(String(opsNeed(g, o).ops));
    expect(t).toContain(money(expandFunding(g, o, 2 * Math.max(10, Math.round(INDUSTRIES.energy.start.cap / 4 / 10) * 10), true).own));
  });

  it('the bid dialog shows the funds’ share and asks only for your part', () => {
    const g = play(newGame(opts({ industry: 'energy', city: cityFor('energy'), seed: 'fund-dialog' })), 3);
    const o = g.company.offices[0];
    o.minority = PLANT_STAKE;
    const r = g.rivals.find((x) => x.alive && x.offices.some((ro) => ro.ind === 'energy'))!;
    r.offices.find((x) => x.ind === 'energy')!.city = o.city;
    show(g);
    const html = modals.bid!(g, { id: r.id, hostile: false });
    const price = bidPrice(g, r, false);
    expect(html).toContain('from your plants’ funds');
    expect(html).toContain(money(bidFunds(g, r, price)));
    expect(html).toContain('carries the business at what you paid');
  });
});
