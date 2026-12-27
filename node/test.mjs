// Offline tests for strategy.mjs: node test.mjs (no network, no secrets).
import assert from 'node:assert/strict';
import {
  buildTargets, dayAction, chunkCount, taggedRatio, minNewOrders,
  scoreAsset, buyGate, GROSS_HARD_CAP, PER_SYMBOL_CAP,
} from './strategy.mjs';

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log(`ok ${passed} - ${name}`);
}

// Daily bracket: stop, profit lock, trailing lock, and no-action band.
check('day stop at -2%', () => {
  assert.equal(dayAction(98000, 100000, 100000), 'stop');
  assert.equal(dayAction(97999, 100000, 101000), 'stop');
});
check('day profit lock at +6.5%', () => {
  assert.equal(dayAction(106500, 100000, 106500), 'profit');
  assert.equal(dayAction(107200, 100000, 107200), 'profit');
});
check('trailing lock arms +5%, locks back at +3.5%', () => {
  assert.equal(dayAction(103500, 100000, 105200), 'trail');
  assert.equal(dayAction(104000, 100000, 105200), null); // still above floor
  assert.equal(dayAction(103400, 100000, 104900), null); // never armed
});
check('inside the bracket nothing fires', () => {
  assert.equal(dayAction(100000, 100000, 100000), null);
  assert.equal(dayAction(103000, 100000, 103500), null);
  assert.equal(dayAction(99000, 100000, 100500), null);
});

// Targets: direction follows the underlying, gross and per-symbol caps hold.
const sig = (score, volDay = 0.012, intraday = 0.003) => ({ score, volDay, intraday });
check('bull basket when underlyings trend up', () => {
  const signals = { QQQ: sig(0.6), SPY: sig(0.3), SMH: sig(-0.4), XLK: sig(0.5),
                    NVDA: sig(0.2), XLF: sig(0.1), XBI: sig(-0.2), IWM: sig(0.15),
                    GDX: sig(0.05), FXI: sig(0.4) };
  const { targets, gross } = buildTargets(signals);
  assert.ok(targets.TQQQ > 0 && targets.UPRO > 0, 'index bulls present');
  assert.ok(!targets.SOXS && !targets.SOXL, 'counter-regime semis sleeve dropped in bull regime');
  assert.ok(!targets.LABD && !targets.LABU, 'counter-regime biotech sleeve dropped');
  assert.ok(!targets.GDXU && !targets.DUST, 'noise sleeve (|score|<=0.05) is flat');
  assert.ok(targets.YINN > 0, 'FXI bull sleeve present');
  assert.ok(gross <= GROSS_HARD_CAP + 1e-9, `gross ${gross} within hard cap`);
  assert.ok(gross > 1.8, `gross ${gross} is in reach territory`);
  for (const w of Object.values(targets)) assert.ok(w <= PER_SYMBOL_CAP + 1e-9);
});
check('bear basket when underlyings trend down', () => {
  const signals = { QQQ: sig(-0.7, 0.012, -0.004), SPY: sig(-0.5, 0.012, -0.004),
                    SMH: sig(-0.6, 0.012, -0.004), XLK: sig(-0.5, 0.012, -0.004),
                    NVDA: sig(-0.3, 0.012, -0.004), XLF: sig(-0.3, 0.012, -0.004),
                    XBI: sig(-0.3, 0.012, -0.004), IWM: sig(-0.4, 0.012, -0.004),
                    GDX: sig(0.3), FXI: sig(-0.3, 0.012, -0.004) };
  const { targets } = buildTargets(signals);
  assert.ok(targets.SQQQ > 0 && targets.SPXU > 0 && targets.SOXS > 0);
  assert.ok(!targets.GDXU, 'counter-regime gold sleeve dropped unless very strong');
  assert.ok(!targets.TQQQ && !targets.UPRO);
});
check('no signal, no targets', () => {
  assert.deepEqual(buildTargets({}), { targets: {}, gross: 0 });
  assert.deepEqual(buildTargets({ QQQ: sig(0.01) }), { targets: {}, gross: 0 });
});
check('counter-tape sleeve is halved, not pressed', () => {
  const aligned = buildTargets({ QQQ: sig(0.6, 0.012, 0.004) }).targets.TQQQ;
  const against = buildTargets({ QQQ: sig(0.6, 0.012, -0.004) }).targets.TQQQ;
  // Single-sleeve baskets both scale to the same gross, so compare via a
  // two-sleeve basket where the other sleeve is unchanged.
  const rest = { SPY: sig(0.4), SMH: sig(0.4), XLK: sig(0.4), NVDA: sig(0.4),
                 XLF: sig(0.4), XBI: sig(0.4), IWM: sig(0.4), GDX: sig(0.4), FXI: sig(0.4) };
  const a = buildTargets({ QQQ: sig(0.6, 0.012, 0.004), ...rest }).targets;
  const b = buildTargets({ QQQ: sig(0.6, 0.012, -0.004), ...rest }).targets;
  assert.ok(b.TQQQ < a.TQQQ, 'falling tape cuts the bull sleeve share');
  assert.ok(aligned > 0 && against > 0);
});

// Order staging and the tagged-order gate.
check('sell chunking respects the tranche cap', () => {
  assert.equal(chunkCount(0), 0);
  assert.equal(chunkCount(5000), 1);
  assert.equal(chunkCount(9000), 1);
  assert.equal(chunkCount(9001), 2);
  assert.equal(chunkCount(45000), 5);
  assert.equal(chunkCount(210000), 24);
});
check('tagged gate needs 48 new orders under the strictest reading', () => {
  // 11 v1 orders + 1 resting bind order assumed not to count for v2.
  assert.equal(minNewOrders(11, 1), 48);
  assert.ok(taggedRatio(48, 11, 1) >= 0.80);
  assert.ok(taggedRatio(47, 11, 1) < 0.80);
  assert.ok(taggedRatio(50, 11, 1) > 0.80, 'planned 50+ clears with margin');
});

// Signal maths on synthetic closes.
check('scoreAsset reads an uptrend as positive', () => {
  const closes = Array.from({ length: 60 }, (_, i) => 100 * (1.004 ** i));
  const s = scoreAsset(closes);
  assert.ok(s.score > 0.5, `score ${s.score}`);
  assert.ok(s.mom20 > 0 && s.trend > 0);
});
check('scoreAsset reads a downtrend as negative', () => {
  const closes = Array.from({ length: 60 }, (_, i) => 100 * (0.996 ** i));
  const s = scoreAsset(closes);
  assert.ok(s.score < -0.5, `score ${s.score}`);
});

check('buy gate blocks entries against the tape', () => {
  const bull = { SPY: sig(0.4, 0.012, -0.005), QQQ: sig(0.6, 0.012, -0.004) };
  assert.equal(buyGate(bull).open, false);
  const aligned = { SPY: sig(0.4, 0.012, 0.002), QQQ: sig(0.6, 0.012, 0.003) };
  assert.equal(buyGate(aligned).open, true);
  const flat = { SPY: sig(0.4, 0.012, -0.001), QQQ: sig(0.6, 0.012, -0.001) };
  assert.equal(buyGate(flat).open, true, 'small counter move does not block');
  assert.equal(buyGate({}).open, false);
});

console.log(`\n${passed} tests passed`);
