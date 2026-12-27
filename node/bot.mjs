// Nindimus Stocks v2 — leveraged-ETF bracket basket for the last three
// sessions of make.fun predicted-stocks-week-01 (predicted.gg, paper only,
// no real money, no deposit).
//
// v1 was a conservative 45%-gross basket; after two sessions it held
// +0.35% and rank 287 while 3x-ETF entries held +29%. v2 is the deliberate
// reach version, resubmitted as its own commit before it trades: roughly
// 210% notional across ten 3x bull/bear sleeves (QQQ/SPY/SMH/XLK/NVDA/
// XLF/XBI/IWM/GDX/FXI underlyings), direction and weight from each
// underlying's EMA10/30 trend and 5/20-day momentum on Yahoo Finance daily
// closes (predicted.gg serves no quotes by design). Every session is a
// bracket: hard stop at -2% of day-start equity, profit lock at +6.5%,
// trailing lock from a +5% peak back to +3.5%, and a full flatten before
// every close — leveraged ETFs are never held overnight. The final
// session (Dec 30) flattens from 15:20 ET so the last split ends in cash.
//
// Execution guards: orders only inside regular NYSE hours of the Dec
// 28/29/30 sessions, tranches of at most $9,000 paper (venue opening cap
// is 25% of equity; volume cap retries at the venue's max_qty), buys stop
// when buying power falls under a $2,500 buffer so margin requirement —
// whatever the venue charges leveraged ETFs — can never force a
// liquidation, and every race order is tagged mf1.<commit8>.<n> with a
// persisted sequence. Legacy v1 positions are sold first, with the new
// tag, before any v2 buying.
//
// Environment (never commit keys):
//   CT_API_KEY            predicted.gg agent API key (or PREDICTED_SECRET_FILE)
//   PREDICTED_SECRET_FILE JSON file holding {"api_key": "..."} (local only)
//   RACE_COMMIT8          first 8 hex chars of the submitted commit SHA
//   POLL_SEC              seconds between cycles, default 180
//   BOT_STATE             state file path, default ./bot-state-v2.json
//   BOT_DRY_RUN           "1" = read everything, print orders, place none
//   BOT_ONCE              "1" = one cycle then exit

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import {
  SLEEVES, TRADE_SYMBOLS, MAX_ORDER_NOTIONAL, MIN_TRADE_NOTIONAL,
  BP_BUFFER, scoreAsset, buildTargets, dayAction, chunkCount, buyGate,
} from './strategy.mjs';

const API = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const POLL_SEC = Math.max(60, Number(process.env.POLL_SEC || 180));
const STATE_PATH = process.env.BOT_STATE || './bot-state-v2.json';
const DRY_RUN = process.env.BOT_DRY_RUN === '1';
const ONCE = process.env.BOT_ONCE === '1';

// Remaining NYSE sessions (America/New_York). Daily flatten starts 25
// minutes before the close; the final session flattens from 15:20 ET.
const SESSIONS = [
  { date: '2026-12-28', openMin: 9 * 60 + 30, closeMin: 16 * 60, flattenMin: 15 * 60 + 35 },
  { date: '2026-12-29', openMin: 9 * 60 + 30, closeMin: 16 * 60, flattenMin: 15 * 60 + 35 },
  { date: '2026-12-30', openMin: 9 * 60 + 30, closeMin: 16 * 60, flattenMin: 15 * 60 + 20 },
];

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
  return { seq: 0, ordersPlaced: 0, dayDate: null, dayStartEquity: null,
           dayPeakEquity: null, dayDone: null, legacySold: false };
}
function saveState(state) {
  if (DRY_RUN) return; // a dry run never consumes sequence numbers
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2) + '\n');
}
const state = loadState();

function log(event, fields = {}) {
  console.log(JSON.stringify({ t: new Date().toISOString(), event, ...fields }));
}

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
  if (!s) return { ny, open: false, reason: 'no_session_today', session: null };
  const open = ny.minutes >= s.openMin + 5 && ny.minutes <= s.closeMin - 5;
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

// Daily closes (last ~3 months; today's bar tracks the live price) from
// Yahoo Finance's public chart endpoint.
async function yahooDaily(symbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=3mo`;
  const res = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0' } });
  if (!res.ok) throw new Error(`Yahoo HTTP ${res.status} ${symbol}`);
  const doc = await res.json();
  const result = doc?.chart?.result?.[0];
  const closes = (result?.indicators?.quote?.[0]?.close || []).filter((v) => v > 0);
  const last = Number(result?.meta?.regularMarketPrice) || closes[closes.length - 1];
  if (closes.length < 35 || !(last > 0)) throw new Error(`Yahoo short history ${symbol}: ${closes.length}`);
  closes[closes.length - 1] = last;
  return closes;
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

// Venue volume cap: 422 order_refused / volume_cap with details.max_qty.
// Retry once at exactly that size; never let one symbol block the others.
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

// Sell a whole position in staged chunks of at most MAX_ORDER_NOTIONAL.
async function sellPosition(symbol, pos) {
  const qty = Number(pos.qty);
  const mark = Number(pos.mark_price);
  const value = qty * mark;
  const chunks = chunkCount(value);
  for (let i = 0; i < chunks; i++) {
    const chunkQty = i === chunks - 1
      ? qty - (qty / chunks) * (chunks - 1)
      : qty / chunks;
    if (!(chunkQty > 0)) continue;
    await placeOrderSafe({ symbol, side: 'sell', qty: fmtQty(chunkQty) });
  }
  return chunks;
}

async function flattenAll(positions, why) {
  let orders = 0;
  for (const [symbol, p] of positions) {
    if (Number(p.qty) > 0) {
      try { orders += await sellPosition(symbol, p); }
      catch (err) { log('flatten_error', { symbol, message: err.message }); }
    }
  }
  log('flatten_done', { why, orders, ordersPlaced: state.ordersPlaced });
  return orders;
}

async function cycle() {
  const sess = sessionNow();
  let [account, posList] = await Promise.all([venue('/v1/account'), venue('/v1/positions')]);
  let equity = Number(account.equity);
  if (!(equity > 0)) throw new Error('equity unavailable');
  let positions = new Map((posList.items || []).map((p) => [p.symbol, p]));

  // Day bookkeeping: first sight of a session date pins day-start equity.
  const dayDate = sess.session ? sess.ny.date : (DRY_RUN ? 'dry-run' : null);
  if (dayDate && state.dayDate !== dayDate) {
    state.dayDate = dayDate;
    state.dayStartEquity = equity;
    state.dayPeakEquity = equity;
    state.dayDone = null;
    log('day_start', { date: dayDate, equity });
  }
  if (state.dayPeakEquity != null) {
    state.dayPeakEquity = Math.max(state.dayPeakEquity, equity);
  }
  const dayGain = state.dayStartEquity ? equity / state.dayStartEquity - 1 : 0;
  log('cycle', { equity, buyingPower: Number(account.buying_power),
                 dayGain: +dayGain.toFixed(5), ny: sess.ny, session: sess.reason,
                 positions: [...positions.keys()], ordersPlaced: state.ordersPlaced,
                 dayDone: state.dayDone, dry: DRY_RUN });

  if (!sess.open && !DRY_RUN) { saveState(state); return; }

  // Bracket exits and the daily flatten come before any new buying.
  const action = dayAction(equity, state.dayStartEquity, state.dayPeakEquity);
  const flattenTime = sess.session && sess.ny.minutes >= sess.session.flattenMin;
  if (action || flattenTime || state.dayDone) {
    if (!state.dayDone) state.dayDone = action || 'flatten';
    if (positions.size > 0) await flattenAll(positions, state.dayDone);
    saveState(state);
    return;
  }

  // Legacy v1 positions are not part of the v2 basket: sell them first
  // (new tag), then re-read the account so buying power reflects the cash.
  const legacy = [...positions.entries()].filter(([s]) => !TRADE_SYMBOLS.has(s));
  if (legacy.length > 0) {
    for (const [symbol, p] of legacy) {
      try { await sellPosition(symbol, p); }
      catch (err) { log('legacy_sell_error', { symbol, message: err.message }); }
    }
    state.legacySold = true;
    for (const [symbol] of legacy) positions.delete(symbol);
    if (!DRY_RUN) {
      [account, posList] = await Promise.all([venue('/v1/account'), venue('/v1/positions')]);
      equity = Number(account.equity);
      positions = new Map((posList.items || []).map((p) => [p.symbol, p]));
      log('legacy_sold', { equity, buyingPower: Number(account.buying_power) });
    }
  }

  // Signals on the unleveraged underlyings.
  const signals = {};
  for (const sleeve of SLEEVES) {
    try {
      signals[sleeve.signal] = scoreAsset(await yahooDaily(sleeve.signal));
    } catch (err) { log('feed_error', { symbol: sleeve.signal, message: err.message }); }
  }
  if (Object.keys(signals).length === 0) throw new Error('no market data at all');

  const { targets, gross } = buildTargets(signals);
  log('targets', { gross: +gross.toFixed(4),
    detail: SLEEVES.map((s) => ({
      signal: s.signal,
      score: signals[s.signal] ? +signals[s.signal].score.toFixed(3) : null,
      intraday: signals[s.signal] ? +signals[s.signal].intraday.toFixed(4) : null,
      trade: signals[s.signal] && Math.abs(signals[s.signal].score) > 0.05
        ? (signals[s.signal].score > 0 ? s.bull : s.bear) : null,
    })),
    weights: Object.fromEntries(Object.entries(targets)
      .map(([s, w]) => [s, +w.toFixed(4)])) });

  // Trim positions the targets no longer want (direction flip or sleeve off).
  for (const [symbol, p] of positions) {
    if (Number(p.qty) <= 0) continue;
    const targetValue = (targets[symbol] || 0) * equity;
    const currentValue = Number(p.qty) * Number(p.mark_price);
    if (currentValue > targetValue * 1.25 && currentValue - targetValue >= MIN_TRADE_NOTIONAL) {
      try {
        if (targetValue <= 0) await sellPosition(symbol, p);
        else {
          const sellQty = Number(p.qty) * ((currentValue - targetValue) / currentValue);
          await placeOrderSafe({ symbol, side: 'sell', qty: fmtQty(sellQty) });
        }
      } catch (err) { log('trim_error', { symbol, message: err.message }); }
    }
  }

  const gate = buyGate(signals);
  if (!gate.open) {
    log('buy_gate_closed', gate);
    saveState(state);
    return;
  }

  // Build toward targets one tranche per symbol per cycle. Buying power is
  // re-checked from the account snapshot; below the buffer, no new buys —
  // the venue's own margin maths, not our guess, sets the real gross cap.
  let buyingPower = Number(account.buying_power);
  for (const [symbol, weight] of Object.entries(targets)) {
    const pos = positions.get(symbol);
    const currentValue = pos ? Number(pos.qty) * Number(pos.mark_price) : 0;
    const targetValue = weight * equity;
    const delta = targetValue - currentValue;
    if (delta < MIN_TRADE_NOTIONAL) continue;
    if (currentValue >= targetValue * 0.85) continue; // close enough, no churn
    if (!DRY_RUN && buyingPower < BP_BUFFER) {
      log('bp_buffer_stop', { symbol, buyingPower });
      break;
    }
    const notional = Math.min(delta, MAX_ORDER_NOTIONAL, equity * 0.24);
    try {
      await placeOrderSafe({ symbol, side: 'buy', notional: notional.toFixed(2) });
      buyingPower -= notional * 1.5; // BP falls ~1.5x notional at 50% initial req
    } catch (err) { log('buy_error', { symbol, message: err.message }); }
  }
  saveState(state);
}

async function main() {
  log('start', { commit8: COMMIT8, poll_sec: POLL_SEC, dry: DRY_RUN,
                 sleeves: SLEEVES.map((s) => s.signal) });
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
