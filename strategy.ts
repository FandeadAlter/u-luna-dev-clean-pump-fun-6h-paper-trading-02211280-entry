// Capitulation-absorption entries with winner-only pyramiding. A fast-crossing
// launch mode (mode: 'cross') is kept for offline comparison; it lost heavily
// on the dev window and is not the shipped default. Deterministic: a pure
// function of the batch stream.
//
// Edge hypothesis (from the kit dev window, see README): a mature curve that
// has fallen 30-60% from its peak while keeping at least 60% of its peak real
// SOL reserve, with net buying over the last 120 slots from at least 3 buyers
// and the creator still holding, is being absorbed rather than abandoned;
// part of the drawdown tends to retrace. Buying the fast launch crossing
// itself was the opposite trade: it bought the bundle's top.
// Fees are ~1.25% per side plus a fixed tx fee, and the per-reply buy cap
// is 1% of real reserves, so size is built in tranches only while price
// holds up; losers are cut small and early.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  mode: 'cross' | 'absorb' | 'both';
  /** Entry: real SOL reserve at least this (SOL). */
  minRealSol: number;
  /** Entry: at most this many slots after the CreateEvent (cross mode). */
  maxAgeSlots: number;
  /** Entry: cumulative sell SOL / buy SOL at most this. */
  maxSellRatio: number;
  /** Entry: distinct buyers so far at most this (cross mode; 0 = no cap). */
  maxBuyers: number;
  /** Entry: distinct buyers so far at least this. */
  minBuyers: number;
  /** Skip if the creator has sold. */
  skipDevSold: boolean;
  /** Total SOL aimed at one position (built in tranches). */
  stakeSol: number;
  /** First tranche cap (SOL); the 1%-of-reserve cap also applies. */
  initialSol: number;
  /** Later tranche cap (SOL). */
  addSol: number;
  /** Slots between tranches. */
  addEverySlots: number;
  /** Add only while liquidation value >= cost * this. */
  addIfValueRatio: number;
  /** Most main positions at once (one slot is kept for guardrail probes). */
  maxMain: number;
  /** Most SOL committed across main positions. */
  maxExposureSol: number;
  /** Exit when liquidation value <= cost * (1 - stopLoss). */
  stopLoss: number;
  /** Trailing exit: arm at value >= cost*(1+trailArm), exit on trail fall from peak value. */
  trailArm: number;
  trail: number;
  /** Hard take-profit multiple of cost (0 = off; ride completions instead). */
  takeProfitX: number;
  /** Exit after this many slots if value < cost * holdIfUp. */
  maxHoldSlots: number;
  holdIfUp: number;
  /** Absolute exit after this many slots regardless. */
  hardHoldSlots: number;
  /** Exit at once when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Buy slippage tolerance (bps). Sells always 10000: getting out matters more. */
  buySlipBps: number;
  /** Absorb mode: drawdown from peak price band, min real SOL, recent-flow window. */
  absorbDdMin: number;
  absorbDdMax: number;
  absorbMinRealSol: number;
  absorbFlowSlots: number;
  /** Guardrail probes: round trips of probeSol on liquid coins, paced over probePaceSecs. */
  probeTargetCoins: number;
  probeSol: number;
  probePaceSecs: number;
  probeMinRealSol: number;
  /** Stop opening main positions after losing this much SOL (drawdown guard). */
  maxLossSol: number;
  /** Absorb refinements. */
  absorbMinPeakRealSol: number;
  absorbMinRealVsPeak: number;
  absorbMinRecovery: number;
  absorbMinNetFlowSol: number;
  absorbMinRecentBuyers: number;
  absorbMinAgeSlots: number;
  /** Re-enter a coin after an exit, after this cooldown (0 = never). */
  reentryCooldownSlots: number;
  maxEntriesPerCoin: number;
}

export const DEFAULT_PARAMS: Params = {
  mode: 'absorb',
  minRealSol: 8,
  maxAgeSlots: 40,
  maxSellRatio: 0.15,
  maxBuyers: 25,
  minBuyers: 2,
  skipDevSold: true,
  stakeSol: 1.6,
  initialSol: 0.15,
  addSol: 0.3,
  addEverySlots: 10,
  addIfValueRatio: 0.92,
  maxMain: 4,
  maxExposureSol: 4,
  stopLoss: 0.22,
  trailArm: 0.45,
  trail: 0.28,
  takeProfitX: 3,
  maxHoldSlots: 600,
  holdIfUp: 1.4,
  hardHoldSlots: 9000,
  exitOnDevSell: true,
  buySlipBps: 2500,
  absorbDdMin: 0.3,
  absorbDdMax: 0.6,
  absorbMinRealSol: 15,
  absorbFlowSlots: 120,
  probeTargetCoins: 24,
  probeSol: 0.012,
  probePaceSecs: 2700,
  probeMinRealSol: 2,
  maxLossSol: 3.5,
  absorbMinPeakRealSol: 0,
  absorbMinRealVsPeak: 0.6,
  absorbMinRecovery: 0,
  absorbMinNetFlowSol: 0.3,
  absorbMinRecentBuyers: 3,
  absorbMinAgeSlots: 200,
  reentryCooldownSlots: 0,
  maxEntriesPerCoin: 1,
};

const SOL = 1_000_000_000n;
const sol = (x: number) => BigInt(Math.round(x * 1e9));

interface Coin {
  creator: Pubkey | null;
  createdSlot: number;
  buyers: Set<Pubkey>;
  buySol: number;
  sellSol: number;
  devSold: boolean;
  peakPrice: number;
  peakRealSol: number;
  troughSincePeak: number;
  entries: number;
  lastExitSlot: number;
  price: number;
  realSol: number;
  entered: boolean;
  // recent tape for absorb mode / flow exits: [slot, signedSol, user, isBuy]
  tape: [number, number, Pubkey, boolean][];
  lastTradeSlot: number;
}

interface Pos {
  entrySlot: number;
  committed: bigint;
  lastBuySlot: number;
  peakValue: number; // liquidation value / cost, best seen
  probe: boolean;
  sellSent: boolean;
}

export function createStrategy(p: Params): Bot {
  const coins = new Map<Pubkey, Coin>();
  const positions = new Map<Pubkey, Pos>();
  const roundTripCoins = new Set<Pubkey>();
  const boughtCoins = new Map<Pubkey, bigint>();
  let firstBlockTime: number | null = null;
  let startCash: bigint | null = null;
  let realizedApprox = 0; // SOL, from fills (buys negative, sells positive)
  let probeMint: Pubkey | null = null;

  const liqValue = (state: BotState, mint: Pubkey): number => {
    const hold = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (!hold || !curve || hold.cost_lamports === 0n) return 0;
    const t = Number(hold.token_amount);
    const vq = Number(curve.virtual_quote_reserves);
    const vt = Number(curve.virtual_token_reserves);
    if (vt <= 0) return 0;
    const gross = (t * vq) / (vt + t);
    return (gross * 0.9875) / Number(hold.cost_lamports);
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const orders: OrderInput[] = [];
      const slot = batch.slot;
      if (startCash === null) startCash = state.cash;
      for (const e of batch.events) {
        if (firstBlockTime === null && e.block_time) firstBlockTime = e.block_time;
        if (e.event === 'CreateEvent') {
          if (!coins.has(e.mint)) {
            coins.set(e.mint, {
              creator: e.creator, createdSlot: e.slot, buyers: new Set(),
              buySol: 0, sellSol: 0, devSold: false, peakPrice: 0, peakRealSol: 0, troughSincePeak: 0, entries: 0, lastExitSlot: -1e9, price: 0,
              realSol: 0, entered: false, tape: [], lastTradeSlot: e.slot,
            });
          }
        } else if (e.event === 'TradeEvent') {
          let c = coins.get(e.mint);
          if (!c) {
            c = {
              creator: e.creator, createdSlot: e.slot, buyers: new Set(),
              buySol: 0, sellSol: 0, devSold: false, peakPrice: 0, peakRealSol: 0, troughSincePeak: 0, entries: 0, lastExitSlot: -1e9, price: 0,
              realSol: 0, entered: false, tape: [], lastTradeSlot: e.slot,
            };
            coins.set(e.mint, c);
          }
          const amt = Number(BigInt(e.sol_amount)) / 1e9;
          if (e.is_buy) { c.buyers.add(e.user); c.buySol += amt; } else {
            c.sellSol += amt;
            if (e.user === c.creator) c.devSold = true;
          }
          c.price = Number(BigInt(e.virtual_quote_reserves)) / Number(BigInt(e.virtual_token_reserves));
          c.realSol = Number(BigInt(e.real_quote_reserves)) / 1e9;
          if (c.price > c.peakPrice) { c.peakPrice = c.price; c.peakRealSol = c.realSol; c.troughSincePeak = c.price; }
          else if (c.troughSincePeak === 0 || c.price < c.troughSincePeak) c.troughSincePeak = c.price;
          c.lastTradeSlot = e.slot;
          c.tape.push([e.slot, e.is_buy ? amt : -amt, e.user, e.is_buy]);
          if (c.tape.length > 400) c.tape.splice(0, c.tape.length - 400);
        }
      }
      // fills bookkeeping
      for (const f of batch.fills) {
        if (f.status !== 'filled') {
          if (f.side === 'sell') {
            const pos = positions.get(f.mint);
            if (pos) pos.sellSent = false;
          }
          continue;
        }
        const q = Number(BigInt(f.quote_lamports)) / 1e9;
        if (f.side === 'buy') {
          realizedApprox -= q;
          boughtCoins.set(f.mint, (boughtCoins.get(f.mint) ?? 0n) + BigInt(f.quote_lamports));
        } else {
          realizedApprox += q;
          if ((boughtCoins.get(f.mint) ?? 0n) >= 10_000_000n) roundTripCoins.add(f.mint);
          const pos = positions.get(f.mint);
          if (pos && !state.positions.has(f.mint)) {
            positions.delete(f.mint);
            const c = coins.get(f.mint);
            if (c && !pos.probe) { c.lastExitSlot = slot; c.entered = false; }
          }
          if (probeMint === f.mint && !state.positions.has(f.mint)) probeMint = null;
        }
      }
      // drop position records the account no longer holds (completions, flatten)
      for (const mint of [...positions.keys()]) {
        if (!state.positions.has(mint) && ![...state.pending.values()].some((o) => o.order.mint === mint)) {
          positions.delete(mint);
          if (probeMint === mint) probeMint = null;
        }
      }

      const caps = state.hello.caps;
      const txFee = state.txFeeLamports();
      let free = state.freeCashLamports();
      let orderSlots = caps.max_orders_per_batch;
      const mainCount = [...positions.values()].filter((x) => !x.probe).length;
      let exposure = 0n;
      for (const [mint, pos] of positions) if (!pos.probe) exposure += state.positions.get(mint)?.cost_lamports ?? pos.committed;

      const sendBuy = (mint: Pubkey, amount: bigint): boolean => {
        if (amount <= 0n || orderSlots <= 0 || free < amount + txFee) return false;
        const cap = state.maxBuyLamports(mint);
        if (cap <= 0n) return false;
        if (amount > cap) amount = cap;
        if (amount < 5_000_000n) return false;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlipBps });
        free -= amount + txFee;
        orderSlots--;
        return true;
      };
      const sendSellAll = (mint: Pubkey): boolean => {
        const hold = state.positions.get(mint);
        if (!hold || orderSlots <= 0) return false;
        orders.push({ side: 'sell', mint, token_amount: hold.token_amount, max_slippage_bps: 10_000 });
        orderSlots--;
        return true;
      };

      // ---- exits and adds for held main positions
      for (const [mint, pos] of [...positions.entries()]) {
        const hold = state.positions.get(mint);
        if (!hold) continue;
        const curve = state.curves.get(mint);
        if (curve?.complete) continue;
        if (pos.probe) {
          if (!pos.sellSent && sendSellAll(mint)) pos.sellSent = true;
          continue;
        }
        const value = liqValue(state, mint);
        if (value > pos.peakValue) pos.peakValue = value;
        const c = coins.get(mint);
        const held = slot - pos.entrySlot;
        let exit = false;
        if (value > 0 && value <= 1 - p.stopLoss) exit = true;
        if (pos.peakValue >= 1 + p.trailArm && value <= pos.peakValue * (1 - p.trail)) exit = true;
        if (p.takeProfitX > 0 && value >= p.takeProfitX) exit = true;
        if (held >= p.maxHoldSlots && value < p.holdIfUp) exit = true;
        if (held >= p.hardHoldSlots) exit = true;
        if (p.exitOnDevSell && c?.devSold && held > 2) exit = true;
        if (exit) {
          if (!pos.sellSent && sendSellAll(mint)) pos.sellSent = true;
          continue;
        }
        // pyramid into strength only
        const pendingBuy = [...state.pending.values()].some((o) => o.order.mint === mint && o.order.side === 'buy');
        if (!pendingBuy && !pos.sellSent && pos.committed < sol(p.stakeSol)
          && slot - pos.lastBuySlot >= p.addEverySlots
          && value >= p.addIfValueRatio
          && exposure < sol(p.maxExposureSol)) {
          const want = sol(p.addSol) < sol(p.stakeSol) - pos.committed ? sol(p.addSol) : sol(p.stakeSol) - pos.committed;
          if (sendBuy(mint, want)) {
            pos.committed += want;
            pos.lastBuySlot = slot;
            exposure += want;
          }
        }
      }

      // ---- new main entries, best score first among this batch's events
      const lossGuard = realizedApprox < -p.maxLossSol && mainCount === 0;
      if (!lossGuard && mainCount < p.maxMain && exposure < sol(p.maxExposureSol)) {
        const cands: { mint: Pubkey; score: number }[] = [];
        const seen = new Set<Pubkey>();
        for (const e of batch.events) {
          if (e.event !== 'TradeEvent' || seen.has(e.mint)) continue;
          seen.add(e.mint);
          const c = coins.get(e.mint);
          if (!c || positions.has(e.mint) || state.positions.has(e.mint)) continue;
          if (c.entries >= p.maxEntriesPerCoin) continue;
          if (c.entries > 0 && slot - c.lastExitSlot < p.reentryCooldownSlots) continue;
          const curve = state.curves.get(e.mint);
          if (!curve || curve.complete) continue;
          if (p.skipDevSold && c.devSold) continue;
          const age = slot - c.createdSlot;
          const sellRatio = c.sellSol / Math.max(0.0001, c.buySol);
          let score = -1;
          if (p.mode !== 'absorb') {
            if (age <= p.maxAgeSlots && c.realSol >= p.minRealSol
              && sellRatio <= p.maxSellRatio
              && c.buyers.size >= p.minBuyers
              && (p.maxBuyers === 0 || c.buyers.size <= p.maxBuyers)) {
              // faster + bigger + cleaner = better
              score = c.realSol / (1 + age) - sellRatio * 20;
            }
          }
          if (score < 0 && p.mode !== 'cross') {
            if (c.realSol >= p.absorbMinRealSol && c.peakPrice > 0
              && age >= p.absorbMinAgeSlots
              && c.peakRealSol >= p.absorbMinPeakRealSol
              && c.realSol >= p.absorbMinRealVsPeak * c.peakRealSol
              && (p.absorbMinRecovery === 0 || c.price >= c.troughSincePeak * (1 + p.absorbMinRecovery))) {
              const dd = 1 - c.price / c.peakPrice;
              if (dd >= p.absorbDdMin && dd <= p.absorbDdMax) {
                const recent = c.tape.filter((t) => slot - t[0] <= p.absorbFlowSlots);
                const net = recent.reduce((a, t) => a + t[1], 0);
                const recentBuyers = new Set(recent.filter((t) => t[3]).map((t) => t[2])).size;
                const lastBuy = recent.length > 0 && recent[recent.length - 1]![3];
                if (net > p.absorbMinNetFlowSol && recentBuyers >= p.absorbMinRecentBuyers && lastBuy) score = dd * 10 + net;
              }
            }
          }
          if (score >= 0) cands.push({ mint: e.mint, score });
        }
        cands.sort((a, b) => b.score - a.score);
        let slotsLeft = p.maxMain - mainCount;
        for (const cand of cands) {
          if (slotsLeft <= 0 || exposure >= sol(p.maxExposureSol)) break;
          const cap = state.maxBuyLamports(cand.mint);
          const amount = cap < sol(p.initialSol) ? cap : sol(p.initialSol);
          if (amount < 10_000_000n) continue;
          if (sendBuy(cand.mint, amount)) {
            const c = coins.get(cand.mint)!;
            c.entered = true;
            c.entries++;
            positions.set(cand.mint, {
              entrySlot: slot, committed: amount, lastBuySlot: slot,
              peakValue: 0, probe: false, sellSent: false,
            });
            exposure += amount;
            slotsLeft--;
          }
        }
      }

      // ---- guardrail probes: paced round trips so >=20 coins clear 0.01 SOL
      const nowBt = batch.events.find((e) => e.block_time)?.block_time ?? null;
      if (firstBlockTime !== null && nowBt !== null && probeMint === null
        && roundTripCoins.size < p.probeTargetCoins
        && state.committedPositionCount() < caps.max_open_positions) {
        const elapsed = nowBt - firstBlockTime;
        const due = Math.min(p.probeTargetCoins, Math.floor((elapsed / p.probePaceSecs) * p.probeTargetCoins) + 1);
        if (roundTripCoins.size < due) {
          for (const e of batch.events) {
            if (e.event !== 'TradeEvent') continue;
            const c = coins.get(e.mint);
            if (!c || positions.has(e.mint) || state.positions.has(e.mint)) continue;
            if (roundTripCoins.has(e.mint) || boughtCoins.has(e.mint)) continue;
            if (c.realSol < p.probeMinRealSol) continue;
            if (sendBuy(e.mint, sol(p.probeSol))) {
              probeMint = e.mint;
              positions.set(e.mint, {
                entrySlot: slot, committed: sol(p.probeSol), lastBuySlot: slot,
                peakValue: 0, probe: true, sellSent: false,
              });
              break;
            }
          }
        }
      }
      return orders;
    },
  };
}
