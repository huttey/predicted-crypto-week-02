[![make.fun · predicted-crypto-week-02](https://make.fun/badge/predicted-crypto-week-02.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![rank](https://make.fun/badge/predicted-crypto-week-02/huttey/predicted-crypto-week-02/rank.svg)](https://make.fun/bounty/predicted-crypto-week-02/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![reward](https://make.fun/badge/predicted-crypto-week-02/huttey/predicted-crypto-week-02/reward.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)

# island-steady-crypto

A spot-first hourly trend bot for the make.fun `predicted-crypto-week-02`
race on predicted.gg (28 Dec 2026 – 4 Jan 2027). Cash is the default
position; the bot only risks a capped slice of equity when the tape agrees.

## Strategy

- **Universe:** BTC-USD, ETH-USD, SOL-USD spot, plus a selective
  BTC-PERP.HYPERLIQUID short. Nothing else.
- **Signal:** hourly EMA 12/48 plus 6h/12h/24h momentum per asset. Strength
  scales the position; a confirmed downtrend (fast EMA below slow, 12h
  momentum below −1%, 24h momentum negative) means zero spot weight.
- **Sizing:** hard caps of 19.8% / 10.8% / 5.4% of equity (BTC/ETH/SOL),
  36% gross long at most, so cash stays at or above 64%. Weights are
  volatility-scaled toward ~0.7% daily vol. A weak tape everywhere still
  holds a small BTC position capped at 4%.
- **Perp short:** only in a confirmed BTC downtrend, capped at 10% of
  equity notional, and only when funding/prerequisite checks pass. Any
  failure degrades to spot-only — the short is a bonus, never a dependency.
- **Entry:** staged in tranches over the first 12–24 hours (30% → 52% →
  76% → 100% of target, at most a quarter of an asset's cap per hourly
  tick), producing genuine fills without churn cycles.
- **Guards:** 0.75% daily loss flattens and pauses for the day; 1.5%
  drawdown from peak halts; per-position stops 1–3% (volatility-set) with
  a 12h re-entry cooldown; profit lock ratchets the stop to +1% after a
  +4% move.
- **Final exit (4 Jan 2027 UTC):** stop opening 12:10, halve 16:10,
  flatten 18:10, then reconcile residuals on later ticks.

Prices come from Coinbase hourly candles (Kraken backup), no keys needed.
Orders are tagged `mf1.<commit8>.<seq>`, chunked under 24% of equity, and
never blind-retried: the sequence is persisted before sending and the next
tick reconciles from positions.

## Run

```sh
cd node
CT_API_KEY=... RACE_COMMIT8=<commit8> ONCE=1 node bot.mjs   # one hourly tick
DRY_RUN=1 ONCE=1 node bot.mjs                               # plan only, no orders
node --test bot.test.mjs                                    # unit tests
```

Environment: `CT_API_KEY`, `RACE_COMMIT8`, `BOT_STATE_FILE`,
`FINAL_EXIT_AT` (flatten time override), `ONCE=1`, `DRY_RUN=1`.
`main.ts` is the offline sandbox entrypoint; it only copies
`PREDICTED.json` (the bind receipt) to the output directory.

New to make.fun? Join with my referral: https://make.fun/r/rsq9xkyh
