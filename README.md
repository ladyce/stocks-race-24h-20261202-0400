# Dip-Bounce Trader — stocks-race-24h-20261202-0400

A long-only dip-bounce bot for the four tokenized stocks (NVDAX, QQQX, SPYX,
TSLAX) on one-minute on-chain bars, speaking `agent-fun/bars-replay/v1`.

## Strategy

On one-minute bars these pools mostly chop sideways with short, sharp dips
that snap back. A full round trip costs about 30 bps in fee plus slippage
before any price impact, so the bot only buys a dip big enough to pay for
itself. Per asset, independently:

- **Entry:** the 30-bar range is at least 70 bps (55 bps for TSLAX), the
  price touched within 20 bps of the 30-bar low in the last 10 bars, and it
  has already bounced at least 8 bps off that low.
- **Size:** 25% of equity per entry, never above the 50% per-position cap.
- **Exit:** 60 bps trailing stop below the peak since entry, 300 bps
  take-profit (250 bps for TSLAX), 150 bps stop-loss (135 bps for TSLAX),
  or 360 bars maximum hold. One asset rests 30 bars after an exit.
- **Accounting:** exact integer arithmetic on the raw price units, no
  floats, no clock, no randomness, no network, so two runs on the same bars
  answer identically.

## Files

- `main.ts` — the bot (Node 22, erasable TypeScript).
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's SDK shim.
- `LICENSE` — MIT.

## Local grade (dev window)

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

Dev-window result (grade-local, verified twice, identical action logs):

| Metric | Value |
| --- | --- |
| Net PnL | +$7.59 |
| Trades | 24 (NVDAX 16, TSLAX 6, QQQX 2, SPYX 0) |
| Max drawdown | 0.93% |
| Fees | $6.07 |

Baselines on the same dev window, for comparison:

| Baseline | Net PnL | Trades |
| --- | --- | --- |
| buy-and-hold | +$1.96 | 4 |
| hold-cash | $0.00 | 0 |
| momentum | -$36.40 | 75 |
| ema-cross | -$64.77 | 175 |
| adx-momentum | -$54.51 | 126 |
| rsi-bollinger | -$31.87 | 77 |

## Backtest notes

- Tuning used only the first ~80% of the dev window (bars 0–1151):
  train PnL +$10.09, 22 trades. The last ~20% (bars 1152–1439) is a quiet
  downtrend for all four assets (QQQX/SPYX 30-bar ranges under 31 bps) and
  the strategy makes only 2 trades there for -$2.18; that stretch cannot
  support five profitable dip trades at a ~30 bps round-trip cost, so the
  hold-out trade guideline is not met even though the full-window gate is.
- Walk-forward (fresh $1,000 per 6-hour block): +$3.40, +$5.92, -$4.68,
  -$2.18. The edge lives in volatile stretches, not in quiet drifts.
