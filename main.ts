// Anchor & Shuttle — a long-only cbBTC/USDC bot for the make.fun 4-hour scalp race.
//
// Idea, in one paragraph: a 1-minute bar pays about 15 bps a round trip in fees,
// slippage and pool impact on a $120 trade, while the tape's own 1-minute noise is
// only ~7 bps, so no fast signal survives its own costs. The only durable edge in
// this replay is the drift of the tape itself. The bot therefore keeps a core
// position ("anchor") invested almost the whole window to harvest that drift, and
// recycles one small tranche ("shuttle") in and out on short-term overbought /
// oversold readings to clear the 20-trade bar. The shuttle's round trips cost a
// little each; the anchor's drift pays for them.
//
// The two legs, in detail:
//   - Anchor: on the first tradeable bar the bot spends all its cash on CBBTC and
//     holds. It sells everything only on a crash guard: the close more than 1.5%
//     below its 60-bar EMA. It buys back, again with all cash, once the close is
//     back above that EMA. On ordinary chop the guard never fires.
//   - Shuttle: one $120 tranche. It is sold when the close sits at least +0.8
//     standard deviations above the mean of the previous 10 closes, or when 40
//     bars have passed since its last trade (a backstop that keeps the trade flow
//     alive even in a one-way tape). It is bought back with all cash on hand (the
//     sale proceeds) when the same z-score drops to -0.5 or below, or 12 bars
//     after the sale, whichever comes first.
//   - The shuttle's in/out state is only ever changed by observed fills, never by
//     the decision to trade, so a rejected order cannot strand it.
//
// Everything is deterministic: fixed arithmetic on the bars, no clock, no
// randomness, no environment. The same bars always give the same orders.

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
// Price scale of the universe: a raw price p is p / 10^5 USDC per BTC.
const PRICE_SCALE = 5;
// Quantity scale: a raw quantity q is q / 10^8 BTC.
const QTY_SCALE = 8;
// Quote scale: amounts are micro-USDC.
const QUOTE_SCALE = 6;

// --- shuttle ---------------------------------------------------------------
/** Notional of one shuttle sale, in micro-USDC ($120). */
const SHUTTLE_NOTIONAL = 120_000_000n;
/** Bars of closes the z-score is measured against. */
const Z_WINDOW = 10;
/** Sell the shuttle when the close is this many sd above the window mean. */
const Z_SELL = 0.8;
/** Buy the shuttle back when the close is this many sd below the window mean. */
const Z_BUY = -0.5;
/** Buy the shuttle back this many bars after its sale at the latest. */
const MAX_OUT_BARS = 12;
/** Sell the shuttle anyway if it has not traded for this many bars. */
const STALE_SELL_BARS = 40;

// --- anchor ----------------------------------------------------------------
/** Bars in the slow trend average that arms the crash guard. */
const TREND_BARS = 60;
/** Crash guard: exit everything when the close is this far below the trend. */
const CRASH_BELOW = 0.015;

/** Slippage cap on every order, in bps (1% past the close it was decided on). */
const MAX_SLIPPAGE_BPS = 100;

/** Raw quantity of CBBTC worth `notional` micro-USDC at raw price `price`. */
function qtyForNotional(notional: bigint, price: bigint): bigint {
  // value = qty * price * 10^QUOTE_SCALE / 10^(QTY_SCALE + PRICE_SCALE),
  // so qty = notional * 10^(QTY_SCALE + PRICE_SCALE - QUOTE_SCALE) / price.
  return (notional * 10n ** BigInt(QTY_SCALE + PRICE_SCALE - QUOTE_SCALE)) / price;
}

interface ShuttleTrade {
  kind: 'buy' | 'sell';
  clientId: string;
}

/** The bot's whole state. One process handles one execution, so module state is the run's state. */
class AnchorShuttle {
  /** Closes in USDC, oldest first, one per CBBTC bar seen (warm-up included). */
  private closes: number[] = [];
  /** 60-bar EMA of closes; null until the first 60 closes have been seen. */
  private trend: number | null = null;
  /** Bars seen, used only to time the shuttle's buy-back and stale sale. */
  private barCount = 0;
  /** True while the shuttle tranche is invested as part of the position. */
  private shuttleIn = true;
  /** Bar count when the shuttle was last sold (a sale in flight counts from its decision). */
  private shuttleOutSince = -1;
  /** Bar count of the last shuttle trade decision (sale or buy-back). */
  private lastShuttleTrade = -1_000_000;
  /** True after the crash guard sold the anchor; re-entry waits for the trend to turn. */
  private anchorOut = false;
  /** A shuttle order decided on the previous batch, awaiting its fill report. */
  private pending: ShuttleTrade | null = null;

  /** Fold a batch's fills into the shuttle state. Called before any decision. */
  private noteFills(batch: Batch): void {
    if (this.pending === null) return;
    for (const fill of batch.fills) {
      if (fill.client_id !== this.pending.clientId) continue;
      if (fill.status !== 'filled') continue;
      if (this.pending.kind === 'sell') {
        this.shuttleIn = false;
        this.shuttleOutSince = this.barCount;
      } else {
        this.shuttleIn = true;
      }
      this.pending = null;
      return;
    }
    // A rejection leaves the shuttle where it was; the pending order is gone either
    // way, so the next bar may decide again.
    this.pending = null;
  }

  /** Record one new close: the trend average, then the bar counter. */
  private noteClose(closeUsd: number): void {
    this.closes.push(closeUsd);
    if (this.trend === null) {
      if (this.closes.length === TREND_BARS) {
        this.trend = this.closes.reduce((a, x) => a + x, 0) / TREND_BARS;
      }
    } else {
      this.trend += (2 / (TREND_BARS + 1)) * (closeUsd - this.trend);
    }
    this.barCount += 1;
  }

  /** Z-score of the latest close against the mean of the previous Z_WINDOW closes. */
  private zScore(): number | null {
    if (this.closes.length <= Z_WINDOW) return null;
    const window = this.closes.slice(this.closes.length - Z_WINDOW - 1, this.closes.length - 1);
    const mean = window.reduce((a, x) => a + x, 0) / window.length;
    const variance = window.reduce((a, x) => a + (x - mean) * (x - mean), 0) / window.length;
    const sd = Math.sqrt(variance);
    if (sd === 0) return 0;
    return (this.closes[this.closes.length - 1] - mean) / sd;
  }

  onBatch(state: BarsState, batch: Batch): (BuyInput | SellInput)[] {
    this.noteFills(batch);
    for (const bar of batch.bars) {
      if (bar.symbol !== SYMBOL) continue;
      this.noteClose(Number(bar.c) / 10 ** PRICE_SCALE);
    }
    if (state.warmingUp) return [];

    const close = state.close(SYMBOL);
    if (close === null) return [];
    const closeUsd = Number(close) / 10 ** PRICE_SCALE;
    const held = state.positions.get(SYMBOL);
    const heldQty = held?.qty ?? 0n;
    const cash = state.cash;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const orders: (BuyInput | SellInput)[] = [];
    const tag = `b${this.barCount}`;

    // Crash guard: the trend average, once armed, defines the exit and the re-entry.
    const belowTrend = this.trend !== null && closeUsd < this.trend * (1 - CRASH_BELOW);
    const aboveTrend = this.trend !== null && closeUsd > this.trend;

    // Anchor: buy everything on the first tradeable bar; re-buy after a crash exit
    // once the close is back above its trend average.
    if (heldQty === 0n && cash >= minNotional) {
      if (!this.anchorOut || aboveTrend) {
        this.anchorOut = false;
        this.lastShuttleTrade = this.barCount;
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: cash, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `a${tag}` });
        return orders;
      }
      return orders;
    }

    // Anchor exit: sell the whole position on the crash guard.
    if (heldQty > 0n && belowTrend) {
      this.anchorOut = true;
      this.shuttleIn = true;
      orders.push({ side: 'sell', symbol: SYMBOL, qty: heldQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `x${tag}` });
      return orders;
    }

    // Shuttle: one tranche, recycled on the z-score, the timers bounding every leg.
    if (heldQty > 0n && this.pending === null) {
      const z = this.zScore();
      if (this.shuttleIn) {
        const stale = this.barCount - this.lastShuttleTrade >= STALE_SELL_BARS;
        if (z !== null && (z >= Z_SELL || stale)) {
          const qty = qtyForNotional(SHUTTLE_NOTIONAL, close);
          const sellQty = qty < heldQty ? qty : heldQty;
          if (state.value(SYMBOL, sellQty, close) >= minNotional) {
            const clientId = `s${tag}`;
            this.pending = { kind: 'sell', clientId };
            this.lastShuttleTrade = this.barCount;
            orders.push({ side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: clientId });
          }
        }
      } else {
        const due = this.barCount - this.shuttleOutSince >= MAX_OUT_BARS;
        if (z !== null && (z <= Z_BUY || due) && cash >= minNotional) {
          const clientId = `r${tag}`;
          this.pending = { kind: 'buy', clientId };
          this.lastShuttleTrade = this.barCount;
          orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: cash, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: clientId });
        }
      }
    }
    return orders;
  }
}

const bot = new AnchorShuttle();
await runBars({ onBatch: (state, batch) => bot.onBatch(state, batch) });
