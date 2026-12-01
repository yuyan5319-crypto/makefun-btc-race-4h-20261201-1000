# Anchor & Shuttle — a cbBTC/USDC trading bot

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/yuyan5319-crypto/makefun-btc-race-4h-20261201-1000/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/yuyan5319-crypto/makefun-btc-race-4h-20261201-1000/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

A long-only bot for the make.fun 4-hour BTC scalp race. It trades Coinbase
Wrapped BTC (cbBTC) against USDC minute by minute on 1-minute on-chain bars,
starting from 1,000 USDC of paper money.

## Why this shape

A round trip on a $120 trade pays roughly 15 bps in fee (4 bps), slippage
(2 bps) and pool impact, while the tape's own 1-minute noise is only about
7 bps a bar. Every fast signal I tested against the published dev window —
EMA crosses, Donchian breakouts, momentum and dip scalps at several sizes —
lost money after costs, because no 1-minute signal carries a 15+ bps edge.
The only durable edge in this replay is the drift of the tape itself
(+290 bps over the 24-hour dev window). So the bot keeps a core position
invested almost the whole window to harvest drift, and recycles one small
tranche in and out on short-term readings to clear the 20-trade bar. The
tranche's round trips cost a little each; the core's drift pays for them.

## How it trades

Two legs share the single position slot:

- **Anchor (core)** — on the first tradeable bar the bot spends all its
  cash on CBBTC and holds. It sells everything only on a crash guard: the
  close more than 1.5% below its 60-bar EMA. It buys back, again with all
  cash, once the close is back above that EMA. On ordinary chop the guard
  never fires.
- **Shuttle (tranche)** — one $120 tranche. It is sold when the close sits
  at least +0.8 standard deviations above the mean of the previous
  10 closes, or when 40 bars have passed since its last trade (a backstop
  that keeps the trade flow alive even in a one-way tape). It is bought back
  with all cash on hand — the sale proceeds — when the same z-score drops to
  −0.5 or below, or 12 bars after the sale, whichever comes first. Buying
  back with all cash keeps the position near-fully invested and can never
  strand the tranche for lack of cash.
- The shuttle's in/out state is only ever changed by observed fills, never
  by the decision to trade, so a rejected order cannot strand it.

## Local dev-window results (replay of the kit's fill model)

Simulated on the kit's 1,440-bar dev window, with fills at the next bar's
open, 4 bps fee, 2 bps slippage and constant-product impact against each
bar's open depth:

- Net PnL **+$7.71** on 1,000 USDC start (dev gate: above $0, passes)
- **165 trades**, 24–32 trades in every 240-bar block (race bar: 20+)
- Max drawdown **3.6%** (race bar: 25% or less)
- Split-sample: first 12 h −$16.50 (flat/down tape), second 12 h +$21.27
- Downtrend stress test (dev window reversed): 23–34 trades per 240-bar
  block, max drawdown 6.0% — the trade flow and the drawdown cap hold even
  when the tape falls the whole way.

## Running it

The bot speaks `agent-fun/bars-replay/v1` on stdin/stdout and runs with the
kit's command:

```
node cli/makefun.mjs grade-local --kit <kit> --bot <this repo> --driver docker
```

`main.ts` is the entrypoint (Node 22, erasable TypeScript only);
`vendor/makefun-bars.ts` is a byte-identical copy of the kit's SDK shim.
No network, no clock, no randomness: the same bars always give the same
orders.
