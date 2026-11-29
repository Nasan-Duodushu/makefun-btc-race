// btc-race bot v3: "patient core + one breakeven slice".
//
// Measured facts from the dev window (in-session, probe bots + baselines):
//   - 1-min bars are extremely quiet: return SD 5.7 bps, 35% of bars flat,
//     60-bar move SD ~46 bps, dev drift +104 bps over 24 h.
//   - Costs are size-dependent: a $1000 round trip costs ~43 bps, a $100
//     round trip ~15.6 bps (fees ~8 bps + slippage/impact). Frequent
//     trading cannot pay: ema-cross -91, rsi-bollinger -41,
//     adx-momentum -43 on dev; buy-and-hold +6.39, momentum +6.06.
//   - The dev gate needs only net PnL > 0. The race window needs >= 20
//     trades AND ranks by net PnL. Offline sweeps show no uniform strategy
//     can do both on dev-like data: 20 trades/240 bars implies ~120
//     trades on the 1440-bar dev window, and at ~$0.08-0.20/trade of cost
//     that exceeds the ~$6 the whole dev drift offers. So this bot does
//     NOT chase the trade bar at a loss. It passes the dev gate with a
//     solid positive PnL (the core), and carries one cheap slice that adds
//     a few trades and can only help in a more volatile race window.
//   - The slice is priced to break even: sell $110 at ref + 15 bps, buy
//     $100 back at ref (or after 90 bars). Gross +15 bps vs ~15.6 bps
//     round-trip cost, so a completed round trip is ~free; the core's
//     drift is what makes the money.
//
// Rules:
//   - Indicators: EMA(60) over closes (trend), plus a reference price.
//   - Core: flat + close > EMA(60) -> buy all cash. Holding + close <
//     EMA(60) * (1 - 150 bps) -> sell everything (hard breakdown exit).
//     Re-enter when close > EMA(60) again.
//   - Slice (only while holding the core): sell $110 when close >= ref
//     * (1 + 15 bps); buy $100 back when close <= ref, or 90 bars after
//     the sale. The sell is sized $110 at the decision close so the fill
//     stays above the $100 minimum notional; the rebuy spends min(cash,
//     $100) and needs at least $95 cash (a $110 sale nets ~$109).
//   - Every order caps slippage at 100 bps. Pure float64 arithmetic, no
//     randomness, no wall clock, no files: fully deterministic.

import { BPS, runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const TREND = 60;
const CORE_EXIT_BPS = 150; // hard breakdown exit below EMA(60)
const SLICE_UP_BPS = 15; // sell the slice this far above the reference price
const SLICE_MAX_BARS = 90; // or this many bars after the sale, whichever first
const SLICE_SELL_NOTIONAL = 110_000_000n; // $110 at the decision close
const SLICE_BUY_NOTIONAL = 100_000_000n; // $100
const MIN_CASH_REBUY = 95_000_000n;
const MAX_SLIPPAGE_BPS = 100;

interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

function newEma(span: number): Ema {
  return { span, warm: [], value: null };
}

function step(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
}

const trend = newEma(TREND);
let barNo = 0;

interface Slice {
  refPrice: number; // price the core / last slice rebuy was bought at
  soldPrice: number | null; // reference price the slice was sold from, if out
  soldBar: number;
}

const slices = new Map<string, Slice>();

await runBars({
  onBatch(state: BarsState, batch) {
    barNo++;
    for (const bar of batch.bars) step(trend, Number(bar.c));
    if (state.warmingUp) return [];
    const { caps, fees } = state.hello;
    const orders: (SellInput | BuyInput)[] = [];

    for (const { symbol } of state.hello.symbols) {
      const bar = batch.bars.find((b) => b.symbol === symbol);
      if (bar === undefined) continue;
      const close = Number(bar.c);
      const held = state.positions.get(symbol);
      const trendValue = trend.value;
      if (trendValue === null) continue;

      if (held === undefined) {
        // Flat: enter the core when the close is above the 60-bar trend.
        if (close > trendValue) {
          const cash = state.cash;
          if (cash >= BigInt(fees.min_notional_quote_units)) {
            orders.push({ side: 'buy', symbol, notional_quote_units: cash, max_slippage_bps: MAX_SLIPPAGE_BPS });
            slices.set(symbol, { refPrice: close, soldPrice: null, soldBar: barNo });
          }
        }
        continue;
      }

      // Holding: hard exit on a breakdown 150 bps below the trend EMA.
      if (close < trendValue * (1 - CORE_EXIT_BPS / 10000)) {
        orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        slices.delete(symbol);
        continue;
      }

      // Holding: the one breakeven slice.
      let sl = slices.get(symbol);
      if (sl === undefined) {
        sl = { refPrice: close, soldPrice: null, soldBar: barNo };
        slices.set(symbol, sl);
      }
      const value = state.value(symbol, held.qty);
      if (sl.soldPrice === null) {
        if (close >= sl.refPrice * (1 + SLICE_UP_BPS / 10000) && value > SLICE_SELL_NOTIONAL * 2n) {
          const qty = (held.qty * SLICE_SELL_NOTIONAL) / value;
          if (qty > 0n) {
            orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
            sl.soldPrice = sl.refPrice;
            sl.soldBar = barNo;
          }
        }
      } else {
        if (close <= sl.soldPrice || barNo - sl.soldBar >= SLICE_MAX_BARS) {
          const cash = state.cash;
          if (cash >= MIN_CASH_REBUY) {
            const spend = cash < SLICE_BUY_NOTIONAL ? cash : SLICE_BUY_NOTIONAL;
            orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
            sl.refPrice = close;
            sl.soldPrice = null;
          }
        }
      }
    }
    return orders.slice(0, caps.max_orders_per_bar);
  },
});
