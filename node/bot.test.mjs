import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CONFIG, SPOT_SYMBOLS, PERP_SYMBOL, ema, momentum, dailyVol, volScale,
  trendRead, targetWeights, perpShortTarget, trancheFraction, exitPhase,
  stopPrice, guardState, quantizeQty, formatQty, clientOrderId,
  parsePositions, parseEquity, planOrders,
} from './bot.mjs';

const rising = (n = 120, start = 100, step = 0.004) =>
  Array.from({ length: n }, (_, i) => start * (1 + step) ** i);
const falling = (n = 120, start = 100, step = 0.004) =>
  Array.from({ length: n }, (_, i) => start * (1 - step) ** i);
const flat = (n = 120, v = 100) => Array.from({ length: n }, () => v);

test('ema and momentum track direction', () => {
  const up = rising();
  assert.ok(ema(up, 12) > ema(up, 48));
  assert.ok(momentum(up, 24) > 0);
  assert.ok(momentum(falling(), 12) < 0);
  assert.equal(momentum([1, 2], 24), 0);
});

test('vol scale shrinks in wild markets, never above 1', () => {
  // Calm tape: the vol floor caps scale at 0.007/0.0075 ≈ 0.93, never 1.
  assert.ok(Math.abs(volScale(flat()) - 0.007 / 0.0075) < 1e-9);
  const wild = Array.from({ length: 120 }, (_, i) => 100 * (i % 2 ? 1.05 : 0.95));
  assert.ok(dailyVol(wild) > 0.1);
  assert.ok(volScale(wild) >= CONFIG.minVolScale && volScale(wild) < 0.3);
});

test('trend read: uptrend strong, downtrend confirmed, short history weak', () => {
  assert.equal(trendRead(rising()).strength, 1);
  const down = trendRead(falling());
  assert.equal(down.down, true);
  assert.equal(down.strength, 0);
  assert.equal(trendRead([1, 2, 3]).weak, true);
});

test('target weights respect caps and the 36% gross limit', () => {
  const w = targetWeights({ 'BTC-USD': rising(), 'ETH-USD': rising(), 'SOL-USD': rising() });
  for (const sym of SPOT_SYMBOLS) assert.ok(w[sym] <= CONFIG.caps[sym] + 1e-12, sym);
  const gross = SPOT_SYMBOLS.reduce((a, s) => a + w[s], 0);
  assert.ok(gross <= CONFIG.grossCap + 1e-12);
  assert.ok(gross > 0.3); // strong calm uptrend uses most of the budget
});

test('weak tape falls back to small BTC, confirmed downtrend holds none', () => {
  const weak = targetWeights({ 'BTC-USD': flat(), 'ETH-USD': flat(), 'SOL-USD': flat() });
  assert.ok(weak['BTC-USD'] > 0 && weak['BTC-USD'] <= CONFIG.weakBtcCap);
  const down = targetWeights({ 'BTC-USD': falling(), 'ETH-USD': falling(), 'SOL-USD': falling() });
  assert.equal(down['BTC-USD'], 0);
  assert.equal(down['ETH-USD'], 0);
});

test('perp short needs confirmed downtrend and clean prerequisites', () => {
  assert.equal(perpShortTarget(rising(), { ok: true, fundingRate: 0.0001 }), 0);
  assert.equal(perpShortTarget(falling(), { ok: false, reason: 'x' }), 0);
  assert.equal(perpShortTarget(falling(), { ok: true, fundingRate: -0.001 }), 0);
  assert.equal(perpShortTarget(falling(), { ok: true, fundingRate: NaN }), 0);
  const frac = perpShortTarget(falling(), { ok: true, fundingRate: 0.0001 });
  assert.ok(frac > 0 && frac <= CONFIG.perpShortCap);
});

test('tranche fraction stages entry over the first day', () => {
  assert.equal(trancheFraction(0), 0.30);
  assert.equal(trancheFraction(3), 0.52);
  assert.equal(trancheFraction(8), 0.76);
  assert.equal(trancheFraction(30), 1);
});

test('exit phases follow the final-exit clock', () => {
  const flatAt = Date.parse('2027-01-04T18:10:00Z');
  assert.equal(exitPhase(Date.parse('2027-01-04T12:09:00Z'), flatAt), 'trade');
  assert.equal(exitPhase(Date.parse('2027-01-04T12:10:00Z'), flatAt), 'no-open');
  assert.equal(exitPhase(Date.parse('2027-01-04T16:10:00Z'), flatAt), 'halve');
  assert.equal(exitPhase(Date.parse('2027-01-04T18:10:00Z'), flatAt), 'flatten');
});

test('stops sit 1-3% below entry and lock profit after +4%', () => {
  const entry = 100;
  const stop = stopPrice(entry, flat());
  assert.ok(stop <= 99 && stop >= 97);
  assert.equal(stopPrice(entry, flat(), 105), 101);
});

test('guards: daily loss pauses, drawdown halts', () => {
  assert.equal(guardState({ equity: 100, peakEquity: 100, dayStartEquity: 100 }), 'ok');
  assert.equal(guardState({ equity: 99.2, peakEquity: 100, dayStartEquity: 100 }), 'pause');
  assert.equal(guardState({ equity: 98.4, peakEquity: 100, dayStartEquity: 98.5 }), 'halt');
});

test('quantize respects minimums and increments', () => {
  assert.equal(quantizeQty('BTC-USD', 0.00005), 0);
  assert.ok(quantizeQty('BTC-USD', 0.123456789) <= 0.123456789);
  assert.equal(quantizeQty('SOL-USD', 0.04), 0);
  assert.equal(quantizeQty('SOL-USD', 1.237), 1.23);
  assert.equal(quantizeQty(PERP_SYMBOL, 0.000019), 0.00001);
  assert.equal(formatQty(0.00001), '0.00001');
  assert.equal(formatQty(1.5), '1.5');
});

test('client order ids are tagged mf1.<commit8>.<seq>', () => {
  assert.equal(clientOrderId('abcd1234ef', 7), 'mf1.abcd1234.7');
  assert.equal(clientOrderId('', 1), 'mf1.localdev.1');
});

test('positions and equity parsing', () => {
  const pos = parsePositions({ items: [
    { symbol: 'BTC-USD', qty: '0.5', avg_price: '90000' },
    { symbol: PERP_SYMBOL, qty: '-0.1' },
    { symbol: 'ETH-USD', qty: '0' },
  ] });
  assert.equal(pos.get('BTC-USD').qty, 0.5);
  assert.equal(pos.get(PERP_SYMBOL).qty, -0.1);
  assert.equal(pos.has('ETH-USD'), false);
  assert.equal(parseEquity({ equity: '100000' }), 100000);
  assert.equal(parseEquity({ account: { cash: 42 } }), 42);
});

test('plan stages entries in tranches, never one lump', () => {
  const prices = { 'BTC-USD': 100000, 'ETH-USD': 3000, 'SOL-USD': 150 };
  const weights = { 'BTC-USD': 0.198, 'ETH-USD': 0.108, 'SOL-USD': 0.054 };
  const first = planOrders({ equity: 100000, prices, positions: new Map(), weights, elapsedHours: 0 });
  assert.equal(first.length, 3);
  for (const o of first) {
    assert.equal(o.side, 'buy');
    assert.ok(o.qty * prices[o.symbol] <= CONFIG.caps[o.symbol] * 0.30 * 100000 + 1, o.symbol);
    assert.ok(o.qty * prices[o.symbol] < 0.25 * 100000);
  }
  // Repeated ticks inside the first tranche keep staging up to the tranche
  // ceiling in several genuine fills, then stop: no churn buys after that.
  const held = new Map(first.map((o) => [o.symbol, { qty: o.qty }]));
  let buyTicks = 1;
  for (let t = 0; t < 6; t++) {
    const next = planOrders({ equity: 100000, prices, positions: held, weights, elapsedHours: 0 });
    const buys = next.filter((o) => o.side === 'buy');
    if (!buys.length) break;
    buyTicks++;
    for (const o of buys) held.get(o.symbol).qty += o.qty;
  }
  assert.ok(buyTicks >= 2, 'entry should take multiple ticks');
  const settled = planOrders({ equity: 100000, prices, positions: held, weights, elapsedHours: 0 });
  assert.equal(settled.filter((o) => o.side === 'buy').length, 0);
  for (const sym of SPOT_SYMBOLS) {
    assert.ok(held.get(sym).qty * prices[sym] <= CONFIG.caps[sym] * 0.30 * 100000 + 1, sym);
  }
});

test('plan flattens everything including the perp, halving sells half', () => {
  const prices = { 'BTC-USD': 100000, 'ETH-USD': 3000, 'SOL-USD': 150 };
  const positions = new Map([
    ['BTC-USD', { qty: 0.1 }], ['SOL-USD', { qty: 10 }], [PERP_SYMBOL, { qty: -0.05 }],
  ]);
  const weights = { 'BTC-USD': 0.198, 'ETH-USD': 0, 'SOL-USD': 0.054 };
  const flatOrders = planOrders({ equity: 100000, prices, positions, weights, phase: 'flatten' });
  const sold = Object.fromEntries(flatOrders.map((o) => [o.symbol, o]));
  assert.equal(sold['BTC-USD'].qty, 0.1);
  assert.equal(sold['SOL-USD'].qty, 10);
  assert.equal(sold[PERP_SYMBOL].side, 'buy'); // cover the short
  assert.equal(sold[PERP_SYMBOL].qty, 0.05);
  const halved = planOrders({ equity: 100000, prices, positions, weights, phase: 'halve' });
  assert.ok(halved.every((o) => o.side !== 'buy' || o.symbol === PERP_SYMBOL));
  assert.ok(halved.find((o) => o.symbol === 'BTC-USD').qty < 0.1);
});

test('plan opens a perp short only via a negative target', () => {
  const prices = { 'BTC-USD': 100000, 'ETH-USD': 3000, 'SOL-USD': 150 };
  const weights = { 'BTC-USD': 0, 'ETH-USD': 0, 'SOL-USD': 0 };
  const orders = planOrders({ equity: 100000, prices, positions: new Map(), weights, perpShortFrac: 0.1 });
  assert.equal(orders.length, 1);
  assert.equal(orders[0].symbol, PERP_SYMBOL);
  assert.equal(orders[0].side, 'sell');
  assert.ok(Math.abs(orders[0].qty * 100000 - 10000) < 2);
  const none = planOrders({ equity: 100000, prices, positions: new Map(), weights, perpShortFrac: 0 });
  assert.equal(none.length, 0);
});
