// Seventh Wind entrypoint: wire the strategy into the kit runner and
// let it trade the replay batch by batch until the harness closes stdin.
import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
