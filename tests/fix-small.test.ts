// Regression tests for the December review: M1 (last quarter's hires never outnumber a team) and M3 (covenant
// waivers last the three quarters the cards promise).
import { describe, expect, it } from 'vitest';
import {
  CITIES, EVENT, EVENTS, IND_LIST, ROLES, applyFx, bindCtx, books, endTurn, evalCond, fire, fireExec, hireExec, newGame, personLeaves,
  queueEvent, refreshLoanOffers, resolveEvent, setPay, setReqs, takeLoan, type EventCtx, type GameState, type Loan, type Person,
} from '../engine/src/index';
import { opts, play, simplePolicy } from './helpers';

// ───────────── M1: fresh ≤ n ─────────────

/** Every team: last quarter's hires are whole, non-negative and no more than the people in the team. */
function checkFresh(g: GameState, where: string) {
  for (const o of g.company.offices) {
    for (const r of ROLES) {
      const s = o.staff[r];
      expect(Number.isInteger(s.fresh) && s.fresh >= 0, `${where}: ${o.id} ${r} fresh ${s.fresh}`).toBe(true);
      expect(s.fresh, `${where}: ${o.id} ${r} fresh ${s.fresh} n ${s.n}`).toBeLessThanOrEqual(s.n);
    }
  }
}

describe('fix M1: new hires never outnumber the team', () => {
  it('a departing CTO’s engineers can include last quarter’s hires', () => {
    const g = newGame(opts({ seed: 'fix-cto', mode: 'sandbox' }));
    const o = g.company.offices[0];
    o.staff.rnd.n = 40;
    o.staff.rnd.fresh = 40; // a hiring wave that has just landed
    const cto: Person = { id: 'pcto', name: 'Test CTO', role: 'CTO', skill: 70, loyalty: 50, salary: 50_000, trait: '', hired: g.turn };
    g.company.people.push(cto);
    personLeaves(g, cto);
    expect(o.staff.rnd.n).toBeLessThan(40); // some engineers followed
    expect(o.staff.rnd.fresh).toBe(o.staff.rnd.n);
  });

  it('an event that cuts a team leaves no more new hires than people', () => {
    const g = newGame(opts({ seed: 'fix-staff', mode: 'sandbox' }));
    const o = g.company.offices[0];
    const s = o.staff.sales;
    s.n = 10;
    s.fresh = 10;
    applyFx(g, [['staff', -30, 'sales', 'office']], { office: o.id });
    expect(s.n).toBe(7);
    expect(s.fresh).toBe(7);
  });

  it('holds after every action, card and quarter under random HR and event play', () => {
    let seed = 11;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    const pick = <T>(xs: T[]): T => xs[Math.floor(rnd() * xs.length)];
    // the cards that take people away: staff cuts and key people leaving (a CTO takes engineers with them)
    const cutting = EVENTS.filter((e) => e.opts.some((op) => op.out.some((x) => x.fx?.some((f) => f[0] === 'staff' || f[0] === 'personLeave'))));
    let cuts = 0; // cuts that went below last quarter's hires: the case the clamps are for
    for (const ind of IND_LIST.slice(0, 4)) {
      const g = newGame(opts({ industry: ind.id, city: CITIES[3].id, seed: `fix-fresh-${ind.id}`, mode: 'sandbox' }));
      g.company.books.cash = 1e9;
      for (let t = 0; t < 30 && g.status === 'playing'; t++) {
        const c = g.company;
        const where = `${ind.id} t${g.turn}`;
        for (let k = 0; k < 4; k++) {
          const o = pick(c.offices);
          const r = pick(ROLES);
          const x = rnd();
          if (x < 0.1) fire(g, o.id, r, Math.floor(rnd() * (o.staff[r].n + 2)));
          else if (x < 0.25) { // rebuild a team: next quarter it is mostly people still ramping
            fire(g, o.id, r, o.staff[r].n - 1);
            setReqs(g, o.id, r, 4 + rnd() * 20);
          } else if (x < 0.55) setReqs(g, o.id, r, 1 + rnd() * 25);
          else if (x < 0.65) setPay(g, o.id, 0.8 + rnd() * 0.8);
          else if (x < 0.85 && g.candidates.length) hireExec(g, (g.candidates.find((p) => p.role === 'CTO') ?? pick(g.candidates)).id);
          else if (c.people.length) fireExec(g, pick(c.people).id);
          checkFresh(g, `${where} action`);
        }
        // deal cards that cut staff, and now and then have the CTO resign
        for (let k = 0; k < 3; k++) {
          const def = pick(cutting);
          const ctx = bindCtx(g, def);
          if (ctx) queueEvent(g, def.id, ctx);
        }
        const cto = c.people.find((p) => p.role === 'CTO' && !p.office);
        if (cto && rnd() < 0.5) queueEvent(g, 'key_resignation', { person: cto.id });
        for (const pe of g.queue.slice()) {
          if (!g.queue.includes(pe)) continue; // pruned by an earlier answer
          const ok = EVENT[pe.id].opts.map((op, i) => (evalCond(g, op.req, pe.ctx) ? i : -1)).filter((i) => i >= 0);
          const before = c.offices.map((o) => ROLES.map((r) => o.staff[r].fresh));
          resolveEvent(g, pe.uid, ok.length ? pick(ok) : 0);
          c.offices.forEach((o, i) => ROLES.forEach((r, j) => { if (before[i] && o.staff[r].n < before[i][j]) cuts++; }));
          checkFresh(g, `${where} ${pe.id}`);
        }
        simplePolicy(g);
        endTurn(g);
        checkFresh(g, `${ind.id} t${g.turn}`);
      }
    }
    expect(cuts).toBeGreaterThan(5); // the test did reach the case it guards
  });
});

// ───────────── M3: three quarters means three covenant tests ─────────────

/** A game a few quarters in (the covenant test needs two closed quarters), with no cards waiting. */
function playedGame(seed: string): GameState {
  const g = newGame(opts({ seed, mode: 'sandbox' }));
  play(g, 3, (x) => { x.queue = []; });
  g.queue = [];
  return g;
}

/** …with one drawn loan whose minimum-cash covenant breaks whenever it is tested. */
function breachingGame(seed: string): { g: GameState; loan: Loan } {
  const g = playedGame(seed);
  const loan: Loan = { id: 'lnW', kind: 'term', name: 'Test loan', principal: 1e6, limit: 0, spread: 2, fixedRate: 0, floating: true, start: g.turn, maturity: g.turn + 40, amort: 0, minCash: 1e12, breaches: 0, waivedUntil: 0 };
  g.company.loans.push(loan);
  books.borrow(g.company, loan.principal);
  return { g, loan };
}

/** Quarters closed without a covenant test, counted from now (each test of a breaching loan adds to its breaches). */
function untested(g: GameState, loanId: string): number {
  for (let n = 0; n < 8; n++) {
    const loan = g.company.loans.find((l) => l.id === loanId)!;
    const before = loan.breaches;
    g.queue = [];
    endTurn(g);
    if (loan.breaches > before) return n;
  }
  return 8;
}

function answer(g: GameState, id: string, label: string, ctx: EventCtx) {
  g.queue = [];
  expect(queueEvent(g, id, ctx)).toBe(true);
  const i = EVENT[id].opts.findIndex((o) => o.label === label);
  expect(i).toBeGreaterThanOrEqual(0);
  return resolveEvent(g, g.queue[0].uid, i)!;
}

describe('fix M3: covenant waivers', () => {
  it('the loan in the test breaks its covenant at the very next close without a waiver', () => {
    const { g, loan } = breachingGame('fix-waive-0');
    expect(untested(g, loan.id)).toBe(0);
  });

  it('Pay for a waiver: the bank skips three quarters of tests, as the card says', () => {
    const { g, loan } = breachingGame('fix-waive-1');
    const r = answer(g, 'covenant_breach', 'Pay for a waiver', { loan: loan.id });
    expect(r.text).toBe('The bank grants three quarters of relief.');
    expect(r.effects).toContain('Covenants waived for three quarters');
    expect(untested(g, loan.id)).toBe(3);
  });

  it('Buy covenant headroom: three quarters without a test, in plain words', () => {
    const { g, loan } = breachingGame('fix-waive-2');
    const opt = EVENT.credit_crunch.opts.find((o) => o.label === 'Buy covenant headroom')!;
    expect(opt.hint).toMatch(/will not test your covenants for three quarters/);
    expect(opt.hint).not.toMatch(/optionality/);
    const r = answer(g, 'credit_crunch', 'Buy covenant headroom', {});
    expect(r.effects).toContain('Covenants waived for three quarters');
    expect(untested(g, loan.id)).toBe(3);
  });

  it('every outcome that waives covenants (They blink, an equity cure…) skips exactly three tests', () => {
    const waiving = EVENTS.flatMap((e) => e.opts.flatMap((op) => op.out.filter((x) => x.fx?.some((f) => f[0] === 'waive')).map((x) => ({ e, op, x }))));
    expect(waiving.map((w) => w.x.text)).toContain('They blink.');
    for (const { e, op, x } of waiving) {
      const { g, loan } = breachingGame(`fix-waive-${e.id}`);
      const effects = applyFx(g, x.fx!, { loan: loan.id });
      expect(effects, `${e.id} / ${op.label}`).toContain('Covenants waived for three quarters');
      expect(untested(g, loan.id), `${e.id} / ${op.label} / ${x.text}`).toBe(3);
    }
  });

  it('a new loan is first tested at the end of the quarter after next, as the term loan’s note says', () => {
    const g = playedGame('fix-new-loan');
    for (const q of g.company.quarters) q.ebitda = 2e6; // profitable enough for a bank to offer a term loan
    refreshLoanOffers(g);
    const offer = g.loanOffers.find((o) => o.kind === 'term')!;
    expect(offer.note).toMatch(/Covenants are tested every quarter, starting at the end of the quarter after next\./);
    expect(takeLoan(g, offer.id, offer.max).ok).toBe(true);
    const loan = g.company.loans.find((l) => l.kind === 'term')!;
    loan.minCash = 1e12; // breaks whenever it is tested
    expect(untested(g, loan.id)).toBe(2);
  });
});
