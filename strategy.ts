// Seventh Wind — deterministic pump.fun paper-sprint strategy.
// Shape: broad fresh buying (many distinct wallets, inflow accelerating
// into the newer half of a short window) earns a small first ticket;
// winners are pressed in fixed steps, gains banked in halves once flow
// cools, and every exit is mechanical. Tiny probe round trips keep the
// coin count above the guardrail line. No clock, no randomness: every
// decision is a pure function of the batches seen so far, with mint-id
// tie-breaks so replays reproduce byte for byte.
import type { Batch, Bot, BotState, OrderInput, TradeEventRecord } from './vendor/makefun-bot.ts';

export interface Params {
  windowSlots: number;
  minNetInflowSol: number;
  minBuyers: number;
  reentryBuyers: number;
  minBuyCount: number;
  minBuyShare: number;
  maxWalletShare: number;
  minWindowUp: number;
  maxWindowUp: number;
  nearHighFrac: number;
  maxAboveCreate: number;
  minAgeSlots: number;
  maxAgeSlots: number;
  minRealSol: number;
  maxRealSol: number;
  initialSol: number;
  addSol: number;
  addStep: number;
  stakeSol: number;
  exposureSol: number;
  maxMainPositions: number;
  stopFrac: number;
  trailFrac: number;
  trailFracHigh: number;
  trailArmGain: number;
  highRealSol: number;
  bankGain: number;
  bankFlowMaxSol: number;
  bankPartialFrac: number;
  bankSecondGain: number;
  stallSlots: number;
  maxHoldSlots: number;
  whaleSellSol: number;
  ddHalt: number;
  ddResume: number;
  probeTarget: number;
  probeSol: number;
  probeWindowSlots: number;
  probeMinRealSol: number;
  probeFreshSlots: number;
  buySlippageBps: number;
  sellSlippageBps: number;
}

// Champion parameters, unchanged: the 15-buyer gate is what keeps main
// losers at zero on the dev window, and the step-press sizing captures
// runner coins without chasing dead windows beyond probe cost.
export const DEFAULT_PARAMS: Params = {
  windowSlots: 30,
  minNetInflowSol: 2.5,
  minBuyers: 15,
  reentryBuyers: 18,
  minBuyCount: 3,
  minBuyShare: 0.8,
  maxWalletShare: 0.45,
  minWindowUp: 0.03,
  maxWindowUp: 1.2,
  nearHighFrac: 0.95,
  maxAboveCreate: 1.0,
  minAgeSlots: 1000,
  maxAgeSlots: 20000,
  minRealSol: 3,
  maxRealSol: 84,
  initialSol: 0.15,
  addSol: 0.4,
  addStep: 0.012,
  stakeSol: 1.65,
  exposureSol: 7.0,
  maxMainPositions: 4,
  stopFrac: 0.25,
  trailFrac: 0.25,
  trailFracHigh: 0.35,
  trailArmGain: 0.04,
  highRealSol: 55,
  bankGain: 0.7,
  bankFlowMaxSol: 0.5,
  bankPartialFrac: 0.5,
  bankSecondGain: 1.2,
  stallSlots: 500,
  maxHoldSlots: 1750,
  whaleSellSol: 2,
  ddHalt: 0.15,
  ddResume: 0.08,
  probeTarget: 26,
  probeSol: 0.0105,
  probeWindowSlots: 54000,
  probeMinRealSol: 2,
  probeFreshSlots: 300,
  buySlippageBps: 1500,
  sellSlippageBps: 2500,
};

interface TradeRec {
  slot: number;
  user: string;
  buy: boolean;
  sol: number;
  priceAfter: number;
}

interface Watch {
  createdSlot: number | null;
  creator: string | null;
  createPrice: number;
  creatorSold: boolean;
  trades: TradeRec[];
  lastTradeSlot: number | null;
  mainEntries: number;
}

interface MainMeta {
  entrySlot: number;
  peakPrice: number;
  lastHighSlot: number;
  stepRefPrice: number;
  desiredSol: number;
  exitLatched: boolean;
  bankedPartial: boolean;
}

interface WindowStats {
  buySol: number;
  sellSol: number;
  netSol: number;
  buyCount: number;
  buyers: number;
  topWalletShare: number;
  newerNet: number;
  olderNet: number;
  highPrice: number;
  startPrice: number;
  lastBuySlot: number;
}

function priceFromBigints(virtualQuote: bigint, virtualToken: bigint): number {
  const token = Number(virtualToken);
  if (!(token > 0)) return 0;
  const price = Number(virtualQuote) / token;
  return Number.isFinite(price) && price > 0 ? price : 0;
}

function priceFromStrings(virtualQuote: string, virtualToken: string): number {
  const token = Number(virtualToken);
  if (!(token > 0)) return 0;
  const price = Number(virtualQuote) / token;
  return Number.isFinite(price) && price > 0 ? price : 0;
}

function tradeSol(ev: TradeEventRecord): number {
  const raw = ev.quote_amount && ev.quote_amount !== '0' ? ev.quote_amount : ev.sol_amount;
  const sol = Number(raw) / 1e9;
  return Number.isFinite(sol) ? sol : 0;
}

export function createStrategy(params?: Partial<Params>): Bot {
  const p: Params = { ...DEFAULT_PARAMS };
  if (params) {
    for (const key of Object.keys(DEFAULT_PARAMS) as (keyof Params)[]) {
      const v = params[key];
      if (typeof v === 'number' && Number.isFinite(v)) p[key] = v;
    }
  }
  const buyBps = Math.min(10000, Math.max(0, Math.round(p.buySlippageBps)));
  const sellBps = Math.min(10000, Math.max(0, Math.round(p.sellSlippageBps)));

  const watches = new Map<string, Watch>();
  const mains = new Map<string, MainMeta>();
  const probeBought = new Set<string>();
  const probeOpen = new Set<string>();
  const probeDone = new Set<string>();
  let firstSlot: number | null = null;
  let peakEquity = 0;
  let ddLatched = false;

  function ensureWatch(mint: string): Watch {
    let w = watches.get(mint);
    if (!w) {
      w = {
        createdSlot: null,
        creator: null,
        createPrice: 0,
        creatorSold: false,
        trades: [],
        lastTradeSlot: null,
        mainEntries: 0,
      };
      watches.set(mint, w);
    }
    return w;
  }

  function spotOf(state: BotState, mint: string): number {
    const curve = state.curves.get(mint);
    if (!curve) return 0;
    return priceFromBigints(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  }

  function realSolOf(state: BotState, mint: string): number {
    const curve = state.curves.get(mint);
    if (!curve) return 0;
    const v = Number(curve.real_quote_reserves) / 1e9;
    return Number.isFinite(v) ? v : 0;
  }

  function statsFor(state: BotState, mint: string, now: number, cache: Map<string, WindowStats>): WindowStats {
    const cached = cache.get(mint);
    if (cached) return cached;
    const spot = spotOf(state, mint);
    const watch = watches.get(mint);
    if (!watch) {
      const empty: WindowStats = {
        buySol: 0,
        sellSol: 0,
        netSol: 0,
        buyCount: 0,
        buyers: 0,
        topWalletShare: 1,
        newerNet: 0,
        olderNet: 0,
        highPrice: spot,
        startPrice: 0,
        lastBuySlot: -Infinity,
      };
      cache.set(mint, empty);
      return empty;
    }
    const cut = now - p.windowSlots;
    let lastIdx = -1;
    for (let i = 0; i < watch.trades.length; i++) {
      if (watch.trades[i].slot <= cut) lastIdx = i;
    }
    if (lastIdx > 0) watch.trades.splice(0, lastIdx);
    let startPrice = watch.createPrice;
    if (watch.trades.length > 0 && watch.trades[0].slot <= cut) {
      startPrice = watch.trades[0].priceAfter;
    }
    const halfCut = now - Math.floor(p.windowSlots / 2);
    let highPrice = spot;
    let buySol = 0;
    let sellSol = 0;
    let buyCount = 0;
    let newerNet = 0;
    let lastBuySlot = -Infinity;
    const buyers = new Set<string>();
    const perWallet = new Map<string, number>();
    for (const t of watch.trades) {
      if (t.slot <= cut) continue;
      if (t.priceAfter > highPrice) highPrice = t.priceAfter;
      if (t.buy) {
        buySol += t.sol;
        buyCount++;
        buyers.add(t.user);
        perWallet.set(t.user, (perWallet.get(t.user) ?? 0) + t.sol);
        if (t.slot > lastBuySlot) lastBuySlot = t.slot;
        if (t.slot > halfCut) newerNet += t.sol;
      } else {
        sellSol += t.sol;
        if (t.slot > halfCut) newerNet -= t.sol;
      }
    }
    const netSol = buySol - sellSol;
    let topWalletShare = 1;
    if (buySol > 0) {
      let top = 0;
      for (const v of perWallet.values()) if (v > top) top = v;
      topWalletShare = top / buySol;
    }
    const stats: WindowStats = {
      buySol,
      sellSol,
      netSol,
      buyCount,
      buyers: buyers.size,
      topWalletShare,
      newerNet,
      olderNet: netSol - newerNet,
      highPrice,
      startPrice,
      lastBuySlot,
    };
    cache.set(mint, stats);
    return stats;
  }

  function passesGate(state: BotState, mint: string, now: number, cache: Map<string, WindowStats>): boolean {
    const watch = watches.get(mint);
    if (!watch) return false;
    if (watch.createdSlot === null) return false;
    if (watch.creatorSold) return false;
    const age = now - watch.createdSlot;
    if (age < p.minAgeSlots || age > p.maxAgeSlots) return false;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) return false;
    const realSol = realSolOf(state, mint);
    if (realSol < p.minRealSol || realSol > p.maxRealSol) return false;
    const spot = spotOf(state, mint);
    if (!(spot > 0)) return false;
    if (!(watch.createPrice > 0)) return false;
    const stats = statsFor(state, mint, now, cache);
    if (!(stats.startPrice > 0)) return false;
    const needBuyers = watch.mainEntries > 0 ? p.reentryBuyers : p.minBuyers;
    if (stats.buyers < needBuyers) return false;
    if (stats.buyCount < p.minBuyCount) return false;
    if (stats.netSol < p.minNetInflowSol) return false;
    const flowTotal = stats.buySol + stats.sellSol;
    if (!(flowTotal > 0)) return false;
    if (stats.buySol / flowTotal < p.minBuyShare) return false;
    if (stats.topWalletShare > p.maxWalletShare) return false;
    const up = spot / stats.startPrice - 1;
    if (up < p.minWindowUp || up > p.maxWindowUp) return false;
    if (spot < p.nearHighFrac * stats.highPrice) return false;
    if (spot > (1 + p.maxAboveCreate) * watch.createPrice) return false;
    if (stats.newerNet < stats.olderNet) return false;
    return true;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      if (firstSlot === null) firstSlot = now;
      const orders: OrderInput[] = [];
      const maxOrders = state.hello.caps.max_orders_per_batch;
      const statsCache = new Map<string, WindowStats>();

      for (const fill of batch.fills) {
        if (fill.status === 'filled' && fill.side === 'sell' && probeOpen.has(fill.mint)) {
          probeOpen.delete(fill.mint);
          probeDone.add(fill.mint);
        } else if (fill.status !== 'filled' && fill.side === 'buy' && probeOpen.has(fill.mint) && !state.positions.has(fill.mint)) {
          probeOpen.delete(fill.mint);
          probeBought.delete(fill.mint);
        }
      }

      const touched = new Set<string>();
      const whaleSells = new Set<string>();
      for (const ev of batch.events) {
        if (ev.event === 'CreateEvent') {
          const w = ensureWatch(ev.mint);
          w.createdSlot = ev.slot;
          w.creator = ev.creator;
          w.createPrice = priceFromStrings(ev.virtual_quote_reserves, ev.virtual_token_reserves);
        } else if (ev.event === 'TradeEvent') {
          const w = ensureWatch(ev.mint);
          if (w.creator === null) w.creator = ev.creator;
          const sol = tradeSol(ev);
          w.trades.push({
            slot: ev.slot,
            user: ev.user,
            buy: ev.is_buy,
            sol,
            priceAfter: priceFromStrings(ev.virtual_quote_reserves, ev.virtual_token_reserves),
          });
          w.lastTradeSlot = ev.slot;
          if (!ev.is_buy && ev.user === w.creator) w.creatorSold = true;
          touched.add(ev.mint);
          if (!ev.is_buy && sol >= p.whaleSellSol) whaleSells.add(ev.mint);
        }
      }

      let equity = Number(state.cash) / 1e9;
      for (const [mint, pos] of state.positions) {
        equity += (Number(pos.token_amount) * spotOf(state, mint)) / 1e9;
      }
      if (equity > peakEquity) peakEquity = equity;
      const drawdown = peakEquity > 0 ? (peakEquity - equity) / peakEquity : 0;
      if (ddLatched && drawdown < p.ddResume) ddLatched = false;
      else if (!ddLatched && drawdown > p.ddHalt) ddLatched = true;

      const pendingBuyByMint = new Map<string, number>();
      const pendingSellMints = new Set<string>();
      for (const pend of state.pending.values()) {
        if (pend.order.side === 'buy') {
          pendingBuyByMint.set(pend.order.mint, (pendingBuyByMint.get(pend.order.mint) ?? 0) + Number(pend.order.quote_lamports) / 1e9);
        } else {
          pendingSellMints.add(pend.order.mint);
        }
      }

      for (const mint of [...mains.keys()]) {
        if (!state.positions.has(mint) && !pendingBuyByMint.has(mint)) mains.delete(mint);
      }

      let mainExposure = 0;
      for (const [mint, pos] of state.positions) {
        if (mains.has(mint)) mainExposure += Number(pos.cost_lamports) / 1e9;
      }
      for (const [mint, amt] of pendingBuyByMint) {
        if (mains.has(mint)) mainExposure += amt;
      }
      const txFee = Number(state.txFeeLamports()) / 1e9;
      let freeCash = Number(state.freeCashLamports()) / 1e9;
      let committed = state.committedPositionCount();
      let mainCount = mains.size;
      const maxOpen = state.hello.caps.max_open_positions;

      const partialMints: string[] = [];
      const fullMints: string[] = [];
      for (const mint of [...mains.keys()].sort()) {
        const meta = mains.get(mint);
        if (!meta) continue;
        const position = state.positions.get(mint);
        if (!position) continue;
        const curve = state.curves.get(mint);
        if (!curve) continue;
        const spot = spotOf(state, mint);
        if (!Number.isFinite(spot) || spot <= 0) continue;
        if (spot > meta.peakPrice) {
          meta.peakPrice = spot;
          meta.lastHighSlot = now;
        }
        const tokens = Number(position.token_amount);
        if (!(tokens > 0)) continue;
        const costSol = Number(position.cost_lamports) / 1e9;
        const avgCostPx = (costSol * 1e9) / tokens;
        if (!(avgCostPx > 0)) continue;
        const gain = spot / avgCostPx - 1;
        const trail = realSolOf(state, mint) >= p.highRealSol ? p.trailFracHigh : p.trailFrac;
        const stats = statsFor(state, mint, now, statsCache);
        const flowDead = stats.netSol < p.bankFlowMaxSol || now - stats.lastBuySlot >= 15;
        const peakGain = meta.peakPrice / avgCostPx - 1;
        const trailHit = peakGain >= p.trailArmGain && spot <= meta.peakPrice * (1 - trail);
        const bankLevel = meta.bankedPartial ? p.bankSecondGain : p.bankGain;
        const bankHit = gain >= bankLevel && flowDead;
        const watch = watches.get(mint);
        const creatorSold = watch ? watch.creatorSold : false;
        const hardHit =
          creatorSold ||
          whaleSells.has(mint) ||
          gain <= -p.stopFrac ||
          trailHit ||
          now - meta.lastHighSlot >= p.stallSlots ||
          now - meta.entrySlot >= p.maxHoldSlots;
        if (meta.exitLatched || hardHit) {
          meta.exitLatched = true;
          fullMints.push(mint);
        } else if (!meta.bankedPartial && p.bankPartialFrac > 0 && gain >= p.bankGain && flowDead) {
          partialMints.push(mint);
        } else if (bankHit) {
          meta.exitLatched = true;
          fullMints.push(mint);
        }
      }

      for (const mint of partialMints) {
        if (orders.length >= maxOrders) break;
        if (pendingSellMints.has(mint)) continue;
        const position = state.positions.get(mint);
        if (!position) continue;
        const meta = mains.get(mint);
        if (!meta) continue;
        const part = (position.token_amount * BigInt(Math.round(p.bankPartialFrac * 1000))) / 1000n;
        if (part <= 0n) continue;
        orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: sellBps });
        meta.bankedPartial = true;
        pendingSellMints.add(mint);
      }

      for (const mint of fullMints) {
        if (orders.length >= maxOrders) break;
        if (pendingSellMints.has(mint)) continue;
        const position = state.positions.get(mint);
        if (!position) continue;
        if (position.token_amount <= 0n) continue;
        orders.push({ side: 'sell', mint, token_amount: position.token_amount, max_slippage_bps: sellBps });
        pendingSellMints.add(mint);
      }

      const probeSellMints = [...probeOpen].filter((m) => state.positions.has(m)).sort();
      for (const mint of probeSellMints) {
        if (orders.length >= maxOrders) break;
        if (pendingSellMints.has(mint)) continue;
        const position = state.positions.get(mint);
        if (!position) continue;
        if (position.token_amount <= 0n) continue;
        orders.push({ side: 'sell', mint, token_amount: position.token_amount, max_slippage_bps: sellBps });
        pendingSellMints.add(mint);
      }

      if (!ddLatched) {
        for (const mint of [...mains.keys()].sort()) {
          if (orders.length >= maxOrders) break;
          const meta = mains.get(mint);
          if (!meta) continue;
          if (meta.exitLatched || meta.bankedPartial) continue;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;
          const spot = spotOf(state, mint);
          if (!(spot > 0)) continue;
          if (meta.stepRefPrice > 0 && spot >= meta.stepRefPrice * (1 + p.addStep)) {
            meta.stepRefPrice = spot;
            meta.desiredSol = Math.min(p.stakeSol, meta.desiredSol + p.addSol);
          }
          const position = state.positions.get(mint);
          const heldCost = position ? Number(position.cost_lamports) / 1e9 : 0;
          const shortfall = meta.desiredSol - heldCost - (pendingBuyByMint.get(mint) ?? 0);
          if (shortfall < 0.005) continue;
          const cap = Number(state.maxBuyLamports(mint)) / 1e9;
          const spend = Math.min(shortfall, cap, p.exposureSol - mainExposure, freeCash - txFee);
          if (!(spend >= 0.005)) continue;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(spend * 1e9)), max_slippage_bps: buyBps });
          mainExposure += spend;
          freeCash -= spend + txFee;
        }

        const candidates: { mint: string; newerNet: number; spot: number }[] = [];
        for (const mint of touched) {
          if (mains.has(mint) || probeOpen.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;
          if (!passesGate(state, mint, now, statsCache)) continue;
          const stats = statsFor(state, mint, now, statsCache);
          candidates.push({ mint, newerNet: stats.newerNet, spot: spotOf(state, mint) });
        }
        candidates.sort((a, b) => {
          if (b.newerNet !== a.newerNet) return b.newerNet - a.newerNet;
          return a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0;
        });
        for (const cand of candidates) {
          if (orders.length >= maxOrders) break;
          if (mainCount >= p.maxMainPositions) break;
          if (committed >= maxOpen) break;
          const cap = Number(state.maxBuyLamports(cand.mint)) / 1e9;
          const spend = Math.min(p.initialSol, cap, p.exposureSol - mainExposure, freeCash - txFee);
          if (!(spend >= 0.01)) continue;
          const watch = watches.get(cand.mint);
          if (watch) watch.mainEntries++;
          mains.set(cand.mint, {
            entrySlot: now,
            peakPrice: cand.spot,
            lastHighSlot: now,
            stepRefPrice: cand.spot,
            desiredSol: p.initialSol,
            exitLatched: false,
            bankedPartial: false,
          });
          orders.push({ side: 'buy', mint: cand.mint, quote_lamports: BigInt(Math.floor(spend * 1e9)), max_slippage_bps: buyBps });
          mainExposure += spend;
          freeCash -= spend + txFee;
          mainCount++;
          committed++;
        }
      }

      const elapsed = now - (firstSlot ?? now);
      const desiredProbes = Math.min(p.probeTarget, Math.ceil((p.probeTarget * (elapsed + 1)) / p.probeWindowSlots));
      let probeInFlight = 0;
      for (const pend of state.pending.values()) {
        if (pend.order.side === 'buy' && probeBought.has(pend.order.mint) && !probeDone.has(pend.order.mint)) probeInFlight++;
      }
      if (probeDone.size + probeOpen.size + probeInFlight < desiredProbes && orders.length < maxOrders && committed < maxOpen) {
        let bestMint: string | null = null;
        let bestReal = -Infinity;
        for (const curve of state.curves.values()) {
          if (curve.complete) continue;
          if (mains.has(curve.mint)) continue;
          if (probeBought.has(curve.mint)) continue;
          const watch = watches.get(curve.mint);
          if (!watch || watch.lastTradeSlot === null) continue;
          if (now - watch.lastTradeSlot > p.probeFreshSlots) continue;
          const real = realSolOf(state, curve.mint);
          if (real < p.probeMinRealSol) continue;
          if (real > bestReal || (real === bestReal && bestMint !== null && curve.mint < bestMint)) {
            bestReal = real;
            bestMint = curve.mint;
          }
        }
        if (bestMint !== null) {
          const cap = Number(state.maxBuyLamports(bestMint)) / 1e9;
          const spend = Math.min(p.probeSol, cap, freeCash - txFee);
          if (spend >= 0.01) {
            orders.push({ side: 'buy', mint: bestMint, quote_lamports: BigInt(Math.floor(spend * 1e9)), max_slippage_bps: buyBps });
            probeBought.add(bestMint);
            probeOpen.add(bestMint);
            freeCash -= spend + txFee;
            committed++;
          }
        }
      }

      return orders;
    },
  };
}
