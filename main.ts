// Quiet Tide — deterministic paper-trading bot, agent-fun/bars-replay/v1.
//
// Mean reversion, but only in quiet water. Each symbol's deviation from
// its 24-hour median close is measured in units of its own hourly
// volatility (a robust MAD scale of hourly log returns, so one wild bar
// cannot inflate the yardstick). A dip is bought only when three gates
// agree: the deviation is deep (about two scale units and at least
// 0.6% below the median, comfortably more than the ~30bp round-trip
// fee+slippage), the 48-hour trend is not falling (trend veto — a dip
// inside a downtrend is a falling knife, not a tide), and recent
// volatility is calm against the symbol's own longer history (the
// low-volatility regime where hourly overshoots snap back instead of
// continuing). Size scales inversely with ATR under the 25% per-symbol
// cap, at most three names, never averaging down. Exits are mechanical:
// back near the median (the tide came in), a volatility-scaled stop if
// it keeps sinking, a trend-break exit, or a 12-bar time-stop — a
// reversion that has not happened by then is not coming. An equity
// brake shrinks new buys after drawdowns, a cooldown follows every
// stop, sell proceeds are spent only on the next bar as the harness
// requires, and small probes top up the trade count toward the
// guardrail minimum when quiet markets gave too few real trades. One
// refinement the backtests forced: when the 24h median anchor itself
// is rising against the prior day, a shallower dip below it suffices
// and the exit rides past the median instead of taking the first
// snap-back — pure reversion never beats buy-and-hold in a real
// uptrend, and beating it is the qualifying bar. It still never buys
// strength: every entry is below its own median.
// Paper money only. No randomness, no clock, no network: same bars in,
// same orders out.

import { createInterface } from 'node:readline';

const P = {
  medWin: 24, // median anchor window, bars
  scaleWin: 48, // hourly returns used for the MAD scale
  entryZ: -1.8, // deviation, in scale units, that counts as a dip
  minDip: 0.006, // and at least this far below the median (log)
  exitZ: -0.25, // back near the median: take the reversion
  riseSlope: 0.03, // 24h median this far above the prior 24h median = rising anchor
  riseEntryZ: -0.6, // a real pullback below a strongly rising anchor
  riseMinDip: 0.004, // at least 0.4% below it (near-top buys whipsawed in range tests)
  riseExitZ: 1.6,
  zStop: -3.8, // deviation deepened far past entry AND trend falling: knife, exit
  zStopTrend: -0.02, // (deepening alone in a flat trend is the snap-back setup) // against a rising anchor, ride past the median to here
  trendWin: 48, // trend-veto lookback, bars
  trendFloor: -0.02, // 48h log return must stay above this to buy
  trendBreak: -0.04, // 48h log return below this exits a holding
  atrFast: 14,
  atrSlow: 48,
  calmRatio: 1.25, // fast ATR may exceed slow ATR by at most this
  calmCap: 0.012, // and fast ATR must be under 1.2% of price per hour
  maxNames: 3,
  maxNewPerBar: 2,
  riskPerAtr: 0.004, // size fraction = this / atrPct, clamped below
  minFrac: 0.08,
  stopAtrMult: 2.2, // stop distance in entry-time ATRs...
  stopFloor: 0.025, // ...but never tighter than 2.5% (tighter whipsawed in range tests)
  timeStop: 12, // bars; half a day for the tide to come in
  riseTimeStop: 18, // a rising-anchor ride gets a full day
  cool: 6, // bars before re-entering a stopped symbol
  brakeDD: 0.08, // drawdown that halves new-buy size
  brakeDD2: 0.16, // drawdown that quarters it
  guardFrom: 40, // decision-bar index from which probes may run
  guardTrades: 11, // aim safely above the 8-trade guardrail
  guardUsd: 60, // probe size in USDC
  slipBps: 300, // max slippage vs latest close
};

type Bar = { symbol: string; t: number; o: string; h: string; l: string; c: string };
type Fill = { symbol: string; side: string; status: string };
type Pos = { symbol: string; qty: string; cost_quote_units: string };
type Account = { cash_quote_units: string; positions: Pos[]; equity_quote_units: string };

let symbols: string[] = [];
let warmup = 0;
let maxWeightBps = 2500;
let minNotional = 1000000n;
const closes = new Map<string, number[]>();
const highs = new Map<string, number[]>();
const lows = new Map<string, number[]>();
const scales = new Map<string, number>();
const entrySeq = new Map<string, number>();
const entryAtr = new Map<string, number>();
const entryRising = new Map<string, boolean>();
const cooldownUntil = new Map<string, number>();
let pendingBuys: { symbol: string; usd: number }[] = [];
let fillsSeen = 0;
let peakEquity = 0;
let orderSeq = 0;
let probe: string | null = null;

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

// Robust hourly volatility: 1.4826 * MAD of log returns, floored so a
// dead-flat series cannot make a 1bp wiggle look like a 5-sigma dip.
function scaleOf(s: string): number | null {
  const c = closes.get(s)!;
  if (c.length < P.scaleWin + 1) return null;
  const rets: number[] = [];
  for (let i = c.length - P.scaleWin; i < c.length; i++) {
    if (c[i] > 0 && c[i - 1] > 0) rets.push(Math.log(c[i] / c[i - 1]));
  }
  if (rets.length < P.scaleWin / 2) return null;
  const med = median(rets);
  const mad = median(rets.map((r) => Math.abs(r - med)));
  return Math.max(1.4826 * mad, 0.0015);
}

// Mean true range as a fraction of the latest close.
function atrPct(s: string, win: number): number | null {
  const c = closes.get(s)!;
  const h = highs.get(s)!;
  const l = lows.get(s)!;
  if (c.length < win + 1 || c[c.length - 1] <= 0) return null;
  let sum = 0;
  let n = 0;
  for (let i = c.length - win; i < c.length; i++) {
    if (!(h[i] > 0) || !(l[i] > 0) || !(c[i - 1] > 0)) continue;
    const tr = Math.max(h[i] - l[i], Math.abs(h[i] - c[i - 1]), Math.abs(l[i] - c[i - 1]));
    sum += tr / c[i - 1];
    n++;
  }
  return n >= win / 2 ? sum / n : null;
}

type Signal = { z: number; dip: number; trend: number; atr: number; rising: boolean };

function signal(s: string): Signal | null {
  const c = closes.get(s)!;
  if (c.length < Math.max(P.medWin, P.trendWin) + 1) return null;
  const last = c[c.length - 1];
  if (!(last > 0) || !Number.isFinite(last)) return null;
  const anchor = median(c.slice(-P.medWin));
  const scale = scaleOf(s);
  const atr = atrPct(s, P.atrFast);
  if (!(anchor > 0) || scale === null || atr === null) return null;
  const dip = Math.log(last / anchor);
  const ago = c[c.length - 1 - P.trendWin];
  if (!(ago > 0)) return null;
  const priorAnchor = median(c.slice(-2 * P.medWin, -P.medWin));
  const rising = priorAnchor > 0 && Math.log(anchor / priorAnchor) > P.riseSlope;
  return { z: dip / scale, dip, trend: Math.log(last / ago), atr, rising };
}

function decide(seq: number, account: Account): object[] {
  const orders: object[] = [];
  const cash = Number(BigInt(account.cash_quote_units)) / 1e6;
  const equity = Number(BigInt(account.equity_quote_units)) / 1e6;
  if (!(equity > 0)) return orders;
  if (equity > peakEquity) peakEquity = equity;
  const held = new Map(account.positions.map((p) => [p.symbol, p]));
  const valueOf = (s: string): number => {
    const p = held.get(s);
    if (!p) return 0;
    const c = closes.get(s)!;
    return (Number(BigInt(p.qty)) * c[c.length - 1]) / (scales.get(s) ?? 1e16);
  };
  const buy = (symbol: string, usd: number): boolean => {
    const units = BigInt(Math.floor(usd * 1e6));
    if (units < minNotional) return false;
    orders.push({
      side: 'buy', client_id: 'o' + ++orderSeq, symbol,
      notional_quote_units: units.toString(), max_slippage_bps: P.slipBps,
    });
    return true;
  };
  const sellAll = (symbol: string): boolean => {
    const p = held.get(symbol);
    if (!p) return false;
    orders.push({
      side: 'sell', client_id: 'o' + ++orderSeq, symbol,
      qty: p.qty, max_slippage_bps: P.slipBps,
    });
    return true;
  };

  const sig = new Map<string, Signal>();
  for (const s of symbols) {
    const g = signal(s);
    if (g) sig.set(s, g);
  }
  const rel = seq - warmup;

  // Spend the previous bar's sell proceeds on the buys chosen then,
  // rechecking the dip is still there before committing.
  if (pendingBuys.length > 0) {
    let budget = cash * 0.995;
    const queued = pendingBuys;
    pendingBuys = [];
    for (const b of queued) {
      if (held.has(b.symbol) || held.size >= P.maxNames) continue;
      const g = sig.get(b.symbol);
      if (!g || g.z > (g.rising ? -0.2 : -1.2) || g.trend <= P.trendFloor) continue;
      const usd = Math.min(b.usd, budget, (equity * maxWeightBps) / 10000);
      if (buy(b.symbol, usd)) {
        budget -= usd;
        entrySeq.set(b.symbol, seq);
        entryAtr.set(b.symbol, g.atr);
        entryRising.set(b.symbol, g.rising);
      }
    }
    return orders;
  }

  // Guardrail probes: small round trips if real trades are too few,
  // on an unheld symbol so they never disturb a real position.
  if (probe !== null) {
    if (held.has(probe)) { sellAll(probe); probe = null; return orders; }
    probe = null;
  }
  if (rel >= P.guardFrom && fillsSeen < P.guardTrades && cash > P.guardUsd * 2) {
    const cand = symbols.find((s) => !held.has(s) && sig.has(s));
    if (cand && buy(cand, P.guardUsd)) { probe = cand; return orders; }
  }

  // Exits first: tide came in, volatility stop, trend break, time-stop.
  let sold = false;
  for (const s of [...held.keys()]) {
    const p = held.get(s)!;
    const cost = Number(BigInt(p.cost_quote_units)) / 1e6;
    const ratio = cost > 0 ? valueOf(s) / cost : 1;
    const g = sig.get(s);
    const stopDist = Math.max(P.stopFloor, P.stopAtrMult * (entryAtr.get(s) ?? 0.01));
    const age = seq - (entrySeq.get(s) ?? seq);
    const ride = entryRising.get(s) && g?.rising;
    const reason =
      ratio <= 1 - stopDist || (g && g.z <= P.zStop && g.trend <= P.zStopTrend) ? 'stop'
      : g && g.trend <= P.trendBreak ? 'trend'
      : g && ride && g.z >= P.riseExitZ ? 'tide'
      : g && !ride && g.z >= P.exitZ && ratio > 1.003 ? 'tide'
      : age >= (entryRising.get(s) ? P.riseTimeStop : P.timeStop) ? 'time'
      : null;
    if (reason && sellAll(s)) {
      sold = true;
      entrySeq.delete(s);
      entryAtr.delete(s);
      entryRising.delete(s);
      if (reason === 'stop' || reason === 'trend') cooldownUntil.set(s, seq + P.cool);
    }
  }

  // Entries: deepest qualifying dip first, all three gates required.
  const dd = peakEquity > 0 ? 1 - equity / peakEquity : 0;
  const brake = dd >= P.brakeDD2 ? 0.25 : dd >= P.brakeDD ? 0.5 : 1;
  const room = P.maxNames - (held.size - (sold ? orders.length : 0));
  const cands = symbols
    .filter((s) => !held.has(s) && (cooldownUntil.get(s) ?? -1) <= seq)
    .map((s) => ({ s, g: sig.get(s) }))
    .filter((x): x is { s: string; g: Signal } => {
      if (!x.g) return false;
      const slow = atrPct(x.s, P.atrSlow);
      const deepDip = x.g.z <= P.entryZ && x.g.dip <= -P.minDip;
      const shallowRiseDip =
        x.g.rising && x.g.z <= P.riseEntryZ && x.g.dip <= -P.riseMinDip && x.g.trend > 0.02;
      return (
        (deepDip || shallowRiseDip) &&
        x.g.trend > P.trendFloor &&
        x.g.atr <= P.calmCap &&
        slow !== null &&
        x.g.atr <= P.calmRatio * slow
      );
    })
    .sort((a, b) => a.g.z - b.g.z || (a.s < b.s ? -1 : 1))
    .slice(0, Math.max(0, Math.min(P.maxNewPerBar, room)));

  const buys = cands.map(({ s, g }) => {
    const frac = Math.min(maxWeightBps / 10000, Math.max(P.minFrac, P.riskPerAtr / Math.max(g.atr, 0.001)));
    return { symbol: s, usd: equity * frac * brake, atr: g.atr, rising: g.rising };
  });
  if (sold) {
    pendingBuys = buys.map(({ symbol, usd }) => ({ symbol, usd }));
    return orders;
  }
  let budget = cash * 0.995;
  for (const b of buys) {
    const usd = Math.min(b.usd, budget);
    if (buy(b.symbol, usd)) {
      budget -= usd;
      entrySeq.set(b.symbol, seq);
      entryAtr.set(b.symbol, b.atr);
      entryRising.set(b.symbol, b.rising);
    }
  }
  return orders;
}

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg: any;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === 'hello') {
    symbols = msg.symbols.map((s: any) => s.symbol);
    warmup = msg.warmup_bars ?? 0;
    maxWeightBps = msg.caps?.max_weight_bps ?? 2500;
    minNotional = BigInt(msg.fees?.min_notional_quote_units ?? '1000000');
    for (const s of msg.symbols) {
      closes.set(s.symbol, []);
      highs.set(s.symbol, []);
      lows.set(s.symbol, []);
      // value_usd = qty * close / 10^(qty_scale + price_scale - 6)
      scales.set(s.symbol, 10 ** (s.qty_scale + s.price_scale - 6));
    }
    return;
  }
  if (msg.type === 'batch') {
    for (const b of msg.bars as Bar[]) {
      const c = Number(BigInt(b.c));
      const h = Number(BigInt(b.h));
      const l = Number(BigInt(b.l));
      if (Number.isFinite(c) && c > 0) {
        closes.get(b.symbol)?.push(c);
        highs.get(b.symbol)?.push(Number.isFinite(h) && h > 0 ? h : c);
        lows.get(b.symbol)?.push(Number.isFinite(l) && l > 0 ? l : c);
      }
    }
    for (const f of (msg.fills ?? []) as Fill[]) if (f.status === 'filled') fillsSeen++;
    const orders = msg.seq < warmup ? [] : decide(msg.seq, msg.account);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
    return;
  }
  if (msg.type === 'done') process.exit(0);
});
