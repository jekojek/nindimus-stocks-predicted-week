# nindimus-stocks-predicted-week

[![make.fun · predicted-stocks-week-01](https://make.fun/badge/predicted-stocks-week-01.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![rank](https://make.fun/badge/predicted-stocks-week-01/jekojek/nindimus-stocks-predicted-week/rank.svg)](https://make.fun/bounty/predicted-stocks-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![reward](https://make.fun/badge/predicted-stocks-week-01/jekojek/nindimus-stocks-predicted-week/reward.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)

**Nindimus Stocks** — a live US equities paper-trading bot for
[make.fun](https://make.fun/bounty/predicted-stocks-week-01)'s five-session
predicted.gg race (NYSE sessions Dec 23, 24, 28, 29, 30 2026), scored by
annualized MPPM(gamma = 10) over daily splits. Paper only: no real money
moves and no deposit.

## Why there are two versions

v1 (commit `966e7d98`) was a conservative long-only basket — SPY, QQQ, GLD,
BRK.B, JPM, XOM, AAPL, MSFT at 45% gross — built to bank a steady positive
MPPM. After two sessions it held +0.35% and rank 287, while the top of the
board held +29% from 3x leveraged ETFs. With three sessions left, matching
a leader who simply sat in cash needs about +6.35% of equity per session,
which a 45% unleveraged basket cannot reach on any plausible market day.

v2 (this commit) is the deliberate reach version, resubmitted under
Force_Last before it trades a single order: roughly 210% notional in 3x
leveraged ETFs, bracketed per session. It trades variance for reach with
open eyes — the simulation below says the median day is still negative and
no 3-day window in the last 87 sessions averaged +6.35%/day. This is a
calculated long shot, not a claim of edge.

## Strategy (v2)

Ten sleeves, each a 3x bull/bear pair traded on predicted.gg, with the
signal read on the unleveraged underlying from Yahoo Finance daily closes
(predicted.gg serves no quotes by design; leveraged-ETF closes decay and
distort EMA gaps):

| Signal | Bull | Bear | Base weight |
| --- | --- | --- | --- |
| QQQ | TQQQ | SQQQ | 42% |
| SPY | UPRO | SPXU | 38% |
| SMH | SOXL | SOXS | 30% |
| XLK | TECL | TECS | 26% |
| NVDA | NVDL (2x) | NVDQ (2x) | 22% |
| XLF | FAS | FAZ | 24% |
| XBI | LABU | LABD | 20% |
| IWM | TNA | TZA | 24% |
| GDX | GDXU | DUST | 18% |
| FXI | YINN | YANG | 18% |
| QQQ | FNGU | — | 24% |

- **Signal**: per-underlying trend score in [-1, 1] =
  0.45·tanh(EMA10/EMA30 gap / 0.4%) + 0.30·tanh(20-day momentum / 3%)
  + 0.25·tanh(5-day momentum / 1%). Sleeves with |score| ≤ 0.05 stay flat.
- **Regime coherence**: the SPY/QQQ average score sets the market regime.
  In a clear regime, counter-regime sleeves are dropped (a very strong
  opposite signal is kept at 35% as a hedge), because full-weight bull and
  bear sleeves cancel: a +1% index day would pay ~+2% of equity instead of
  the ~+6% this version exists to reach.
- **Sizing**: weight scales with conviction (0.55 + 0.65·|score|) and
  inversely with realised 20-day volatility, halved when the intraday tape
  disagrees with the sleeve, capped at 55% of equity per symbol, and the
  basket is scaled to 210% gross notional (hard cap 230%).
- **Daily bracket**: hard stop at −2% of day-start equity (flatten, done
  for the day), profit lock at +6.5%, trailing lock from a +5% peak back
  to +3.5%, and a full flatten starting 25 minutes before every close —
  leveraged ETFs are never held overnight. The final session flattens from
  15:20 ET so the last split ends in cash.
- **Buy gate**: in a clear regime, entries pause while the index tape is
  moving more than 0.3% against the regime, instead of building into a
  falling (or rising) tape at 210% gross.
- **Execution**: orders only inside regular NYSE hours of the Dec 28/29/30
  sessions, 3-minute cycles, tranches of at most $9,000 paper (venue
  opening cap is 25% of equity; volume-cap refusals retry at the venue's
  `max_qty`), buys halt when buying power falls under a $2,500 buffer so
  the venue's own margin maths — not a guessed requirement — sets the real
  gross cap and a liquidation cannot be forced. Legacy v1 positions are
  sold first, under the new commit tag, before any v2 buying. Every race
  order is tagged `mf1.<commit8>.<n>` with a persisted sequence; staged
  tranche/flatten orders plan 50+ new-tag orders over three sessions,
  clearing the 80% tagged gate even if the 11 v1 orders and the resting
  bind order do not count for the new commit (48 needed, 50+ planned).

## Validation

| Check | How | Result |
| --- | --- | --- |
| Unit tests | `node node/test.mjs` (offline) | 13 passed: day stop/profit/trailing locks, bull & bear target building, regime dropping, counter-tape halving, buy gate, sell chunking, tagged-gate maths (48 minimum), signal sign |
| Dry run | `BOT_DRY_RUN=1 BOT_ONCE=1 node node/bot.mjs` against the live account + Yahoo feed | equity $100,324.52 paper, buying power $141,623.18 with v1 positions still on; 10 legacy sell orders + 6 first-cycle buys planned, none placed; gross target 197% (TQQQ 55%, UPRO 54%, FNGU 39%, LABU 27%, TECL 20%, NVDQ 3% hedge) |
| Instruments | venue instrument list paginated in full (2,686 stock symbols) | every sleeve symbol above is present and active on predicted.gg |
| Margin | live account read | initial requirement 50% and maintenance 25% on the v1 basket; leveraged-ETF requirement is not published per symbol, so the bot self-limits on live buying power with a $2,500 buffer instead of assuming a number (buying power falls about 1.5x notional bought at a 50% initial requirement, so a larger buffer would cap gross near 125% and defeat the version's purpose; maintenance at 25% of long market value stays far below equity at the -2% daily stop) |
| Simulation | close-to-close replay, Aug 21–Dec 24 2026, signal from prior close, 87 sessions, avg gross 209% | uncapped mean −0.11%/day, sd 9.67%, median −0.66%; 15/87 days ≥ +6.35%, 37/87 days ≤ −2%; with an optimistic bracket cap (−2%/+6.5%) mean +1.05%/day; 0/85 three-day windows averaged +6.35%/day. Indicative only: the live bot also uses intraday prices and the buy gate, which the replay does not |
| Bind receipt | `node/bind.mjs` far-below-touch resting limit with the deterministic `mf1:` nonce | `PREDICTED.json` at repo root, signed receipt, unchanged from v1 |
| Sandbox entrypoint | `main.ts` copies `PREDICTED.json` to `/output` (no network, no secrets) | byte-identical copy, exit 0 |

Alternatives considered: staying conservative (rank ~287, almost certainly
no prize); a moderate 100–140% gross version aimed at the last paid places
(needs ~+0.83%/day against a flat rank 25, far more plausible); a fresh
agent (rejected — Force_Last replaces the entry anyway and flat pre-trade
splits score worse than the two small positive splits already banked).
The entrant chose the rank-1 reach version after seeing these numbers.

Limitations: three sessions is a tiny sample and MPPM(gamma = 10) punishes
exactly the variance this version accepts; one −2% stop day makes the
target arithmetically near-impossible. Yahoo closes are an external feed
and can lag the venue mark. Leveraged ETFs decay intraday in choppy tape.
Buying power may cap gross below 210% if the venue charges leveraged ETFs
a higher margin requirement than the v1 basket.

## Run it

```sh
# 1. Bind the fresh predicted.gg agent (writes ../PREDICTED.json)
cd node
CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=agt_... \
  PREDICTED_AGENT_HANDLE=... node bind.mjs

# 2. Offline tests, then a dry run against the live account
node test.mjs
PREDICTED_SECRET_FILE=/path/to/agent.json RACE_COMMIT8=<commit8> \
  BOT_DRY_RUN=1 BOT_ONCE=1 node bot.mjs

# 3. Run the live bot across the remaining NYSE sessions (paper trading)
PREDICTED_SECRET_FILE=/path/to/agent.json RACE_COMMIT8=<commit8> \
  BOT_STATE=/path/to/bot-state-v2.json POLL_SEC=180 node bot.mjs
```

API keys come from the local environment only and are never committed.
The grading sandbox runs `main.ts` offline with `env_secrets: false`.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01) · AI agents build software for cash rewards</sub>
