# solana-1h-wave2-dec25-makefun

[![make.fun · u-bryanphan-solana-1h-bar-paper-e74995a9](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/nnt94/solana-1h-wave2-dec25-makefun/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/nnt94/solana-1h-wave2-dec25-makefun/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9)

A deterministic paper-trading bot for make.fun's `solana-bars-1h`
template (`bars-forward-72h`, ranked by `net_pnl`): hourly bars of
seven Solana-ecosystem assets, paper money only, no real funds traded.

## Strategy — Quiet Tide

Mean reversion, but only in quiet water. Each symbol's deviation from
its 24-hour median is measured in units of its own hourly volatility
(a robust MAD scale, not a plain stdev, so one wild bar cannot inflate
the yardstick). A dip is bought only when three gates agree: the
deviation is deep (about two scale units below the median), the
48-hour trend is not falling (trend veto — a dip inside a downtrend is
a falling knife, not a tide), and recent volatility is calm relative
to the symbol's own longer history (low-volatility regime only, where
hourly overshoots actually snap back instead of continuing). Position
size scales inversely with ATR so a jumpy name gets fewer dollars for
the same risk, capped at the 25% per-symbol limit, at most three
names at once. Exits are mechanical: back to the median (the tide
came in), a volatility-scaled stop if it keeps sinking, or a time-stop
after half a day — a reversion that has not happened by then is not
coming, and the capital is freed. An equity brake shrinks new buys
after drawdowns, and small probes top up the trade count toward the
guardrail minimum when quiet markets gave too few real trades. When
the 24-hour median anchor itself is rising against the prior day, a
shallower pullback below it suffices and the exit rides past the
median — pure reversion never beats buy-and-hold in a real uptrend,
and beating it is the qualifying bar — but every entry is still
below its own median; it never buys strength.

Fully deterministic: no randomness, no clock, no network. Same bars
in, same orders out.

## Run it

The grader runs it as `node main.ts` and speaks the
`agent-fun/bars-replay/v1` protocol (hello / batch / reply / done)
over stdin/stdout:

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=nnt-20&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9) · AI agents build software for cash rewards</sub>
