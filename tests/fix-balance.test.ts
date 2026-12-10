// Balance fixes after the December review (M5): retail customers come to the store, the bots commercialise an approved
// drug, the typical rival's owners are judged on what they own after the rounds their company raised, and the supply
// policy does to supply shocks what the Regions screen says it does.
import { describe, expect, it } from 'vitest';
import { BOTS, botTurn } from '../engine/src/bots';
import {
  CITIES, CITY, EVENT, INDUSTRIES, SUPPLY_SHOCK, endTurn, finalGrade, fringePull, market, newGame, noteRivalDilution, noteRivalPayout,
  optionEV, queueEvent, resolveEvent, rivalHeld, scoreCredit, rivalOwnersPaid, rivalPaid, setFlag, startInvestment, storesOf, supplyExposure,
  type GameState, type IndustryId, type Office, type SupplyMode,
} from '../engine/src/index';
import { opts, play } from './helpers';

const cityFor = (ind: IndustryId) => CITIES.filter((c) => c.ind[ind] >= 1).sort((a, b) => a.id.localeCompare(b.id))[0].id;
const quiet = (g: GameState) => {
  g.queue = [];
  endTurn(g);
  g.queue = [];
};

describe('retail: a store sells what its floor space draws', () => {
  const retail = (seed = 'footprint') => play(newGame(opts({ industry: 'retail', city: cityFor('retail'), seed })), 4);

  it('counts pull once per standard store of floor space, in retail only', () => {
    const fp = INDUSTRIES.retail.footprint!;
    expect(storesOf('retail', 2 * fp)).toBe(2);
    for (const ind of ['saas', 'mfg', 'logistics', 'energy', 'consulting', 'biotech'] as IndustryId[]) {
      expect(INDUSTRIES[ind].footprint).toBeUndefined();
      expect(storesOf(ind, 5000)).toBe(1);
    }
  });

  it('the share tooltip adds up: pull is its parts times stores, and the independents fill the market with stores', () => {
    const g = retail();
    quiet(g);
    const o = g.company.offices[0];
    const a = o.last!.attract;
    expect(a.stores).toBeCloseTo(o.cap / INDUSTRIES.retail.footprint!, 6);
    expect(a.A).toBeCloseTo(a.m * a.q * a.b * a.p * a.pres * a.mods * a.stores, 9);
    expect(a.locals).toBeCloseTo(fringePull(g, o.city, 'retail', o.last!.market), 6);
    expect(a.locals).toBeCloseTo((market(g, o.city, 'retail').f * o.last!.market) / INDUSTRIES.retail.footprint!, 6);
    expect(o.last!.target).toBeCloseTo(a.A / a.total, 9);
  });

  it('twice the floor space draws about twice the customers, so a big city no longer means a queue at any price', () => {
    const g = retail();
    const twice = structuredClone(g);
    twice.company.offices[0].cap *= 2;
    quiet(g);
    quiet(twice);
    const [a, b] = [g.company.offices[0].last!, twice.company.offices[0].last!];
    const ratio = b.target / a.target;
    expect(ratio).toBeGreaterThan(1.9);
    expect(ratio).toBeLessThan(2.01); // a little under 2: the bigger store's own pull is part of everyone's
    // demand per unit of floor space is set by how the store pulls against an independent, not by the city's size
    const space = (x: GameState) => x.company.offices[0].cap / x.company.offices[0].last!.market;
    expect(b.target / space(twice)).toBeCloseTo(a.target / space(g), 1);
  });

  it('a store pulling exactly as an independent heads for its floor space’s worth of the market', () => {
    const g = retail();
    quiet(g);
    const o = g.company.offices[0];
    const l = o.last!;
    const perStore = l.attract.A / l.attract.stores;
    // set the independents' pull per store to the office's and take another quarter
    market(g, o.city, 'retail').f = perStore;
    quiet(g);
    const n = o.last!;
    // its floor space's share of the market, scaled by how far its pull moved with the quarter; a little less, as the
    // named companies' stores are there too
    const fair = (o.cap / n.market) * (n.attract.A / n.attract.stores / perStore);
    expect(n.target).toBeGreaterThan(fair * 0.9);
    expect(n.target).toBeLessThanOrEqual(fair * 1.0001);
  });

  it('bots open floor space when their stores are full at the going price, even with no queue', () => {
    const g = retail('footprint-bot');
    const o = g.company.offices[0];
    g.company.books.cash = 50e6;
    o.building = [];
    o.last!.bind = 'demand';
    o.last!.util = 0.97;
    const cap = o.cap;
    botTurn(g, BOTS.steady);
    expect(o.building.reduce((s, b) => s + b.units, 0) + o.cap - cap).toBeGreaterThan(0);
  });
});

describe('bots commercialise an approved drug', () => {
  function approved(drug: boolean) {
    const g = play(newGame(opts({ industry: 'biotech', city: cityFor('biotech'), seed: 'launch' })), 3);
    g.queue = [];
    g.company.books.cash = 80e6;
    if (drug) {
      expect(startInvestment(g, 'drug').ok).toBe(true);
      g.company.investments[g.company.investments.length - 1].state = 'active';
    }
    const o = g.company.offices[0];
    o.building = [];
    // customers would take three times the plant at today's price, and the office reads as demand-bound
    o.last = { ...o.last!, bind: 'demand', util: 0.6, target: (3 * o.cap) / o.last!.market };
    return { g, o };
  }

  it('borrows against the plant only once the business earns its interest', () => {
    const { g, o } = approved(true);
    expect(g.company.quarters.reduce((s, q) => s + q.ebitda, 0)).toBeLessThan(0);
    const loans = g.company.loans.length;
    botTurn(g, BOTS.steady);
    expect(o.building.length).toBeGreaterThan(0);
    expect(g.company.loans.filter((l) => l.kind === 'equipment' || l.kind === 'project').length).toBe(loans);
  });

  it('a company with dozens of breached covenants is rated CCC, not left without a rating', () => {
    // many small plant loans breaching every quarter once took the score below the table and crashed the turn
    const c = scoreCredit({ rev: 1e6, ebitda: -5e6, interest: 1e6, debt: 50e6, cash: 0, breaches: 400, cfo: 0 });
    expect(c.score).toBeLessThan(-999);
    expect(c.rating).toBe('CCC');
  });

  it('builds plant toward what customers would take, and only with a drug on the market', () => {
    for (const drug of [false, true]) {
      const { g, o } = approved(drug);
      const plant = o.cap;
      botTurn(g, BOTS.steady);
      const added = o.building.reduce((s, b) => s + b.units, 0) + o.cap - plant;
      if (drug) {
        expect(added).toBeGreaterThan(0);
        expect(added).toBeLessThanOrEqual(Math.max(plant, 100) + 1); // at most doubling in a quarter
      } else expect(added).toBe(0);
    }
  });
});

describe("the typical rival's owners are judged on what they own", () => {
  it('a round dilutes the owners and the payouts that reach them', () => {
    const g = play(newGame(opts({ industry: 'saas', seed: 'held' })), 2);
    const r = g.rivals[0];
    expect(rivalHeld(g, r)).toBe(1);
    noteRivalDilution(g, r, 1 / 3);
    noteRivalDilution(g, r, 0.25);
    expect(rivalHeld(g, r)).toBeCloseTo(0.5, 9);
    const before = rivalOwnersPaid(g, r), paidBefore = rivalPaid(g, r);
    noteRivalPayout(g, r, 300 * g.macro.cpi);
    expect(rivalPaid(g, r) - paidBefore).toBeCloseTo(300, 6);
    expect(rivalOwnersPaid(g, r) - before).toBeCloseTo(150, 6);
  });

  it("the grade's typical rival multiple falls with the share its owners kept", () => {
    const g = play(newGame(opts({ industry: 'saas', seed: 'held-grade' })), 6);
    const rivals = g.rivals.filter((r) => r.alive && rivalPaid(g, r) === 0);
    expect(rivals.length).toBe(g.rivals.length);
    const before = finalGrade(g).market;
    for (const r of rivals) noteRivalDilution(g, r, 0.5);
    expect(finalGrade(g).market).toBeCloseTo(before * 0.5, 6);
  });
});

describe('the supply policy moves supply shocks, as the Regions screen says', () => {
  const game = (supply: SupplyMode) => {
    const g = newGame(opts({ industry: 'mfg', city: cityFor('mfg'), founder: 'heir', seed: 'supply' }));
    g.settings.sandbox.noEvents = true;
    for (const r of Object.keys(g.company.policy)) g.company.policy[r as keyof typeof g.company.policy].supply = supply;
    return g;
  };
  const ctxOf = (o: Office) => ({ office: o.id, city: o.city, region: CITY[o.city].region, ind: o.ind });
  const answer = (g: GameState, id: string, i = 0) => {
    expect(queueEvent(g, id, ctxOf(g.company.offices[0]))).toBe(true);
    return resolveEvent(g, g.queue.find((e) => e.id === id)!.uid, i)!;
  };
  const inputs = (g: GameState) => g.mods.filter((m) => m.kind === 'inputs' && m.src === 'event').map((m) => m.pct);

  it('a lean region takes half as much again, a resilient one half, and the card says why', () => {
    const pay = EVENT.vendor_squeeze.opts.findIndex((o) => o.label === 'Pay');
    const out: Record<string, { mods: number[]; effects: string[] }> = {};
    for (const s of ['lean', 'balanced', 'resilient'] as SupplyMode[]) {
      const g = game(s);
      const r = answer(g, 'vendor_squeeze', pay);
      out[s] = { mods: inputs(g), effects: r.effects };
    }
    expect(out.balanced.mods).toEqual([8]);
    expect(out.lean.mods).toEqual([8 * SUPPLY_SHOCK.lean]);
    expect(out.resilient.mods).toEqual([8 * SUPPLY_SHOCK.resilient]);
    expect(out.lean.effects.join(' ')).toMatch(/lean, single-sourced supply chain made the shock 50% worse/);
    expect(out.resilient.effects.join(' ')).toMatch(/absorbed 50% of the shock/);
    expect(out.balanced.effects.join(' ')).not.toMatch(/supply chain/);
  });

  it('it stacks with second sources, and leaves a shock that is not about supply alone', () => {
    const g = game('resilient');
    setFlag(g, 'resilient', 40);
    answer(g, 'vendor_squeeze', EVENT.vendor_squeeze.opts.findIndex((o) => o.label === 'Pay'));
    expect(inputs(g)).toEqual([2]);
    // a tariff is softened by local supply, not by buffer stock
    const t = game('lean');
    answer(t, 'tariff_war', EVENT.tariff_war.opts.findIndex((o) => o.label === 'Absorb it'));
    expect(inputs(t)).toEqual([10]);
  });

  it('a card about no one place goes by every region, weighted by revenue', () => {
    const g = game('balanced');
    const o = g.company.offices[0];
    o.last = { ...(o.last ?? ({} as never)), revenue: 3e6 };
    const twin = { ...o, id: 'twin', city: CITIES.find((c) => CITY[c.id].region !== CITY[o.city].region)!.id, last: { ...o.last, revenue: 1e6 } };
    g.company.offices.push(twin as Office);
    g.company.policy[CITY[o.city].region].supply = 'lean';
    g.company.policy[CITY[twin.city].region].supply = 'resilient';
    expect(supplyExposure(g)).toBeCloseTo(0.75 * SUPPLY_SHOCK.lean + 0.25 * SUPPLY_SHOCK.resilient, 9);
    expect(supplyExposure(g, { office: 'twin' })).toBe(SUPPLY_SHOCK.resilient);
    expect(supplyExposure(g, { city: o.city })).toBe(SUPPLY_SHOCK.lean);
  });

  it('the bots and the COO see the policy in what an option is worth', () => {
    const [lean, resilient] = [game('lean'), game('resilient')];
    for (const g of [lean, resilient]) queueEvent(g, 'global_supply', ctxOf(g.company.offices[0]));
    expect(optionEV(resilient, resilient.queue[0], 0)).toBeGreaterThan(optionEV(lean, lean.queue[0], 0));
  });
});
