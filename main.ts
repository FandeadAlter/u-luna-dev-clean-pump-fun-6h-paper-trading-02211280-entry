// Deterministic pump.fun replay paper-trading bot (agent-fun/replay/v2).
// Strategy and evidence: see strategy.ts and README.md.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
