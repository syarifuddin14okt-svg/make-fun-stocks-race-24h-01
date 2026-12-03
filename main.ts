// TrendRider — a slow-trend bot for make.fun's
// "Race a tokenized stock trading bot live for 24 hours"
// (stocks-race-24h-20261202-0400).
//
// Idea: on 1-minute bars the four tokenized stocks are mostly noise —
// every fast strategy the dev window was tested with (dip-snapping,
// Bollinger/RSI mean reversion, 24-bar momentum, 1-minute micro-momentum)
// loses money to the ~42 bps round-trip cost. What survives is riding a
// genuine multi-hour trend: a 3-hour (180-bar) return above +75 bps means
// the symbol is in a real move, and those moves keep running long enough
// to pay the round trip. So the bot buys a confirmed 3-hour uptrend in
// three equal tranches, banks half the position when it is +100 bps above
// its entry (and buys that half back on a -40 bps pullback while the
// trend still holds), and gets out in three tranches when the trend breaks
// or a 100 bps trailing stop trips. A -120 bps hard stop and a 480-bar max
// hold cap the damage, and a fallback buy guarantees the entry trades
// even on a flat day.
//
// All decisions use only the bars the harness has sent so far (closes in
// USDC, no clock, no randomness, no network): two runs on the same data
// produce the same orders.
//
//   - Signal: the trailing 180-bar return, in basis points. Enter above
//     +75 bps, exit when it falls below -75 bps.
//   - Entry: three tranches of 25% / 3 of equity each, 30 bars apart,
//     each only while the 180-bar return is still above +75 bps. If the
//     return falls below -75 bps before the tranches finish, the whole
//     (partial) position is sold and the cycle ends.
//   - Profit take: when the position is +100 bps above its entry price,
//     sell half; buy that half back if the close pulls back -40 bps from
//     the take price while the 180-bar return is still positive.
//   - Exit: sell a third when the 180-bar return drops below -75 bps or
//     the close trails 100 bps below the best close since entry, then the
//     rest in two more tranches 30 bars apart. A trend that re-establishes
//     (return back above +75 bps) before the last tranche cancels the exit.
//   - Hard stop: sell everything when the position is 120 bps under its
//     entry price. Max hold: 480 bars from the first buy.
//   - Fallback: if fewer than 2 orders have filled by bar 1200, buy 25%
//     of equity once in the symbol with the best 180-bar return, so the
//     entry always makes at least one trade.

import { runBars, type Bar, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'];
const MOM_BARS = 180;
const ENTRY_BPS = 75;
const EXIT_BPS = -75;
const TRAIL_BPS = 100;
const STOP_BPS = 120;
const TAKE_BPS = 100;
const REBUY_DIP_BPS = 40;
const MAX_HOLD_BARS = 480;
const TRANCHE_GAP_BARS = 30;
const TRANCHES = 3;
const SIZE_NUM = 25n; // 25% of equity per symbol, split into TRANCHES
const SIZE_DEN = 100n;
const FALLBACK_BAR = 1200;
const MAX_SLIPPAGE_BPS = 100;
const MIN_NOTIONAL = 1_000_000n; // 1 USDC, in quote units
const MIN_CASH_TO_BUY = 25_000_000n; // 25 USDC, in quote units

type Stage = 'flat' | 'buying' | 'held' | 'selling';

// One position cycle per symbol, from the first buy tranche until the
// position is fully gone again.
interface Cycle {
  stage: Stage;
  tranches: number; // tranches done so far (buys in 'buying', sells in 'selling')
  nextAt: number; // seq of the next tranche
  entry: number; // close (USDC) at the first buy decision
  peak: number; // highest close since entry, USDC
  since: number; // seq of the first buy decision
  took: boolean; // profit take already banked this cycle
  takePx: number; // close (USDC) at the profit take
}

function freshCycle(): Cycle {
  return { stage: 'flat', tranches: 0, nextAt: -1, entry: 0, peak: 0, since: -1, took: false, takePx: 0 };
}

const closes = new Map<string, number[]>(); // closes in USDC, oldest first, capped at MOM_BARS + 1
const cycles = new Map<string, Cycle>();
for (const s of SYMBOLS) {
  closes.set(s, []);
  cycles.set(s, freshCycle());
}
let filledOrders = 0;
let fallbackDone = false;

function cycleOf(symbol: string): Cycle {
  let c = cycles.get(symbol);
  if (c === undefined) cycles.set(symbol, (c = freshCycle()));
  return c;
}

/** The trailing 180-bar return in basis points, or null before 180 bars of history. */
function momBps(symbol: string): number | null {
  const cs = closes.get(symbol)!;
  if (cs.length < MOM_BARS + 1) return null;
  const now = cs[cs.length - 1]!;
  const then = cs[0]!;
  return ((now - then) / then) * 10000;
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    for (const fill of batch.fills) {
      if (fill.status === 'filled') filledOrders++;
    }

    for (const bar of batch.bars) {
      const cs = closes.get(bar.symbol);
      if (cs === undefined) continue;
      cs.push(Number(bar.c) / 10000000);
      if (cs.length > MOM_BARS + 1) cs.shift();
    }

    if (state.warmingUp) return [];
    const orders: Array<BuyInput | SellInput> = [];
    let cashLeft = state.cash;

    for (const symbol of SYMBOLS) {
      const cs = closes.get(symbol)!;
      if (cs.length < MOM_BARS + 1) continue;
      const closeUsd = cs[cs.length - 1]!;
      const ret = momBps(symbol)!;
      const held = state.positions.get(symbol);
      const cyc = cycleOf(symbol);

      // Orphan guard: a position with no cycle (a sell was refused) is
      // sold outright instead of being left to drift.
      if (cyc.stage === 'flat' && held !== undefined && held.qty > 0n) {
        orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        continue;
      }
      // A cycle whose position never materialised (every tranche refused)
      // is closed so the symbol can trade again.
      if ((cyc.stage === 'held' || cyc.stage === 'selling') && (held === undefined || held.qty === 0n)) {
        cycles.set(symbol, freshCycle());
        continue;
      }

      if (cyc.stage === 'flat') {
        if (ret > ENTRY_BPS && cashLeft >= MIN_CASH_TO_BUY) {
          let amt = (state.equity * SIZE_NUM) / (SIZE_DEN * BigInt(TRANCHES));
          if (amt > cashLeft) amt = cashLeft;
          if (amt >= MIN_NOTIONAL) {
            orders.push({ side: 'buy', symbol, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS });
            cashLeft -= amt;
            cyc.stage = 'buying';
            cyc.tranches = 1;
            cyc.nextAt = state.seq + TRANCHE_GAP_BARS;
            cyc.since = state.seq + 1;
            cyc.entry = closeUsd;
            cyc.peak = closeUsd;
            cyc.took = false;
          }
        }
      } else if (cyc.stage === 'buying') {
        if (closeUsd > cyc.peak) cyc.peak = closeUsd;
        if (state.seq >= cyc.nextAt && ret > ENTRY_BPS && cashLeft >= MIN_CASH_TO_BUY) {
          let amt = (state.equity * SIZE_NUM) / (SIZE_DEN * BigInt(TRANCHES));
          if (amt > cashLeft) amt = cashLeft;
          if (amt >= MIN_NOTIONAL) {
            orders.push({ side: 'buy', symbol, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS });
            cashLeft -= amt;
          }
          cyc.tranches++;
          cyc.nextAt = state.seq + TRANCHE_GAP_BARS;
          if (cyc.tranches >= TRANCHES) cyc.stage = 'held';
        } else if (ret < EXIT_BPS) {
          if (held !== undefined && held.qty > 0n) {
            orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          }
          cycles.set(symbol, freshCycle());
        }
      } else if (cyc.stage === 'held') {
        if (closeUsd > cyc.peak) cyc.peak = closeUsd;
        if (held === undefined || held.qty === 0n) continue;
        const recBps = ((closeUsd - cyc.entry) / cyc.entry) * 10000;
        const trailBps = ((closeUsd - cyc.peak) / cyc.peak) * 10000;
        if (recBps <= -STOP_BPS || state.seq - cyc.since >= MAX_HOLD_BARS) {
          orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          cycles.set(symbol, freshCycle());
        } else if (ret < EXIT_BPS || trailBps <= -TRAIL_BPS) {
          const q = held.qty / BigInt(TRANCHES);
          if (q > 0n && state.value(symbol, q) >= MIN_NOTIONAL) {
            orders.push({ side: 'sell', symbol, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS });
          }
          cyc.stage = 'selling';
          cyc.tranches = 1;
          cyc.nextAt = state.seq + TRANCHE_GAP_BARS;
        } else if (!cyc.took && recBps >= TAKE_BPS) {
          const q = held.qty / 2n;
          if (q > 0n && state.value(symbol, q) >= MIN_NOTIONAL) {
            orders.push({ side: 'sell', symbol, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS });
          }
          cyc.took = true;
          cyc.takePx = closeUsd;
        }
        // Buy the taken half back on a pullback while the trend holds.
        // (Skipped when this batch's exit reset the cycle: the map entry
        // is a fresh cycle then, not the one this branch worked on.)
        if (cycles.get(symbol) === cyc && cyc.stage === 'held' && cyc.took) {
          const dipBps = ((closeUsd - cyc.takePx) / cyc.takePx) * 10000;
          if (dipBps <= -REBUY_DIP_BPS && ret > 0 && cashLeft >= MIN_CASH_TO_BUY) {
            let amt = (state.equity * SIZE_NUM) / (SIZE_DEN * BigInt(TRANCHES));
            if (amt > cashLeft) amt = cashLeft;
            if (amt >= MIN_NOTIONAL) {
              orders.push({ side: 'buy', symbol, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS });
              cashLeft -= amt;
            }
            cyc.took = false;
            cyc.entry = closeUsd;
          }
        }
      } else if (cyc.stage === 'selling') {
        if (state.seq >= cyc.nextAt) {
          if (held !== undefined && held.qty > 0n) {
            if (cyc.tranches >= TRANCHES) {
              orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
            } else {
              const q = held.qty / BigInt(TRANCHES - cyc.tranches + 1);
              if (q > 0n && state.value(symbol, q) >= MIN_NOTIONAL) {
                orders.push({ side: 'sell', symbol, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS });
              }
            }
          }
          cyc.tranches++;
          cyc.nextAt = state.seq + TRANCHE_GAP_BARS;
          // The signal sell counted as tranche 1, so the tranched exit
          // finishes when tranches passes TRANCHES (3 sells after the
          // signal one: a third, a half, then the rest).
          if (cyc.tranches > TRANCHES) cycles.set(symbol, freshCycle());
        } else if (ret > ENTRY_BPS) {
          // Trend re-established before the last tranche: cancel the exit.
          cyc.stage = 'held';
          cyc.peak = closeUsd;
        }
      }
    }

    // --- fallback: guarantee at least one trade on a flat day ---
    if (!fallbackDone && filledOrders < 2 && state.seq >= FALLBACK_BAR) {
      let best: string | null = null;
      let bestRet = 0;
      for (const symbol of SYMBOLS) {
        const cyc = cycleOf(symbol);
        if (cyc.stage !== 'flat') continue;
        const r = momBps(symbol);
        if (r !== null && r > bestRet) {
          bestRet = r;
          best = symbol;
        }
      }
      if (best !== null && cashLeft >= MIN_CASH_TO_BUY) {
        const cs = closes.get(best)!;
        let amt = (state.equity * SIZE_NUM) / SIZE_DEN;
        if (amt > cashLeft) amt = cashLeft;
        if (amt >= MIN_NOTIONAL) {
          orders.push({ side: 'buy', symbol: best, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS });
          cashLeft -= amt;
          const cyc = cycleOf(best);
          cyc.stage = 'held';
          cyc.tranches = TRANCHES;
          cyc.since = state.seq + 1;
          cyc.entry = cs[cs.length - 1]!;
          cyc.peak = cyc.entry;
          cyc.took = false;
          fallbackDone = true;
        }
      }
    }

    return orders;
  },
});
