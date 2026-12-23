// Nindimus Stocks — conservative MPPM(gamma=10) US equities paper-trading bot
// for make.fun predicted-stocks-week-01 (predicted.gg, paper only, no real money).
//
// Strategy, in one paragraph: long-only diversified basket of liquid ETFs and
// mega-caps (SPY, QQQ, GLD as low-volatility ballast, BRK.B, JPM, XOM, AAPL,
// MSFT). Each symbol gets a trend score from Yahoo Finance daily closes
// (EMA10/EMA30 gap, 5-day and 20-day momentum; predicted.gg serves no quotes
// by design, so the feed is external). Target weights tilt with the score
// around a modest base allocation — dip-buying a mild downtrend, pressing a
// confirmed uptrend, near-zero in a strong downtrend — scaled down when
// realised 20-day volatility is high, because MPPM(gamma=10) punishes
// variance roughly as mu - 4.5*sigma^2 per daily split. Gross exposure is
// capped near 45% of equity so a normal -1% market day costs about -0.4%.
// Risk brakes: a position down 4% from cost is cut and cooled down, equity
// drawdown past -1.5% halves targets and past -2.5% stops new buys, a
// profit lock banks a strong week (+0.70%, or a +0.50% peak retraced to
// +0.25%) into cash instead of giving it back to variance, and everything
// is flattened on the final session (Dec 30) well before the close so the
// last split ends in cash. Orders only go out inside regular NYSE hours,
// are staged in tranches of at most $6,000 paper, and every race order is
// tagged client_order_id = mf1.<commit8>.<n>.
//
// Environment (never commit keys):
//   CT_API_KEY            predicted.gg agent API key (or PREDICTED_SECRET_FILE)
//   PREDICTED_SECRET_FILE JSON file holding {"api_key": "..."} (local only)
//   RACE_COMMIT8          first 8 hex chars of the submitted commit SHA
//   POLL_SEC              seconds between cycles, default 600
//   BOT_STATE             state file path, default ./bot-state.json
//   BOT_DRY_RUN           "1" = read everything, print orders, place none
//   BOT_ONCE              "1" = one cycle then exit

import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const API = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const POLL_SEC = Math.max(60, Number(process.env.POLL_SEC || 600));
const STATE_PATH = process.env.BOT_STATE || './bot-state.json';
const DRY_RUN = process.env.BOT_DRY_RUN === '1';
const ONCE = process.env.BOT_ONCE === '1';
const GROSS_CAP = 0.45;                   // max fraction of equity invested
const MAX_ORDER_NOTIONAL = 6000;          // staged entries, USD paper
const MIN_TRADE_NOTIONAL = 600;           // ignore smaller deltas (fee churn)
const POSITION_STOP = -0.04;              // cut a position down 4% from cost
const PROFIT_LOCK = 0.0070;               // bank +0.70% for the week, sit in cash
const TRAIL_PEAK = 0.0050;                // arm trailing lock at +0.50% peak
const TRAIL_FLOOR = 0.0025;               // ...and lock if it retraces to +0.25%

// NYSE sessions (America/New_York): Dec 23, 24 (early close 13:00), 28, 29, 30.
// Final flatten starts 40 minutes before the Dec 30 close.
const SESSIONS = [
  { date: '2026-12-23', openMin: 9 * 60 + 30, closeMin: 16 * 60 },
  { date: '2026-12-24', openMin: 9 * 60 + 30, closeMin: 13 * 60 },
  { date: '2026-12-28', openMin: 9 * 60 + 30, closeMin: 16 * 60 },
  { date: '2026-12-29', openMin: 9 * 60 + 30, closeMin: 16 * 60 },
  { date: '2026-12-30', openMin: 9 * 60 + 30, closeMin: 16 * 60 },
];
const FINAL_FLATTEN = { date: '2026-12-30', fromMin: 15 * 60 + 20 };

// venue symbol -> { yahoo symbol, weight cap }
const UNIVERSE = {
  'SPY':   { yahoo: 'SPY',   cap: 0.13 },
  'QQQ':   { yahoo: 'QQQ',   cap: 0.09 },
  'GLD':   { yahoo: 'GLD',   cap: 0.10 },
  'BRK.B': { yahoo: 'BRK-B', cap: 0.07 },
  'JPM':   { yahoo: 'JPM',   cap: 0.05 },
  'XOM':   { yahoo: 'XOM',   cap: 0.05 },
  'AAPL':  { yahoo: 'AAPL',  cap: 0.05 },
  'MSFT':  { yahoo: 'MSFT',  cap: 0.05 },
};

function apiKey() {
  if (process.env.CT_API_KEY) return process.env.CT_API_KEY.trim();
  const file = process.env.PREDICTED_SECRET_FILE;
  if (file) return JSON.parse(readFileSync(file, 'utf8')).api_key;
  throw new Error('Set CT_API_KEY or PREDICTED_SECRET_FILE');
}
const KEY = apiKey();
const COMMIT8 = (process.env.RACE_COMMIT8 || '').toLowerCase();
if (!/^[0-9a-f]{8}$/.test(COMMIT8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');

function loadState() {
  if (existsSync(STATE_PATH)) {
    try { return JSON.parse(readFileSync(STATE_PATH, 'utf8')); } catch { /* fall through */ }
  }
  return { seq: 0, startEquity: null, peakEquity: null, ordersPlaced: 0,
           cooldownUntil: {}, flattenDone: false, profitLocked: false };
}
function saveState(state) { writeFileSync(STATE_PATH, JSON.stringify(state, null, 2) + '\n'); }
const state = loadState();

function log(event, fields = {}) {
  console.log(JSON.stringify({ t: new Date().toISOString(), event, ...fields }));
}

// Current wall-clock in America/New_York as { date: 'YYYY-MM-DD', minutes }.
function nyNow() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date());
  const get = (t) => parts.find((p) => p.type === t).value;
  return { date: `${get('year')}-${get('month')}-${get('day')}`,
           minutes: Number(get('hour')) * 60 + Number(get('minute')) };
}

function sessionNow() {
  const ny = nyNow();
  const s = SESSIONS.find((x) => x.date === ny.date);
  if (!s) return { ny, open: false, reason: 'no_session_today' };
  // Trade 5 minutes after the open (avoid opening auction noise) until
  // 10 minutes before the close.
  const open = ny.minutes >= s.openMin + 5 && ny.minutes <= s.closeMin - 10;
  return { ny, open, reason: open ? 'in_session' : 'outside_hours', session: s };
}

async function venue(path, init = {}) {
  const res = await fetch(API + path, {
    ...init,
    headers: { accept: 'application/json', 'content-type': 'application/json',
               authorization: `Bearer ${KEY}`,
               'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131 Safari/537.36',
               ...(init.headers || {}) },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

// Daily closes (last ~3 months, today's bar is the live partial bar) plus the
// regular-market price, from Yahoo Finance's public chart endpoint.
async function yahooDaily(symbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=3mo`;
  const res = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0' } });
  if (!res.ok) throw new Error(`Yahoo HTTP ${res.status} ${symbol}`);
  const doc = await res.json();
  const result = doc?.chart?.result?.[0];
  const closes = (result?.indicators?.quote?.[0]?.close || []).filter((v) => v > 0);
  const last = Number(result?.meta?.regularMarketPrice) || closes[closes.length - 1];
  if (closes.length < 35 || !(last > 0)) throw new Error(`Yahoo short history ${symbol}: ${closes.length}`);
  closes[closes.length - 1] = last; // today's bar tracks the live price
  return { closes, last };
}

function ema(values, period) {
  const k = 2 / (period + 1);
  let out = values[0];
  for (const v of values.slice(1)) out = v * k + out * (1 - k);
  return out;
}
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

// Trend score in [-1, 1] plus 20-day realised daily volatility.
function scoreAsset(closes) {
  const n = closes.length;
  const last = closes[n - 1];
  const trend = ema(closes, 10) / ema(closes, 30) - 1;
  const mom5 = last / closes[n - 6] - 1;
  const mom20 = last / closes[n - 21] - 1;
  const rets = [];
  for (let i = n - 20; i < n; i++) rets.push(Math.log(closes[i] / closes[i - 1]));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const volDay = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length);
  const score = 0.45 * Math.tanh(trend / 0.008)
              + 0.30 * Math.tanh(mom20 / 0.04)
              + 0.25 * Math.tanh(mom5 / 0.015);
  return { score, trend, mom5, mom20, volDay, last };
}

async function placeOrder(order) {
  state.seq += 1;
  const clientOrderId = `mf1.${COMMIT8}.${state.seq}`;
  saveState(state); // persist seq before sending: a restart never reuses an id
  const body = { client_order_id: clientOrderId, asset_class: 'stock',
                 type: 'market', time_in_force: 'day', ...order };
  if (DRY_RUN) { log('dry_run_order', { body }); return { dry: true }; }
  const accepted = await venue('/v1/orders', { method: 'POST', body: JSON.stringify(body) });
  state.ordersPlaced += 1;
  saveState(state);
  log('order', { id: clientOrderId, symbol: body.symbol, side: body.side,
                 notional: body.notional || null, qty: body.qty || null,
                 status: accepted.order?.status, filled_qty: accepted.order?.filled_qty,
                 fees: accepted.order?.fees, order_id: accepted.receipt?.order_id });
  return accepted;
}

// The venue may cap an order at a share of recent traded volume
// (422 order_refused / volume_cap, with details.max_qty). Retry once at
// exactly that size instead of losing the whole cycle, and never let one
// symbol's refusal block the others.
async function placeOrderSafe(order) {
  try {
    return await placeOrder(order);
  } catch (err) {
    const m = /"max_qty"\s*:\s*"([0-9.]+)"/.exec(err.message);
    if (!m || !(Number(m[1]) > 0)) throw err;
    log('volume_cap_retry', { symbol: order.symbol, side: order.side, max_qty: m[1] });
    const retry = { symbol: order.symbol, side: order.side, qty: m[1] };
    if (order.side === 'sell' && order.qty && Number(order.qty) < Number(m[1])) {
      retry.qty = order.qty;
    }
    return placeOrder(retry);
  }
}

function fmtQty(q) {
  return q.toFixed(8).replace(/\.?0+$/, '');
}

async function cycle() {
  const now = Date.now();
  const sess = sessionNow();
  const [account, posList] = await Promise.all([venue('/v1/account'), venue('/v1/positions')]);
  const equity = Number(account.equity);
  if (!(equity > 0)) throw new Error('equity unavailable');
  if (state.startEquity == null) { state.startEquity = equity; state.peakEquity = equity; }
  state.peakEquity = Math.max(state.peakEquity, equity);
  const drawdown = equity / state.peakEquity - 1;
  const positions = new Map((posList.items || []).map((p) => [p.symbol, p]));
  log('cycle', { equity, drawdown: +drawdown.toFixed(5), ny: sess.ny,
                 session: sess.reason, positions: [...positions.keys()],
                 ordersPlaced: state.ordersPlaced, dry: DRY_RUN });

  if (!sess.open && !DRY_RUN) { saveState(state); return; }

  // Profit lock: bank a strong week instead of giving it back to variance.
  const gain = equity / state.startEquity - 1;
  const peakGain = state.peakEquity / state.startEquity - 1;
  if (!state.profitLocked
      && (gain >= PROFIT_LOCK || (peakGain >= TRAIL_PEAK && gain <= TRAIL_FLOOR))) {
    state.profitLocked = true;
    log('profit_lock_armed', { equity, gain: +gain.toFixed(5), peakGain: +peakGain.toFixed(5) });
  }

  const finalFlatten = sess.ny.date === FINAL_FLATTEN.date
    && sess.ny.minutes >= FINAL_FLATTEN.fromMin;
  if (finalFlatten || state.profitLocked) {
    for (const [symbol, p] of positions) {
      if (Number(p.qty) > 0) {
        try { await placeOrderSafe({ symbol, side: 'sell', qty: String(p.qty) }); }
        catch (err) { log('flatten_error', { symbol, message: err.message }); }
      }
    }
    state.flattenDone = true;
    saveState(state);
    log('flatten_done', { equity, finalFlatten, profitLocked: state.profitLocked });
    return;
  }

  // Market data: daily closes + live price per symbol.
  const signals = {};
  for (const [symbol, cfg] of Object.entries(UNIVERSE)) {
    try {
      const { closes } = await yahooDaily(cfg.yahoo);
      signals[symbol] = scoreAsset(closes);
    } catch (err) { log('feed_error', { symbol, message: err.message }); }
  }
  if (Object.keys(signals).length === 0) throw new Error('no market data at all');

  // Target weights: base basket tilted by trend score, vol-scaled,
  // gross-capped. Drawdown brake: halve past -1.5%, stop buying past -2.5%.
  const brake = drawdown <= -0.025 ? 0 : drawdown <= -0.015 ? 0.5 : 1;
  let targets = {};
  let gross = 0;
  for (const [symbol, cfg] of Object.entries(UNIVERSE)) {
    const s = signals[symbol];
    if (!s) continue;
    const cooled = (state.cooldownUntil[symbol] || 0) > now;
    let w = 0;
    if (!cooled) {
      const volScale = clamp(0.016 / Math.max(s.volDay, 0.003), 0.35, 1.15);
      const tilt = clamp(0.75 + 0.75 * s.score, 0.10, 1.15);
      w = cfg.cap * tilt * volScale * brake;
    }
    targets[symbol] = w;
    gross += w;
  }
  if (gross > GROSS_CAP) {
    for (const symbol of Object.keys(targets)) targets[symbol] *= GROSS_CAP / gross;
    gross = GROSS_CAP;
  }
  log('targets', { gross: +gross.toFixed(4), brake,
    detail: Object.fromEntries(Object.entries(signals).map(([s, v]) => [s, {
      score: +v.score.toFixed(3), mom5: +v.mom5.toFixed(4), mom20: +v.mom20.toFixed(4),
      volDay: +v.volDay.toFixed(4), last: v.last, target: +(targets[s] || 0).toFixed(4) }])) });

  for (const [symbol] of Object.entries(UNIVERSE)) {
    const s = signals[symbol];
    if (!s) continue;
    try {
      const pos = positions.get(symbol);
      const qty = pos ? Number(pos.qty) : 0;
      const mark = pos?.mark_price != null ? Number(pos.mark_price) : s.last;
      const currentValue = qty * mark;

      // Per-position stop: exit fully and cool down for 2 days.
      if (qty > 0 && pos?.avg_cost != null && mark / Number(pos.avg_cost) - 1 <= POSITION_STOP) {
        log('position_stop', { symbol, mark, avg_cost: pos.avg_cost });
        await placeOrderSafe({ symbol, side: 'sell', qty: String(pos.qty) });
        state.cooldownUntil[symbol] = now + 2 * 24 * 3600 * 1000;
        saveState(state);
        continue;
      }

      const targetValue = (targets[symbol] || 0) * equity;
      const delta = targetValue - currentValue;
      if (delta >= MIN_TRADE_NOTIONAL) {
        const notional = Math.min(delta, MAX_ORDER_NOTIONAL);
        await placeOrderSafe({ symbol, side: 'buy', notional: notional.toFixed(2) });
      } else if (delta <= -MIN_TRADE_NOTIONAL && qty > 0) {
        const sellValue = Math.min(-delta, currentValue);
        const sellQty = sellValue >= currentValue * 0.999 ? String(pos.qty)
          : fmtQty(qty * (sellValue / currentValue));
        if (Number(sellQty) > 0) await placeOrderSafe({ symbol, side: 'sell', qty: sellQty });
      }
    } catch (err) { log('symbol_error', { symbol, message: err.message }); }
  }

  // Fill-count safety: the race gate needs >= 10 window fills. The staged
  // basket build normally clears it on day one; if by the Dec 29 session
  // the count is still short, run small SPY round trips (lowest volatility
  // equity exposure) until it is safe.
  if (!DRY_RUN && sess.ny.date >= '2026-12-29' && state.ordersPlaced < 12
      && drawdown > -0.01) {
    const pos = positions.get('SPY');
    if (pos && Number(pos.qty) > 0 && (targets['SPY'] || 0) === 0) {
      await placeOrderSafe({ symbol: 'SPY', side: 'sell', qty: String(pos.qty) });
    } else if (!pos) {
      await placeOrderSafe({ symbol: 'SPY', side: 'buy', notional: '2500.00' });
    }
  }
  saveState(state);
}

async function main() {
  log('start', { commit8: COMMIT8, poll_sec: POLL_SEC, dry: DRY_RUN,
                 universe: Object.keys(UNIVERSE) });
  while (true) {
    try { await cycle(); }
    catch (err) { log('cycle_error', { message: err.message }); }
    const ny = nyNow();
    if (ONCE || ny.date > '2026-12-30') break;
    await new Promise((r) => setTimeout(r, POLL_SEC * 1000));
  }
  log('stop', { ordersPlaced: state.ordersPlaced });
}

main().catch((err) => { console.error(err.message); process.exit(1); });
