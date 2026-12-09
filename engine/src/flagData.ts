// Event flags that do something by themselves. A card sets one with ["flag", name, quarters?] (an investment holds
// its `flag` while it runs); any card can also test one (cond/req flag and notFlag, boost ["flag", name, m]) or name
// it in `soften`. tests/fix-flags.test.ts checks that every flag set somewhere is read somewhere.
import type { InvFx } from './types';

export interface FlagDef {
  /** Standing effects while an event flag holds, read wherever investment effects are (invSum). */
  fx?: InvFx;
  /** What holding it means, for the effects list when it is set (fx flags describe themselves). */
  text?: string;
  /** Who absorbs half of a card's shocks when the card names this flag in `soften`. */
  absorbs?: string;
  /** Rough worth per quarter held, as a fraction of S, so the bots (optionEV) see what a flag buys. Never shown. */
  worth?: number;
}

export const FLAGS: Record<string, FlagDef> = {
  hedged: { text: 'Price and currency shocks halved', worth: 0.002 },
  // recession_warning → Cut early: head office trimmed (zeroBased does the same for good)
  lean: { fx: { overhead: -15 }, worth: 0.002 },
  // university → Fund the centre: its research and its graduates
  university: { fx: { hirePool: 10, rdEff: 10 }, worth: 0.002 },
  // legacy_systems → Migrate now: "better than before"
  modern: { fx: { prod: 2 }, worth: 0.006 },
  // energy_ppa: contracted revenue is cheaper to lend against
  ppa: { fx: { spread: -0.5 }, worth: 0.001 },
  resilient: { text: 'Supply shocks halved', absorbs: 'Second sources', worth: 0.002 },
  localised: { text: 'Tariffs and supply shocks halved', absorbs: 'Local supply', worth: 0.002 },
  controls: { text: 'Fraud cannot recur; a misstatement is less likely, and less likely to blow up', worth: 0.0005 },
  privacy: { text: 'A data breach is less likely to leak early or end in a lawsuit', worth: 0.0005 },
  certified: { text: 'Enterprise and public buyers more likely to sign', worth: 0.001 },
  cloudLock: { text: 'Committed to one cloud provider' },
};
