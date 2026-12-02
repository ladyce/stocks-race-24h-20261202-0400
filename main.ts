// Dip-bounce trader for the four tokenized stocks (NVDAX, QQQX, SPYX, TSLAX).
//
// Idea: on one-minute bars these pools mostly chop sideways with short, sharp
// dips that snap back. A full round trip costs about 30 bps in fee plus
// slippage before any price impact, so the bot only buys a dip that is big
// enough to pay for itself: the asset must have swung at least RANGE bps
// across the last 30 bars, touched within ARM bps of that window's low in
// the last 10 bars, and already bounced BOUNCE bps off the low. It then
// rides the recovery with a trailing stop, a take-profit, a stop-loss and a
// maximum holding time. Each asset is traded on its own bars, so a dip in
// one name never blocks a dip in another, and no position ever exceeds a
// quarter of equity at entry (half the 50% cap), which keeps drawdowns
// small when several names dip together.
//
// Everything here is exact integer arithmetic on the raw price units the
// harness sends: no floats, no clock, no randomness, no network, so two
// runs on the same bars answer identically.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const BPS = 10_000n;
const MAX_SLIPPAGE_BPS = 10_000;

// Per-asset tuning, picked from the dev window's own range distribution:
// NVDAX swings widest, TSLAX next, while QQQX and SPYX barely move on a
// one-minute scale, so they need the same wide range filter to stay out
// unless something unusual happens. TSLAX gets a slightly lower range bar
// and take-profit because its swings are smaller than NVDAX's.
interface AssetTune {
  windowBars: number;
  rangeMinBps: bigint;
  bounceBps: bigint;
  trailBps: bigint;
  takeProfitBps: bigint;
  stopLossBps: bigint;
}
const TUNE: Record<string, AssetTune> = {
  NVDAX: { windowBars: 30, rangeMinBps: 70n, bounceBps: 8n, trailBps: 60n, takeProfitBps: 300n, stopLossBps: 150n },
  TSLAX: { windowBars: 30, rangeMinBps: 55n, bounceBps: 8n, trailBps: 60n, takeProfitBps: 250n, stopLossBps: 135n },
  QQQX: { windowBars: 30, rangeMinBps: 70n, bounceBps: 8n, trailBps: 60n, takeProfitBps: 300n, stopLossBps: 150n },
  SPYX: { windowBars: 30, rangeMinBps: 70n, bounceBps: 8n, trailBps: 60n, takeProfitBps: 300n, stopLossBps: 150n },
};

const ARM_BARS = 10; // the low must have been touched within this many bars
const ARM_BPS = 20n; // ... and within this many bps of the window low
const MAX_HOLD_BARS = 360; // give a bounce up to six hours to play out
const COOLDOWN_BARS = 30; // rest one asset for half an hour after an exit
const SIZE_BPS = 2500n; // a quarter of equity per fresh entry

/** The closes of one asset, oldest first, capped to a short rolling tail. */
const closes = new Map<string, bigint[]>();
/** Live entry bookkeeping, keyed by symbol. */
const entries = new Map<string, { entryPx: bigint; peakPx: bigint; held: number }>();
/** The batch seq of each asset's last exit, for the cooldown. */
const lastExit = new Map<string, number>();

/** The price (raw units) a position's cost implies per unit, from hello's scales. */
function costPrice(state: BarsState, symbol: string, qty: bigint, cost: bigint): bigint {
  const s = state.symbols.get(symbol);
  if (s === undefined || qty === 0n) return 0n;
  const num = cost * 10n ** BigInt(s.qty_scale + s.price_scale);
  const den = qty * 10n ** BigInt(state.hello.capital.quote_scale);
  return num / den;
}

/** bps move from `from` to `to`, truncated toward zero, as a bigint. */
function moveBps(from: bigint, to: bigint): bigint {
  if (from === 0n) return 0n;
  return ((to - from) * BPS) / from;
}

await runBars({
  onBatch(state, batch) {
    if (state.warmingUp) return [];
    const orders: OrderInput[] = [];
    let spent = 0n; // cash committed by this reply's buys so far

    for (const { symbol } of state.hello.symbols) {
      const tune = TUNE[symbol];
      if (tune === undefined) continue;
      const close = state.close(symbol);
      if (close === null) continue;

      // Roll the close history forward (this batch's close included).
      const hist = closes.get(symbol) ?? [];
      hist.push(close);
      if (hist.length > 220) hist.splice(0, hist.length - 220);
      closes.set(symbol, hist);

      const held = state.positions.get(symbol);
      if (held !== undefined) {
        // We hold this asset: maintain the entry record and check exits.
        let rec = entries.get(symbol);
        if (rec === undefined) {
          const entryPx = costPrice(state, symbol, held.qty, held.cost);
          rec = { entryPx, peakPx: close, held: 0 };
          entries.set(symbol, rec);
        }
        rec.held += 1;
        if (close > rec.peakPx) rec.peakPx = close;
        const fromPeak = moveBps(rec.peakPx, close);
        const fromEntry = moveBps(rec.entryPx, close);
        const exit =
          fromPeak <= -tune.trailBps || // trailing stop: gave back too much
          fromEntry >= tune.takeProfitBps || // take profit
          fromEntry <= -tune.stopLossBps || // stop loss
          rec.held >= MAX_HOLD_BARS; // time is up
        if (exit) {
          orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          entries.delete(symbol);
          lastExit.set(symbol, batch.seq);
        }
        continue;
      }
      entries.delete(symbol);

      // Flat: look for a dip that has already started to bounce.
      const cool = lastExit.get(symbol);
      if (cool !== undefined && batch.seq - cool < COOLDOWN_BARS) continue;
      if (hist.length < tune.windowBars + 2) continue;
      // The window ends at the previous bar, so a bounce can trigger on
      // this bar instead of waiting for a fresh low to form.
      const win = hist.slice(-(tune.windowBars + 1), -1);
      let lo = win[0]!;
      let hi = win[0]!;
      for (const p of win) {
        if (p < lo) lo = p;
        if (p > hi) hi = p;
      }
      if (moveBps(lo, hi) < tune.rangeMinBps) continue;
      const recent = hist.slice(-(ARM_BARS + 1), -1);
      let touched = false;
      for (const p of recent) {
        if (moveBps(lo, p) <= ARM_BPS) {
          touched = true;
          break;
        }
      }
      if (!touched) continue;
      // Bounced at least BOUNCE bps off the window low.
      if (moveBps(lo, close) < tune.bounceBps) continue;

      // Buy a quarter of equity, capped by the weight room and the cash
      // this reply has not already committed.
      const room = state.weightRoom(symbol);
      let size = (state.equity * SIZE_BPS) / BPS;
      if (size > room) size = room;
      const cashLeft = state.cash - spent;
      if (size > cashLeft) size = cashLeft;
      if (size < BigInt(state.hello.fees.min_notional_quote_units)) continue;
      orders.push({ side: 'buy', symbol, notional_quote_units: size, max_slippage_bps: MAX_SLIPPAGE_BPS });
      spent += size;
    }
    return orders;
  },
});
