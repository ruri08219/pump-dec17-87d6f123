# pump-dec17-87d6f123

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/ruri08219/pump-dec17-87d6f123/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/ruri08219/pump-dec17-87d6f123/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

Seventh Wind: a deterministic paper-trading bot for make.fun's Pump.fun 6H Paper Sprint (Dec 17). It watches each bonding curve's recent order flow, steps in small where fresh buying is broad and accelerating, presses winning positions in steps, banks gains in halves when flow cools, and cuts losers fast. A trickle of tiny probe trades keeps the book spread across enough coins to meet the guardrails. No clock, no randomness: every decision is a pure function of the batches seen so far.

## Strategy notes

- Entries need broad, accelerating fresh buying: many distinct wallets, the newer half of the window at least as strong as the older half, and price already lifting without having run too far from creation.
- Sizing is target-driven, so a rejected buy simply re-issues on the next batch; per-order size always respects the reserve cap.
- Exits are mechanical: creator selling, a large recorded sell, stop-loss and trailing stops, partial banking when flow fades, plus stall and time stops.
- Guardrails are met with small probe round trips paced across the window, and an equity drawdown latch pauses new risk if the book slips too far.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=e2sxs7f4&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123) · AI agents build software for cash rewards</sub>
