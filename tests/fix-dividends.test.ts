// Review 2026-12, M2: dividends. Paying out moves value from the company to its owners, so the founder's result counts
// what they received; a listed company's cut is judged on what it actually pays; and stripping cash out never raises a
// grade. Twin games: the same state played twice, once with the dividend and once without.
import { beforeAll, describe, expect, it, vi } from 'vitest';
import {
  books as B, dailyOpts, dividendRoom, dividendSupport, endTurn, finalGrade, founderReceived, founderStake, founderWealth, fromSaveFile, gameGrade, newGame,
  noteRivalPayout, revalue, rivalsDecide, scoreCode, setDividend, toSaveFile, ttm, type GameState,
} from '../engine/src/index';
import { opts, play } from './helpers';

const twin = (g: GameState): GameState => JSON.parse(JSON.stringify(g));
const quiet = (g: GameState) => {
  g.queue = [];
  g.settings.delegate = true;
};

/**
 * A company with a year and a half of trading, plenty of cash and profits kept in the business, so the board's rules
 * leave room to pay. The money comes in as equity and is moved to retained earnings: the books still balance.
 */
function funded(seed: string, extra = 20e6, o: Parameters<typeof newGame>[0] = opts({ seed })): GameState {
  const g = play(newGame(o), 6);
  const c = g.company;
  B.issueEquity(c, extra);
  c.books.paidIn -= extra;
  c.books.retained += extra;
  c.autoRevolver = false;
  quiet(g);
  return g;
}
/** The same, listed. */
function listed(seed: string): GameState {
  const g = funded(seed);
  const c = g.company;
  c.cap.isPublic = true;
  c.cap.holders.push({ name: 'Public shareholders', shares: 2e6, round: 'IPO', price: 1 });
  c.cap.shares += 2e6;
  c.cap.ipoTurn = g.turn - 4;
  revalue(g);
  return g;
}
/** End a quarter with no cards left waiting, in both twins alike. */
const quarter = (g: GameState) => {
  quiet(g);
  endTurn(g);
};

describe('fix M2: a cut is judged on what is paid, never on the slider', () => {
  it('moving the slider, by drags or arrow-key steps, costs the share price nothing', () => {
    const g = listed('slider');
    setDividend(g, 100_000);
    quarter(g);
    expect(g.company.cap.divPaid).toBe(100_000);
    const p = g.company.cap.premium;
    // five presses of ← on a small dividend used to stack five cuts (premium × 0.59)
    for (let v = 90_000; v >= 50_000; v -= 10_000) setDividend(g, v);
    setDividend(g, 100_000);
    expect(g.company.cap.premium).toBe(p);
  });

  it('paying less than last quarter is a cut, judged at payment; changing your mind within the quarter is not', () => {
    const g = listed('cut');
    setDividend(g, 200_000);
    quarter(g);
    const keep = twin(g), cut = twin(g), back = twin(g);
    setDividend(cut, 100_000);
    setDividend(back, 100_000);
    setDividend(back, 200_000);
    for (const x of [keep, cut, back]) quarter(x);
    expect(back.company.cap.premium).toBe(keep.company.cap.premium);
    expect(back.company.valuation).toBe(keep.company.valuation);
    expect(cut.company.cap.divPaid).toBe(100_000);
    expect(cut.company.cap.premium).toBeLessThan(keep.company.cap.premium);
    expect(cut.news.some((n) => /cut its dividend/.test(n.text))).toBe(true);
    expect(keep.company.cap.divStreak).toBe(2);
    expect(cut.company.cap.divStreak).toBe(1);
  });

  it('a private company has no share price to cut', () => {
    const g = funded('private-cut');
    setDividend(g, 200_000);
    quarter(g);
    const a = twin(g), b = twin(g);
    setDividend(b, 0);
    quarter(a);
    quarter(b);
    expect(b.company.cap.premium).toBe(a.company.cap.premium);
    expect(b.news.some((n) => /cut its dividend|Income investors/.test(n.text))).toBe(false);
  });
});

describe('fix M2: what the board may pay', () => {
  it('pays only out of profits kept in the business, never out of money investors put in', () => {
    const g = funded('retained');
    const c = g.company;
    // the same cash, but all of it raised from investors: nothing to pay out
    c.books.paidIn += c.books.retained + 5e6;
    c.books.retained = -5e6;
    setDividend(g, 100_000);
    expect(dividendRoom(g).room).toBe(0);
    quarter(g);
    expect(c.cap.divPaid).toBe(0);
    expect(g.news.some((n) => /No dividend was paid: dividends can only come out of profits/.test(n.text))).toBe(true);
  });

  it('pays nothing while a loan covenant is breached', () => {
    const g = funded('covenant');
    const c = g.company;
    c.books.debt += 1e6;
    c.books.cash += 1e6;
    c.loans.push({ id: 'cov', kind: 'term', name: 'Test loan', principal: 1e6, limit: 0, spread: 3, fixedRate: 0, floating: true, start: 0, maturity: 40, amort: 0, breaches: 0, waivedUntil: -1, maxLeverage: 0.001 });
    expect(dividendRoom(g)).toMatchObject({ breached: true, room: 0 });
    setDividend(g, 100_000);
    quarter(g);
    expect(c.cap.divPaid).toBe(0);
    expect(g.news.some((n) => /covenant is breached/.test(n.text))).toBe(true);
  });

  it('keeps a quarter of running costs in the bank, paying what it can of the rest', () => {
    const g = funded('buffer', 2e6);
    const c = g.company;
    // plenty of kept profit, so the cash is what binds
    c.books.paidIn -= 50e6;
    c.books.retained += 50e6;
    const prev = c.quarters[c.quarters.length - 1];
    const keep = prev.pnl.revenue - prev.ebitda;
    setDividend(g, 1e9);
    quarter(g);
    const q = c.quarters[c.quarters.length - 1];
    expect(c.cap.divPaid).toBeGreaterThan(0);
    expect(c.cap.divPaid).toBeLessThan(1e9);
    expect(q.bs.cash).toBeGreaterThanOrEqual(keep - 1);
    expect(g.news.some((n) => /dividend was paid: it must keep/.test(n.text))).toBe(true);
  });
});

describe('fix M2: paying out is neutral for the founder', () => {
  it('a private company: the valuation falls by exactly what is paid, and the founder is credited their share', () => {
    const base = funded('neutral');
    const a = twin(base), b = twin(base);
    const D = 1_000_000;
    setDividend(a, D);
    quarter(a);
    quarter(b);
    expect(a.company.cap.divPaid).toBe(D);
    expect(b.company.valuation - a.company.valuation).toBeCloseTo(D, 0);
    expect(founderReceived(a) * a.macro.cpi).toBeCloseTo(founderStake(a.company) * D, 0);
    expect(founderWealth(a)).toBeCloseTo(founderWealth(b), 0);
  });

  it('a listed company: the market premium neither rewards nor punishes paying out', () => {
    // the premium used to apply to the cash as well: at 0.5 a dollar paid out cost the market value fifty cents
    for (const p of [0.5, 1, 1.8]) {
      const base = listed('premium');
      base.company.cap.premium = p;
      const a = twin(base), b = twin(base);
      // bigger than a year's profit, so no dividend support either: this isolates the premium
      const D = Math.max(1_000_000, ttm(base.company, (q) => q.ni));
      setDividend(a, D);
      quarter(a);
      quarter(b);
      expect(a.company.cap.divPaid).toBe(D);
      expect(a.company.valParts.divSupport).toBe(0);
      expect(a.company.cap.premium).toBe(b.company.cap.premium);
      expect(b.company.valuation - a.company.valuation).toBeCloseTo(D, 0);
      expect(founderWealth(a)).toBeCloseTo(founderWealth(b), 0);
    }
  });

  it('stripping cash out in the final quarter does not raise the grade', () => {
    for (const pub of [false, true]) {
      const base = pub ? listed('final') : funded('final');
      if (pub) base.company.cap.premium = 0.5; // where paying out used to be a free gain
      base.maxTurns = base.turn + 1;
      const a = twin(base), b = twin(base);
      setDividend(a, dividendRoom(a).room);
      quarter(a);
      quarter(b);
      expect(a.status).not.toBe('playing');
      expect(b.status).not.toBe('playing');
      expect(a.company.cap.divPaid).toBeGreaterThan(1e6);
      const ga = gameGrade(a), gb = gameGrade(b);
      expect(ga.score).toBeLessThanOrEqual(gb.score + 1e-9);
      expect(ga.rank).toBe(gb.rank);
      // a private company's grade does not move at all: the stake loses what the founder receives
      if (!pub) {
        expect(ga.multiple).toBeCloseTo(gb.multiple, 6);
        expect(ga.score).toBeCloseTo(gb.score, 6);
      }
    }
  });

  it('a bankrupt game does not reward cash stripped out on the way down', () => {
    const base = funded('broke', 20e6, dailyOpts('2026-12-09', 'Daily'));
    const a = twin(base), b = twin(base);
    setDividend(a, 2_000_000);
    quarter(a);
    quarter(a);
    quarter(b);
    quarter(b);
    expect(a.counters.founderDividends).toBeGreaterThan(0);
    // the same disaster in both: a loss far bigger than the cash
    const loss = b.company.books.cash + 80e6;
    for (const x of [a, b]) {
      B.expense(x.company, 'other', loss, 'cash');
      for (let i = 0; i < 4 && x.status === 'playing'; i++) quarter(x);
      expect(x.outcome?.how).toBe('bankrupt');
    }
    // everything was paid in the year before the insolvency: the administrators reclaim it all
    expect(founderReceived(a)).toBe(0);
    expect(gameGrade(a).founderValue).toBeLessThanOrEqual(gameGrade(b).founderValue + 1);
    expect(gameGrade(a).score).toBeLessThanOrEqual(gameGrade(b).score + 1e-9);
    expect(scoreCode(a)).toBe(scoreCode(b));
  });

  it('dividends paid more than a year before an insolvency are the founder’s to keep', () => {
    const g = funded('broke-later');
    setDividend(g, 2_000_000);
    quarter(g);
    setDividend(g, 0);
    for (let i = 0; i < 5; i++) quarter(g);
    const got = g.counters.founderDividends!;
    B.expense(g.company, 'other', g.company.books.cash + 80e6, 'cash');
    for (let i = 0; i < 4 && g.status === 'playing'; i++) quarter(g);
    expect(g.outcome?.how).toBe('bankrupt');
    expect(founderReceived(g)).toBeCloseTo(got, 6);
  });
});

describe('fix M2: a steady dividend from a mature listed company', () => {
  /** A listed company that has paid `paid` a quarter for `streak` quarters out of `ni` of profit a quarter. */
  const setUp = (paid: number, streak: number, ni: number, ebitdaW = 0.8) => {
    const g = listed('support');
    const c = g.company;
    c.cap.divPaid = paid;
    c.cap.divStreak = streak;
    for (const q of c.quarters.slice(-4)) q.ni = ni;
    c.valParts.ebitdaW = ebitdaW;
    return g;
  };

  it('earns up to 5% on the premium, built over a year, from a payout of 30% of profit', () => {
    expect(dividendSupport(setUp(100_000, 4, 200_000)).support).toBeCloseTo(0.05, 9); // payout 50%
    expect(dividendSupport(setUp(100_000, 2, 200_000)).support).toBeCloseTo(0.025, 9); // half a year paid
    expect(dividendSupport(setUp(10_000, 4, 200_000)).support).toBeCloseTo(0.05 * (0.05 / 0.3), 9); // a token dividend
    expect(dividendSupport(setUp(100_000, 4, 50_000)).support).toBe(0); // more than the profit: not covered
    expect(dividendSupport(setUp(100_000, 4, -50_000)).support).toBe(0); // no profit at all
    expect(dividendSupport(setUp(100_000, 4, 200_000, 0)).support).toBe(0); // a fast grower: income investors look elsewhere
    expect(dividendSupport(setUp(100_000, 4, 200_000, 0.4)).support).toBeCloseTo(0.025, 9);
    const priv = setUp(100_000, 4, 200_000);
    priv.company.cap.isPublic = false;
    expect(dividendSupport(priv).support).toBe(0);
  });

  it('is the premium’s resting point, so the share price moves towards it', () => {
    const a = setUp(100_000, 4, 200_000);
    // a mature company: two years of flat sales, so investors price its profits
    const flat = a.company.quarters[a.company.quarters.length - 1].pnl.revenue;
    for (const q of a.company.quarters) q.pnl.revenue = flat;
    const b = twin(a);
    b.company.cap.divPaid = 0;
    b.company.cap.divStreak = 0;
    revalue(a);
    revalue(b);
    expect(a.company.valParts.divSupport).toBeCloseTo(0.05, 9);
    expect(b.company.valParts.divSupport).toBe(0);
    // the premium moves 30% of the way towards its resting point each quarter
    expect(a.company.cap.premium - b.company.cap.premium).toBeCloseTo(0.3 * 0.05, 9);
    expect(a.company.valuation).toBeGreaterThan(b.company.valuation);
  });
});

describe('fix M2: rivals’ owners are credited the same way', () => {
  it('surplus cash a rival returns counts in its owners’ growth (the industry the grade compares you with)', () => {
    const g = newGame(opts({ seed: 'rival-owners' }));
    const before = finalGrade(g).market;
    // every rival returns its owners' whole starting value: each one's owners are one starting value better off
    for (const r of g.rivals) noteRivalPayout(g, r, (g.counters[`rivalStart${r.id}`] ?? 0) * g.macro.cpi);
    expect(finalGrade(g).market).toBeCloseTo(before + 1, 6);
  });

  it('a rival board paying out surplus cash records it', () => {
    const g = newGame(opts({ seed: 'rival-surplus' }));
    const r = g.rivals[0];
    r.debt = 0;
    r.cash = 1e10;
    rivalsDecide(g);
    expect(g.counters[`rivalPaid${r.id}`]).toBeGreaterThan(0);
    expect(r.cash + g.counters[`rivalPaid${r.id}`]! * g.macro.cpi).toBeLessThanOrEqual(1e10);
  });
});

describe('fix M2: older saves', () => {
  it('a save from before payments were recorded loads, with last quarter’s dividend counted as paid', () => {
    const g = funded('old-save');
    setDividend(g, 150_000);
    quarter(g);
    const old = twin(g);
    const cap = old.company.cap;
    delete cap.divPaid;
    delete cap.divStreak;
    delete cap.divRecent;
    delete old.counters.founderDividends;
    delete old.counters.dividendsPaid;
    const loaded = fromSaveFile(JSON.stringify(toSaveFile(old)));
    expect(loaded.company.cap.divPaid).toBe(150_000);
    expect(founderReceived(loaded)).toBe(0);
    quarter(loaded);
    expect(loaded.company.cap.divPaid).toBe(150_000);
    expect(founderReceived(loaded)).toBeGreaterThan(0);
  });
});

// The capital screen: the slider always reaches the dividend already set, and says what the engine does.
const H = vi.hoisted(() => ({ handlers: {} as Record<string, (d: DOMStringMap) => unknown> }));
vi.mock('../src/ui/store', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../src/ui/store')>();
  return { ...mod, on: (name: string, fn: (d: DOMStringMap) => unknown) => (H.handlers[name] = fn), render: () => undefined, act: (r: { ok: boolean }) => r.ok };
});
let ui: typeof import('../src/ui/store').ui;
let corp: Record<string, (g: GameState) => string>;
beforeAll(async () => {
  (globalThis as { window?: unknown }).window ??= { innerWidth: 1200 };
  await import('../src/ui/screens/capital');
  ({ ui } = await import('../src/ui/store'));
  corp = (await import('../src/ui/screens/corp')).corpViews;
});

describe('fix M2: the dividend slider', () => {
  it('reaches the dividend already set even when profits have fallen, and no longer promises what the engine does not do', () => {
    const g = listed('slider-ui');
    setDividend(g, 5_000_000); // far more than a quarter of the year's EBITDA
    ui.g = g;
    const html = corp.capital(g);
    const m = /<input type="range" min="0" max="(\d+)" step="10000" value="(\d+)" data-c="dividend"/.exec(html);
    expect(m).not.toBeNull();
    expect(Number(m![1])).toBeGreaterThanOrEqual(Number(m![2]));
    expect(html).not.toContain('Income investors like a steady dividend and punish a cut');
    // the slider's handler is the same action: a step down costs nothing
    const p = g.company.cap.premium;
    H.handlers.dividend({ value: '4990000' } as DOMStringMap);
    expect(g.company.cap.dividend).toBe(4_990_000);
    expect(g.company.cap.premium).toBe(p);
  });

  it('is offered to a private company with profits to pay out', () => {
    const g = funded('slider-private');
    ui.g = g;
    expect(corp.capital(g)).toContain('data-c="dividend"');
    g.company.books.paidIn += g.company.books.retained + 1;
    g.company.books.retained = -1;
    expect(corp.capital(g)).not.toContain('data-c="dividend"');
  });
});
