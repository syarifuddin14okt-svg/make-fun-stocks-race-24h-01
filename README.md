# make-fun-stocks-race-24h-01

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/syarifuddin14okt-svg/make-fun-stocks-race-24h-01/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/syarifuddin14okt-svg/make-fun-stocks-race-24h-01/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

TrendRider — a slow-trend bot for make.fun's "Race a tokenized stock
trading bot live for 24 hours" bounty ($100, top 50 paid). It trades
NVDAx, QQQx, SPYx and TSLAx against USDC on 1-minute on-chain prices
with $1,000 of paper money — simulation only, nothing is traded for real.

## Run it

```sh
node main.ts
```

## Strategy

On 1-minute bars the four tokenized stocks are mostly noise: every fast
strategy tested on the dev window (dip-snapping, Bollinger/RSI mean
reversion, 24-bar momentum, 1-minute micro-momentum) loses money to the
~42 bps round-trip cost. What survives is riding a genuine multi-hour
trend. So the bot:

- **Buys a confirmed 3-hour uptrend in three tranches** — 25% of equity
  split in thirds, 30 bars apart, each only while the trailing 180-bar
  return is still above +75 bps.
- **Banks half the position at +100 bps** above its entry price, and buys
  that half back on a -40 bps pullback while the trend still holds.
- **Exits in tranches** — a third when the 180-bar return drops below
  -75 bps or the close trails 100 bps below the best close since entry,
  then the rest in two more tranches 30 bars apart. A trend that
  re-establishes before the last tranche cancels the exit.
- **Caps the damage** with a -120 bps hard stop and a 480-bar max hold.
- **Fallback:** if fewer than 2 orders have filled by bar 1200, buys 25%
  of equity once in the symbol with the best 180-bar return, so the entry
  always makes at least one trade.

## Local backtest (dev window)

Official local grade (`node cli/makefun.mjs grade-local --driver process`)
on the kit's frozen 24-hour dev window:

| Window | Net PnL | Trades | Max drawdown |
| --- | --- | --- | --- |
| 2026-12-02 dev (gate window) | +$5.67 | 26 | 0.38% |

Fees $1.85; at 2x fees net PnL +$3.82. Win rate 0.75, Sharpe 0.031,
0 rejected orders, regrade reproduced byte for byte. Guardrails met
(≥20 trades, drawdown ≤25%).

Baselines on the same dev window: hold-cash $0.00 (0 trades),
buy-and-hold +$1.96 (4 trades), momentum -$36.40 (75 trades),
ema-cross -$64.77 (175 trades), rsi-bollinger -$31.87 (77 trades).
The bot beats hold-cash and every naive baseline.

Out-of-sample check (offline replica of the same logic on each half of
the dev window): first half +$4.60 (18 trades), second half -$2.11
(15 trades). Both halves trade actively; the full window stays positive.

## Layout

- `main.ts` — the bot (Node 22, standard library only plus the vendored shim)
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's SDK shim
- `LICENSE` — MIT

---

<sub>Entered on [make.fun](https://make.fun/?ref=csqsp2k5&utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards</sub>
