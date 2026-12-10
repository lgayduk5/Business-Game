// Dividends: what the board pays, what lenders and the law let it pay, and what the owners have received.
// Paying out does not create value: it moves value from the company to its owners. So the grade counts what the
// founder received as well as what the stake is worth (victory.ts founderWealth), and rivals' owners are credited
// the same way. A listed company's steady dividend, covered by its profits, draws income investors (finance.ts
// dividendSupport), which is why cutting one costs the share price.
import * as B from './books';
import { covenantStatus, founderStake } from './finance';
import { news } from './mods';
import type { GameState, Rival } from './types';
import { clamp, money } from './util';

/** After paying, the company must keep at least this many quarters of its running costs in the bank. */
export const DIV_CASH_QUARTERS = 1;
/** Dividends paid in this many quarters before an insolvency are reclaimed by the administrators. */
export const CLAWBACK_QUARTERS = 4;
/** What a cut costs the share price's premium at most (a cut of half or more, or stopping altogether). */
export const DIV_CUT_PENALTY = 0.1;
/** Paying less than this share of last quarter's dividend is a cut. */
export const DIV_CUT_AT = 0.95;

export interface DividendRoom {
  /** The most the board may pay this quarter. */
  room: number;
  /** Running costs of the last quarter (revenue less EBITDA) and any minimum-cash covenant: cash that must stay. */
  keep: number;
  /** Profits kept in the business (retained earnings): the most that can ever be paid out. */
  retained: number;
  /** A loan covenant is breached: lenders forbid payouts. */
  breached: boolean;
}

/**
 * What the board may pay out this quarter. Three rules, as company law and loan agreements set them: dividends come
 * only out of profits the company has kept (never out of money investors put in); none while a loan covenant is
 * breached; and never so much that less than a quarter's running costs (or a lender's minimum cash) stays in the bank.
 */
export function dividendRoom(g: GameState): DividendRoom {
  const c = g.company;
  const last = c.quarters[c.quarters.length - 1];
  const costs = last ? Math.max(0, last.pnl.revenue - last.ebitda) : 0;
  const keep = Math.max(DIV_CASH_QUARTERS * costs, ...c.loans.filter((l) => l.principal > 0).map((l) => l.minCash ?? 0));
  const breached = covenantStatus(g).breaches.length > 0;
  const retained = c.books.retained;
  const room = breached ? 0 : Math.max(0, Math.min(retained, c.books.cash - keep));
  return { room, keep, retained, breached };
}

/** Why the board can pay less than was set, in words (cash: what is in the bank before paying). */
export const dividendShortfall = (r: DividendRoom, cash: number) =>
  r.breached ? 'lenders forbid payouts while a loan covenant is breached'
  : r.retained < cash - r.keep ? `dividends can only come out of profits kept in the business, and only ${money(Math.max(0, r.retained))} is left`
  : `it must keep ${money(r.keep)} in the bank (a quarter’s running costs, or a lender’s minimum cash if that is more)`;

/**
 * Pay the quarter's dividend (turn.ts, after tax): what the board set, or as much of it as the rules allow. A listed
 * company is judged here on what it actually paid against what it paid last quarter: paying less is a cut, whatever
 * the reason, and the share price's premium falls by up to a tenth. Moving the slider pays nothing and costs nothing.
 */
export function payDividend(g: GameState) {
  const c = g.company;
  const cap = c.cap;
  const prev = cap.divPaid ?? 0;
  const r = dividendRoom(g);
  const paid = Math.floor(Math.min(cap.dividend, r.room));
  let mine = 0;
  if (paid > 0) {
    B.dividend(c, paid);
    // the founder's share, in the game's opening money, so the grade can count it in real terms
    mine = (founderStake(c) * paid) / g.macro.cpi;
    g.counters.founderDividends = (g.counters.founderDividends ?? 0) + mine;
    g.counters.dividendsPaid = (g.counters.dividendsPaid ?? 0) + paid / g.macro.cpi;
  }
  cap.divRecent = [...(cap.divRecent ?? []), mine].slice(-CLAWBACK_QUARTERS);
  if (cap.dividend > 0 && paid < cap.dividend) news(g, paid > 0 ? `Only ${money(paid)} of the ${money(cap.dividend)} dividend was paid: ${dividendShortfall(r, c.books.cash + paid)}.` : `No dividend was paid: ${dividendShortfall(r, c.books.cash)}.`, 'bad');
  if (cap.isPublic && prev > 0 && paid < prev * DIV_CUT_AT) {
    const cut = 1 - paid / prev;
    cap.premium = clamp(cap.premium * (1 - DIV_CUT_PENALTY * Math.min(1, 2 * cut)), 0.5, 1.8);
    news(g, `${c.name} ${paid > 0 ? `cut its dividend from ${money(prev)} to ${money(paid)}` : 'paid no dividend this quarter'}. Income investors are selling.`, 'bad');
  }
  cap.divStreak = paid > 0 ? (paid >= prev * DIV_CUT_AT ? (cap.divStreak ?? 0) + 1 : 1) : 0;
  cap.divPaid = paid;
}

/**
 * What the founder has received in dividends, in the game's opening money. After an insolvency the administrators
 * reclaim what was paid in its last year, so stripping cash out on the way down earns nothing.
 */
export function founderReceived(g: GameState): number {
  const all = g.counters.founderDividends ?? 0;
  if (g.outcome?.how !== 'bankrupt') return all;
  return Math.max(0, all - (g.company.cap.divRecent ?? []).reduce((s, x) => s + x, 0));
}

/** Everything the company has paid its shareholders in dividends, in the game's opening money. */
export const companyPaid = (g: GameState) => g.counters.dividendsPaid ?? 0;

/** A rival returned surplus cash to its owners: remember it, in the game's opening money, for its owners' growth. */
export function noteRivalPayout(g: GameState, r: Rival, amt: number) {
  if (amt <= 0) return;
  g.counters[`rivalPaid${r.id}`] = (g.counters[`rivalPaid${r.id}`] ?? 0) + amt / g.macro.cpi;
  // the part that reached the owners it started with (or arrived with), after any rounds it had raised by then
  g.counters[`rivalOwnersPaid${r.id}`] = (g.counters[`rivalOwnersPaid${r.id}`] ?? 0) + (rivalHeld(g, r) * amt) / g.macro.cpi;
}
/** What a rival has returned to its owners, in the game's opening money. */
export const rivalPaid = (g: GameState, r: Rival) => g.counters[`rivalPaid${r.id}`] ?? 0;
/** What of that reached the owners it started with (saves from before this was kept count all of it). */
export const rivalOwnersPaid = (g: GameState, r: Rival) => g.counters[`rivalOwnersPaid${r.id}`] ?? rivalPaid(g, r);

/**
 * The share of a rival its owners at the start (or on arrival) still hold. A round it raises dilutes them as yours
 * dilute you, so the typical rival's owners are judged on what they own, as the founder is: measured on the whole
 * company, a rival that sold a third of itself to fund its losses had the new investors' money counted as its
 * owners' growth.
 */
export const rivalHeld = (g: GameState, r: Rival) => g.counters[`rivalHeld${r.id}`] ?? 1;
/** A rival sold `pct` of itself (of the company after the round) to new investors. */
export function noteRivalDilution(g: GameState, r: Rival, pct: number) {
  g.counters[`rivalHeld${r.id}`] = rivalHeld(g, r) * (1 - pct);
}
