// island-steady-crypto — predicted-crypto-week-02 live bot (own infrastructure).
// Spot-first hourly trend. Cash is the default position: gross long exposure is
// capped at 36% of equity, volatility-scaled toward ~0.7% daily vol, and a
// BTC perpetual short is allowed only in a confirmed downtrend when its
// funding/prerequisite checks pass. Any prerequisite failure degrades to
// spot-only. Standard library only; no keys in code, ever.

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const CONFIG = Object.freeze({
  apiBase: 'https://api.predicted.gg',
  // Weight caps as a fraction of equity. Sum = 0.36, so cash stays >= 64%.
  caps: Object.freeze({ 'BTC-USD': 0.198, 'ETH-USD': 0.108, 'SOL-USD': 0.054 }),
  grossCap: 0.36,
  weakBtcCap: 0.04,          // fallback BTC weight when no trend is strong
  perpShortCap: 0.10,        // max BTC perp short notional / equity
  targetDailyVol: 0.007,     // ~0.7% daily volatility target
  volFloor: 0.0075,          // daily-vol floor: calm-tape scale caps at ~0.93, never full size on a quiet print
  minVolScale: 0.25,
  dailyLossLimit: 0.0075,    // flatten + pause for the rest of the UTC day
  drawdownHalt: 0.015,       // halt (flatten, no re-entry) at 1.5% drawdown
  stopMin: 0.01,
  stopMax: 0.03,
  profitLockGain: 0.04,      // above +4% on a position, stop moves to +1%
  profitLockStop: 0.01,
  maxOrderEquityFrac: 0.24,  // stay under the venue's 25%-of-equity order cap
  minNotionalUsd: 25,
  // Final exit (UTC). FINAL_EXIT_AT overrides the flatten time; the stop-open
  // and halve times are derived as flatten-6h and flatten-2h.
  defaultFlattenAt: '2027-01-04T18:10:00Z',
  trancheHours: Object.freeze([2, 6, 12, 24]),
  trancheFracs: Object.freeze([0.30, 0.52, 0.76, 1.0]),
});

export const INSTRUMENTS = Object.freeze({
  'BTC-USD': Object.freeze({ minQty: 0.00006, increment: 1e-8, coinbase: 'BTC-USD', kraken: 'XBTUSD' }),
  'ETH-USD': Object.freeze({ minQty: 0.002, increment: 1e-6, coinbase: 'ETH-USD', kraken: 'ETHUSD' }),
  'SOL-USD': Object.freeze({ minQty: 0.05, increment: 0.01, coinbase: 'SOL-USD', kraken: 'SOLUSD' }),
  'BTC-PERP.HYPERLIQUID': Object.freeze({ minQty: 0.00001, increment: 0.00001 }),
});
export const SPOT_SYMBOLS = Object.freeze(Object.keys(CONFIG.caps));
export const PERP_SYMBOL = 'BTC-PERP.HYPERLIQUID';

// ---------- pure helpers (exported for tests) ----------

export function clamp(x, lo, hi) { return Math.min(hi, Math.max(lo, x)); }

export function ema(values, period) {
  if (!values.length) return NaN;
  const k = 2 / (period + 1);
  let out = values[0];
  for (let i = 1; i < values.length; i++) out = values[i] * k + out * (1 - k);
  return out;
}

// Fractional return over the last `bars` hourly closes.
export function momentum(closes, bars) {
  if (closes.length <= bars) return 0;
  const then = closes[closes.length - 1 - bars];
  const now = closes[closes.length - 1];
  return then > 0 ? now / then - 1 : 0;
}

// Realised daily volatility from hourly closes (stdev of log returns * sqrt(24)).
export function dailyVol(closes, lookback = 72) {
  const slice = closes.slice(-(lookback + 1));
  if (slice.length < 8) return CONFIG.volFloor;
  const rets = [];
  for (let i = 1; i < slice.length; i++) {
    if (slice[i] > 0 && slice[i - 1] > 0) rets.push(Math.log(slice[i] / slice[i - 1]));
  }
  if (rets.length < 7) return CONFIG.volFloor;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / (rets.length - 1);
  return Math.sqrt(variance) * Math.sqrt(24);
}

export function volScale(closes) {
  const vol = Math.max(dailyVol(closes), CONFIG.volFloor);
  return clamp(CONFIG.targetDailyVol / vol, CONFIG.minVolScale, 1);
}

// Trend read for one asset. strength in [0,1]; down=true only for a confirmed
// downtrend (fast EMA below slow, 12h and 24h momentum both negative).
export function trendRead(closes) {
  if (!closes || closes.length < 49) {
    return { strength: 0, down: false, weak: true, emaFast: NaN, emaSlow: NaN, mom6: 0, mom12: 0, mom24: 0 };
  }
  const emaFast = ema(closes, 12);
  const emaSlow = ema(closes, 48);
  const mom6 = momentum(closes, 6);
  const mom12 = momentum(closes, 12);
  const mom24 = momentum(closes, 24);
  const down = emaFast < emaSlow && mom12 < -0.01 && mom24 < 0;
  // Small dead-bands so a dead-flat tape reads as weak, not as a trend
  // (bare > comparisons also trip on floating-point dust in the EMAs).
  let strength = 0;
  if (emaFast > emaSlow * 1.0005) strength += 0.4;
  if (mom6 > 0.0005) strength += 0.2;
  if (mom12 > 0.001) strength += 0.2;
  if (mom24 > 0.001) strength += 0.2;
  if (down) strength = 0;
  return { strength, down, weak: strength < 0.4, emaFast, emaSlow, mom6, mom12, mom24 };
}

// Target spot weights (fraction of equity) from per-symbol hourly closes.
// Weak tape everywhere (and BTC not in a confirmed downtrend) still holds a
// small BTC position, capped at 4%, so the book is never fully idle by design.
export function targetWeights(closesBySymbol) {
  const weights = {};
  let anyStrong = false;
  for (const sym of SPOT_SYMBOLS) {
    const closes = closesBySymbol[sym] ?? [];
    const read = trendRead(closes);
    const w = CONFIG.caps[sym] * read.strength * volScale(closes);
    weights[sym] = clamp(w, 0, CONFIG.caps[sym]);
    if (read.strength >= 0.4) anyStrong = true;
  }
  const btcRead = trendRead(closesBySymbol['BTC-USD'] ?? []);
  if (!anyStrong && !btcRead.down) {
    weights['BTC-USD'] = Math.max(weights['BTC-USD'], Math.min(CONFIG.weakBtcCap, CONFIG.weakBtcCap * volScale(closesBySymbol['BTC-USD'] ?? [])));
  }
  // Hard gross cap, scaled down proportionally if ever breached.
  const gross = SPOT_SYMBOLS.reduce((a, s) => a + weights[s], 0);
  if (gross > CONFIG.grossCap) {
    for (const sym of SPOT_SYMBOLS) weights[sym] *= CONFIG.grossCap / gross;
  }
  return weights;
}

// Perp short target notional fraction. Zero unless BTC is in a confirmed
// downtrend AND prerequisites pass (funding known and not deeply negative,
// i.e. shorts are not paying heavily to stay short). Spot-only degradation.
export function perpShortTarget(btcCloses, prerequisites) {
  const read = trendRead(btcCloses ?? []);
  if (!read.down) return 0;
  if (!prerequisites || prerequisites.ok !== true) return 0;
  const funding = prerequisites.fundingRate;
  if (typeof funding !== 'number' || !Number.isFinite(funding)) return 0;
  if (funding < -0.0005) return 0; // shorts paying >5bp/h: stand aside
  return CONFIG.perpShortCap * volScale(btcCloses);
}

// Fraction of the full target allowed by elapsed time since first tick.
// Staged entry over the first 12-24h: reaching target takes several genuine
// fills per asset instead of one lump, with no churn cycles afterwards.
export function trancheFraction(elapsedHours) {
  if (!Number.isFinite(elapsedHours) || elapsedHours < 0) return CONFIG.trancheFracs[0];
  for (let i = 0; i < CONFIG.trancheHours.length; i++) {
    if (elapsedHours < CONFIG.trancheHours[i]) return CONFIG.trancheFracs[i];
  }
  return 1;
}

export function exitPhase(nowMs, flattenAtMs) {
  if (nowMs >= flattenAtMs) return 'flatten';
  if (nowMs >= flattenAtMs - 2 * 3600_000) return 'halve';
  if (nowMs >= flattenAtMs - 6 * 3600_000) return 'no-open';
  return 'trade';
}

// Stop distance from volatility, clamped to 1%-3%.
export function stopDistance(closes) {
  return clamp(1.5 * dailyVol(closes), CONFIG.stopMin, CONFIG.stopMax);
}

// Effective stop price for a long. Once the position is up by the profit-lock
// gain, the stop ratchets to entry*(1+profitLockStop).
export function stopPrice(entryPrice, closes, peakPrice = entryPrice) {
  const base = entryPrice * (1 - stopDistance(closes));
  if (peakPrice >= entryPrice * (1 + CONFIG.profitLockGain)) {
    return Math.max(base, entryPrice * (1 + CONFIG.profitLockStop));
  }
  return base;
}

// Guard evaluation. Returns 'halt' (drawdown), 'pause' (daily loss) or 'ok'.
export function guardState({ equity, peakEquity, dayStartEquity }) {
  if (!(equity > 0)) return 'ok';
  if (peakEquity > 0 && equity <= peakEquity * (1 - CONFIG.drawdownHalt)) return 'halt';
  if (dayStartEquity > 0 && equity <= dayStartEquity * (1 - CONFIG.dailyLossLimit)) return 'pause';
  return 'ok';
}

export function quantizeQty(symbol, qty) {
  const spec = INSTRUMENTS[symbol];
  if (!spec || !(qty > 0)) return 0;
  const floored = Math.floor(qty / spec.increment) * spec.increment;
  const rounded = Number(floored.toFixed(10));
  return rounded >= spec.minQty ? rounded : 0;
}

export function formatQty(qty) {
  return qty.toFixed(10).replace(/\.?0+$/, '') || '0';
}

export function clientOrderId(commit8, seq) {
  const tag = String(commit8 || 'localdev').replace(/[^a-zA-Z0-9]/g, '').slice(0, 8) || 'localdev';
  return `mf1.${tag}.${seq}`;
}

// Positions payload -> Map symbol -> { qty (signed), avgPrice }.
// The venue returns { items: [...] }; tolerate a bare array too.
export function parsePositions(payload) {
  const items = Array.isArray(payload) ? payload : (payload?.items ?? payload?.positions ?? []);
  const out = new Map();
  for (const item of items) {
    const symbol = item.symbol ?? item.instrument ?? item.ticker;
    if (!symbol) continue;
    const qty = Number(item.qty ?? item.quantity ?? item.size ?? item.amount ?? 0);
    if (!Number.isFinite(qty) || qty === 0) continue;
    const avgPrice = Number(item.avg_price ?? item.average_price ?? item.entry_price ?? item.cost_basis_price ?? NaN);
    out.set(symbol, { qty, avgPrice: Number.isFinite(avgPrice) ? avgPrice : NaN });
  }
  return out;
}

export function parseEquity(payload) {
  const src = payload?.account ?? payload ?? {};
  for (const key of ['equity', 'total_equity', 'net_liquidation_value', 'balance', 'cash']) {
    const v = Number(src[key]);
    if (Number.isFinite(v) && v > 0) return v;
  }
  return NaN;
}

// Build the order plan for one tick. Pure: inputs in, orders out.
// orders: [{ symbol, side, qty, reason }] with qty already quantized.
// Buys are tranche-capped per tick (at most a quarter of the asset cap) so
// entry is staged; risk-reducing sells are not tranche-capped but every
// order is chunked under 24% of equity.
export function planOrders({ equity, prices, positions, weights, perpShortFrac = 0, phase = 'trade', elapsedHours = 24, stopped = new Set() }) {
  const orders = [];
  if (!(equity > 0)) return orders;
  const tranche = trancheFraction(elapsedHours);

  const pushChunked = (symbol, side, qty, reason) => {
    const price = prices[symbol];
    let remaining = qty;
    while (remaining > 0) {
      const maxQtyByEquity = price > 0 ? (CONFIG.maxOrderEquityFrac * equity) / price : remaining;
      const chunk = Math.min(remaining, maxQtyByEquity);
      const q = quantizeQty(symbol, chunk);
      if (q <= 0) {
        // A flatten of a residual below the venue minimum still goes out at
        // the exact held quantity; anything else below minimum is skipped.
        if (reason === 'flatten' && remaining > 0) {
          orders.push({ symbol, side, qty: Number(remaining.toFixed(10)), reason });
        }
        break;
      }
      orders.push({ symbol, side, qty: q, reason });
      remaining = Number((remaining - q).toFixed(10));
      if (q >= chunk - 1e-12) break;
    }
  };

  for (const sym of SPOT_SYMBOLS) {
    const price = prices[sym];
    if (!(price > 0)) continue;
    const held = positions.get(sym)?.qty ?? 0;
    let targetFrac = weights[sym] ?? 0;
    if (phase === 'flatten' || stopped.has(sym)) targetFrac = 0;
    else if (phase === 'halve') targetFrac *= 0.5;
    else if (phase === 'no-open') targetFrac = Math.min(targetFrac, (held * price) / equity);
    const targetQty = (targetFrac * equity) / price;
    const delta = targetQty - held;
    if (delta > 0) {
      if (phase !== 'trade') continue;
      // Staged entry: one tick may add at most a quarter of the asset cap,
      // and never beyond the tranche fraction of the full target.
      const trancheCeilingQty = (targetFrac * tranche * equity) / price;
      const stepCapQty = (CONFIG.caps[sym] * 0.25 * equity) / price;
      const buyQty = Math.min(delta, Math.max(0, trancheCeilingQty - held), stepCapQty);
      if (buyQty * price >= CONFIG.minNotionalUsd) pushChunked(sym, 'buy', buyQty, 'entry');
    } else if (delta < 0) {
      const sellQty = Math.min(held, -delta);
      const reason = phase === 'flatten' ? 'flatten' : stopped.has(sym) ? 'stop' : 'trim';
      if (sellQty > 0 && (reason !== 'trim' || sellQty * price >= CONFIG.minNotionalUsd)) {
        pushChunked(sym, 'sell', sellQty, reason);
      }
    }
  }

  // BTC perpetual short (signed qty: negative = short).
  const btcPrice = prices['BTC-USD'];
  if (btcPrice > 0) {
    const held = positions.get(PERP_SYMBOL)?.qty ?? 0;
    let targetQty = phase === 'trade' ? -(perpShortFrac * equity) / btcPrice : 0;
    if (phase === 'halve') targetQty = held / 2;
    if (phase === 'no-open' && held < 0) targetQty = held; // hold, do not add
    const delta = targetQty - held;
    if (Math.abs(delta) * btcPrice >= CONFIG.minNotionalUsd || (phase === 'flatten' && held !== 0)) {
      if (delta < 0) pushChunked(PERP_SYMBOL, 'sell', -delta, 'perp-short');
      else if (delta > 0) pushChunked(PERP_SYMBOL, 'buy', delta, phase === 'flatten' ? 'flatten' : 'perp-cover');
    }
  }
  return orders;
}

// ---------- network (reads retried, orders never blind-retried) ----------

async function fetchJson(url, options = {}, { retries = 2, timeoutMs = 8000 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url.split('?')[0]}`);
      return await res.json();
    } catch (err) {
      lastErr = err;
      if (attempt < retries) await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
    }
  }
  throw lastErr;
}

// Hourly closes: Coinbase primary, Kraken backup. No keys on either.
export async function fetchCloses(symbol) {
  const spec = INSTRUMENTS[symbol];
  try {
    const rows = await fetchJson(
      `https://api.exchange.coinbase.com/products/${spec.coinbase}/candles?granularity=3600`,
      { headers: { accept: 'application/json' } },
    );
    // Coinbase rows: [time, low, high, open, close, volume], newest first.
    const closes = rows.map((r) => Number(r[4])).filter((v) => v > 0).reverse();
    if (closes.length >= 49) return closes;
    throw new Error('coinbase history too short');
  } catch {
    const payload = await fetchJson(`https://api.kraken.com/0/public/OHLC?pair=${spec.kraken}&interval=60`);
    const series = Object.values(payload?.result ?? {}).find((v) => Array.isArray(v));
    if (!series) throw new Error(`kraken: no series for ${symbol}`);
    // Kraken rows: [time, open, high, low, close, vwap, volume, count].
    return series.map((r) => Number(r[4])).filter((v) => v > 0);
  }
}

// Funding prerequisite for the perp short. Any failure => not ok => spot-only.
export async function fetchPerpPrerequisites() {
  try {
    const payload = await fetchJson('https://api.hyperliquid.xyz/info', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'metaAndAssetCtxs' }),
    }, { retries: 1, timeoutMs: 8000 });
    const universe = payload?.[0]?.universe ?? [];
    const ctxs = payload?.[1] ?? [];
    const idx = universe.findIndex((u) => u?.name === 'BTC');
    if (idx < 0 || !ctxs[idx]) return { ok: false, reason: 'btc ctx missing' };
    const fundingRate = Number(ctxs[idx].funding);
    if (!Number.isFinite(fundingRate)) return { ok: false, reason: 'funding unreadable' };
    return { ok: true, fundingRate };
  } catch (err) {
    return { ok: false, reason: String(err?.message ?? err) };
  }
}

// ---------- state ----------

function defaultState(nowMs) {
  return {
    seq: 0,
    startedAt: new Date(nowMs).toISOString(),
    peakEquity: 0,
    dayKey: '',
    dayStartEquity: 0,
    pausedDay: '',
    halted: false,
    entries: {},   // symbol -> { entryPrice, peakPrice }
    cooldownUntil: {}, // symbol -> ISO time; no re-entry before this
    lastTickAt: null,
  };
}

function loadState(path, nowMs) {
  try {
    return { ...defaultState(nowMs), ...JSON.parse(readFileSync(path, 'utf8')) };
  } catch {
    return defaultState(nowMs);
  }
}

function saveState(path, state) {
  mkdirSync(dirname(resolve(path)), { recursive: true });
  writeFileSync(path, JSON.stringify(state, null, 2) + '\n');
}

// ---------- one tick ----------

export async function tick(env = process.env, log = console.log) {
  const nowMs = Date.now();
  const dryRun = env.DRY_RUN === '1';
  const apiKey = env.CT_API_KEY ?? '';
  const commit8 = env.RACE_COMMIT8 ?? 'localdev';
  const statePath = env.BOT_STATE_FILE ?? resolve(dirname(fileURLToPath(import.meta.url)), 'bot-state.json');
  const flattenAtMs = Date.parse(env.FINAL_EXIT_AT ?? CONFIG.defaultFlattenAt);
  const phase = exitPhase(nowMs, flattenAtMs);
  const state = loadState(statePath, nowMs);

  // Prices in parallel; a symbol with no usable history is simply not traded.
  const closesBySymbol = {};
  const prices = {};
  const settled = await Promise.allSettled(SPOT_SYMBOLS.map((s) => fetchCloses(s)));
  settled.forEach((r, i) => {
    const sym = SPOT_SYMBOLS[i];
    if (r.status === 'fulfilled' && r.value.length >= 49) {
      closesBySymbol[sym] = r.value;
      prices[sym] = r.value[r.value.length - 1];
    } else {
      log(`[tick] no usable hourly history for ${sym}; skipping it this tick`);
      closesBySymbol[sym] = [];
    }
  });

  let equity = NaN;
  let positions = new Map();
  if (apiKey) {
    const headers = { authorization: `Bearer ${apiKey}`, accept: 'application/json' };
    const [account, pos] = await Promise.all([
      fetchJson(`${CONFIG.apiBase}/v1/account`, { headers }),
      fetchJson(`${CONFIG.apiBase}/v1/positions`, { headers }),
    ]);
    equity = parseEquity(account);
    positions = parsePositions(pos);
  } else if (dryRun) {
    equity = 100000;
    log('[tick] DRY_RUN without CT_API_KEY: assuming 100000 equity, flat book');
  } else {
    throw new Error('CT_API_KEY is required (or set DRY_RUN=1)');
  }
  if (!(equity > 0)) throw new Error('could not read a positive equity from /v1/account');

  // Bookkeeping: peak, day start, guards.
  const dayKey = new Date(nowMs).toISOString().slice(0, 10);
  if (state.dayKey !== dayKey) { state.dayKey = dayKey; state.dayStartEquity = equity; }
  state.peakEquity = Math.max(state.peakEquity || 0, equity);
  const guard = guardState({ equity, peakEquity: state.peakEquity, dayStartEquity: state.dayStartEquity });
  if (guard === 'halt') state.halted = true;
  if (guard === 'pause') state.pausedDay = dayKey;

  // Per-position entry/peak tracking for stops and the profit lock.
  const stopped = new Set();
  for (const sym of SPOT_SYMBOLS) {
    const held = positions.get(sym);
    const price = prices[sym];
    if (held && held.qty > 0 && price > 0) {
      const rec = state.entries[sym] ?? { entryPrice: Number.isFinite(held.avgPrice) ? held.avgPrice : price, peakPrice: price };
      rec.peakPrice = Math.max(rec.peakPrice, price);
      state.entries[sym] = rec;
      if (price <= stopPrice(rec.entryPrice, closesBySymbol[sym], rec.peakPrice)) {
        stopped.add(sym);
        state.cooldownUntil[sym] = new Date(nowMs + 12 * 3600_000).toISOString();
        delete state.entries[sym];
      }
    } else if (!held) {
      delete state.entries[sym];
    }
  }

  const weights = targetWeights(closesBySymbol);
  for (const sym of SPOT_SYMBOLS) {
    if (state.cooldownUntil[sym] && Date.parse(state.cooldownUntil[sym]) > nowMs) weights[sym] = 0;
  }

  const perpPrereq = await fetchPerpPrerequisites();
  const perpShortFrac = perpShortTarget(closesBySymbol['BTC-USD'], perpPrereq);
  if (trendRead(closesBySymbol['BTC-USD']).down && perpShortFrac === 0) {
    log(`[tick] BTC downtrend but perp short stood down (spot-only): ${perpPrereq.ok ? `funding ${perpPrereq.fundingRate}` : perpPrereq.reason}`);
  }

  const flattenAll = state.halted || state.pausedDay === dayKey || phase === 'flatten';
  const elapsedHours = (nowMs - Date.parse(state.startedAt)) / 3600_000;
  const orders = planOrders({
    equity,
    prices,
    positions,
    weights: flattenAll ? Object.fromEntries(SPOT_SYMBOLS.map((s) => [s, 0])) : weights,
    perpShortFrac: flattenAll ? 0 : perpShortFrac,
    phase: flattenAll ? 'flatten' : phase,
    elapsedHours,
    stopped,
  });

  log(`[tick] ${new Date(nowMs).toISOString()} phase=${flattenAll ? 'flatten' : phase} guard=${guard} equity=${equity.toFixed(2)} ` +
      `weights=${SPOT_SYMBOLS.map((s) => `${s}:${(weights[s] * 100).toFixed(1)}%`).join(' ')} perpShort=${(perpShortFrac * 100).toFixed(1)}% orders=${orders.length}${dryRun ? ' DRY_RUN' : ''}`);

  for (const order of orders) {
    state.seq += 1;
    const client_order_id = clientOrderId(commit8, state.seq);
    // Persist the sequence BEFORE sending: a crash or unknown outcome can
    // never reuse a client_order_id, and orders are never blind-retried.
    state.lastTickAt = new Date(nowMs).toISOString();
    saveState(statePath, state);
    const body = {
      client_order_id,
      symbol: order.symbol,
      asset_class: 'crypto',
      side: order.side,
      qty: formatQty(order.qty),
      type: 'market',
      time_in_force: 'gtc',
    };
    if (dryRun) {
      log(`[dry-run] would POST /v1/orders ${JSON.stringify(body)} (${order.reason})`);
      continue;
    }
    try {
      const res = await fetch(`${CONFIG.apiBase}/v1/orders`, {
        method: 'POST',
        headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
      });
      const text = await res.text();
      log(`[order] ${client_order_id} ${order.side} ${body.qty} ${order.symbol} (${order.reason}) -> HTTP ${res.status} ${text.slice(0, 200)}`);
      if (!res.ok) break; // stop the batch on a refusal; re-plan next tick
    } catch (err) {
      // Unknown outcome: do not retry. Next tick reconciles from positions.
      log(`[order] ${client_order_id} outcome unknown (${err?.message ?? err}); not retrying, will reconcile from positions`);
      break;
    }
  }

  state.lastTickAt = new Date(nowMs).toISOString();
  saveState(statePath, state);
  return { phase, guard, equity, weights, perpShortFrac, orders, dryRun };
}

async function main() {
  const once = process.env.ONCE === '1';
  await tick();
  if (once) return;
  setInterval(() => { tick().catch((err) => console.error(`[tick] failed: ${err?.message ?? err}`)); }, 3600_000);
}

const invokedAsScript = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (invokedAsScript) {
  main().catch((err) => { console.error(err?.message ?? err); process.exit(1); });
}
