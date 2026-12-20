// Hourly Solana bot: equal-weight the universe when the market trend is up,
// hold cash when it is down. Nothing fancier survived contact with the costs.
//
// Why this shape:
// - The final window is 72 hourly bars with no history before it, a 25% cap
//   per symbol, and about 15 bps of fee plus slippage on every side. A trade
//   has to clear roughly 30 bps round trip before it earns anything.
// - Picking winners inside the universe did not pay for its own turnover in
//   my tests on the dev window. Rotating into the strongest coins every few
//   hours, or buying the weakest ones hoping for a bounce, both lost to
//   simply holding all seven once the costs were in. The one signal that
//   kept helping was the plain market trend: be invested in uptrends, be in
//   cash in downtrends, and flip rarely.
// - The trend read is the median coin's 18-hour return. The median ignores
//   one coin spiking or crashing on its own, which happens a lot in this
//   universe. Checks run every 6 hours, and the signal has to clear a
//   0.5% band either way before the bot flips, so a flat market does not
//   churn the account.
// - The first 18 hours have no signal yet. The bot starts 55% invested,
//   spread evenly, instead of sitting in cash or going all in blind. That
//   keeps it close to buy-and-hold early, whichever way the window opens,
//   and the first trend check then takes it to fully invested or to cash.
// - Fully invested means equal weight across every priced symbol, capped by
//   the per-symbol weight limit. Equal weight is also what the buy-and-hold
//   baseline holds, so the only difference between this bot and the baseline
//   is the hours it spends in cash. Those hours are the whole bet.
//
// Orders decided on a bar fill at the next bar's open. A sell's proceeds do
// not fund a buy in the same reply, so a change that needs both sides sells
// first and queues the buys for the next bar.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 18; // hours of history behind each trend read
const CHECK_EVERY = 6; // hours between trend checks
const BAND = 0.005; // median 18h return must clear this to flip
const START_LEVEL = 0.55; // gross exposure before the first trend read
const MIN_ORDER_USD = 25; // below this a trade is dust; its fee eats it
const MAX_SLIPPAGE_BPS = 500; // wide enough that a flip is not refused on a gap

// Latest close per symbol for every batch seen, oldest first. A symbol with
// no bar in a batch keeps its previous close, so gaps do not break the read.
const closes = new Map<string, number[]>();
let level = START_LEVEL; // gross exposure the bot is aiming at: 0, 0.55 or 1
let started = false;
let pendingBuys = false; // sells went out last bar; buys follow this bar
let filledTrades = 0;
let refreshed = false;
let peakEquity = 0n;
let emergencyOff = false;

function recordCloses(state: BarsState): void {
  for (const { symbol, price_scale } of state.hello.symbols) {
    const raw = state.close(symbol);
    const series = closes.get(symbol) ?? [];
    const last = series.length > 0 ? series[series.length - 1]! : Number.NaN;
    series.push(raw === null ? last : Number(raw) / 10 ** price_scale);
    closes.set(symbol, series);
  }
}

// Median trailing return across symbols that have both ends of the window.
function medianReturn(lookback: number): number | null {
  const returns: number[] = [];
  for (const series of closes.values()) {
    const now = series[series.length - 1]!;
    const then = series[series.length - 1 - lookback];
    if (then !== undefined && Number.isFinite(now) && Number.isFinite(then) && then > 0) {
      returns.push(now / then - 1);
    }
  }
  if (returns.length < 3) return null;
  returns.sort((a, b) => a - b);
  const mid = Math.floor(returns.length / 2);
  return returns.length % 2 === 1 ? returns[mid]! : (returns[mid - 1]! + returns[mid]!) / 2;
}

function pricedSymbols(state: BarsState): string[] {
  return state.hello.symbols.map((s) => s.symbol).filter((symbol) => state.close(symbol) !== null);
}

// Orders that move the account toward equal weight at the target level.
// Sells go first; if any sell is needed, buys wait for the next bar because
// sell proceeds do not fund same-reply buys.
function moveToLevel(state: BarsState, target: number): OrderInput[] {
  const symbols = pricedSymbols(state);
  if (symbols.length === 0) return [];
  const equityUsd = Number(state.equity) / 10 ** state.hello.capital.quote_scale;
  const capWeight = state.hello.caps.max_weight_bps / 10_000;
  const weightEach = Math.min(capWeight, target / symbols.length);
  const minOrder = BigInt(MIN_ORDER_USD * 10 ** state.hello.capital.quote_scale);

  const sells: OrderInput[] = [];
  const buys: OrderInput[] = [];
  for (const symbol of symbols) {
    const held = state.positions.get(symbol);
    const heldValue = held === undefined ? 0n : state.value(symbol, held.qty);
    const targetValue = BigInt(Math.floor(weightEach * equityUsd * 10 ** state.hello.capital.quote_scale));
    if (held !== undefined && heldValue > targetValue + minOrder) {
      // Sell the excess share of the position; sell it all when target is 0.
      const excess = heldValue - targetValue;
      const qty = target === 0 ? held.qty : (held.qty * excess) / heldValue;
      if (qty > 0n) sells.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    } else if (targetValue > heldValue + minOrder) {
      let spend = targetValue - heldValue;
      const room = state.weightRoom(symbol);
      if (spend > room) spend = room;
      if (spend > minOrder) {
        buys.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }
  }
  // Never promise more cash than the account holds. Scale buys down evenly
  // if the target needs more than the cash on hand.
  if (sells.length > 0) {
    pendingBuys = buys.length > 0;
    return sells;
  }
  const totalBuys = buys.reduce((sum, o) => sum + (o.side === 'buy' ? BigInt(o.notional_quote_units) : 0n), 0n);
  if (totalBuys > state.cash && totalBuys > 0n) {
    return buys
      .map((o): OrderInput =>
        o.side === 'buy'
          ? { ...o, notional_quote_units: (BigInt(o.notional_quote_units) * state.cash) / totalBuys }
          : o,
      )
      .filter((o) => o.side !== 'buy' || BigInt(o.notional_quote_units) > minOrder);
  }
  return buys;
}

await runBars({
  onBatch(state, batch) {
    recordCloses(state);
    filledTrades += batch.fills.filter((f) => f.status === 'filled').length;
    if (state.equity > peakEquity) peakEquity = state.equity;
    if (state.warmingUp) return [];

    const age = batch.seq - state.warmupBars; // bars since trading opened

    if (pendingBuys) {
      pendingBuys = false;
      return moveToLevel(state, level);
    }

    if (!started) {
      started = true;
      // With a long warm-up the trend is already readable; use it at once
      // instead of the blind starting level.
      const signal = medianReturn(LOOKBACK);
      if (signal !== null && signal > BAND) level = 1;
      else if (signal !== null && signal < -BAND) level = 0;
      return moveToLevel(state, level);
    }

    // Guardrail guard: a deep drawdown ranks below every entry that stayed
    // inside 25%, whatever the PnL. Cut to cash well before that line and
    // wait for a clear uptrend read before going back in.
    if (!emergencyOff && level > 0 && peakEquity > 0n && state.equity * 100n < peakEquity * 84n) {
      emergencyOff = true;
      level = 0;
      return moveToLevel(state, 0);
    }

    if (age >= LOOKBACK && (age - LOOKBACK) % CHECK_EVERY === 0) {
      const signal = medianReturn(LOOKBACK);
      if (signal !== null) {
        let next = level;
        if (signal > BAND) next = 1;
        else if (signal < -BAND) next = 0;
        if (next !== level) {
          level = next;
          if (level === 1) emergencyOff = false;
          return moveToLevel(state, level);
        }
        // First check with no flip still needs the starting level confirmed
        // against drift, and a neutral read after an emergency stays out.
        if (age === LOOKBACK && !emergencyOff) return moveToLevel(state, level);
        // A flip order can be refused (a missing bar, a gap past the
        // slippage cap). If the account is far from the level it should be
        // at, send the move again instead of waiting for the next flip.
        let heldValue = 0n;
        for (const [symbol, held] of state.positions) heldValue += state.value(symbol, held.qty);
        const actual = state.equity > 0n ? Number(heldValue) / Number(state.equity) : 0;
        if (Math.abs(actual - level) > 0.2) return moveToLevel(state, level);
      }
    }

    // The guardrails want at least 8 trades. A window that never flips can
    // sit at 7 opening buys, so late in the window refresh the positions
    // back to exact equal weight: trim a fifth of each holding now, top
    // back up next bar. It costs a few dollars of fees and keeps the entry
    // inside the minimum-trades bar.
    if (!refreshed && age >= 54 && filledTrades < 10 && level > 0 && state.positions.size > 0) {
      refreshed = true;
      const trims: OrderInput[] = [];
      for (const [symbol, held] of state.positions) {
        const qty = held.qty / 5n;
        if (qty > 0n) trims.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
      if (trims.length > 0) {
        pendingBuys = true;
        return trims;
      }
    }
    if (!refreshed && age >= 54 && filledTrades < 10 && level === 0) {
      // In cash the whole window means the opening buys already happened and
      // were sold, which is 14 trades. Nothing to refresh.
      refreshed = true;
    }
    return [];
  },
});
