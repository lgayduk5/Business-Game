// Staged R&D (platform, moonshot, drug) is valued from the money spent on it and the gates it has passed. It used to be
// valued at chance × 40 × its sizing cost from the day it started, which a free start and a free stop turned into value
// from nothing: a higher end-of-game grade, a richer equity round, and a licence worth 25 times what it cost.
import { describe, expect, it, vi } from 'vitest';
import { BOTS, botTurn } from '../engine/src/bots';
import {
  CITIES, DONE_CARRY_Q, GATE_PREMIUM, INV, LICENSE_SHARE, TERM, cancelInvestment, endTurn, gameGrade, licenseOut, licenseValue, money, newGame, pipelineValue,
  projectValue, refreshEquityOffer, revalue, sharePrice, startInvestment, startScenario, type ActiveInvestment, type GameState,
} from '../engine/src/index';
import { opts, play } from './helpers';

// the investments screen is rendered below: keep its click handlers away from the DOM
vi.mock('../src/ui/store', async (importOriginal) => ({ ...(await importOriginal<typeof import('../src/ui/store')>()), on: () => undefined, render: () => undefined }));

const clone = (g: GameState) => structuredClone(g);
const STAGED = ['platform', 'moonshot', 'drug'];
const last = (g: GameState) => g.company.investments[g.company.investments.length - 1];
/** A project's value after passing its first `n` gates, in a calm market: each gate multiplies what went in by premium ÷ chance. */
const marked = (id: string, n: number) => INV[id].stages!.slice(0, n).reduce((v, s) => ((v + s.cost) * GATE_PREMIUM) / s.p, 0);

/** A biotech company with cash to spare, a few quarters in. */
function biotech(seed = 'pipe') {
  const g = play(newGame(opts({ industry: 'biotech', seed })), 2);
  g.company.books.cash = 50e6;
  g.queue = [];
  return g;
}

describe('fix: a staged project is worth what was spent on it until it passes a gate', () => {
  it('starting one moves neither the pipeline nor the valuation', () => {
    let started = 0;
    for (const id of STAGED) {
      const g = biotech();
      revalue(g);
      const before = g.company.valuation, pipe = pipelineValue(g);
      if (!startInvestment(g, id).ok) continue; // a moonshot needs more revenue than this
      started++;
      revalue(g);
      expect(pipelineValue(g), id).toBe(pipe);
      expect(g.company.valuation, id).toBeCloseTo(before, 0);
    }
    expect(started).toBeGreaterThanOrEqual(2);
  });

  it('one funded quarter is worth exactly what it cost, whatever the market mood', () => {
    const g = biotech();
    startInvestment(g, 'drug');
    const inv = last(g);
    endTurn(g);
    const st = INV.drug.stages![0];
    const cost = (st.cost * inv.upfront) / st.q;
    for (const s of [0.6, 1, 1.4]) {
      g.macro.sentiment = s;
      const v = projectValue(g, inv);
      expect(v.spent).toBeCloseTo(cost, 0);
      expect(v.value).toBeCloseTo(cost, 0);
    }
  });

  it('each gate passed multiplies the value by premium ÷ chance; the mark-up moves with sentiment, the spending does not', () => {
    const g = biotech();
    startInvestment(g, 'drug');
    const inv = last(g);
    const U = inv.upfront, st = INV.drug.stages!;
    g.macro.sentiment = 1;
    for (let n = 1; n < st.length; n++) {
      inv.stage = n;
      inv.stageLeft = st[n].q; // the new stage not yet begun
      expect(projectValue(g, inv).value).toBeCloseTo(marked('drug', n) * U, 0);
    }
    // through Phase II: spent 0.95 U, valued at about 5.6 U in a calm market
    inv.stage = 3;
    inv.stageLeft = st[3].q;
    const v = projectValue(g, inv);
    expect(v.spent).toBeCloseTo(0.95 * U, 0);
    g.macro.sentiment = 0.5;
    expect(projectValue(g, inv).value).toBeCloseTo(v.spent + (v.risked - v.spent) * 0.5, 0);
  });

  it('a gate passed in play jumps the value; a gate failed takes it to nothing', () => {
    let passed = 0, failed = 0;
    for (let k = 0; k < 12 && (!passed || !failed); k++) {
      const g = biotech(`gate-${k}`);
      startInvestment(g, 'drug');
      const inv = last(g);
      while (inv.state === 'ramp' && inv.stage === 0) endTurn(g);
      if (inv.state === 'failed') {
        failed++;
        expect(projectValue(g, inv).value).toBe(0);
      } else {
        passed++;
        const st = INV.drug.stages![0];
        expect(projectValue(g, inv).risked).toBeCloseTo((st.cost * inv.upfront * GATE_PREMIUM) / st.p, 0);
        expect(g.counters.gatePassed).toBe(g.turn - 1);
      }
    }
    expect(passed).toBeGreaterThan(0);
    expect(failed).toBeGreaterThan(0);
  });

  it('a finished project keeps its value at completion, passing into the business over two years', () => {
    const g = biotech();
    startInvestment(g, 'platform');
    const inv = last(g);
    g.macro.sentiment = 1;
    inv.state = 'active';
    const full = marked('platform', 3) * inv.upfront;
    for (const age of [0, DONE_CARRY_Q / 2, DONE_CARRY_Q, DONE_CARRY_Q + 3]) {
      inv.age = age;
      expect(projectValue(g, inv).value, `age ${age}`).toBeCloseTo(full * Math.max(0, 1 - age / DONE_CARRY_Q), 0);
    }
  });

  it('stopping one says what value goes with it', () => {
    const g = biotech();
    startInvestment(g, 'drug');
    const inv = last(g);
    endTurn(g);
    const worth = projectValue(g, inv).value;
    const r = cancelInvestment(g, inv.uid);
    expect(r.msg).toMatch(/Investors valued it at/);
    expect(worth).toBeGreaterThan(0);
    expect(pipelineValue(g)).toBe(0);
  });

  it('the Phase III challenge counts the stages its drug has already been through as spent', () => {
    const g = startScenario('phase3', 'Audit');
    const inv = g.company.investments.find((i) => i.def === 'drug')!;
    const v = projectValue(g, inv);
    expect(v.gates.map((x) => x.name)).toEqual(['Preclinical', 'Phase I', 'Phase II']);
    expect(v.spent).toBeGreaterThan(0.95 * inv.upfront);
  });
});

describe('fix: starting projects in the last quarter of a Sprint does not raise the grade', () => {
  for (const ind of ['saas', 'consulting'] as const) {
    it(ind, () => {
      const g = newGame({ name: 'Probe', industry: ind, city: CITIES[2].id, founder: 'engineer', difficulty: 'normal', seed: 'p1', mode: 'standard', sprint: true });
      while (g.status === 'playing' && g.turn < g.maxTurns - 1) { botTurn(g, BOTS.steady); endTurn(g); }
      expect(g.status).toBe('playing');
      const a = clone(g), b = clone(g);
      botTurn(a, BOTS.steady);
      endTurn(a);
      botTurn(b, BOTS.steady);
      let started = 0;
      for (const id of STAGED) for (let k = 0; k < 3; k++) if (startInvestment(b, id).ok) started++;
      expect(started).toBeGreaterThan(0);
      endTurn(b);
      expect(a.status).not.toBe('playing');
      expect(b.status).not.toBe('playing');
      // the R&D was spent and expensed: the twin that started it is worth no more, and graded no higher
      expect(b.company.valuation).toBeLessThanOrEqual(a.company.valuation * 1.01);
      expect(gameGrade(b).score).toBeLessThanOrEqual(gameGrade(a).score + 0.5);
    });
  }
});

describe('fix: projects started for a raise and stopped after it do not buy a richer round', () => {
  for (const ind of ['saas', 'consulting'] as const) {
    it(ind, () => {
      const g = newGame({ name: 'P', industry: ind, city: CITIES[1].id, founder: 'engineer', difficulty: 'normal', seed: 'pump1', mode: 'standard' });
      for (let i = 0; i < 6; i++) { botTurn(g, BOTS.steady); endTurn(g); }
      g.queue = [];
      const a = clone(g), b = clone(g);
      for (const id of ['platform', 'moonshot']) for (let k = 0; k < 3; k++) startInvestment(b, id);
      endTurn(a);
      endTurn(b);
      expect(a.equityOffer).toBeDefined();
      expect(b.equityOffer).toBeDefined();
      expect(b.equityOffer!.pre).toBeLessThanOrEqual(a.equityOffer!.pre * 1.02);
      expect(b.equityOffer!.maxPct).toBeLessThanOrEqual(a.equityOffer!.maxPct);
      // and an unproven pipeline is no growth story: it adds nothing to what investors count as proven
      expect(pipelineValue(b, true)).toBe(0);
    });
  }
});

describe('fix: licensing pays for how far a drug has got, not for having started it', () => {
  it('start a drug, fund a quarter, license it: round after round, it returns less than it cost', () => {
    const g = biotech('licence-loop');
    let spent = 0, got = 0;
    for (let i = 0; i < 12 && g.status === 'playing'; i++) {
      g.queue = [];
      g.company.books.cash = 50e6;
      if (!startInvestment(g, 'drug').ok) continue;
      const inv = last(g);
      const st = INV.drug.stages![0];
      endTurn(g);
      spent += (st.cost * inv.upfront) / st.q;
      const v = licenseValue(g, inv);
      expect(licenseOut(g, inv.uid).ok).toBe(true);
      expect(inv.licensed).toBe(true);
      got += v;
    }
    expect(spent).toBeGreaterThan(0);
    expect(got).toBeCloseTo(LICENSE_SHARE * spent, 0);
  });

  it('after a gate, a licence pays its share of the marked-up value', () => {
    const g = biotech();
    startInvestment(g, 'drug');
    const inv = last(g);
    inv.stage = 3;
    inv.stageLeft = INV.drug.stages![3].q;
    expect(licenseValue(g, inv)).toBeCloseTo(LICENSE_SHARE * projectValue(g, inv).value, 0);
    expect(licenseValue(g, inv)).toBeGreaterThan(2 * projectValue(g, inv).spent);
  });

  it('only a drug can be licensed: a platform or a moonshot is the company’s own', () => {
    const g = biotech();
    const invs: ActiveInvestment[] = [];
    for (const id of STAGED) if (startInvestment(g, id).ok) invs.push(last(g));
    expect(invs.map((i) => i.def)).toContain('platform');
    endTurn(g);
    for (const inv of invs) {
      expect(projectValue(g, inv).value, inv.def).toBeGreaterThan(0);
      expect(licenseValue(g, inv) > 0, inv.def).toBe(!!INV[inv.def].licensable);
    }
    expect(STAGED.filter((id) => INV[id].licensable)).toEqual(['drug']);
  });
});

describe('fix: the investments screen shows what a project is worth and what licensing pays', () => {
  it('a running drug shows its value and a licence button for its licence value; a platform has no licence button', async () => {
    (globalThis as { window?: unknown }).window ??= { innerWidth: 1200 };
    await import('../src/ui/screens/invest');
    const { corpViews } = await import('../src/ui/screens/corp');
    const { getTip } = await import('../src/ui/kit');
    const { ui } = await import('../src/ui/store');
    const g = biotech('screen');
    startInvestment(g, 'drug');
    const drug = last(g);
    startInvestment(g, 'platform');
    endTurn(g);
    ui.g = g;
    ui.sub = {};
    const html = corpViews.invest(g);
    expect(html.match(/data-a="license"/g)?.length).toBe(1);
    expect(html).toContain(`data-uid="${drug.uid}" title="A partner pays 90% of what investors value it at today`);
    expect(html).toContain(`License out, ${money(licenseValue(g, drug))}`);
    expect(html.match(/Valued at /g)?.length).toBe(2);
    const tips = [...html.matchAll(/data-tip="(\d+)"/g)].map((m) => getTip(Number(m[1])));
    expect(tips.some((t) => t.includes('Project value') && t.includes(`marked up by ${GATE_PREMIUM}`))).toBe(true);
  });
});

describe('fix: results bring investors back', () => {
  it('the quarter after a gate is passed, investors will talk however recent the last round', () => {
    const g = biotech('fresh');
    g.company.books.cash = 3e6;
    startInvestment(g, 'drug');
    const inv = last(g);
    inv.stage = 3;
    inv.stageLeft = INV.drug.stages![3].q;
    revalue(g);
    g.company.cap.rounds = 1;
    g.company.cap.lastRoundTurn = g.turn - 1;
    refreshEquityOffer(g);
    expect(g.equityOffer).toBeUndefined();
    g.counters.gatePassed = g.turn - 1;
    refreshEquityOffer(g);
    expect(g.equityOffer).toBeDefined();
    // a company valued mostly for its proven pipeline is offered a bigger round
    expect(pipelineValue(g, true)).toBeGreaterThan(0.3 * g.company.valuation);
    expect(g.equityOffer!.maxPct).toBe(0.35);
  });
});

describe('fix: the glossary says what the engine does', () => {
  it('pipeline and licensing', () => {
    expect(TERM.pipeline.def).toContain(`${GATE_PREMIUM} ÷ the chance of passing`);
    expect(TERM.pipeline.def).toContain(DONE_CARRY_Q === 8 ? 'two years' : '?');
    expect(TERM.licensing.def).toContain(`${Math.round(LICENSE_SHARE * 100)}%`);
  });
});

describe('fix: a share price under a dollar reads in cents', () => {
  // a drug company that has raised many rounds against an honestly valued pipeline can list at a few cents a share
  it('formats', () => {
    expect(sharePrice(12.3)).toBe('$12.30');
    expect(sharePrice(0.45)).toBe('45¢');
    expect(sharePrice(0.0512)).toBe('5.1¢');
  });
});
