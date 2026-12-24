// SPDX-License-Identifier: MIT
// Pump.fun 6H Paper Sprint (Dec 24 Alpha) entry: ranked second wave, tiny tickets, paced guardrail.
//
// Protocol agent-fun/replay/v2: hello, then one batch line in and exactly one reply line out
// per batch echoing seq, then done. Self contained, no imports, network, files, clock or
// randomness, so two runs on the same stream produce byte identical replies.
//
// Economics that shape the strategy: curve fees are about 95 + 30 bps per side plus a fixed
// transaction fee per order, so a round trip starts roughly 2.5% underwater before price moves.
// Most bonding curve coins decay after their first burst. The guardrail needs a round trip of
// at least 0.01 SOL on at least 20 distinct coins with drawdown at most 50%, and a prize needs
// net PnL above zero after every fee. Trade count is therefore a quota to fill cheaply, not a
// goal to maximise, and every extra trade past a safe buffer is expected fee drag.
//
// Two lanes share the five position slots:
//  Core: a broad, still rising second wave. Real reserves 2.5 to 18 SOL (the 1% order cap then
//        allows a guardrail ticket with headroom), age 200 to 4500 slots, at least 18 distinct
//        buyers, sells at most 25% of lifetime volume, no single buy above 35% of buy volume,
//        and at least 1 SOL of net buying across at least 6 buy trades in the last 600 slots
//        with buy trades outnumbering sell trades there. Stake is the order cap, at most
//        0.04 SOL. Exits at +38% take profit, -18% stop, a trailing exit once a +20% peak
//        gives back 12 points, a 3600 slot time stop, or 1000 slots without a trade while
//        underwater.
//  Pacer: only while completed plus open round trips lag the pace needed for 26 trips over an
//        assumed 60000 slot window. Weaker filters (reserves from 1.35 SOL, 5 buyers, sell
//        share at most 45%, positive recent net buying) at 0.013 to 0.016 SOL, with tighter
//        exits (+25% / -15% / 2000 slots). It buys guardrail progress at minimum stake.
// Candidates in a batch are ranked by a deterministic score (recent net flow relative to
// reserves, plus buyer breadth) and at most two buys go out per batch, so one hot slot cannot
// fill the whole book with correlated entries. One filled entry per mint ever, never add,
// always sell the whole position. A rejected or failed buy may be retried once on a later
// signal. Entries stop once 32 round trips are done or open. In flight buy stakes and their
// transaction fees are reserved against cash, pending buys count against the position cap,
// and failed or rejected sells retry after a 40 slot backoff. Curve completion and end of
// data flattening belong to the harness.

const SOL = 1000000000n;
const MIN_TICKET = 13000000n; // 0.013 SOL, clears the 0.01 round trip floor after fees
const CORE_MAX_STAKE = 40000000n; // 0.04 SOL
const PACER_MAX_STAKE = 16000000n; // 0.016 SOL
const BUY_SLIPPAGE_BPS = 700;
const SELL_SLIPPAGE_BPS = 1500;
const RECENT_SLOTS = 600;
const TARGET_TRIPS = 26;
const STOP_TRIPS = 32;
const WINDOW_SLOTS = 54000; // about 6 hours at the usual slot rate, pacing only
const LATE_SLOTS = 50000; // past here only guardrail-critical entries, at pacer stake
const MAX_BUYS_PER_BATCH = 2;

const coins = new Map();
const held = new Map();
const pendingBuys = new Map(); // mint -> stake sent, fill not yet reported
const boughtBig = new Set();
const soldAfterBuy = new Set();
let maxOpen = 5;
let maxOrders = 16;
let orderBps = 100n;
let txFee = 105000n;
let cash = 10n * SOL;
let firstSlot = -1;
let orderSeq = 0;
let tripsDone = 0;

function asBig(v) {
  if (typeof v === "string" && /^[0-9]+$/.test(v)) return BigInt(v);
  if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) return BigInt(v);
  return 0n;
}
function asNum(v) {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}
function asStr(v) {
  return typeof v === "string" ? v : "";
}

function coinFor(mint, slot) {
  let c = coins.get(mint);
  if (!c) {
    c = {
      createdSlot: slot,
      buyers: new Set(),
      buyVol: 0n,
      sellVol: 0n,
      largestBuy: 0n,
      flow: [], // recent {slot, net, isBuy}
      recentNet: 0n,
      recentBuys: 0,
      recentSells: 0,
      price: 0,
      realReserve: 0n,
      lastTradeSlot: slot,
      complete: false,
      attempts: 0,
      filled: false,
    };
    coins.set(mint, c);
  }
  return c;
}

function onHello(msg) {
  const caps = msg.caps && typeof msg.caps === "object" ? msg.caps : {};
  maxOpen = asNum(caps.max_open_positions) || 5;
  maxOrders = asNum(caps.max_orders_per_batch) || 16;
  orderBps = BigInt(asNum(caps.max_order_bps_of_real_reserve) || 100);
  const fees = msg.fees && typeof msg.fees === "object" ? msg.fees : {};
  txFee = asBig(fees.base_fee_lamports) + asBig(fees.priority_fee_lamports);
  const capital = msg.capital && typeof msg.capital === "object" ? msg.capital : {};
  if (asBig(capital.lamports) > 0n) cash = asBig(capital.lamports);
}

function pruneFlow(c, slot) {
  while (c.flow.length && c.flow[0].slot < slot - RECENT_SLOTS) {
    const old = c.flow.shift();
    c.recentNet -= old.net;
    if (old.isBuy) c.recentBuys -= 1;
    else c.recentSells -= 1;
  }
}

function onBatch(msg) {
  const slot = asNum(msg.slot);
  if (firstSlot < 0) firstSlot = slot;
  const orders = [];

  // Fills first: pending bookkeeping, retry allowance, round trip counting.
  const fills = Array.isArray(msg.fills) ? msg.fills : [];
  for (const fill of fills) {
    const mint = asStr(fill.mint);
    if (!mint) continue;
    if (fill.side === "buy") pendingBuys.delete(mint);
    if (fill.status !== "filled") {
      const h = held.get(mint);
      if (h && fill.side === "sell") h.sellPending = false;
      // A buy that never filled did not use the mint up. Drop the provisional holding so a
      // later, still valid signal can retry once (attempts cap below).
      if (fill.side === "buy" && h && !boughtBig.has(mint)) held.delete(mint);
      continue;
    }
    if (fill.side === "buy") {
      const c = coins.get(mint);
      if (c) c.filled = true;
      if (asBig(fill.quote_lamports) >= 10000000n) boughtBig.add(mint);
    }
    if (fill.side === "sell" && boughtBig.has(mint) && !soldAfterBuy.has(mint)) {
      soldAfterBuy.add(mint);
      tripsDone += 1;
    }
  }

  // Account is authoritative for cash and positions.
  const account = msg.account && typeof msg.account === "object" ? msg.account : {};
  cash = asBig(account.cash_lamports);
  const positions = new Map();
  if (Array.isArray(account.positions)) {
    for (const p of account.positions) {
      const tokens = asBig(p.token_amount);
      if (tokens > 0n) positions.set(asStr(p.mint), { tokens, cost: asBig(p.cost_lamports) });
    }
  }
  for (const mint of [...held.keys()]) {
    if (!positions.has(mint) && !pendingBuys.has(mint)) held.delete(mint);
  }
  for (const mint of positions.keys()) {
    if (!held.has(mint)) {
      held.set(mint, { entrySlot: slot, peak: 0, lane: "core", sellPending: false, lastSellSlot: -1000000 });
    }
  }

  // Marks, then events: reserves, price and flow statistics.
  function applyReserves(mint, vq, vt, rq) {
    const c = coinFor(mint, slot);
    const vToken = asBig(vt);
    if (vToken > 0n && asBig(vq) > 0n) c.price = Number(asBig(vq)) / Number(vToken);
    c.realReserve = asBig(rq);
    return c;
  }
  if (Array.isArray(msg.marks)) {
    for (const m of msg.marks) {
      const mint = asStr(m.mint);
      if (mint) applyReserves(mint, m.virtual_quote_reserves, m.virtual_token_reserves, m.real_quote_reserves);
    }
  }
  const touched = [];
  const touchedSet = new Set();
  const events = Array.isArray(msg.events) ? msg.events : [];
  for (const e of events) {
    const mint = asStr(e.mint);
    if (!mint) continue;
    if (e.event === "CreateEvent") {
      const c = applyReserves(mint, e.virtual_quote_reserves, e.virtual_token_reserves, 0n);
      c.createdSlot = slot;
      c.lastTradeSlot = slot;
    } else if (e.event === "CompleteEvent") {
      coinFor(mint, slot).complete = true;
    } else if (e.event === "TradeEvent") {
      const c = applyReserves(mint, e.virtual_quote_reserves, e.virtual_token_reserves, e.real_quote_reserves);
      const amt = asBig(e.quote_amount) || asBig(e.sol_amount);
      const isBuy = e.is_buy === true;
      if (isBuy) {
        if (c.buyers.size < 64) c.buyers.add(asStr(e.user)); // breadth past 64 changes no filter
        c.buyVol += amt;
        if (amt > c.largestBuy) c.largestBuy = amt;
        c.recentBuys += 1;
      } else {
        c.sellVol += amt;
        c.recentSells += 1;
      }
      const net = isBuy ? amt : -amt;
      c.flow.push({ slot, net, isBuy });
      c.recentNet += net;
      c.lastTradeSlot = slot;
      pruneFlow(c, slot);
      if (!touchedSet.has(mint)) {
        touchedSet.add(mint);
        touched.push(mint);
      }
    }
  }

  // Exits before entries, so a freed slot is visible to pacing in the same batch.
  for (const [mint, pos] of positions) {
    if (orders.length >= maxOrders) break;
    const h = held.get(mint);
    const c = coins.get(mint);
    if (!h || !c || c.complete || h.sellPending || pos.tokens === 0n) continue;
    if (c.price <= 0 || pos.cost === 0n) continue; // no mark yet: return would read as -100%
    if (slot - h.lastSellSlot < 40) continue;
    const ret = (c.price * Number(pos.tokens)) / Number(pos.cost) - 1;
    if (ret > h.peak) h.peak = ret;
    const core = h.lane === "core";
    const tp = core ? 0.38 : 0.25;
    const sl = core ? -0.18 : -0.15;
    const maxHold = core ? 3600 : 2000;
    const trail = h.peak >= 0.2 && ret <= h.peak - 0.12;
    const stale = slot - c.lastTradeSlot >= 1000 && ret < 0;
    if (ret >= tp || ret <= sl || slot - h.entrySlot >= maxHold || trail || stale) {
      orders.push({
        side: "sell",
        client_id: "o" + ++orderSeq,
        mint,
        token_amount: pos.tokens.toString(),
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      h.sellPending = true;
      h.lastSellSlot = slot;
    }
  }

  // Entries.
  const committed = new Set([...positions.keys(), ...pendingBuys.keys()]);
  let slotsFree = maxOpen - committed.size;
  const inFlight = tripsDone + committed.size;
  if (slotsFree <= 0 || inFlight >= STOP_TRIPS || orders.length >= maxOrders) return orders;

  const elapsed = Math.max(0, slot - firstSlot);
  const expectedByNow = (TARGET_TRIPS * elapsed) / WINDOW_SLOTS;
  const behindPace =
    inFlight < expectedByNow - 1 || (elapsed > WINDOW_SLOTS * 0.55 && inFlight < TARGET_TRIPS);
  // Late in the window a fresh position may only exit via end of data flattening, so past
  // LATE_SLOTS enter only while the guardrail itself is still at risk, and at pacer stake.
  const late = elapsed > LATE_SLOTS;
  if (late && inFlight >= 22) return orders;

  let freeCash = cash;
  for (const stake of pendingBuys.values()) freeCash -= stake + txFee;

  const candidates = [];
  for (const mint of touched) {
    const c = coins.get(mint);
    if (!c || c.complete || c.filled || c.attempts >= 2) continue;
    if (positions.has(mint) || pendingBuys.has(mint)) continue;
    pruneFlow(c, slot);
    const age = slot - c.createdSlot;
    const totalVol = c.buyVol + c.sellVol;
    if (totalVol === 0n || c.buyVol === 0n) continue;
    const sellShare = Number(c.sellVol) / Number(totalVol);
    const whaleShare = Number(c.largestBuy) / Number(c.buyVol);
    const cap = (c.realReserve * orderBps) / 10000n;
    if (cap < MIN_TICKET) continue;

    const coreOk =
      c.realReserve >= 2500000000n &&
      c.realReserve <= 18n * SOL &&
      age >= 200 &&
      age <= 4500 &&
      c.buyers.size >= 18 &&
      sellShare <= 0.25 &&
      whaleShare <= 0.35 &&
      c.recentNet >= SOL &&
      c.recentBuys >= 6 &&
      c.recentBuys > c.recentSells;
    const pacerOk =
      behindPace &&
      c.realReserve >= 1350000000n &&
      c.realReserve <= 18n * SOL &&
      age >= 60 &&
      age <= 7000 &&
      c.buyers.size >= 5 &&
      sellShare <= 0.45 &&
      c.recentNet > 0n &&
      c.recentBuys >= 3;
    if (!coreOk && !pacerOk) continue;

    const lane = coreOk ? "core" : "pacer";
    const ceiling = coreOk && !late ? CORE_MAX_STAKE : PACER_MAX_STAKE;
    const stake = cap < ceiling ? cap : ceiling;
    if (stake < MIN_TICKET) continue;
    // Score: recent net flow per SOL of reserve, breadth as a tie shaping term. Core lane
    // always outranks pacer lane in the same batch.
    const flowRatio = Number(c.recentNet) / Number(c.realReserve);
    const score = (coreOk ? 1000 : 0) + flowRatio * 100 + Math.min(c.buyers.size, 60) / 10 - sellShare * 5;
    candidates.push({ mint, lane, stake, score });
  }
  // Deterministic order: score descending, mint ascending as the tie break.
  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0));

  let buysSent = 0;
  for (const cand of candidates) {
    if (buysSent >= MAX_BUYS_PER_BATCH || slotsFree <= 0 || orders.length >= maxOrders) break;
    if (inFlight + buysSent >= STOP_TRIPS) break;
    if (freeCash < cand.stake + txFee) continue;
    orders.push({
      side: "buy",
      client_id: "o" + ++orderSeq,
      mint: cand.mint,
      quote_lamports: cand.stake.toString(),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    const c = coins.get(cand.mint);
    c.attempts += 1;
    pendingBuys.set(cand.mint, cand.stake);
    held.set(cand.mint, {
      entrySlot: slot,
      peak: 0,
      lane: cand.lane,
      sellPending: false,
      lastSellSlot: -1000000,
    });
    freeCash -= cand.stake + txFee;
    slotsFree -= 1;
    buysSent += 1;
  }
  return orders;
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let nl = buffer.indexOf("\n");
  while (nl >= 0) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    nl = buffer.indexOf("\n");
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (msg.type === "hello") onHello(msg);
    else if (msg.type === "batch") {
      const orders = onBatch(msg);
      process.stdout.write(JSON.stringify({ type: "reply", seq: asNum(msg.seq), orders }) + "\n");
    } else if (msg.type === "done") {
      process.exit(0);
    }
  }
});
