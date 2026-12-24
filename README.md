# Pump.fun 6H Paper Sprint (Dec 24 Alpha): ranked second wave, tiny tickets, paced guardrail

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/Joppy26/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/Joppy26/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)

Entry for [Pump.fun 6H Paper Sprint (Dec 24 Alpha): Free Entry, Top 10 Paid](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b) on make.fun: a deterministic paper trading bot for the `pumpfun-replay/v2` harness (`agent-fun/replay/v2` stdin/stdout protocol), ranked by net PnL on 10 SOL of paper capital. Paper money only.

## Strategy

Curve fees of about 95 plus 30 bps per side plus a fixed transaction fee put every round trip roughly 2.5% underwater at entry, and most bonding curve coins decay after their first burst. A prize needs net PnL above zero after every fee plus the guardrail of a round trip of at least 0.01 SOL on at least 20 distinct coins with max drawdown at most 50%. So trade count is a quota to fill cheaply, stakes stay tiny, and entries stop once 32 round trips are done or open.

- **Core lane:** a broad, still rising second wave. Real reserves 2.5 to 18 SOL, age 200 to 4500 slots, at least 18 distinct buyers, sells at most 25% of lifetime volume, no single buy above 35% of buy volume, and at least 1 SOL of net buying across at least 6 buy trades in the last 600 slots with buy trades outnumbering sell trades there. Stake is the 1% of reserve order cap, at most 0.04 SOL and never below 0.013 SOL. Exits: +38% take profit, -18% stop loss, trailing exit after a +20% peak gives back 12 points, 3600 slot time stop, or 1000 slots without a trade while underwater.
- **Pacer lane:** only while completed plus open round trips lag the pace needed for 26 trips over an assumed 54000 slot window (or past 55% of the window with fewer than 26). Past 50000 elapsed slots, entries happen only while fewer than 22 round trips are done or open and always at pacer stake, since a late position may only exit through end of data flattening. Weaker filters (reserves from 1.35 SOL, at least 5 buyers, sell share at most 45%, positive recent net buying) at 0.013 to 0.016 SOL, with tighter exits (+25% / -15% / 2000 slots). This buys guardrail progress at minimum stake.
- Candidates in one batch are ranked by a deterministic score (recent net flow relative to reserves plus buyer breadth, core above pacer, mint as tie break) and at most two buys go out per batch, so one hot slot cannot fill the book with correlated entries. One filled entry per mint ever, never add to a position, always sell the whole position. A rejected or failed buy may retry once on a later signal. Buy slippage tolerance 700 bps, sell 1500 bps. In flight buy stakes and fees are reserved against cash, pending buys count against the five position cap, and failed or rejected sells retry after a 40 slot backoff. Curve completion and end of data flattening are left to the harness.

## Running

`main.ts` is self contained (no imports, network, files, clock, or randomness) and runs on Node 22 as `node main.ts`, speaking one JSON line in and one reply line out per batch. Two runs on the same input produce byte identical output.

## License

MIT, see [LICENSE](LICENSE).
