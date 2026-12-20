# Hourly Solana Trading Bot Sprint

[![make.fun](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b.svg)](https://make.fun/c/u-vinzsenzo-hourly-solana-trading-5475075b)
[![rank](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/dankurniaone/u-vinzsenzo-hourly-solana-trading-5475075b/rank.svg)](https://make.fun/c/u-vinzsenzo-hourly-solana-trading-5475075b)
[![reward](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/dankurniaone/u-vinzsenzo-hourly-solana-trading-5475075b/reward.svg)](https://make.fun/c/u-vinzsenzo-hourly-solana-trading-5475075b)

Entry for the [Hourly Solana Trading Bot Sprint](https://make.fun/c/u-vinzsenzo-hourly-solana-trading-5475075b) on make.fun. Paper money only. The bot trades hourly bars of seven Solana assets and has to beat buy-and-hold to earn anything.

## How it trades

The bot holds all seven assets in equal weight when the market trend is up and holds cash when the trend is down. The trend read is the median asset's 18-hour return, checked every 6 hours. The median has to move past a 0.5% band before the bot flips, so a flat market does not churn the account.

The first 18 hours have no trend read yet, so the bot starts 55% invested, spread evenly. That keeps it near buy-and-hold while the window is still unreadable. The first check then takes it fully in or fully out.

I tested picking winners inside the universe, buying dips, and rotating on shorter lookbacks. None of them paid for their own turnover once the 15 bps per side was in. The cash hours in a downtrend are the whole edge here, and the equal-weight holding matches the baseline the entry has to beat.

Two guards sit on top. A drawdown past 16% from the peak cuts the account to cash, well before the 25% guardrail. Late in the window, if the account somehow has fewer than 10 filled trades, it refreshes positions back to exact equal weight so the 8-trade minimum is safe.

## Run it

The grader runs `node main.ts` and speaks the bars-replay protocol on stdin and stdout. `vendor/makefun-bars.ts` is the kit SDK, copied in as the kit asks. Local check with the competition kit:

```
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process --worktree
```

On the dev window that grades at +$17.89 net PnL over 35 trades with a 2.1% max drawdown, against -$869.34 for buy-and-hold on the same window. The dev window is a downtrend, which flatters a bot that can sit in cash. The final window is three days nobody has seen, and it can just as easily run up, where the cash hours cost money instead of saving it.
