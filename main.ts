// Washout Green-Hour Rider — hourly Solana paper bot.
// Idea: in a 72h window the paid tail comes from buying capitulation, not
// from holding beta. Enter only after a washout (deep 6h/24h drop) AND the
// first non-red hour, at near-max weight, with a tight stop, a fixed take
// profit and a 24h time stop. Cash otherwise. Small guardrail probes late
// in the window guarantee the minimum trade count if no washout appears.
import { createInterface } from "node:readline";

type Sym = { symbol: string; price_scale: number; qty_scale: number };
type Bar = { symbol: string; o: string; c: string };
type Pos = { symbol: string; qty: string; cost_quote_units: string };
type Order =
  | { side: "buy"; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: "sell"; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

const WASH24 = -0.05; // 24h return at/below this = washout
const WASH6 = -0.022; // or a sharp 6h drop
const DIP_MIN = 0.015; // weighted dip score floor
const SIZE = 0.24; // fraction of equity per entry (cap is 0.25)
const TAKE_PROFIT = 0.035;
const STOP_LOSS = -0.012;
const MAX_HOLD = 24; // bars
const TRAIL_ARM = 0.01; // arm trailing exit above +1%
const TRAIL_DROP = -0.015; // exit if 3h return falls this far while armed

let symbols: Sym[] = [];
const scaleOf = new Map<string, Sym>();
const closes = new Map<string, number[]>();
const heldSince = new Map<string, number>();
const probeAt = new Map<string, number>();
const entryPxOf = new Map<string, number>();
let peakEquity = 0;
let fillsSeen = 0;
let warmupBars = 0;
let orderSeq = 0;

function ret(sym: string, k: number): number {
  const c = closes.get(sym) ?? [];
  if (c.length < 2) return 0;
  const j = Math.max(0, c.length - 1 - k);
  return c[c.length - 1] / c[j] - 1;
}

function decide(seq: number, bars: Bar[], cashUnits: number, equityUnits: number, positions: Pos[]): Order[] {
  const orders: Order[] = [];
  const equity = equityUnits / 1e6;
  const cash = cashUnits / 1e6;
  if (equity > peakEquity) peakEquity = equity;
  const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

  const priceOf = new Map<string, number>();
  for (const b of bars) {
    const s = scaleOf.get(b.symbol);
    if (s) priceOf.set(b.symbol, Number(b.c) / 10 ** s.price_scale);
  }
  const posOf = new Map<string, Pos>();
  for (const p of positions) posOf.set(p.symbol, p);

  // breadth of the selloff, for the crash guard
  let red24 = 0;
  for (const s of symbols) if (ret(s.symbol, 24) < 0) red24++;
  const breadth = symbols.length ? red24 / symbols.length : 0;
  const mkt24 = symbols.length
    ? symbols.reduce((a, s) => a + ret(s.symbol, 24), 0) / symbols.length
    : 0;

  // exits first
  for (const p of positions) {
    const s = scaleOf.get(p.symbol);
    const px = priceOf.get(p.symbol);
    if (!s || !px) continue;
    const qty = Number(p.qty) / 10 ** s.qty_scale;
    if (qty * px < 1) continue;
    if (!heldSince.has(p.symbol)) heldSince.set(p.symbol, seq);
    const age = seq - (heldSince.get(p.symbol) ?? seq);
    const entryPx = entryPxOf.get(p.symbol) ?? (qty > 0 ? Number(p.cost_quote_units) / 1e6 / qty : px);
    const gain = entryPx > 0 ? px / entryPx - 1 : 0;
    const probeAge = probeAt.has(p.symbol) ? seq - (probeAt.get(p.symbol) ?? seq) : -1;
    const exit =
      gain >= TAKE_PROFIT ||
      gain <= STOP_LOSS ||
      age >= MAX_HOLD ||
      (gain > TRAIL_ARM && ret(p.symbol, 3) <= TRAIL_DROP) ||
      (probeAge >= 4 && gain <= 0.01) ||
      drawdown >= 0.2;
    if (exit) {
      orders.push({ side: "sell", client_id: `x${orderSeq++}`, symbol: p.symbol, qty: p.qty, max_slippage_bps: 300 });
      heldSince.delete(p.symbol);
      entryPxOf.delete(p.symbol);
      probeAt.delete(p.symbol);
    }
  }

  // entries: rank washout candidates by dip score, strongest first
  if (drawdown < 0.2 && seq >= 2) {
    const sizeScale = drawdown >= 0.12 ? 0.5 : 1;
    const cands: { sym: string; score: number }[] = [];
    for (const s of symbols) {
      if (posOf.has(s.symbol)) continue;
      const r1 = ret(s.symbol, 1);
      const r6 = ret(s.symbol, 6);
      const r12 = ret(s.symbol, 12);
      const r24 = ret(s.symbol, 24);
      const dip = -(0.5 * r6 + 0.3 * r12 + 1.2 * r24);
      const washout = r24 <= WASH24 || r6 <= WASH6;
      if (!washout || dip < DIP_MIN) continue;
      if (r1 < 0) continue; // wait for the first non-red hour
      if (breadth >= 0.99 && mkt24 <= -0.08 && r1 < 0) continue;
      cands.push({ sym: s.symbol, score: dip });
    }
    cands.sort((a, b) => b.score - a.score);
    let budget = Math.min(cash * 0.98, equity * 0.98);
    for (const c of cands) {
      const notional = Math.min(SIZE * sizeScale * equity, budget);
      if (notional < 50) break;
      orders.push({
        side: "buy",
        client_id: `b${orderSeq++}`,
        symbol: c.sym,
        notional_quote_units: String(Math.floor(notional * 1e6)),
        max_slippage_bps: 300,
      });
      budget -= notional;
      const px = priceOf.get(c.sym);
      if (px) entryPxOf.set(c.sym, px);
      heldSince.set(c.sym, seq);
    }
  }

  // guardrail probes: if the window stayed calm, still clear 8 trades
  if (seq - warmupBars >= 56 && fillsSeen + orders.length < 9 && drawdown < 0.15) {
    const ranked = symbols
      .filter((s) => !posOf.has(s.symbol) && !probeAt.has(s.symbol))
      .sort((a, b) => ret(a.symbol, 24) - ret(b.symbol, 24));
    let budget = cash * 0.9;
    for (const s of ranked.slice(0, 4)) {
      const notional = Math.min(0.02 * equity, budget);
      if (notional < 20) break;
      orders.push({
        side: "buy",
        client_id: `p${orderSeq++}`,
        symbol: s.symbol,
        notional_quote_units: String(Math.floor(notional * 1e6)),
        max_slippage_bps: 300,
      });
      probeAt.set(s.symbol, seq);
      budget -= notional;
      const px = priceOf.get(c.sym);
      if (px) entryPxOf.set(c.sym, px);
      heldSince.set(c.sym, seq);
    }
  }

  return orders.slice(0, 16);
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "hello") {
    symbols = msg.symbols as Sym[];
    warmupBars = typeof msg.warmup_bars === "number" ? msg.warmup_bars : 0;
    for (const s of symbols) {
      scaleOf.set(s.symbol, s);
      closes.set(s.symbol, []);
    }
    return;
  }
  if (msg.type === "done") return;
  if (msg.type !== "batch") return;
  for (const b of msg.bars as Bar[]) {
    const s = scaleOf.get(b.symbol);
    if (!s) continue;
    const arr = closes.get(b.symbol) ?? [];
    arr.push(Number(b.c) / 10 ** s.price_scale);
    closes.set(b.symbol, arr);
  }
  fillsSeen += Array.isArray(msg.fills) ? msg.fills.length : 0;
  const warmup = typeof msg.seq === "number" && msg.seq < warmupBars;
  const orders = warmup
    ? []
    : decide(
        msg.seq,
        msg.bars as Bar[],
        Number(msg.account.cash_quote_units),
        Number(msg.account.equity_quote_units),
        msg.account.positions as Pos[],
      );
  process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
});
