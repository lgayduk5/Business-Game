// Corporate finance: valuation, credit rating, debt and covenants, equity rounds, IPO, share price.
import * as B from './books';
import { CITY, FOUNDER, INDUSTRIES, INV, NAMES, isCapital } from './content';
import { localPrice, marketUnits } from './market';
import { invSum, news, stageQ, tempMod } from './mods';
import { DIFF, SPRINT_BARS } from './difficulty';
import { companyHeadcount, exec, execBonus } from './people';
import type { ActionResult, ActiveInvestment, CapTable, Company, GameState, IndustryId, Loan, LoanOffer, NewPlant, Office, Rival, RivalOffice } from './types';
import { clamp, money, nextUid, normal, pick, randRange, sharePrice } from './util';

const RATINGS: [number, string, number, number][] = [
  // min score, label, spread (pts), max leverage a lender will underwrite
  [88, 'AAA', 0.6, 4.5], [78, 'AA', 0.9, 4.0], [68, 'A', 1.3, 3.6], [58, 'BBB', 2.0, 3.2], [46, 'BB', 3.5, 3.0], [34, 'B', 5.5, 2.5], [-999, 'CCC', 9.0, 1.2],
];
// CCC is the floor however low the score: dozens of breached covenants once took a score below -999 and found no row
export const ratingRow = (score: number) => RATINGS.find((r) => score >= r[0]) ?? RATINGS[RATINGS.length - 1];

export interface CreditInputs { rev: number; ebitda: number; interest: number; debt: number; cash: number; breaches: number; cfo: number; /** price level, so size is judged in real terms */ cpi?: number }
export interface Credit { score: number; rating: string; spread: number; maxLev: number; parts: Record<string, number>; /** the best rating this company's size allows, if size is holding it back */ cap?: string }

/**
 * Size caps the rating, as it does in life: however clean the accounts, lenders will not rate a small company
 * like a large one, because one lost customer or one bad year can sink it. Revenue a year, in today's money.
 */
export const SIZE_CAPS: [revBelow: number, maxScore: number, best: string][] = [[50e6, 57, 'BB'], [250e6, 67, 'BBB']];

/** How lenders score any company — the player or a rival — from its last twelve months. */
export function scoreCredit(x: CreditInputs): Credit {
  const real = x.rev / (x.cpi ?? 1);
  // net of cash: a company holding more cash than it owes is not leveraged, whatever it borrowed
  const net = Math.max(0, x.debt - Math.max(0, x.cash));
  const lev = net <= 0 ? 0 : x.ebitda > 0 ? net / x.ebitda : 9;
  const cov = x.interest > 0 ? x.ebitda / x.interest : NaN;
  const parts: Record<string, number> = {
    Base: 50,
    // $20M of revenue scores nothing; a $1M company loses 16 points, a $1B one gains 20
    Size: clamp(Math.log10(Math.max(real, 1e5) / 20e6) * 12, -20, 22),
    Profitability: x.rev > 0 ? clamp((x.ebitda / x.rev) * 60, -20, 20) : -15,
    Leverage: -Math.min(40, lev * 5),
    // with no debt there is no record of paying interest: a little credit for the clean sheet, not full marks
    'Interest cover': Number.isNaN(cov) ? 4 : clamp((cov - 2) * 2, -10, 12),
    Liquidity: clamp((x.cash / Math.max(1, x.rev / 4)) * 4, -6, 8),
    'Track record': -6 * x.breaches,
    CFO: x.cfo * 10,
  };
  let score = Object.values(parts).reduce((a, b) => a + b, 0);
  const capRow = SIZE_CAPS.find(([below]) => real < below);
  let cap: string | undefined;
  if (capRow && score > capRow[1]) {
    parts['Size cap'] = capRow[1] - score;
    score = capRow[1];
    cap = capRow[2];
  }
  const row = ratingRow(score);
  return { score, rating: row[1], spread: row[2], maxLev: row[3], parts, cap };
}

export function creditRating(g: GameState): Credit {
  const c = g.company;
  return scoreCredit({
    rev: B.ttm(c, (q) => q.pnl.revenue), ebitda: B.ttm(c, (q) => q.ebitda), interest: B.ttm(c, (q) => q.pnl.interest), debt: c.books.debt, cash: c.books.cash,
    breaches: c.loans.reduce((s, l) => s + l.breaches, 0), cfo: execBonus(c, 'CFO'), cpi: g.macro.cpi,
  });
}

/** What lenders will advance against a borrowing base (receivables, stock, a little cash flow) and against cash flow itself. */
export function debtCapacity(g: GameState, x: { ar: number; inventory: number; ebitda: number; debt: number; maxLev: number }): { base: number; cashFlow: number } {
  const tight = g.macro.phase === 'recession' ? 0.6 : 1;
  const ebitda = Math.max(0, x.ebitda);
  return { base: (0.7 * x.ar + 0.4 * x.inventory + 0.3 * ebitda) * tight, cashFlow: Math.max(0, x.maxLev * ebitda - x.debt) * tight };
}

/** Investors' appetite for a private company's shares: market mood, a growth story, and whether it actually needs the money. */
export function equityAppetite(sentiment: number, story: number, runway: number): number {
  return (sentiment - 0.8) * 1.5 + clamp(story - 0.1, -0.4, 1) * 1.1 - (runway > 12 ? 0.6 : runway > 8 ? 0.25 : 0);
}

export const loanRate = (g: GameState, l: Loan | LoanOffer) => (l.floating ? g.macro.rate + l.spread : l.fixedRate);

/** Pay interest and scheduled principal on every loan. */
export function serviceDebt(g: GameState): { interest: number; principal: number } {
  const c = g.company;
  let int = 0, princ = 0;
  for (const l of c.loans) {
    const i = (l.principal * loanRate(g, l)) / 400 + (l.kind === 'revolver' ? ((l.limit - l.principal) * 0.5) / 400 : 0);
    B.interest(c, i);
    int += i;
    let pay = Math.min(l.principal, l.amort);
    if (g.turn >= l.maturity && l.kind !== 'revolver') pay = l.principal;
    if (pay > 0) {
      B.repay(c, pay);
      l.principal -= pay;
      princ += pay;
      if (g.turn >= l.maturity) news(g, `${l.name} matured: ${money(pay)} repaid.`, 'info');
    }
    if (l.kind === 'revolver' && g.turn >= l.maturity) l.maturity += 12; // revolvers are renewed
  }
  c.loans = c.loans.filter((l) => l.principal > 1 || l.kind === 'revolver');
  // Idle cash earns a little; an overdraft costs a lot.
  if (c.books.cash > 0) B.interest(c, (-c.books.cash * Math.max(0, g.macro.rate - 1)) / 400);
  return { interest: int, principal: princ };
}

export interface CovenantBreach { loan: Loan; kind: 'leverage' | 'coverage' | 'cash'; value: number; limit: number }
export function covenantStatus(g: GameState): { lev: number; cov: number; breaches: CovenantBreach[] } {
  const c = g.company;
  const ebitda = B.ttm(c, (q) => q.ebitda);
  const int = B.ttm(c, (q) => q.pnl.interest);
  const lev = c.books.debt <= 0 ? 0 : ebitda > 0 ? c.books.debt / ebitda : 99;
  const cov = int > 0 ? ebitda / int : 99;
  const breaches: CovenantBreach[] = [];
  if (c.quarters.length >= 2) {
    for (const l of c.loans) {
      if (l.waivedUntil >= g.turn || l.principal <= 0) continue;
      if (l.maxLeverage && lev > l.maxLeverage) breaches.push({ loan: l, kind: 'leverage', value: lev, limit: l.maxLeverage });
      else if (l.minCoverage && cov < l.minCoverage) breaches.push({ loan: l, kind: 'coverage', value: cov, limit: l.minCoverage });
      else if (l.minCash && c.books.cash < l.minCash) breaches.push({ loan: l, kind: 'cash', value: c.books.cash, limit: l.minCash });
    }
  }
  return { lev, cov, breaches };
}

export function refreshLoanOffers(g: GameState) {
  const c = g.company;
  const r = creditRating(g);
  c.rating = r.rating;
  c.ratingScore = r.score;
  const spread = Math.max(0.4, r.spread + g.macro.spread * 0.5 + FOUNDER[c.founder].loanSpread + DIFF[g.difficulty].spread - execBonus(c, 'CFO') + invSum(g, 'spread'));
  const ebitda = Math.max(0, B.ttm(c, (q) => q.ebitda));
  const rev = B.ttm(c, (q) => q.pnl.revenue);
  const b = c.books;
  const netPpe = b.ppe - b.accDep;
  const bank = () => pick(g, NAMES.banks);
  const offers: LoanOffer[] = [];
  const id = () => 'lo' + nextUid(g);
  const tight = g.macro.phase === 'recession' ? 0.6 : 1;
  const cap = debtCapacity(g, { ar: b.ar, inventory: b.inventory, ebitda, debt: b.debt, maxLev: r.maxLev });

  // A revolver is a borrowing-base facility: its limit follows receivables and inventory every quarter.
  const base = cap.base;
  const rv = c.loans.find((l) => l.kind === 'revolver');
  if (rv) rv.limit = Math.max(rv.principal, Math.min(base, rv.limit * 1.5 + 100_000));
  if (!rv) {
    const limit = base;
    if (limit > 100_000) offers.push({ id: id(), kind: 'revolver', name: `${bank()} revolving credit line`, max: limit, spread: spread + 0.3, fixedRate: 0, floating: true, term: 12, amortizing: false, minCoverage: 1.5,
      note: 'Draw and repay as needed. Sized on your receivables and inventory. A 0.5% fee applies to the unused part.' });
  }
  const cashFlowCap = cap.cashFlow;
  if (cashFlowCap > 200_000) offers.push({ id: id(), kind: 'term', name: `${bank()} term loan`, max: cashFlowCap, spread, fixedRate: 0, floating: true, term: 20, amortizing: true,
    maxLeverage: Math.round((r.maxLev + 1) * 10) / 10, minCoverage: r.score >= 58 ? 2.5 : 1.8,
    note: 'Floating rate, repaid in equal instalments over five years. Covenants are tested every quarter, starting at the end of the quarter after next.' });
  const assetCap = Math.max(0, 0.6 * netPpe - b.debt) * tight;
  if (assetCap > 200_000) offers.push({ id: id(), kind: 'equipment', name: `${bank()} asset-backed loan`, max: assetCap, spread: spread + 0.6, fixedRate: Math.round((g.macro.rate + spread + 1.2) * 20) / 20, floating: false, term: 28, amortizing: true,
    minCash: Math.round(assetCap * 0.03), note: 'Fixed rate, secured on plant and equipment. No leverage covenant, but you must keep a minimum cash balance.' });
  if (r.score >= 46 && rev > 60e6 * g.macro.cpi) offers.push({ id: id(), kind: 'bond', name: 'Seven-year corporate bond', max: Math.max(0, 2.5 * ebitda - 0.5 * b.debt), spread, fixedRate: Math.round((g.macro.rate + spread + 0.6) * 20) / 20, floating: false, term: 28, amortizing: false,
    maxLeverage: r.maxLev + 1.5, note: 'Fixed coupon, nothing repaid until maturity — then all of it at once. Refinancing risk is yours.' });
  if (c.cap.holders.length > 0 && !c.cap.isPublic && ebitda <= 0 && c.cap.lastPost > 0) offers.push({ id: id(), kind: 'venture', name: 'Venture debt facility', max: 0.25 * c.cap.lastPost * 0.2 + 250_000, spread: 0, fixedRate: Math.round((g.macro.rate + 8.5) * 2) / 2, floating: false, term: 12, amortizing: true, warrants: 1,
    minCash: 150_000, note: 'For companies with investors but no profits. Expensive, short, and the lender takes warrants (1% dilution).' });
  offers.push({ id: id(), kind: 'distressed', name: 'Specialty lender bridge loan', max: Math.max(200_000, 0.3 * rev + 0.25 * netPpe), spread: 0, fixedRate: Math.round((g.macro.rate + 13 + g.macro.spread) * 2) / 2, floating: false, term: 8, amortizing: true,
    note: 'Fast money at a punishing rate, repaid within two years. A last resort, not a plan.' });
  g.loanOffers = offers.filter((o) => o.max > 50_000);
}

/** Player actions refuse once the game has ended (a kept-going game still plays): the grade is judged on the company as it stood. */
const over = (g: GameState): ActionResult | undefined => (g.status === 'playing' || g.continued ? undefined : { ok: false, msg: 'The game is over.' });

export function takeLoan(g: GameState, offerId: string, amount: number): ActionResult {
  const ended = over(g);
  if (ended) return ended;
  const c = g.company;
  const o = g.loanOffers.find((x) => x.id === offerId);
  if (!o) return { ok: false, msg: 'That offer has expired.' };
  if (!Number.isFinite(amount)) return { ok: false, msg: 'That is not a valid amount.' };
  amount = Math.min(amount, o.max);
  if (amount < 10_000) return { ok: false, msg: 'Amount too small.' };
  const drawn = o.kind === 'revolver' ? 0 : amount;
  const loan: Loan = {
    id: 'ln' + nextUid(g), kind: o.kind, name: o.name, principal: drawn, limit: o.kind === 'revolver' ? amount : 0, spread: o.spread, fixedRate: o.fixedRate, floating: o.floating,
    // waivedUntil is inclusive: no test at the close of this quarter or the next (the term loan's note says so)
    start: g.turn, maturity: g.turn + o.term, amort: o.amortizing ? drawn / o.term : 0, maxLeverage: o.maxLeverage, minCoverage: o.minCoverage, minCash: o.minCash, breaches: 0, waivedUntil: g.turn + 1,
  };
  c.loans.push(loan);
  if (drawn > 0) B.borrow(c, drawn);
  B.expense(c, 'other', amount * 0.01, 'cash'); // arrangement fee
  if (o.warrants) dilute(g, o.warrants, 'Lender warrants');
  g.loanOffers = g.loanOffers.filter((x) => x.id !== offerId);
  return { ok: true, msg: o.kind === 'revolver' ? `Credit line of ${money(amount)} opened. Draw on it when you need cash.` : `Borrowed ${money(amount)} at ${loanRate(g, loan).toFixed(2)}%.` };
}

export function drawRevolver(g: GameState, amount: number): ActionResult {
  const ended = over(g);
  if (ended) return ended;
  const l = g.company.loans.find((x) => x.kind === 'revolver');
  if (!l) return { ok: false, msg: 'No credit line.' };
  if (!Number.isFinite(amount)) return { ok: false, msg: 'That is not a valid amount.' };
  amount = Math.min(amount, l.limit - l.principal);
  if (amount <= 0) return { ok: false, msg: 'The line is fully drawn.' };
  l.principal += amount;
  B.borrow(g.company, amount);
  return { ok: true, msg: `Drew ${money(amount)} on the credit line.` };
}

export function repayLoan(g: GameState, loanId: string, amount: number): ActionResult {
  const ended = over(g);
  if (ended) return ended;
  const c = g.company;
  const l = c.loans.find((x) => x.id === loanId);
  if (!l) return { ok: false, msg: 'Loan not found.' };
  if (!Number.isFinite(amount)) return { ok: false, msg: 'That is not a valid amount.' };
  amount = Math.min(amount, l.principal, Math.max(0, c.books.cash));
  if (amount <= 0) return { ok: false, msg: 'Nothing to repay, or no cash.' };
  const fee = l.kind === 'bond' ? amount * 0.02 : 0;
  B.repay(c, amount);
  if (fee) B.expense(c, 'other', fee, 'cash');
  l.principal -= amount;
  if (l.amort > 0) l.amort = l.principal / Math.max(1, l.maturity - g.turn);
  if (l.principal <= 1 && l.kind !== 'revolver') c.loans = c.loans.filter((x) => x !== l);
  return { ok: true, msg: `Repaid ${money(amount)}${fee ? ` (plus ${money(fee)} early-redemption premium)` : ''}.` };
}

// ───────────────────────── valuation ─────────────────────────

/** Revenue mix by industry for the latest quarter (falls back to the primary industry). */
function revenueMix(c: Company): Partial<Record<IndustryId, number>> {
  const last = c.quarters[c.quarters.length - 1];
  const out: Partial<Record<IndustryId, number>> = {};
  let tot = 0;
  if (last) for (const v of Object.values(last.byInd)) tot += v!.rev;
  if (tot <= 0) return { [c.primary]: 1 };
  for (const [k, v] of Object.entries(last!.byInd)) out[k as IndustryId] = v!.rev / tot;
  return out;
}

/**
 * Year-on-year growth from a run of quarterly revenues. With two years of history: the last four quarters
 * against the four before. With less, the run is annualised from its first quarter to its last (comparing
 * a year against a single earlier quarter would understate it).
 */
export function growthOf(revs: number[]): number {
  if (revs.length < 8) {
    if (revs.length < 2) return 0.3;
    const a = revs[0], b = revs[revs.length - 1];
    return a > 0 ? clamp((b / a) ** (4 / (revs.length - 1)) - 1, -0.5, 2) : 0.3;
  }
  const last = revs.slice(-4).reduce((s, x) => s + x, 0);
  const prevQ = revs.slice(-8, -4);
  const prev = (prevQ.reduce((s, x) => s + x, 0) * 4) / prevQ.length;
  return prev > 0 ? clamp(last / prev - 1, -0.5, 2) : 0.3;
}
export const revenueGrowth = (c: Company): number => growthOf(c.quarters.map((q) => q.pnl.revenue));

/** Quarters of sales a new grid office needs before its growth is like-for-like: two full years, one in each year compared. */
export const LIKE_FOR_LIKE_Q = 8;
/**
 * Like-for-like revenue: each quarter's revenue less the sales of new grid offices without two full years of them. A
 * grid plant sells its whole output from its first quarter, so a new one's sales are a step the valuation already counts
 * at cost, not growth (as retailers leave new stores out of like-for-like sales). It joins once both years compared
 * include it. Elsewhere a new office wins its customers over time, and that is growth.
 */
export function likeForLike(revs: number[], plants: readonly NewPlant[]): number[] {
  const out = revs.slice();
  for (const p of plants) {
    const h = p.rev;
    if (!h || h.length >= LIKE_FOR_LIKE_Q) continue;
    h.forEach((x, i) => {
      const j = out.length - h.length + i;
      if (j >= 0) out[j] = Math.max(0, out[j] - x);
    });
  }
  return out;
}
/**
 * A record of new plant, the same for the player and rivals; `done` is the first quarter it can sell. A whole new
 * office in a grid industry (`office`) also tracks its sales for like-for-like growth; an expansion's sales cannot be
 * told apart from the rest of the office's, and it adds a fraction of what a new plant does. (A rival's record also
 * names its office: see `notePlant` in rivals.ts.)
 */
export function newPlant(ind: IndustryId, cost: number, done: number, office?: object): NewPlant {
  return office && INDUSTRIES[ind].grid ? { cost, done, rev: [] } : { cost, done };
}

/**
 * What investors add at each stage gate passed, beyond the odds. Passing a gate that had a chance p makes what went in
 * worth 1/p as much (that risk is gone); the premium is for the prize ahead. Without it R&D would be a fair coin flip
 * that creates nothing; with it, a programme that keeps passing its gates earns a return on what went into each stage.
 */
export const GATE_PREMIUM = 1.35;
/** Quarters over which a finished project's value passes into the accounts, as its sales and technology arrive. */
export const DONE_CARRY_Q = 8;
/** A partner licensing a project pays this share of its risk-adjusted value: the rest is its price for taking the risk. */
export const LICENSE_SHARE = 0.9;

export interface ProjectValue {
  spent: number; // put into the project so far (for one the game began with, what its finished stages cost)
  gates: { name: string; p: number; mark: number }[]; // gates passed; each multiplied the project's value by its mark
  risked: number; // spent, marked up at each gate passed
  value: number; // what investors pay for it today: the mark-ups move with the market's mood, the spending does not
  carry: number; // share of a finished project's value still carried (1 while in development)
}

/**
 * A staged project's risk-adjusted value, built from what was spent on it. A stage's spending counts at cost while
 * the stage runs; when its gate is passed, everything in the project is marked up by GATE_PREMIUM ÷ the chance of
 * passing (a 40% gate: ×3.4). A failed gate takes it to nothing. So starting or stopping a project moves no value, and a
 * project that has passed nothing is worth what was spent on it (it used to be valued at chance × 40 × its sizing cost
 * from the first day, which a free start and a free stop turned into value from nothing). A finished project keeps its
 * value at completion, less an eighth a quarter, while its benefits reach the accounts (it used to vanish at once).
 */
export function projectValue(g: GameState, inv: ActiveInvestment): ProjectValue {
  const def = INV[inv.def];
  const out: ProjectValue = { spent: 0, gates: [], risked: 0, value: 0, carry: 0 };
  const done = inv.state === 'active';
  if (!def?.stages || (inv.state !== 'ramp' && !done)) return out;
  const passed = done ? def.stages.length : inv.stage;
  let v = 0;
  for (let i = 0; i < passed; i++) {
    const st = def.stages[i];
    const mark = GATE_PREMIUM / st.p;
    out.spent += st.cost * inv.upfront;
    v = (v + st.cost * inv.upfront) * mark;
    out.gates.push({ name: st.name, p: st.p, mark });
  }
  if (!done) {
    const st = def.stages[passed];
    const q = stageQ(g, st);
    const now = st.cost * inv.upfront * clamp((q - inv.stageLeft) / q, 0, 1);
    out.spent += now;
    v += now;
  }
  out.risked = v;
  out.carry = done ? Math.max(0, 1 - inv.age / DONE_CARRY_Q) : 1;
  out.value = (out.spent + (v - out.spent) * g.macro.sentiment) * out.carry;
  return out;
}
/** A project with results: it has passed at least one stage gate. */
export const provenProject = (inv: ActiveInvestment) => !!INV[inv.def]?.stages && (inv.state === 'active' || (inv.state === 'ramp' && inv.stage > 0));

/** Risk-adjusted value of staged R&D (mostly matters for biotech); `proven`: only projects that have passed a gate. */
export function pipelineValue(g: GameState, proven = false): number {
  let v = 0;
  for (const inv of g.company.investments) if (!proven || provenProject(inv)) v += projectValue(g, inv).value;
  return v;
}

export interface ValueInputs {
  rev: number; // last twelve months
  ebitda: number; // last twelve months
  growth: number; // revenue growth, year on year
  mix: Partial<Record<IndustryId, number>>; // revenue weights by industry
  tech: number;
  brand: number;
  reputation: number;
  sentiment: number; // market mood (and anything else that scales every multiple)
  rate: number; // central-bank rate, %
  cash: number;
  debt: number;
  pipeline?: number; // risk-adjusted R&D still in progress
  cip?: number; // plant under construction, at cost: it earns nothing yet, but it is worth what it cost to build
  bought?: number; // businesses bought, at the price paid until a year of their sales is in the accounts
  promise?: number; // what a young company is worth on its story alone
  assets?: number; // what the assets would fetch
  minority?: number; // value of stakes in its plants that outside funds own
}

/**
 * Transparent multiples-based valuation, used for the player and every rival alike. Fast growers are
 * priced on revenue; as growth slows below about 25% a year investors increasingly price the profits
 * instead, with an EBITDA multiple that agrees with the revenue multiple for a company earning its
 * industry's typical margin. Higher interest rates lower every multiple.
 */
export function valueCompany(x: ValueInputs): { equity: number; parts: Record<string, number> } {
  let mult = 0, target = 0;
  for (const [k, w] of Object.entries(x.mix)) {
    mult += w! * INDUSTRIES[k as IndustryId].revMult;
    target += w! * INDUSTRIES[k as IndustryId].targetMargin;
  }
  const margin = x.rev > 0 ? x.ebitda / x.rev : -1;
  const growthF = clamp(1 + 1.6 * (x.growth - 0.1), 0.4, 3.2);
  const marginF = clamp(1 + 2 * (margin - target), 0.35, 1.8);
  const ebitdaMult = mult / Math.max(0.05, target);
  const byRev = x.rev * mult * growthF * marginF;
  const byEbitda = Math.max(0, x.ebitda) * ebitdaMult * growthF;
  const ebitdaW = clamp((0.25 - x.growth) / 0.25, 0, 0.8);
  const qualityF = (1 + (x.tech - 50) / 250) * (1 + (x.brand - 30) / 300) * (0.9 + (0.2 * x.reputation) / 100);
  const rateF = clamp(1 - 0.04 * (x.rate - 3), 0.75, 1.15);
  const ops = ((1 - ebitdaW) * byRev + ebitdaW * byEbitda) * qualityF * x.sentiment * rateF;
  const pipeline = x.pipeline ?? 0, promise = x.promise ?? 0, assets = x.assets ?? 0, cip = x.cip ?? 0, bought = x.bought ?? 0;
  const ev = Math.max(ops + pipeline + cip + bought, promise, assets);
  const minority = x.minority ?? 0;
  const equity = Math.max(0, ev + x.cash - x.debt - minority);
  return {
    equity,
    parts: { minority, rev: x.rev, ebitda: x.ebitda, mult, growth: x.growth, growthF, margin, target, marginF, byRev, byEbitda, ebitdaMult, ebitdaW, qualityF, sentiment: x.sentiment, rate: x.rate, rateF, ops, pipeline, cip, bought, promise, assets, ev, cash: x.cash, debt: x.debt },
  };
}

/**
 * What an infrastructure fund would pay for the whole of a running plant: a year of its contribution times
 * the industry's EBITDA multiple, with a premium because such funds accept a lower return for steady cash.
 */
export function plantValue(g: GameState, o: Office, fundPremium = 1.25): number {
  const def = INDUSTRIES[o.ind];
  const h = o.hist.slice(-4);
  const contrib = h.length ? (h.reduce((s, x) => s + x.contrib, 0) * 4) / h.length : 0;
  return Math.max(0, contrib) * (def.revMult / def.targetMargin) * fundPremium * g.macro.sentiment * clamp(1 - 0.04 * (g.macro.rate - 3), 0.75, 1.15);
}
/** Project and equipment loans secured on an office's plant. */
export const plantLoans = (g: GameState, o: Office) => g.company.loans.filter((l) => l.office === o.id);
/** The plant's value to its owners: what a fund would pay for all of it, less the loans secured on it. */
export const plantEquity = (g: GameState, o: Office, fundPremium = 1.25) => Math.max(0, plantValue(g, o, fundPremium) - plantLoans(g, o).reduce((s, l) => s + l.principal, 0));
/** This quarter's interest and scheduled repayment on the loans secured on an office's plant. */
export const plantDebtService = (g: GameState, o: Office) => plantLoans(g, o).reduce((s, l) => s + (l.principal * loanRate(g, l)) / 400 + Math.min(l.principal, l.amort), 0);

/** What the plant in some rival offices is worth to a buyer: 60% of what it would cost to build. */
export const plantFairValue = (offices: readonly RivalOffice[]) => offices.reduce((s, ro) => s + (isCapital(ro.ind) ? ro.cap * INDUSTRIES[ro.ind].capPerUnit * 1000 * 0.6 : 0), 0);
/** A deal's price split over the rival offices bought, in proportion to their sales (evenly if none sell). */
export function dealSplit(g: GameState, offices: readonly RivalOffice[], paid: number): number[] {
  const sales = offices.map((ro) => ro.share * marketUnits(g, ro.city, ro.ind) * localPrice(g, ro.city, ro.ind));
  const tot = sales.reduce((s, x) => s + x, 0);
  return sales.map((x) => paid * (tot > 0 ? x / tot : 1 / offices.length));
}
/** The fund that owns part of your plant where a rival office would be merged into one of your offices, if any. */
export const fundStakeIn = (g: GameState, ro: RivalOffice) => g.company.offices.find((o) => o.city === ro.city && o.ind === ro.ind)?.minority ?? 0;
/**
 * What the funds that own part of your plants put into a deal for rival offices. An office bought into a plant a fund
 * part-owns enlarges the fund's stake, so the fund pays its share of that office's part of the price, as it does for a
 * business bought into the plant (mna.ts) or an expansion. Without it the fund took its share of the bought plant's
 * earnings and value for nothing.
 */
export const fundsShare = (g: GameState, offices: readonly RivalOffice[], paid: number) =>
  dealSplit(g, offices, paid).reduce((s, x, i) => s + fundStakeIn(g, offices[i]) * x, 0);

/** Private companies trade at a discount for illiquidity — on the business, not on the cash in the bank. */
export const PRIVATE_DISCOUNT = 0.8;
export const privateValue = (equity: number, cash: number, debt: number) => Math.max(0, PRIVATE_DISCOUNT * (equity - (cash - debt)) + (cash - debt));

/**
 * The whole business, however it is financed: what the shares are worth, plus debt less cash, plus the funds'
 * stakes in its plants. Ranking by growth uses this, so project finance does not hide a company's growth and
 * raising cash cannot fake it.
 */
export function enterpriseValue(c: Company): number {
  const funds = (c.valParts?.minority ?? 0) * (c.cap.isPublic ? 1 : PRIVATE_DISCOUNT);
  return Math.max(0, c.valuation - c.books.cash - c.books.securities + c.books.debt + funds);
}
/** A rival's enterprise value, on the same basis. */
export const rivalEV = (r: Rival) => Math.max(0, r.valuation - r.cash + r.debt);
/**
 * Record what a company paid for an acquisition (including debt it took on), in today's money. Growth is judged
 * against everything put into the business, so buying a rival with borrowed money is not growth in itself.
 */
/** A rival bought out (by you or another rival): remember what it was worth, so its owners' growth is judged at the sale. */
export function noteRivalExit(g: GameState, r: Rival, value = r.valuation) {
  g.counters[`rivalExit${r.id}`] = Math.max(0, value) / g.macro.cpi;
}
export function noteAcquisition(g: GameState, paid: number, rivalId?: number) {
  const k = rivalId === undefined ? 'acquiredEV' : `rivalAcqEV${rivalId}`;
  g.counters[k] = (g.counters[k] ?? 0) + Math.max(0, paid) / g.macro.cpi;
}

/**
 * Share of a new plant's cost still carried at cost: valuation works from the last twelve months of sales, which take
 * a year to include a new plant in full, so until then the part not yet in them counts at what it cost. The year runs
 * from the plant's first quarter of sales (`done`), so it is carried in full until it has sold anything.
 */
export const rampCarry = (g: GameState, r: { done: number }) => Math.max(0, 1 - (g.turn - r.done + 1) / 4);
/** New plant still matters to valuation: part of it is carried at cost, or its sales are not yet like-for-like. */
export const plantStillNew = (g: GameState, r: NewPlant) => rampCarry(g, r) > 0 || (!!r.rev && r.rev.length < LIKE_FOR_LIKE_Q);
/** The part of an office's recent plant (or, with `bought`, of the businesses it bought) the accounts do not yet reflect. */
const carried = (g: GameState, o: Office, bought: boolean) => (o.ramp ?? []).reduce((t, r) => t + (!!r.bought === bought ? r.cost * rampCarry(g, r) : 0), 0);
/** Plant under construction, plus the part of recently finished plant that the accounts do not yet reflect, at cost. */
export const plantAtCost = (g: GameState) => g.company.offices.reduce((s, o) => s + o.building.reduce((t, b) => t + b.cost, 0) + carried(g, o, false), 0);
/** Businesses bought, at the price paid, for the part of them the accounts do not yet reflect. */
export const boughtAtCost = (g: GameState) => g.company.offices.reduce((s, o) => s + carried(g, o, true), 0);
/**
 * Record a business bought into an office, for valuation, as new plant is recorded. A deal used to read as growth: the
 * bought sales re-rated the whole company until they counted in both years compared (and the value could be timed for
 * the end of a game), while the price had simply left the bank. Now the business is carried at what was paid, less a
 * quarter for each quarter of its sales in the trailing year, and its sales stay out of growth until both years compared
 * include them. Bought into an office that already sold, it is the share of the office's customers that came with it,
 * and the office's older records follow only the rest. `shareBefore` is the office's market share before the deal.
 */
export function noteBought(g: GameState, o: Office, paid: number, shareBefore: number) {
  const part = o.share > 0 ? clamp((o.share - shareBefore) / o.share, 0, 1) : 1;
  for (const r of o.ramp ?? []) if (r.rev) r.part = (r.part ?? 1) * (1 - part);
  (o.ramp ??= []).push({ cost: Math.max(0, paid), done: g.turn, rev: [], bought: true, part });
}

/** The player's company, valued. Returns equity value and every factor that went into it. */
export function valuation(g: GameState): { equity: number; parts: Record<string, number> } {
  const c = g.company;
  const b = c.books;
  const sentiment = g.macro.sentiment * tempMod(g, 'valuation') * (c.cap.isPublic ? 1 : FOUNDER[c.founder].valuation);
  const revs = c.quarters.map((q) => q.pnl.revenue);
  const v = valueCompany({
    rev: B.ttm(c, (q) => q.pnl.revenue),
    // investors look through the one-off cost of opening offices and plant (setup, project-finance fees, running costs
    // before the first sale): left in the trailing year, it cut the multiple on the whole business for a year, then
    // lifted it again (rivals pay theirs out of cash and sell from their first quarter, so theirs never reaches EBITDA)
    ebitda: B.ttm(c, (q) => q.ebitda + (q.opening ?? 0)),
    // like-for-like: the sales of a new grid plant or a business bought are not growth until both years compared include them
    growth: growthOf(likeForLike(revs, c.offices.flatMap((o) => o.ramp ?? []))),
    mix: revenueMix(c),
    tech: c.tech[c.primary] ?? 40, brand: c.brand, reputation: c.reputation, sentiment, rate: g.macro.rate,
    cash: b.cash + b.securities, debt: b.debt, pipeline: pipelineValue(g),
    // a plant being built is carried at cost until it runs (without this, building one on borrowed money wiped out the
    // equity until the plant came online: the loan counted at once, the plant not at all)
    cip: plantAtCost(g),
    // so is a business bought, at the price paid, until its sales are in the trailing year
    bought: boughtAtCost(g),
    promise: 2.2e6 * g.macro.cpi * sentiment * (1 + companyHeadcount(c) / 40) * Math.exp(-g.turn / 24),
    assets: 0.5 * (b.ppe - b.accDep) + 0.6 * b.ar + 0.4 * b.inventory,
    // the funds' stakes, valued as the market values the rest of the company (no infrastructure-fund premium)
    minority: c.offices.reduce((s, o) => s + (o.minority ?? 0) * plantEquity(g, o, 1), 0),
  });
  v.parts.opening = B.ttm(c, (q) => q.opening ?? 0);
  v.parts.growthAll = growthOf(revs);
  return v;
}

export const founderStake = (c: Company) => c.cap.founder / c.cap.shares;

/** The most a steady, covered dividend adds to the premium the market pays for a listed company's business. */
export const DIV_SUPPORT = 0.05;
/** A dividend of at least this share of the year's profit counts in full; a token one counts in proportion. */
export const DIV_FULL_PAYOUT = 0.3;
/**
 * Income investors pay a little more for a listed company that pays a steady dividend its profits cover: the support
 * builds over a year of payments without a cut, counts in full from a payout of 30% of the year's profit (a token
 * dividend counts in proportion; one bigger than the profit, not at all), and only in a mature company, in the same
 * proportion as investors price its profits rather than its revenue (none while it grows more than 25% a year).
 * It is the premium's resting point: the premium moves towards 1 + support, so a cut that ends the record loses it.
 */
export function dividendSupport(g: GameState): { support: number; steady: number; payout: number; size: number; mature: number } {
  const c = g.company;
  const cap = c.cap;
  const paid = cap.divPaid ?? 0;
  if (!cap.isPublic || paid <= 0) return { support: 0, steady: 0, payout: 0, size: 0, mature: 0 };
  const ni = B.ttm(c, (q) => q.ni);
  const payout = ni > 0 ? (4 * paid) / ni : Infinity;
  const steady = clamp((cap.divStreak ?? 0) / 4, 0, 1);
  const size = payout <= 1 ? Math.min(1, payout / DIV_FULL_PAYOUT) : 0;
  const mature = clamp((c.valParts?.ebitdaW ?? 0) / 0.8, 0, 1);
  return { support: DIV_SUPPORT * steady * size * mature, steady, payout, size, mature };
}

/**
 * Update valuation and (if listed) the share price. Called once per quarter after the books close. The market's
 * premium or discount applies to the business, as the private-company discount does: cash in the bank is worth what
 * it is and debt is owed in full, so paying a dividend lowers the market value by exactly what is paid out.
 */
export function revalue(g: GameState) {
  const c = g.company;
  const v = valuation(g);
  c.valParts = v.parts;
  const cap = c.cap;
  if (cap.isPublic) {
    const last = c.quarters[c.quarters.length - 1];
    const eps = last ? last.ni / cap.shares : 0;
    // the business, without its cash and debt: what the premium applies to, and the scale a surprise is judged on
    const business = Math.max(0, v.parts.ev - v.parts.minority);
    const surprise = clamp((eps - cap.expectedEps) / Math.max(Math.abs(cap.expectedEps), (business / cap.shares) * 0.01, 1e-9), -0.3, 0.3);
    const support = dividendSupport(g).support;
    cap.premium = clamp(cap.premium + 0.3 * (1 + support - cap.premium) + 0.6 * surprise + normal(g, 0, 0.04), 0.5, 1.8);
    c.valuation = v.equity > 0 ? Math.max(0, cap.premium * business + v.parts.cash - v.parts.debt) : 0;
    cap.price = c.valuation / cap.shares;
    cap.expectedEps = 0.6 * cap.expectedEps + 0.4 * eps * 1.03;
    c.valParts.premium = cap.premium;
    c.valParts.surprise = surprise;
    c.valParts.divSupport = support;
  } else {
    c.valParts.discount = PRIVATE_DISCOUNT;
    c.valuation = privateValue(v.equity, v.parts.cash, v.parts.debt);
    cap.price = c.valuation / cap.shares;
  }
}

// ───────────────────────── equity ─────────────────────────

export function dilute(g: GameState, pctNew: number, holder: string) {
  const cap = g.company.cap;
  const n = (cap.shares * pctNew) / 100;
  cap.shares += n;
  cap.holders.push({ name: holder, shares: n, round: 'grant', price: 0 });
}

const ROUNDS = ['Seed', 'Series A', 'Series B', 'Series C', 'Series D', 'Growth round', 'Late-stage round'];

export function refreshEquityOffer(g: GameState) {
  const c = g.company;
  const cap = c.cap;
  g.equityOffer = undefined;
  if (cap.isPublic || cap.ipoStage > 0) return;
  // Results bring investors back early: the quarter after a stage gate is passed they will talk, however recent the last
  // round (a programme that has just cleared a gate is when it raises; without this a drug company burned through its
  // cash between rounds while its value sat on paper).
  const fresh = g.counters.gatePassed === g.turn - 1;
  if (g.turn - cap.lastRoundTurn < 3 && cap.rounds > 0 && !fresh) return;
  const s = g.macro.sentiment;
  const growth = revenueGrowth(c);
  const last = c.quarters[c.quarters.length - 1];
  const costs = last ? Math.max(1, last.pnl.revenue - last.ebitda) : 1;
  const runway = c.books.cash / costs;
  // Investors need a story — growth, a pipeline, or a young company with promise — and a reason you need the money.
  // A pipeline with results (a project past a stage gate) is a growth story in its own right; one that has only been
  // started is not (counting any pipeline let a project started this quarter, and stopped after the raise, buy the round).
  const proven = pipelineValue(g, true);
  const pipelineStory = proven > 0.3 * Math.max(1, c.valuation);
  const story = pipelineStory ? Math.max(growth, 0.35) : growth;
  const appetite = DIFF[g.difficulty].appetite + equityAppetite(s, story, runway) + (g.turn < 8 ? 0.5 : 0) + (proven > 0 ? 0.35 : 0);
  if (appetite < 0.2) return;
  const enthusiasm = clamp(randRange(g, 0.85, 1.12) * (0.9 + 0.15 * Math.min(1, appetite)), 0.7, 1.25);
  // They price the business and take the cash at face value.
  const net = c.books.cash + c.books.securities - c.books.debt;
  const pre = Math.max(400_000, (c.valuation - net) * enthusiasm + net);
  const down = cap.lastPost > 0 && pre < cap.lastPost * 0.9;
  g.equityOffer = {
    round: ROUNDS[Math.min(cap.rounds, ROUNDS.length - 1)], investor: pick(g, NAMES.investors), pre,
    // a company valued mostly for its proven pipeline has years of trials to pay for, and investors fund it in bigger rounds
    maxPct: pipelineStory ? 0.35 : s < 0.9 ? 0.3 : 0.25,
    note: down ? 'This would be a down round: a lower valuation than your last raise. Expect unhappy employees and earlier investors.'
      : fresh && g.turn - cap.lastRoundTurn < 3 && cap.rounds > 0 ? 'Your stage-gate result has brought investors back sooner than usual.'
      : pipelineStory ? 'Your pipeline has results. Investors will take up to 35% to fund the stages ahead.'
      : s < 0.9 ? 'Capital is scarce right now; investors want a bigger stake.' : 'Standard terms. One board seat.',
  };
}

export function raiseEquity(g: GameState, pct: number): ActionResult {
  const ended = over(g);
  if (ended) return ended;
  const c = g.company;
  const cap = c.cap;
  const of = g.equityOffer;
  if (!of) return { ok: false, msg: 'No investors at the table this quarter.' };
  if (!Number.isFinite(pct)) return { ok: false, msg: 'That is not a valid amount.' };
  pct = clamp(pct, 0.02, of.maxPct);
  const price = of.pre / cap.shares;
  const newShares = (cap.shares * pct) / (1 - pct);
  const gross = newShares * price;
  B.issueEquity(c, gross * 0.96);
  const down = cap.lastPost > 0 && of.pre < cap.lastPost * 0.9;
  cap.shares += newShares;
  cap.holders.push({ name: of.investor, shares: newShares, round: of.round, price });
  cap.lastRoundTurn = g.turn;
  cap.lastPost = of.pre + gross;
  cap.rounds++;
  cap.price = price;
  cap.boardPressure = Math.min(10, cap.boardPressure + 1);
  if (down) {
    for (const o of c.offices) o.morale = clamp(o.morale - 6, 0, 100);
    c.reputation = clamp(c.reputation - 3, 0, 100);
  }
  g.equityOffer = undefined;
  g.counters.equityRaised = (g.counters.equityRaised ?? 0) + gross;
  news(g, `${c.name} closed its ${of.round}: ${money(gross)} from ${of.investor} at a ${money(of.pre)} pre-money valuation.`, down ? 'bad' : 'good');
  return { ok: true, msg: `Raised ${money(gross * 0.96)} net. You now own ${(founderStake(c) * 100).toFixed(1)}%.` };
}

export function ipoChecklist(g: GameState): { ok: boolean; items: { label: string; ok: boolean; tip: string }[] } {
  const c = g.company;
  const rev = B.ttm(c, (q) => q.pnl.revenue);
  // listing needs scale; what counts as scale depends on how the market values the industry
  const min = DIFF[g.difficulty].ipoMinRev * g.macro.cpi * Math.min(1, INDUSTRIES[c.primary].capTarget) * (g.rules?.sprint ? SPRINT_BARS.ipoRev : 1);
  const items = [
    { label: `Revenue of at least ${money(min)} a year`, ok: rev >= min, tip: 'Public investors want scale. Smaller listings get no analyst coverage and trade poorly.' },
    { label: 'Two years of quarterly accounts', ok: g.turn >= 8, tip: 'Regulators require audited history.' },
    { label: 'A Chief Financial Officer', ok: !!exec(c, 'CFO'), tip: 'Nobody will underwrite a listing without a CFO to sign the accounts.' },
    { label: 'Reputation of 40 or better', ok: c.reputation >= 40, tip: 'Underwriters will not attach their name to a company with a bad one.' },
    { label: 'An open IPO window (market sentiment ≥ 0.85)', ok: g.macro.sentiment >= 0.85, tip: 'In bear markets, new listings simply do not get done.' },
    { label: 'No covenant breaches outstanding', ok: covenantStatus(g).breaches.length === 0, tip: 'A company in default cannot list.' },
  ];
  return { ok: items.every((i) => i.ok) && !c.cap.isPublic && c.cap.ipoStage === 0, items };
}

export function startIPO(g: GameState): ActionResult {
  const ended = over(g);
  if (ended) return ended;
  const c = g.company;
  if (!ipoChecklist(g).ok) return { ok: false, msg: 'Not ready to list yet.' };
  c.cap.ipoStage = 1;
  B.expense(c, 'other', 1.5e6 * g.macro.cpi, 'cash');
  news(g, `${c.name} has filed to go public.`, 'good');
  return { ok: true, msg: 'Filed. The roadshow happens next quarter and shares price the quarter after — if the window stays open.' };
}

/** Advance an IPO in progress. Called each quarter after revaluation. */
export function stepIPO(g: GameState) {
  const c = g.company;
  const cap = c.cap;
  if (cap.ipoStage === 0) return;
  if (g.macro.sentiment < 0.72) {
    cap.ipoStage = 0;
    news(g, `Markets have turned. ${c.name} has pulled its IPO; the fees already paid are gone.`, 'bad');
    return;
  }
  if (cap.ipoStage === 1) {
    cap.ipoStage = 2;
    news(g, `${c.name}'s IPO roadshow is under way.`, 'info');
    return;
  }
  const v = valuation(g);
  const intrinsic = v.equity / cap.shares;
  // Bankers price below fair value so the deal clears; how far below, and how the first day trades, depends on the mood.
  const s = g.macro.sentiment;
  const discount = clamp(0.88 + 0.12 * (s - 1) + normal(g, 0, 0.03), 0.75, 0.97);
  const pop = clamp(normal(g, 0.1 + 0.4 * (s - 1), 0.12), -0.25, 0.8);
  const price = intrinsic * discount;
  const newShares = (cap.shares * 0.18) / 0.82;
  const gross = newShares * price;
  B.issueEquity(c, gross * 0.93);
  cap.shares += newShares;
  cap.holders.push({ name: 'Public shareholders', shares: newShares, round: 'IPO', price });
  cap.isPublic = true;
  cap.ipoTurn = g.turn;
  cap.ipoStage = 0;
  cap.lastRoundTurn = g.turn; // the listing is an offering: a follow-on waits like any other
  cap.premium = clamp(discount * (1 + pop), 0.5, 1.8);
  cap.price = intrinsic * cap.premium;
  cap.lastPost = cap.price * cap.shares;
  const last = c.quarters[c.quarters.length - 1];
  cap.expectedEps = last ? last.ni / cap.shares : 0;
  c.valuation = cap.price * cap.shares;
  g.counters.equityRaised = (g.counters.equityRaised ?? 0) + gross;
  news(g, `${c.name} is now a public company. Shares priced at ${sharePrice(price)} and closed the first day at ${sharePrice(cap.price)} (${pop >= 0 ? '+' : '−'}${Math.abs(pop * 100).toFixed(0)}%). ${money(gross * 0.93)} raised after fees.`, 'good');
}

export function followOn(g: GameState, pct: number): ActionResult {
  const ended = over(g);
  if (ended) return ended;
  const c = g.company;
  const cap = c.cap;
  if (!cap.isPublic) return { ok: false, msg: 'Only listed companies can sell shares to the public.' };
  if (!(cap.price > 0)) return { ok: false, msg: 'Your shares trade at nothing: new ones would raise no money.' };
  if (g.turn - cap.lastRoundTurn < 2) return { ok: false, msg: 'Investors need a couple of quarters between offerings.' };
  if (!Number.isFinite(pct)) return { ok: false, msg: 'That is not a valid amount.' };
  pct = clamp(pct, 0.02, 0.2);
  const price = cap.price * 0.94;
  const n = (cap.shares * pct) / (1 - pct);
  B.issueEquity(c, n * price * 0.96);
  cap.shares += n;
  cap.holders.push({ name: 'Public shareholders', shares: n, round: 'Follow-on', price });
  cap.lastRoundTurn = g.turn;
  cap.premium = clamp(cap.premium * (1 - pct * 0.6), 0.5, 1.8); // the market reads new supply as a signal
  return { ok: true, msg: `Sold ${(pct * 100).toFixed(0)}% new shares at $${price.toFixed(2)} and raised ${money(n * price * 0.96)}.` };
}

/** Shares held outside the founder, from the cap table itself. */
export const outsideShares = (cap: CapTable) => cap.holders.reduce((s, h) => s + h.shares, 0);

/**
 * Retire shares bought back in the market. Sellers are the outside holders, pro rata (the founder does
 * not sell), and no more than half of all outside shares can be bought in one go. Keeps the cap table
 * adding up: founder + holders = shares. Returns the number of shares retired.
 */
export function retireShares(cap: CapTable, n: number): number {
  const outside = outsideShares(cap);
  n = Math.min(n, outside * 0.5);
  if (!(n > 0)) return 0;
  const f = n / outside;
  for (const h of cap.holders) h.shares -= h.shares * f;
  cap.shares -= n;
  return n;
}

export function buyBack(g: GameState, amount: number): ActionResult {
  const ended = over(g);
  if (ended) return ended;
  const c = g.company;
  const cap = c.cap;
  if (!cap.isPublic) return { ok: false, msg: 'Buybacks need a public market for your shares.' };
  if (!(cap.price > 0)) return { ok: false, msg: 'Your shares trade at nothing: there is no price to buy them back at.' };
  amount = Math.min(amount, c.books.cash * 0.8);
  const want = amount / (cap.price * 1.03);
  if (want <= 0 || amount < 10_000) return { ok: false, msg: 'Not enough cash for a buyback.' };
  const n = retireShares(cap, want);
  if (n <= 0) return { ok: false, msg: 'There are no outside shares left to buy.' };
  B.buyback(c, n * cap.price * 1.03);
  return { ok: true, msg: `Bought back ${Math.round(n).toLocaleString()} shares${n < want - 1 ? ' — as many as holders would sell' : ''}. You now own ${(founderStake(c) * 100).toFixed(1)}%.` };
}

/** Profit made locally in one country this quarter: office contribution less office depreciation. */
export interface LocalProfit { rev: number; pre: number; taxW: number }

/** Add tax losses to a country's pool (and the total shown on the books). */
export function addNol(c: Company, country: string, amt: number) {
  c.nolBy[country] = Math.max(0, (c.nolBy[country] ?? 0) + amt);
  c.nol = Object.values(c.nolBy).reduce((a, b) => a + b, 0);
}

/**
 * Corporate tax, country by country. Each country taxes what was earned there: its offices' own profit
 * plus a revenue-weighted share of head-office costs, R&D programmes, interest and one-offs. A loss in one
 * country is carried forward there and shelters nothing anywhere else (up to 80% of a later year's profit).
 */
export function countryTax(local: Map<string, LocalProfit>, pretax: number, nolBy: Record<string, number>, home: { country: string; rate: number }, adj = 1) {
  const rows = local.size ? [...local.entries()] : [[home.country, { rev: 0, pre: 0, taxW: 0 }] as [string, LocalProfit]];
  const totRev = rows.reduce((s, [, x]) => s + x.rev, 0);
  const central = pretax - rows.reduce((s, [, x]) => s + x.pre, 0);
  const nol = { ...nolBy };
  const by: Record<string, { pre: number; tax: number }> = {};
  let tax = 0;
  for (const [k, x] of rows) {
    const p = x.pre + central * (totRev > 0 ? x.rev / totRev : 1 / rows.length);
    const rate = x.rev > 0 ? x.taxW / x.rev : home.rate;
    let t = 0;
    if (p > 0) {
      const use = Math.min(nol[k] ?? 0, p * 0.8);
      nol[k] = (nol[k] ?? 0) - use;
      t = (p - use) * rate * adj;
    } else nol[k] = (nol[k] ?? 0) - p;
    tax += t;
    by[k] = { pre: p, tax: t };
  }
  for (const k of Object.keys(nol)) if (nol[k] < 1) delete nol[k];
  return { tax, nolBy: nol, by };
}

export function payTaxes(g: GameState, pretax: number, local: Map<string, LocalProfit>): number {
  const c = g.company;
  const t = countryTax(local, pretax, c.nolBy, { country: CITY[c.home].country, rate: CITY[c.home].tax }, Math.max(0.2, 1 + invSum(g, 'tax') / 100));
  c.nolBy = t.nolBy;
  c.nol = Object.values(t.nolBy).reduce((a, b) => a + b, 0);
  c.taxBy = t.by;
  if (t.tax > 0) B.tax(c, t.tax);
  return t.tax;
}
