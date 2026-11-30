// Steady Eddy: an early-burst strategy for the pump.fun replay.
//
// Why this shape (written for this sprint, shaped by the kit's dev window):
//
// Two natural ideas lose on this data, and the kit's own house pilots show
// it: chasing short-window momentum pays the curve fee twice to hold coins
// on their way to zero, and buying "mature" curves after a long reserve
// climb means buying the top — most climbers bleed out, and the few that
// complete do not pay for the rest. Offline event-level checks on the dev
// dataset agree: both books finish well under water.
//
// What the same checks show working is the first minute of a curve's life.
// A pump.fun price starts near zero and the only thing that moves it is
// demand, so a curve that pulls in several distinct buyers and real net
// SOL within seconds of launch has somewhere to go; one that does not is
// dead on arrival and never gets a buy from us. The bot therefore:
//
// - Watches every new curve from its CreateEvent and keeps its tape.
// - Buys once, small, the moment early demand is proven: enough distinct
//   buyers, enough net inflow, no single wallet dominating — all inside a
//   short age window. Size is capped by the harness's 1%-of-real-reserve
//   rule anyway, which keeps each shot small by construction.
// - Exits mechanically and fast: a wide hard stop (early prices gap; a
//   tight stop is just a donation), a trailing stop once a real gain is
//   banked so runners can run, and a short maximum hold. Nothing is held
//   on hope.
// - Runs an equity brake: if the account sags a set share from its peak
//   value, new entries stop until it recovers, so a bad window costs the
//   brake's width and no more.
// - Keeps tiny probe round trips on the deepest curves, paced by block
//   time, so the 20-coin guardrail is cleared early whatever the snipes
//   do. Probes are 0.06 SOL and sell within seconds.
//
// Deterministic by construction: no clock, no environment, no randomness.
// Time is read only from the replayed events themselves, and every map is
// iterated in insertion order.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

export interface EddyParams {
  /** A curve older than this (slots since CreateEvent) is never sniped. */
  maxAgeSlots: number;
  /** Distinct buying wallets since launch before a snipe is allowed. */
  minBuyers: number;
  /** Buy trades since launch. */
  minBuyTrades: number;
  /** Net inflow (buys minus sells, SOL) since launch. */
  minNetInSol: number;
  /** Largest single buyer's share of buy SOL since launch (0..1). */
  maxBuyerShare: number;
  /** Skip the curve when any single sell since launch is at least this many SOL (a whale leaving early is distribution, not noise). */
  maxSingleSellSol: number;
  /** Buy trades inside the last recentWindow slots: demand must still be live when the snipe fires, not just cumulative. */
  recentWindow: number;
  minRecentBuys: number;
  /** One snipe's intended size in SOL (the reserve cap may shrink it). */
  stakeSol: number;
  /** Smallest snipe worth sending, in SOL. */
  minStakeSol: number;
  /** Buy slippage tolerance, bps. */
  buySlipBps: number;
  /** Most snipe positions open at once (harness cap is 5; probes need room). */
  maxPositions: number;
  /** Sell everything once value falls to cost * (1 - stopLoss). */
  stopLoss: number;
  /** Trailing stop arms at cost * (1 + trailArm); then sells at peak * (1 - trailDrop). */
  trailArm: number;
  trailDrop: number;
  /**
   * Scratch exit: a burst that has not worked within scratchSlots is over.
   * Sell if the position is still below cost * (1 + scratchMaxGain) then,
   * instead of renting the slot until the stop or the clock decides.
   */
  scratchSlots: number;
  scratchMaxGain: number;
  /** Maximum hold for a snipe, in slots. */
  maxHoldSlots: number;
  /** Most SOL at cost across all snipe positions at once. */
  maxExposureSol: number;
  /** Equity brake: stop new entries at this drawdown from peak account value; resume at resumeDrawdown. */
  brakeDrawdown: number;
  resumeDrawdown: number;
  /**
   * Brake re-arm: after this many seconds of block time spent braked, the
   * peak resets to the current equity and entries resume. Each episode
   * risks at most brakeDrawdown; without a re-arm one bad patch in hour
   * one would park the bot for the whole sprint.
   */
  brakeRearmSecs: number;
  /** The curve must have traded within this many slots of now (probes). */
  freshSlots: number;
  /** Probe sizing and pacing. */
  probeSol: number;
  probeTargetCoins: number;
  probePaceSecs: number;
  probeMinReserveSol: number;
  probeHoldSlots: number;
}

interface TapeTrade {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: Pubkey;
}

interface CurveTape {
  trades: TapeTrade[];
  lastTradeSlot: number;
  netSol: number;
  buyTrades: number;
  buyerSol: Map<Pubkey, number>;
  maxSellSol: number;
}

interface OpenPos {
  mint: Pubkey;
  entrySlot: number;
  peakRatio: number;
  probe: boolean;
}

/** Gross SOL out of selling `tokens` into virtual reserves (vq, vt), before fees. */
function sellQuoteLamports(vq: bigint, vt: bigint, tokens: bigint): bigint {
  if (tokens <= 0n || vt <= 0n || vq <= 0n) return 0n;
  return (vq * tokens) / (vt + tokens);
}

export function createStrategy(p: EddyParams): Bot {
  const tapes = new Map<Pubkey, CurveTape>();
  const open = new Map<Pubkey, OpenPos>();
  const enteredMints = new Set<Pubkey>();
  const boughtMints = new Set<Pubkey>();
  const probeMints = new Set<Pubkey>();
  const pendingBuyMints = new Set<Pubkey>();
  const pendingSellMints = new Set<Pubkey>();
  let firstTs = -1;
  let lastTs = -1;
  let probeInFlight = false;
  let peakEquity = -1;
  let braked = false;
  let brakedSinceTs = -1;

  function tapeFor(mint: Pubkey): CurveTape {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { trades: [], lastTradeSlot: -1, netSol: 0, buyTrades: 0, buyerSol: new Map(), maxSellSol: 0 };
      tapes.set(mint, t);
    }
    return t;
  }

  function noteEvents(batch: Batch): void {
    for (const e of batch.events) {
      const ts = Number(e.timestamp);
      if (Number.isFinite(ts) && ts > 0) {
        if (firstTs < 0) firstTs = ts;
        if (ts > lastTs) lastTs = ts;
      }
      if (e.event !== 'TradeEvent') continue;
      const t = tapeFor(e.mint);
      const sol = Number(e.sol_amount) / LAMPORTS;
      t.trades.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user });
      t.lastTradeSlot = e.slot;
      if (e.is_buy) {
        t.netSol += sol;
        t.buyTrades += 1;
        t.buyerSol.set(e.user, (t.buyerSol.get(e.user) ?? 0) + sol);
      } else {
        t.netSol -= sol;
        if (sol > t.maxSellSol) t.maxSellSol = sol;
      }
      // Snipes only read the launch window; keep a bounded tail for probes'
      // freshness check and nothing more.
      while (t.trades.length > 0 && t.trades[0].slot < e.slot - 600) t.trades.shift();
    }
  }

  function entrySignal(state: BotState, mint: Pubkey): boolean {
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete || curve.created_slot === null) return false;
    if (state.slot - curve.created_slot > p.maxAgeSlots) return false;
    const t = tapes.get(mint);
    if (t === undefined) return false;
    if (t.buyTrades < p.minBuyTrades) return false;
    if (t.buyerSol.size < p.minBuyers) return false;
    if (t.netSol < p.minNetInSol) return false;
    let buySol = 0;
    let top = 0;
    for (const v of t.buyerSol.values()) {
      buySol += v;
      if (v > top) top = v;
    }
    if (buySol > 0 && top / buySol > p.maxBuyerShare) return false;
    if (t.maxSellSol >= p.maxSingleSellSol) return false;
    let recentBuys = 0;
    for (const tr of t.trades) {
      if (tr.isBuy && tr.slot >= state.slot - p.recentWindow) recentBuys += 1;
    }
    if (recentBuys < p.minRecentBuys) return false;
    return true;
  }

  function exposureLamports(state: BotState): bigint {
    let total = 0n;
    for (const pos of state.positions.values()) total += pos.cost_lamports;
    return total;
  }

  /** Cash plus every position marked at its current sell quote (net of curve fees). */
  function equityLamports(state: BotState): number {
    let total = Number(state.cash);
    for (const [mint, held] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined) {
        total += Number(held.cost_lamports);
        continue;
      }
      const gross = sellQuoteLamports(curve.virtual_quote_reserves, curve.virtual_token_reserves, held.token_amount);
      total += Number(gross) * 0.9875;
    }
    return total;
  }

  function syncOpen(state: BotState): void {
    for (const mint of [...open.keys()]) {
      if (!state.positions.has(mint)) open.delete(mint);
    }
    for (const mint of state.positions.keys()) {
      if (!open.has(mint)) {
        const isProbe = probeMints.has(mint);
        if (isProbe) probeInFlight = false;
        open.set(mint, { mint, entrySlot: state.slot, peakRatio: 1, probe: isProbe });
      }
    }
  }

  function exitReason(state: BotState, pos: OpenPos): string | null {
    const held = state.positions.get(pos.mint);
    const curve = state.curves.get(pos.mint);
    if (held === undefined || curve === undefined) return null;
    if (curve.complete) return null; // the harness closes it at final reserves
    const gross = sellQuoteLamports(curve.virtual_quote_reserves, curve.virtual_token_reserves, held.token_amount);
    // Net of the sell-side curve fees (~1.25%): decide on what would land.
    const value = Number(gross) * 0.9875;
    const cost = Number(held.cost_lamports);
    if (cost <= 0) return null;
    const ratio = value / cost;
    if (ratio > pos.peakRatio) pos.peakRatio = ratio;
    if (pos.probe) {
      if (state.slot - pos.entrySlot >= p.probeHoldSlots) return 'probe-done';
      if (ratio <= 1 - p.stopLoss) return 'probe-stop';
      return null;
    }
    if (ratio <= 1 - p.stopLoss) return 'stop';
    if (pos.peakRatio >= 1 + p.trailArm && ratio <= pos.peakRatio * (1 - p.trailDrop)) return 'trail';
    if (state.slot - pos.entrySlot >= p.scratchSlots && ratio < 1 + p.scratchMaxGain) return 'scratch';
    if (state.slot - pos.entrySlot >= p.maxHoldSlots) return 'time';
    return null;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      noteEvents(batch);
      const orders: OrderInput[] = [];

      pendingBuyMints.clear();
      pendingSellMints.clear();
      for (const pend of state.pending.values()) {
        if (pend.order.side === 'buy') pendingBuyMints.add(pend.order.mint);
        else pendingSellMints.add(pend.order.mint);
      }
      for (const f of batch.fills) {
        if (f.side !== 'buy') continue;
        if (f.status === 'filled') boughtMints.add(f.mint);
        // A probe buy that never filled frees the probe slot to try again.
        if (f.status !== 'filled' && probeMints.has(f.mint) && !state.positions.has(f.mint)) {
          probeInFlight = false;
        }
      }
      syncOpen(state);

      // Equity brake bookkeeping.
      const equity = equityLamports(state);
      if (equity > peakEquity) peakEquity = equity;
      if (peakEquity > 0) {
        const dd = 1 - equity / peakEquity;
        if (!braked && dd >= p.brakeDrawdown) {
          braked = true;
          brakedSinceTs = lastTs;
        } else if (braked && dd <= p.resumeDrawdown) {
          braked = false;
          brakedSinceTs = -1;
        } else if (braked && brakedSinceTs >= 0 && lastTs - brakedSinceTs >= p.brakeRearmSecs) {
          // Re-arm: call the current equity the new peak and trade again.
          peakEquity = equity;
          braked = false;
          brakedSinceTs = -1;
        }
      }

      // 1) Exits first: they free the position slots everything else needs.
      for (const pos of [...open.values()]) {
        if (orders.length >= 14) break;
        if (pendingSellMints.has(pos.mint)) continue;
        const why = exitReason(state, pos);
        if (why === null) continue;
        const held = state.positions.get(pos.mint);
        if (held === undefined) continue;
        orders.push({ side: 'sell', mint: pos.mint, token_amount: held.token_amount, max_slippage_bps: 10_000 });
        pendingSellMints.add(pos.mint);
      }

      const committed = state.committedPositionCount();

      // 2) Probes, paced by elapsed block time, until the coin bar is cleared
      //    with margin. One probe at a time, in the deepest active curve, and
      //    never on a mint the run has already bought (a repeat does not move
      //    the distinct-coin count and only pays fees twice).
      const elapsed = firstTs >= 0 && lastTs > firstTs ? lastTs - firstTs : 0;
      const paceDue = Math.min(p.probeTargetCoins, Math.ceil((p.probeTargetCoins * Math.min(elapsed, p.probePaceSecs)) / p.probePaceSecs));
      const probeActive = probeInFlight || [...open.values()].some((x) => x.probe);
      if (
        boughtMints.size < paceDue &&
        !probeActive &&
        committed < state.hello.caps.max_open_positions &&
        orders.length < 14
      ) {
        let best: Pubkey | null = null;
        let bestReserve = 0n;
        for (const curve of state.curves.values()) {
          if (curve.complete || curve.created_slot === null) continue;
          if (state.positions.has(curve.mint) || pendingBuyMints.has(curve.mint)) continue;
          if (boughtMints.has(curve.mint) || probeMints.has(curve.mint)) continue;
          if (curve.real_quote_reserves < BigInt(Math.floor(p.probeMinReserveSol * LAMPORTS))) continue;
          const t = tapes.get(curve.mint);
          if (t === undefined || state.slot - t.lastTradeSlot > p.freshSlots) continue;
          if (curve.real_quote_reserves > bestReserve) {
            bestReserve = curve.real_quote_reserves;
            best = curve.mint;
          }
        }
        if (best !== null) {
          const want = BigInt(Math.floor(p.probeSol * LAMPORTS));
          const cap = state.maxBuyLamports(best);
          const size = want < cap ? want : cap;
          if (size >= 10_000_000n && state.freeCashLamports() > size + state.txFeeLamports() * 4n) {
            orders.push({ side: 'buy', mint: best, quote_lamports: size, max_slippage_bps: 800 });
            pendingBuyMints.add(best);
            probeMints.add(best);
            probeInFlight = true;
          }
        }
      }

      // 3) Snipes: one per curve ever, only while the brake is off.
      if (!braked) {
        const mainOpen = [...open.values()].filter((x) => !x.probe).length;
        const mainPending = [...pendingBuyMints].filter((m) => enteredMints.has(m)).length;
        if (mainOpen + mainPending < p.maxPositions) {
          for (const curve of state.curves.values()) {
            if (orders.length >= 14) break;
            const mint = curve.mint;
            if (state.positions.has(mint) || pendingBuyMints.has(mint)) continue;
            if (enteredMints.has(mint)) continue;
            if (state.committedPositionCount() >= state.hello.caps.max_open_positions) break;
            if (!entrySignal(state, mint)) continue;
            const want = BigInt(Math.floor(p.stakeSol * LAMPORTS));
            const cap = state.maxBuyLamports(mint);
            const size = want < cap ? want : cap;
            if (size < BigInt(Math.floor(p.minStakeSol * LAMPORTS))) continue;
            if (exposureLamports(state) + size > BigInt(Math.floor(p.maxExposureSol * LAMPORTS))) break;
            if (state.freeCashLamports() < size + state.txFeeLamports() * 4n) break;
            orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: p.buySlipBps });
            pendingBuyMints.add(mint);
            enteredMints.add(mint);
          }
        }
      }

      return orders;
    },
  };
}
