// Dec 25 Pump.fun paper sprint entry. Protocol: agent-fun/replay/v2.
// One hello line, then one batch per slot; answer each batch with one
// reply line of orders. Fully deterministic: decisions depend only on
// the events, marks, fills and account state the harness sends.

const MIN_LEG = 12_000_000n; // just above the 0.01 SOL round-trip leg
const OPEN_TICKET = 320_000_000n; // 0.32 SOL opening buy, reserve cap may cut it
const ADD_TICKET = 320_000_000n; // single add-on of the same size
const CROSS = 2.9; // enter on a fresh cross of 2.9x creation price
const ADD_CROSS = 4.8; // add on a fresh cross of 4.8x while green
const NEED_BUYERS = 5; // distinct buyers before trusting the move
const CHASE_LIMIT = 4.2; // a vertical jump past this is chasing, skip
const MAX_AGE = 320; // slots after creation for a main entry
const TP = 0.26;
const SL = -0.085;
const TIME_STOP = 140;
const STALE = 55;
const WINDOW = 54_000;
const GOAL = 20;
const BUY_SLIP = 2500;
const SELL_SLIP = 8000;

interface Token {
  mint: string;
  born: number | null;
  birth: number;
  prev: number;
  ratio: number;
  vq: bigint;
  vt: bigint;
  rq: bigint;
  buyers: Set<string>;
  lastTrade: number;
  done: boolean;
  tries: number;
  retryTo: number;
  entered: number;
  added: boolean;
  peak: number;
  peakAt: number;
  crossedAt: number;
  addCrossedAt: number;
}

interface Pos {
  tokens: bigint;
  cost: bigint;
}

interface Pend {
  mint: string;
  side: string;
  amount: bigint;
}

const tokens = new Map<string, Token>();
const used = new Set<string>();
const book = new Map<string, Pos>();
const pend = new Map<string, Pend>();
let cash = 0n;
let capOpen = 5;
let capOrders = 16;
let capBps = 100;
let fee = 105_000n;
let startSlot = -1;
let seqNo = 0;
let filled = 0;

function px(vq: bigint, vt: bigint): number {
  return vt === 0n ? 0 : Number(vq) / Number(vt);
}

function tokenFor(mint: string): Token {
  let t = tokens.get(mint);
  if (!t) {
    t = {
      mint, born: null, birth: 0, prev: 0, ratio: 0,
      vq: 0n, vt: 0n, rq: 0n, buyers: new Set<string>(),
      lastTrade: -1, done: false, tries: 0, retryTo: -1,
      entered: -1, added: false, peak: -1, peakAt: -1,
      crossedAt: -1, addCrossedAt: -1,
    };
    tokens.set(mint, t);
  }
  return t;
}

function reratio(t: Token): void {
  if (t.birth <= 0) return;
  const now = px(t.vq, t.vt);
  if (now > 0) t.ratio = now / t.birth;
}

function sellValue(t: Token, p: Pos): number {
  if (t.vt === 0n || p.tokens === 0n) return 0;
  const share = Number(p.tokens) / Number(t.vt + p.tokens);
  return Number(t.vq) * share * 0.9875;
}

function pnl(t: Token, p: Pos): number {
  return p.cost === 0n ? 0 : sellValue(t, p) / Number(p.cost) - 1;
}

function cap(t: Token): bigint {
  return (t.rq * BigInt(capBps)) / 10_000n;
}

function free(): bigint {
  let f = cash;
  for (const o of pend.values()) {
    f -= fee;
    if (o.side === 'buy') f -= o.amount;
  }
  return f;
}

function committed(): number {
  const s = new Set<string>(book.keys());
  for (const o of pend.values()) if (o.side === 'buy') s.add(o.mint);
  return s.size;
}

function waiting(mint: string, side: string): boolean {
  for (const o of pend.values()) if (o.mint === mint && o.side === side) return true;
  return false;
}

// Behind the 20-coin pace? Relax the entry bar in tiers with smaller
// tickets so the guardrail is met without staking the book on fillers.
function tier(slot: number): { ratio: number; buyers: number; size: bigint } | null {
  if (startSlot < 0) return null;
  const elapsed = slot - startSlot;
  if (elapsed < 6000) return null;
  const expected = Math.min(GOAL, (GOAL * elapsed) / WINDOW);
  const deficit = expected - filled;
  if (deficit >= 6) return { ratio: 1.3, buyers: 3, size: 45_000_000n };
  if (deficit >= 4) return { ratio: 1.65, buyers: 3, size: 65_000_000n };
  if (deficit >= 2.5) return { ratio: 2.0, buyers: 4, size: 95_000_000n };
  if (deficit >= 1.2) return { ratio: 2.45, buyers: 4, size: 130_000_000n };
  return null;
}

interface Out {
  side: string;
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

function decide(slot: number, touched: Set<string>): Out[] {
  const orders: Out[] = [];
  const send = (o: Out, amount: bigint): void => {
    orders.push(o);
    pend.set(o.client_id, { mint: o.mint, side: o.side, amount });
  };
  const id = (): string => `d${++seqNo}`;

  // Exits first to free room under the open-position cap.
  for (const [mint, p] of book) {
    if (orders.length >= capOrders) break;
    const t = tokens.get(mint);
    if (!t || t.done || waiting(mint, 'sell')) continue;
    const r = pnl(t, p);
    if (r > t.peak) {
      t.peak = r;
      t.peakAt = slot;
    }
    const held = t.entered >= 0 ? slot - t.entered : 0;
    const stale =
      held >= STALE &&
      ((r <= 0.03 && t.peak < 0.08 && slot - t.peakAt >= 45) ||
        slot - t.lastTrade >= STALE);
    if (r >= TP || r <= SL || held >= TIME_STOP || stale) {
      send({ side: 'sell', client_id: id(), mint, token_amount: p.tokens.toString(), max_slippage_bps: SELL_SLIP }, p.tokens);
    }
  }

  // One add-on: fresh 4.8x cross while the position is in profit.
  for (const mint of touched) {
    if (orders.length >= capOrders) break;
    const t = tokens.get(mint);
    const p = book.get(mint);
    if (!t || !p || t.done || t.added) continue;
    if (waiting(mint, 'buy') || waiting(mint, 'sell')) continue;
    if (t.addCrossedAt !== slot || t.ratio < ADD_CROSS) continue;
    if (pnl(t, p) <= 0) continue;
    let size = ADD_TICKET;
    if (size > cap(t)) size = cap(t);
    if (size < MIN_LEG || size + fee > free()) continue;
    t.added = true;
    send({ side: 'buy', client_id: id(), mint, quote_lamports: size.toString(), max_slippage_bps: BUY_SLIP }, size);
  }

  // Entries: main cross signal, or a filler tier when behind pace.
  const tr = tier(slot);
  const cands: { t: Token; size: bigint; score: number }[] = [];
  for (const mint of touched) {
    const t = tokens.get(mint);
    if (!t || t.done || t.birth <= 0 || t.born === null) continue;
    if (used.has(mint) || book.has(mint) || waiting(mint, 'buy')) continue;
    const age = slot - t.born;
    let size: bigint | null = null;
    const fresh = t.crossedAt === slot && t.ratio >= CROSS;
    const retry = t.tries > 0 && t.tries < 2 && slot <= t.retryTo;
    if ((fresh || retry) && t.ratio <= CHASE_LIMIT && age <= MAX_AGE && t.buyers.size >= NEED_BUYERS) {
      size = OPEN_TICKET;
    } else if (
      tr !== null &&
      t.ratio >= tr.ratio &&
      t.ratio <= tr.ratio * 2.2 &&
      t.ratio >= t.prev &&
      age <= 2400 &&
      t.buyers.size >= tr.buyers
    ) {
      size = tr.size;
    }
    if (size === null) continue;
    if (size > cap(t)) size = cap(t);
    if (size < MIN_LEG) continue;
    cands.push({ t, size, score: t.ratio * 100 + t.buyers.size });
  }
  cands.sort((a, b) => a.score - b.score || (a.t.mint < b.t.mint ? -1 : 1));
  for (const { t, size } of cands) {
    if (orders.length >= capOrders) break;
    if (committed() >= capOpen) break;
    if (size + fee > free()) continue;
    t.tries += 1;
    used.add(t.mint);
    send({ side: 'buy', client_id: id(), mint: t.mint, quote_lamports: size.toString(), max_slippage_bps: BUY_SLIP }, size);
  }
  return orders;
}

function applyFills(fills: any[], slot: number): void {
  for (const f of fills) {
    const mine = pend.get(f.client_id);
    pend.delete(f.client_id);
    const t = tokens.get(f.mint);
    if (f.side === 'buy' && f.status === 'filled') {
      if (BigInt(f.quote_lamports) >= 10_000_000n && mine && t && t.entered < 0) filled += 1;
      if (t && t.entered < 0) {
        t.entered = slot;
        t.peakAt = slot;
      }
    } else if (f.side === 'buy' && f.status !== 'filled' && t) {
      if (!book.has(f.mint) && t.entered < 0) {
        used.delete(f.mint);
        t.retryTo = slot + 30;
      } else {
        t.added = false;
      }
    }
  }
}

function applyAccount(account: any): void {
  cash = BigInt(account.cash_lamports);
  book.clear();
  for (const p of account.positions) {
    const tk = BigInt(p.token_amount);
    if (tk > 0n) book.set(p.mint, { tokens: tk, cost: BigInt(p.cost_lamports) });
  }
}

function prune(slot: number): void {
  if (tokens.size < 4000) return;
  for (const [mint, t] of tokens) {
    if (book.has(mint) || waiting(mint, 'buy') || waiting(mint, 'sell')) continue;
    if (t.born !== null && slot - t.born > 6000) tokens.delete(mint);
  }
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buffer += chunk;
  let nl = buffer.indexOf('\n');
  while (nl >= 0) {
    const line = buffer.slice(0, nl);
    buffer = buffer.slice(nl + 1);
    nl = buffer.indexOf('\n');
    if (line.trim() === '') continue;
    const msg = JSON.parse(line);
    if (msg.type === 'hello') {
      capOpen = msg.caps.max_open_positions;
      capOrders = msg.caps.max_orders_per_batch;
      capBps = msg.caps.max_order_bps_of_real_reserve;
      fee = BigInt(msg.fees.base_fee_lamports) + BigInt(msg.fees.priority_fee_lamports);
      cash = BigInt(msg.capital.lamports);
    } else if (msg.type === 'batch') {
      const slot: number = msg.slot;
      if (startSlot < 0) startSlot = slot;
      applyFills(msg.fills, slot);
      applyAccount(msg.account);
      for (const mark of msg.marks) {
        const t = tokenFor(mark.mint);
        t.prev = t.ratio;
        t.vq = BigInt(mark.virtual_quote_reserves);
        t.vt = BigInt(mark.virtual_token_reserves);
        t.rq = BigInt(mark.real_quote_reserves);
        reratio(t);
      }
      const touched = new Set<string>();
      for (const e of msg.events) {
        if (e.event === 'CreateEvent') {
          const t = tokenFor(e.mint);
          t.born = e.slot;
          t.vq = BigInt(e.virtual_quote_reserves);
          t.vt = BigInt(e.virtual_token_reserves);
          t.rq = 0n;
          t.birth = px(t.vq, t.vt);
          t.ratio = 1;
          t.prev = 1;
          t.lastTrade = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tokenFor(e.mint);
          t.prev = t.ratio;
          t.vq = BigInt(e.virtual_quote_reserves);
          t.vt = BigInt(e.virtual_token_reserves);
          t.rq = BigInt(e.real_quote_reserves);
          t.lastTrade = e.slot;
          if (e.is_buy && t.buyers.size < 25) t.buyers.add(e.user);
          const before = t.ratio;
          reratio(t);
          if (before < CROSS && t.ratio >= CROSS) t.crossedAt = slot;
          if (before < ADD_CROSS && t.ratio >= ADD_CROSS) t.addCrossedAt = slot;
          touched.add(e.mint);
        } else if (e.event === 'CompleteEvent') {
          tokenFor(e.mint).done = true;
        }
      }
      const orders = decide(slot, touched);
      process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
      prune(slot);
    } else if (msg.type === 'done') {
      process.exit(0);
    }
  }
});
