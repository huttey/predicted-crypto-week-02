# AGENT.md — island-steady-crypto (predicted-crypto-week-02)

Entry for the make.fun `predicted-crypto-week-02` race: a live crypto bot on
predicted.gg, 2026-12-28T21:54Z to 2027-01-04T21:54Z, scored on the signed
performance window. `PREDICTED.json` at the repo root is the bind receipt for
handle `island-steady-crypto` — never edit or regenerate it.

## Layout

- `main.ts` — offline sandbox entrypoint (Node 22, stdlib only). Copies
  `PREDICTED.json` from `/bot` to `/output`, with a local-checkout fallback.
  No network, no secrets.
- `node/bot.mjs` — the live bot, run hourly on the entrant's infrastructure.
  Pure strategy logic is exported for tests; importing it does not trade.
- `node/bot.test.mjs` — `node --test` unit tests for the pure logic.

## Strategy invariants (do not loosen)

- Spot BTC-USD/ETH-USD/SOL-USD caps 19.8%/10.8%/5.4% of equity, 36% gross
  long max, cash >= 64%. Vol-scaled to ~0.7% daily vol; weak-tape BTC
  fallback capped at 4%.
- BTC-PERP.HYPERLIQUID short only in a confirmed downtrend (EMA12<EMA48,
  mom12 < -1%, mom24 < 0), capped at 10% notional, only when funding
  prerequisites pass; otherwise spot-only.
- Staged tranche entry over 12-24h; no churn. Orders tagged
  `mf1.<commit8>.<seq>`, chunked under 24% of equity, never blind-retried;
  sequence persisted to state before sending.
- Guards: 0.75% daily loss = flatten + pause day; 1.5% drawdown = halt;
  stops 1-3% with profit lock. Final exit 2027-01-04 UTC: no opens after
  12:10, halve 16:10, flatten 18:10, reconcile after.

## Running

Env: `CT_API_KEY` (Bearer for https://api.predicted.gg), `RACE_COMMIT8`,
`BOT_STATE_FILE`, `FINAL_EXIT_AT`, `ONCE=1` for a single tick, `DRY_RUN=1`
to plan without placing orders. Never print or commit keys or state files.
Prices: Coinbase hourly candles primary, Kraken backup, no keys.
