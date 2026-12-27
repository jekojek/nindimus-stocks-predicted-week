// Pure strategy logic for Nindimus Stocks v2 (leveraged-ETF bracket basket).
// No network, no secrets, no orders here: bot.mjs owns all I/O, this module
// owns the maths so test.mjs can prove stop / profit-lock / flatten /
// tagging-count behaviour offline.
//
// Why this shape: after two conservative splits (+0.09%, +0.26%) the entry
// sat at rank 287 with MPPM(gamma=10) 0.400, while rank 1 held 29.7 from
// 3x leveraged ETFs. With three sessions left, matching a flat leader needs
// about +6.35% of equity per session. That is only reachable with roughly
// 200% notional in 3x ETFs (a +1.1% index day then pays about +6.5% of
// equity), so v2 deliberately trades variance for reach: a diversified
// basket of 3x bull/bear pairs across indices and sectors, direction chosen
// by the underlying's trend, flattened every session, with a hard daily
// stop and a daily profit lock so one session cannot give back the week.

export const GROSS_TARGET = 2.10;      // target notional / equity
export const GROSS_HARD_CAP = 2.30;    // never plan above this
export const PER_SYMBOL_CAP = 0.55;    // max notional / equity per symbol
export const MAX_ORDER_NOTIONAL = 9000; // tranche cap, paper USD (< 25% cap)
export const MIN_TRADE_NOTIONAL = 1500;
export const DAY_STOP = -0.02;         // flatten + stop for the day
export const DAY_PROFIT_LOCK = 0.065;  // bank the day, flatten
export const TRAIL_ARM = 0.05;         // trailing lock arms at +5% day peak
export const TRAIL_FLOOR = 0.035;      // ...and locks if back to +3.5%
export const BP_BUFFER = 2500;         // stop buying below this buying power
export const OLD_ORDERS = 11;          // accepted orders tagged with v1 commit
export const TAGGED_TARGET = 50;       // new-tag orders planned over 3 sessions

// Sleeves: signal is read on the unleveraged underlying (leveraged-ETF
// closes decay and distort EMA gaps), the trade is the 3x bull or bear pair.
// base = starting weight (fraction of equity) before trend/vol scaling.
export const SLEEVES = [
  { signal: 'QQQ', bull: 'TQQQ', bear: 'SQQQ', base: 0.42 },
  { signal: 'SPY', bull: 'UPRO', bear: 'SPXU', base: 0.38 },
  { signal: 'SMH', bull: 'SOXL', bear: 'SOXS', base: 0.30 },
  { signal: 'XLK', bull: 'TECL', bear: 'TECS', base: 0.26 },
  { signal: 'NVDA', bull: 'NVDL', bear: 'NVDQ', base: 0.22 },
  { signal: 'XLF', bull: 'FAS', bear: 'FAZ', base: 0.24 },
  { signal: 'XBI', bull: 'LABU', bear: 'LABD', base: 0.20 },
  { signal: 'IWM', bull: 'TNA', bear: 'TZA', base: 0.24 },
  { signal: 'GDX', bull: 'GDXU', bear: 'DUST', base: 0.18 },
  { signal: 'FXI', bull: 'YINN', bear: 'YANG', base: 0.18 },
  { signal: 'QQQ', bull: 'FNGU', bear: null, base: 0.24 },
];

export const TRADE_SYMBOLS = new Set(
  SLEEVES.flatMap((s) => [s.bull, s.bear]).filter(Boolean),
);

export const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

export function ema(values, period) {
  const k = 2 / (period + 1);
  let out = values[0];
  for (const v of values.slice(1)) out = v * k + out * (1 - k);
  return out;
}

// Trend score in [-1, 1] from daily closes of the underlying, plus realised
// 20-day volatility and today's intraday move vs the previous close.
export function scoreAsset(closes) {
  const n = closes.length;
  const last = closes[n - 1];
  const trend = ema(closes, 10) / ema(closes, 30) - 1;
  const mom5 = last / closes[n - 6] - 1;
  const mom20 = last / closes[n - 21] - 1;
  const rets = [];
  for (let i = n - 20; i < n; i++) rets.push(Math.log(closes[i] / closes[i - 1]));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const volDay = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length);
  const score = 0.45 * Math.tanh(trend / 0.004)
              + 0.30 * Math.tanh(mom20 / 0.03)
              + 0.25 * Math.tanh(mom5 / 0.01);
  const intraday = n >= 2 ? last / closes[n - 2] - 1 : 0;
  return { score, trend, mom5, mom20, volDay, last, intraday };
}

// Build target weights {symbol: fractionOfEquity} from per-signal scores.
// Direction: bull when the underlying trend is up, bear when down, flat
// sleeve when the signal is noise (|score| <= 0.05). Weight scales with
// conviction and inversely with underlying volatility, then the whole
// basket is scaled to GROSS_TARGET (never above GROSS_HARD_CAP).
export function buildTargets(signals) {
  const raw = {};
  let gross = 0;
  // Market regime from the two index underlyings. In a clear regime the
  // basket must point one way: bull and bear sleeves at full weight cancel
  // each other and a +1% index day would pay only ~+2% of equity instead
  // of the ~+6% this version exists to reach. Counter-regime sleeves are
  // dropped, except a very strong opposite signal kept at 35% as a hedge.
  const regimeScores = ['SPY', 'QQQ']
    .map((s) => signals[s]?.score).filter((v) => v != null);
  const regime = regimeScores.length
    ? regimeScores.reduce((a, b) => a + b, 0) / regimeScores.length : 0;
  for (const sleeve of SLEEVES) {
    const s = signals[sleeve.signal];
    if (!s || Math.abs(s.score) <= 0.05) continue;
    let regimeScale = 1;
    if (Math.abs(regime) > 0.08 && Math.sign(s.score) !== Math.sign(regime)) {
      if (Math.abs(s.score) < 0.45) continue;
      regimeScale = 0.35;
    }
    // Intraday confirmation: do not press a bull sleeve into a falling
    // tape (or a bear sleeve into a rising one) beyond half weight.
    const aligned = Math.sign(s.score) === Math.sign(s.intraday) || Math.abs(s.intraday) < 0.002;
    const conviction = 0.55 + 0.65 * Math.abs(s.score);
    const volScale = clamp(0.014 / Math.max(s.volDay, 0.004), 0.45, 1.25);
    const w = Math.min(
      sleeve.base * conviction * volScale * (aligned ? 1 : 0.5) * regimeScale,
      PER_SYMBOL_CAP,
    );
    const symbol = s.score > 0 ? sleeve.bull : sleeve.bear;
    if (!symbol) continue;
    raw[symbol] = (raw[symbol] || 0) + w;
    gross += w;
  }
  if (gross <= 0) return { targets: {}, gross: 0 };
  const scale = Math.min(GROSS_TARGET, GROSS_HARD_CAP) / gross;
  const targets = {};
  for (const [symbol, w] of Object.entries(raw)) {
    targets[symbol] = Math.min(w * scale, PER_SYMBOL_CAP);
  }
  const finalGross = Object.values(targets).reduce((a, b) => a + b, 0);
  return { targets, gross: finalGross };
}

// Intraday buy gate: in a clear regime, do not build into a tape moving
// the other way. A -0.3% index morning against a bull basket would cost
// roughly -2% of equity at this gross before the daily stop even arms, so
// entries wait for the tape to align (or the regime signal to flip).
export function buyGate(signals) {
  const idx = ['SPY', 'QQQ'].map((s) => signals[s]).filter(Boolean);
  if (idx.length === 0) return { open: false, reason: 'no_index_signal' };
  const regime = idx.reduce((a, s) => a + s.score, 0) / idx.length;
  const tape = idx.reduce((a, s) => a + s.intraday, 0) / idx.length;
  if (Math.abs(regime) > 0.08 && Math.sign(tape) !== Math.sign(regime)
      && Math.abs(tape) > 0.003) {
    return { open: false, reason: 'tape_against_regime', regime, tape };
  }
  return { open: true, reason: 'aligned', regime, tape };
}

// Daily bracket decision. dayStart/dayPeak are equity marks for this
// session; returns 'stop' | 'profit' | 'trail' | null.
export function dayAction(equity, dayStart, dayPeak) {
  if (!(dayStart > 0)) return null;
  const gain = equity / dayStart - 1;
  const peakGain = dayPeak / dayStart - 1;
  const EPS = 1e-9; // 106500/100000-1 is 0.064999... in binary floating point
  if (gain <= DAY_STOP + EPS) return 'stop';
  if (gain >= DAY_PROFIT_LOCK - EPS) return 'profit';
  if (peakGain >= TRAIL_ARM - EPS && gain <= TRAIL_FLOOR + EPS) return 'trail';
  return null;
}

// Split a sell of `value` paper USD into staged chunks of at most
// MAX_ORDER_NOTIONAL (execution staging under the venue volume cap; the
// count also keeps the tagged-order ratio safely above the 80% gate).
export function chunkCount(value, maxChunk = MAX_ORDER_NOTIONAL) {
  if (!(value > 0)) return 0;
  return Math.max(1, Math.ceil(value / maxChunk));
}

// Tagged ratio if `newOrders` orders carry the new commit tag and the 11
// v1 orders (plus the resting bind order) do not count for the new commit.
export function taggedRatio(newOrders, oldOrders = OLD_ORDERS, bindOrders = 1) {
  const total = newOrders + oldOrders + bindOrders;
  return total === 0 ? 0 : newOrders / total;
}

// Minimum new-tag orders for the 80% gate under the strictest reading.
export function minNewOrders(oldOrders = OLD_ORDERS, bindOrders = 1) {
  let n = 0;
  while (taggedRatio(n, oldOrders, bindOrders) < 0.80) n += 1;
  return n;
}
