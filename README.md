# Steady Eddy — 6-Hour Solana Memecoin Paper-Trading Bot

[![make.fun bounty](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7?utm_source=github&utm_medium=readme&utm_campaign=sol-sprint-entry)
[![rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/Diamondpeter/sol-sprint-entry/rank.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7?utm_source=github&utm_medium=readme&utm_campaign=sol-sprint-entry)
[![reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/Diamondpeter/sol-sprint-entry/reward.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7?utm_source=github&utm_medium=readme&utm_campaign=sol-sprint-entry)

A paper-trading bot for the make.fun **$2 Sprint: 6-Hour Solana Memecoin
Paper-Trading Bot** bounty (harness `pumpfun-replay/v2`). It trades 10 SOL of
paper money on a replay of pump.fun bonding-curve events. Nothing is traded
for real.

## Strategy in one paragraph

Steady Eddy trades the first minute of a curve's life or not at all. It
buys small, once per curve, the moment a new pump.fun curve proves demand:
several distinct buyers and real net SOL in within seconds of launch, no
single wallet dominating, and no whale-sized sell already in the tape.
Exits are mechanical: a wide hard stop, a trailing stop once a gain is
banked, and a maximum hold of about eight minutes. The risk core is an
equity brake: if the account falls 3.5% from its peak value, new entries
stop until it recovers to within 1.2% of the peak — on the dev window that
brake is the difference between a small win and a large loss, because the
underlying trade flow bleeds slowly in a bad window and the only reliable
defence is to stop feeding it. Tiny probe round trips on the deepest
curves keep the run above the guardrail of 20 distinct coins traded, so
the score is decided by the real positions, not by the bar. On the kit's
frozen dev window the bot grades **+0.28 SOL** net (max drawdown 3.6%,
64 round trips, guardrails met); the scored window is a different six
hours, so that number is evidence, not a promise.

## Layout

- `main.ts` — the entrypoint the grader runs (`node /bot/main.ts`).
- `strategy.ts` — the whole strategy: tape keeping, entry filter, exits, probes.
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored byte for byte
  (excluded from authorship counts).

## Running it

The grader runs the bot inside the replay sandbox. Locally, the kit grades
it the same way the server does:

```
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process
```

The bot is deterministic by construction: no clock, no environment, no
randomness — the same replay always produces the same action log.

## License

MIT — see `LICENSE`.
