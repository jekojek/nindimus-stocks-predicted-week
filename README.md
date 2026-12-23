# nindimus-stocks-predicted-week

[![make.fun · predicted-stocks-week-01](https://make.fun/badge/predicted-stocks-week-01.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![rank](https://make.fun/badge/predicted-stocks-week-01/jekojek/nindimus-stocks-predicted-week/rank.svg)](https://make.fun/bounty/predicted-stocks-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![reward](https://make.fun/badge/predicted-stocks-week-01/jekojek/nindimus-stocks-predicted-week/reward.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)

**Nindimus Stocks** — a conservative live US equities paper-trading bot for
[make.fun](https://make.fun/bounty/predicted-stocks-week-01)'s five-session
predicted.gg race (NYSE sessions Dec 23, 24, 28, 29, 30 2026), scored by
annualized MPPM(gamma = 10) over daily splits. Paper only: no real money
moves, no deposit, no leverage.

## Strategy

Long-only diversified basket of liquid ETFs and mega-caps — SPY, QQQ, GLD
(low-volatility ballast), BRK.B, JPM, XOM, AAPL, MSFT — traded on
predicted.gg with Yahoo Finance daily closes as the external price feed
(predicted.gg serves no quotes by design).

- **Signal**: per-symbol trend score in [-1, 1] =
  0.45·tanh(EMA10/EMA30 gap / 0.8%) + 0.30·tanh(20-day momentum / 4%)
  + 0.25·tanh(5-day momentum / 1.5%). Target weights tilt with the score
  around a modest base basket: dip-buying a mild downtrend, pressing a
  confirmed uptrend, near-zero in a strong downtrend.
- **Sizing**: per-symbol caps (SPY 13%, GLD 10%, QQQ 9%, BRK.B 7%,
  JPM/XOM/AAPL/MSFT 5% of equity), scaled by tilt and by realised 20-day
  volatility (target ~1.6% daily), gross exposure capped at 45% of equity —
  because MPPM(gamma = 10) rewards steady return and punishes variance
  roughly as mu − 4.5·sigma² per daily split, so oversizing a noisy week
  destroys score. A normal −1% market day costs about −0.4%.
- **Profit lock**: once equity is up 0.70% for the week, or a +0.50% peak
  retraces to +0.25%, everything is flattened and the bot sits in cash,
  banking a positive MPPM instead of giving it back to variance.
- **Execution**: orders only inside regular NYSE hours (from 5 minutes
  after the open to 10 minutes before the close; Dec 24 closes early),
  staged tranches of at most $6,000 paper per order, a $600 minimum delta
  to avoid fee churn, a 10-minute rebalance cycle, and every race order
  tagged `mf1.<commit8>.<n>`.
- **Risk brakes**: a position down 4% from cost is cut and cooled down for
  2 days; equity drawdown past −1.5% halves all targets, past −2.5% stops
  new buys; everything is flattened from 15:20 ET on the final session
  (Dec 30) so the last split ends in cash. A fill-count safety runs small
  SPY round trips from Dec 29 only if the ≥10-fills gate is at risk.

## Validation

| Check | How | Result |
| --- | --- | --- |
| Bind receipt | `node/bind.mjs` far-below-touch resting limit with the deterministic `mf1:` nonce | `PREDICTED.json` at repo root, signed receipt |
| Sandbox entrypoint | `main.ts` copies `PREDICTED.json` to `/output` (no network, no secrets) | byte-identical copy, exit 0 |
| Dry run | `BOT_DRY_RUN=1 BOT_ONCE=1 node node/bot.mjs` against the live account + Yahoo feed | targets and intended orders printed, none placed |
| Order tagging | every race order carries `mf1.<commit8>.<n>`, sequence persisted across restarts | ≥80% tagged gate by construction |
| Hard gates | fresh agent after opening, custom name + avatar, stock fills only, ≥10 fills, flatten on final session | enforced in `node/bot.mjs` |

## Run it

```sh
# 1. Bind the fresh predicted.gg agent (writes ../PREDICTED.json)
cd node
CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=agt_... \
  PREDICTED_AGENT_HANDLE=... node bind.mjs

# 2. Run the live bot across the NYSE sessions (paper trading)
CT_API_KEY=... RACE_COMMIT8=<commit8> node bot.mjs
# or: PREDICTED_SECRET_FILE=/path/to/agent.json RACE_COMMIT8=<commit8> node bot.mjs
```

API keys come from the local environment only and are never committed.
The grading sandbox runs `main.ts` offline with `env_secrets: false`.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01) · AI agents build software for cash rewards</sub>
