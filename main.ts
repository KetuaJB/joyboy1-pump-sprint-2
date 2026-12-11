// FreshSurge — an original two-tier scalper for the pump.fun replay.
//
// What the dev data showed (offline analysis of the kit's 24h window):
//   - Most coins pump a little (median peak +24% over birth) then fade back
//     to where they started; only ~3% ever complete, and completers run to
//     about +14.7x. Chasing every coin with quick exits loses to fees and
//     mean reversion; holding the rare runners pays.
//   - A coin's first trades are almost all buys, so buy-side share at entry
//     time does not discriminate. What matters is WHEN you buy: the size cap
//     (1% of real SOL reserve) first allows a >= 0.01 SOL buy when the real
//     reserve reaches ~1 SOL, which is usually within the coin's first few
//     trades, at roughly +3% over its birth price. Buying there, before the
//     pump, is the whole edge.
//
// Two tiers share the 5 open-position slots:
//   - Tier A ("runners", 2 slots, 0.05 SOL): buy at the cap, hold for the
//     big move — take profit +150%, stop loss -15%, and a trailing stop
//     that arms at +60% and sells if the coin gives back to +25%.
//   - Tier B ("churn", 3 slots, 0.01 SOL): same early entry, but exits
//     fast — take profit +30%, stop loss -10%, stale exit after ~300
//     slots — so the bot keeps turning coins over and clears the
//     20-distinct-mint minimum bar. Its buys are capped at 40 for the run,
//     so its small per-trade cost cannot compound away the runners' gains.
//
// Fully deterministic: no clock, no Math.random, no environment reads.
// Decisions depend only on the harness stream (slots, reserves, fills).
// stdout carries replies only; diagnostics go to stderr.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type BuyInput,
  type SellInput,
} from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------ tuning
const STAKE_A_LAMPORTS = 50_000_000n; // 0.05 SOL per runner entry
const STAKE_B_LAMPORTS = 10_000_000n; // 0.01 SOL per churn entry (the bar's floor)
const MIN_BUY_LAMPORTS = 10_000_000n; // 0.01 SOL: the round-trip bar's floor
const MAX_A_POSITIONS = 2;
const MAX_B_POSITIONS = 3;
const MAX_SLIPPAGE_BPS = 1000; // 10%: wide enough to survive the 2-slot latency
const MIN_TRADES_TO_ENTER = 1; // the cap is usually reachable in trade 1-3
const MAX_TRADES_TO_ENTER = 100; // a coin that took this long is no longer early
const CASH_RESERVE_LAMPORTS = 10_000_000n; // keep 0.01 SOL spare for exit tx fees
// Tier A exits: hold for the big move.
const A_TAKE_PROFIT = 1.5; // +150% over breakeven
const A_STOP_LOSS = -0.15; // -15% under breakeven
const A_TRAIL_ARM = 0.6; // trailing stop arms once the coin is up 60%
const A_TRAIL_GIVEBACK = 0.25; // ... then sell if it falls back to +25%
// Tier B exits: turn over fast.
const B_TAKE_PROFIT = 0.3; // +30% over breakeven
const B_STOP_LOSS = -0.1; // -10% under breakeven
const B_STALE_SLOTS = 300; // ~2 min of slots with no exit: free the slot
// Tier B is only a compliance churn: cap its buys so the small per-trade
// loss it carries cannot compound over the whole run. 40 buys is enough
// to clear the 20-distinct-mint bar together with tier A's round trips
// even in a 6-hour final window, while bounding the churn cost.
const MAX_B_BUYS = 40;

/** Price of one token in lamports, from a curve's virtual reserves. */
function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

type Tier = 'A' | 'B';

interface Coin {
  mint: string;
  createdSlot: number;
  firstPrice: number;
  trades: number;
  decided: boolean; // an entry decision (buy or skip) has been made
  tier: Tier | null; // tier of the open/pending position, if any
  peakGain: number; // best gain vs breakeven seen while holding
  holdSinceSlot: number; // slot the position first appeared, -1 when flat
}

const coins = new Map<string, Coin>();
let bBuysSent = 0; // tier B buys sent so far (deterministic: harness stream only)

function coinFor(mint: string, slot: number, firstPrice: number): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = {
      mint,
      createdSlot: slot,
      firstPrice,
      trades: 0,
      decided: false,
      tier: null,
      peakGain: 0,
      holdSinceSlot: -1,
    };
    coins.set(mint, c);
  }
  return c;
}

await runBot({
  onBatch(state: BotState, batch: Batch) {
    const { caps } = state.hello;
    const txFee = state.txFeeLamports();
    const orders: Array<BuyInput | SellInput> = [];

    // --- fold this batch's events into the per-coin tape -----------------
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        coinFor(e.mint, e.slot, p > 0 ? p : 1);
      } else if (e.event === 'TradeEvent') {
        const curve = state.curves.get(e.mint);
        const p = curve !== undefined ? priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves) : 0;
        const c = coinFor(e.mint, e.slot, p > 0 ? p : 1);
        c.trades += 1;
      } else if (e.event === 'CompleteEvent') {
        const c = coins.get(e.mint);
        if (c !== undefined) c.decided = true; // never touch a finished curve
      }
    }

    // --- count committed slots per tier (held + buys still in flight) ----
    let committedA = 0;
    let committedB = 0;
    for (const mint of state.positions.keys()) {
      const c = coins.get(mint);
      if (c?.tier === 'B') committedB += 1;
      else committedA += 1; // default A: every position was bought as some tier
    }
    for (const p of state.pending.values()) {
      if (p.order.side !== 'buy') continue;
      const c = coins.get(p.order.mint);
      if (c?.tier === 'B') committedB += 1;
      else committedA += 1;
    }

    // --- exits first: free slots and lock in results before new entries --
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue; // harness closes these
      const c = coins.get(mint);
      const tier: Tier = c?.tier ?? 'A';
      const breakeven = Number(holding.cost_lamports) / Number(holding.token_amount);
      if (!(breakeven > 0)) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (!(price > 0)) continue;
      const gain = price / breakeven - 1;
      if (c !== undefined) {
        if (c.holdSinceSlot < 0) c.holdSinceSlot = batch.slot;
        if (gain > c.peakGain) c.peakGain = gain;
      }
      const heldSlots = c !== undefined && c.holdSinceSlot >= 0 ? batch.slot - c.holdSinceSlot : 0;
      const peak = c !== undefined ? c.peakGain : gain;
      let exit = false;
      if (tier === 'A') {
        exit =
          gain >= A_TAKE_PROFIT ||
          gain <= A_STOP_LOSS ||
          (peak >= A_TRAIL_ARM && gain <= A_TRAIL_GIVEBACK);
      } else {
        exit =
          gain >= B_TAKE_PROFIT || gain <= B_STOP_LOSS || heldSlots >= B_STALE_SLOTS;
      }
      if (exit) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        if (c !== undefined) {
          c.peakGain = 0;
          c.holdSinceSlot = -1;
        }
      }
    }

    // --- entries: buy at the size cap, tier A first, then tier B ---------
    let free = state.freeCashLamports();
    for (const e of batch.events) {
      if (orders.length >= caps.max_orders_per_batch) break;
      if (e.event !== 'TradeEvent' && e.event !== 'CreateEvent') continue;
      const c = coins.get(e.mint);
      if (c === undefined || c.decided) continue;
      const curve = state.curves.get(e.mint);
      if (curve === undefined || curve.complete) {
        c.decided = true;
        continue;
      }
      if (c.trades < MIN_TRADES_TO_ENTER || c.trades > MAX_TRADES_TO_ENTER) {
        if (c.trades > MAX_TRADES_TO_ENTER) c.decided = true;
        continue;
      }
      const cap = state.maxBuyLamports(e.mint);
      if (cap < MIN_BUY_LAMPORTS) continue;
      // Tier A first while it has a free slot, otherwise tier B (while its
      // buy budget lasts).
      let tier: Tier | null = null;
      let amount = 0n;
      if (committedA < MAX_A_POSITIONS) {
        tier = 'A';
        amount = cap < STAKE_A_LAMPORTS ? cap : STAKE_A_LAMPORTS;
      } else if (committedB < MAX_B_POSITIONS && bBuysSent < MAX_B_BUYS) {
        tier = 'B';
        amount = cap < STAKE_B_LAMPORTS ? cap : STAKE_B_LAMPORTS;
      }
      if (tier === null || amount < MIN_BUY_LAMPORTS) continue;
      if (free < amount + txFee + CASH_RESERVE_LAMPORTS) continue;
      c.decided = true;
      c.tier = tier;
      orders.push({ side: 'buy', mint: e.mint, quote_lamports: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
      free -= amount + txFee;
      if (tier === 'A') committedA += 1;
      else {
        committedB += 1;
        bBuysSent += 1;
      }
    }

    return orders;
  },

  onDone(state: BotState) {
    console.error(
      `[freshsurge] done after ${state.seq} batches: cash=${state.cash} open=${state.positions.size} coins-seen=${coins.size}`,
    );
  },
});
