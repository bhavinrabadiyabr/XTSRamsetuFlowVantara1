/**
 * TASF v1.0 / Trident Lion flip desk for NIFTY and SENSEX weekly options.
 * Answer only from these rules. Do not invent extra entries, hedges, or exits.
 *
 * NIFTY lot 65. SENSEX lot 20. Default 2 lots.
 * Sell qty = lots × lot size. Flip buy = that × 2. Fresh long = flip buy − short qty.
 * Product NRML. Orders are market IOC. A non-positive price is not a quote.
 *
 * 09:10–09:15 IST stages only. Staged ATM = round(pre-open spot / 50) × 50.
 * Timer sells at 09:15:01. Normal sells as soon as START is on, except during the stage window.
 * 15:15 flattens every leg.
 *
 * Strike step 50. Anchor 60. Inside the anchor the staged strike stays.
 * A wider gap uses round(live spot / 50) × 50. That strike stays while the trade is open.
 * Both CE and PE need a live premium. Synthetic = ATM + CE − PE. Then sell both.
 * An existing short is adopted. A missed sell is not repeated until the book shows it failed.
 *
 * Flip % is 7–15, default 15. Trail ratchets down. Trigger never rises. Flip when LTP ≥ trigger.
 * CE flip is STATE_B_BULLISH. PE flip is STATE_C_BEARISH. Both long is BLOCKED.
 * Long stop is −10% until +15% prints. Then a −5% pullback from the high books the long.
 * Before +15%, a stop print reverses to a new short on the same strike.
 * After the profit book, sell the same side nearest ₹70, further from spot than ATM.
 *
 * Profit lock per lot: step-1 ₹1,500 / lock ₹1,000, trail ₹1,700 at 80%. Rupees scale by lots.
 * Day stop is on the whole book: −₹5,000 DAY-LOSS, +₹15,000 DAY-TARGET. No further sells.
 */

export const TASF = {
  name: "Flip",
  step: 50,
  anchor: 60,
  defaultLots: 2,
  flipPctDefault: 15,
  flipPctMin: 7,
  flipPctMax: 15,
  engineMs: 200,
  premiumTarget: 70,
  longStopFrac: 0.9,
  longArmFrac: 1.15,
  longPullFrac: 0.95,
  step1TriggerPerLot: 1500,
  step1LockPerLot: 1000,
  trailTriggerPerLot: 1700,
  trailPct: 80,
  dayLoss: -5000,
  dayTarget: 15000,
  storeKey: "sow_tasf_flip_v1",
  focusChannel: "tasf-flip",
} as const;

export const EMPTY_LOG =
  "Flip sells the NIFTY or SENSEX weekly ATM CE and PE together. NIFTY lot 65, SENSEX lot 20, default 2 lots. Sell qty is lots × lot size. The flip buy is twice that, so the buy covers the short and opens a long of the same size. Orders are NRML market IOC, and a blank price is not sent. From 09:10 to 09:15 the desk only stages the ATM. Timer sells at 09:15:01. Normal sells when START is on, except during that stage. The strike step is 50 and the anchor is 60. Both legs need a live premium. A 15% trail (7–15) flips the short. The long stops at −10% until +15%, then books a −5% pullback from the high and sells the same side nearest ₹70. Profit lock scales ₹1,500 / ₹1,000 / ₹1,700 by lots, trail 80%. Day stop is −₹5,000 or +₹15,000 on the whole book. 15:15 flattens every leg.";

export type Side = "CE" | "PE";
export type FlipMode = "timer" | "normal";
export type DeskState = "FLAT" | "STATE_A_SIDEWAYS" | "STATE_B_BULLISH" | "STATE_C_BEARISH" | "BLOCKED";
export type HaltLabel = "DAY-LOSS" | "DAY-TARGET" | "15:15";

export type ShortLeg = {
  position: "SHORT";
  side: Side;
  strike: number;
  instrumentId: number;
  qty: number;
  fill: number;
  trailLow: number;
  trigger: number;
};

export type LongLeg = {
  position: "LONG";
  side: Side;
  strike: number;
  instrumentId: number;
  qty: number;
  buyAvg: number;
  stop: number;
  armed: boolean;
  trailHigh: number;
};

export type Leg = ShortLeg | LongLeg;

export type BookView =
  | { kind: "stale" }
  | { kind: "flat" }
  | { kind: "short"; qty: number; avg: number | null }
  | { kind: "long"; qty: number; avg: number | null }
  | { kind: "other"; net: number };

export type LockState = {
  step1: boolean;
  trail: boolean;
  peak: number;
  floor: number | null;
};

export type CycleQty = {
  lots: number;
  flipPct: number;
  sellQty: number;
  flipQty: number;
};

export type FlipEngine = {
  stagedAtm: number | null;
  lockedStrike: number | null;
  forceLiveAtm: boolean;
  ce: Leg | null;
  pe: Leg | null;
  ceAttempt: boolean;
  peAttempt: boolean;
  cycleBooked: number;
  dayRealized: number;
  lock: LockState;
  halt: HaltLabel | null;
  awaitStart: boolean;
  rebalance: { side: Side; closedStrike: number } | null;
  paired: boolean;
  cycle: CycleQty | null;
  ceStaleBlock: boolean;
  peStaleBlock: boolean;
};

export type ChainQuote = {
  strike: number;
  ltp: number | null;
  instrumentId: number | null;
};

export type Quiet =
  | { type: "stage"; atm: number }
  | { type: "lock-strike"; strike: number }
  | { type: "clear-force" }
  | { type: "capture"; cycle: CycleQty }
  | { type: "ratchet-short"; side: Side; trailLow: number; trigger: number }
  | { type: "arm-long"; side: Side; trailHigh: number }
  | { type: "ratchet-long"; side: Side; trailHigh: number }
  | { type: "adopt-short"; leg: ShortLeg }
  | { type: "adopt-long"; leg: LongLeg }
  | { type: "drop"; side: Side }
  | { type: "clear-attempt"; side: Side }
  | { type: "halt"; label: HaltLabel }
  | { type: "await-start" }
  | { type: "clear-rebalance" }
  | { type: "paired" }
  | { type: "stale-block"; side: Side; on: boolean };

export type BrokerOrder =
  | { type: "sell"; side: Side; strike: number; instrumentId: number; qty: number; role: "ENTRY" | "REBALANCE" }
  | { type: "flip-buy"; side: Side; instrumentId: number; qty: number; shortQty: number }
  | { type: "reverse-sell"; side: Side; instrumentId: number; qty: number; longQty: number; newShortQty: number }
  | { type: "book-long"; side: Side; instrumentId: number; qty: number }
  | { type: "square"; side: Side; instrumentId: number; qty: number; position: "SHORT" | "LONG"; label: string };

export type LegView = {
  side: Side;
  strike: number;
  position: "SHORT" | "LONG";
  qty: number;
  trailOrStop: string;
};

export type Decision = {
  state: DeskState;
  legs: LegView[];
  order: string;
  reason: string;
  log: boolean;
  quiet: Quiet[];
  orders: BrokerOrder[];
  lock: LockState;
  cycleMtm: number;
  dayMtm: number;
};

export type DeskInput = {
  running: boolean;
  seekEntry: boolean;
  mode: FlipMode;
  lots: number;
  lotSize: number;
  flipPct: number;
  clockSec: number;
  spot: number | null;
  ceLtp: number | null;
  peLtp: number | null;
  ceId: number | null;
  peId: number | null;
  ceBook: BookView;
  peBook: BookView;
  ceWorking: boolean;
  peWorking: boolean;
  engine: FlipEngine;
  rows: ChainQuote[];
  /** Broker MTM of this flip book, including a squared row. */
  actualMtm?: number | null;
  /** True when the broker still has a net on a flip leg. */
  bookOpen?: boolean;
  /** Saved profit-lock amounts. Rupees scale by lots. The percent does not. */
  profit?: ProfitRules;
};

const STAGE_START = 9 * 3600 + 10 * 60;
const SELL_OPEN = 9 * 3600 + 15 * 60 + 1;
const FLAT_AT = 15 * 3600 + 15 * 60;

export function freshLock(): LockState {
  return { step1: false, trail: false, peak: 0, floor: null };
}

export function freshEngine(): FlipEngine {
  return {
    stagedAtm: null,
    lockedStrike: null,
    forceLiveAtm: false,
    ce: null,
    pe: null,
    ceAttempt: false,
    peAttempt: false,
    cycleBooked: 0,
    dayRealized: 0,
    lock: freshLock(),
    halt: null,
    awaitStart: false,
    rebalance: null,
    paired: false,
    cycle: null,
    ceStaleBlock: false,
    peStaleBlock: false,
  };
}

export function lotSizeFor(index: string | null | undefined): number | null {
  const name = String(index || "").trim().toUpperCase();
  if (name === "NIFTY") return 65;
  if (name === "SENSEX") return 20;
  return null;
}

export function flipMode(value: unknown): FlipMode {
  return value === "normal" ? "normal" : "timer";
}

export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function roundStrike(spot: number, step = TASF.step): number {
  return Math.round(spot / step) * step;
}

export function strikeBracket(atm: number, step = TASF.step): [number, number, number] {
  return [atm - step, atm, atm + step];
}

export function sellQtyFor(lots: number, lotSize: number): number {
  return lots * lotSize;
}

export function flipBuyQtyFor(lots: number, lotSize: number): number {
  return lots * lotSize * 2;
}

export function entryStrike(liveSpot: number, staged: number | null, step = TASF.step, anchor = TASF.anchor): number {
  const live = roundStrike(liveSpot, step);
  if (staged == null || !Number.isFinite(staged)) return live;
  if (Math.abs(liveSpot - staged) <= anchor) return staged;
  return live;
}

export function syntheticFuture(atm: number, ce: number, pe: number): number {
  return atm + ce - pe;
}

export function shortTrigger(trailLow: number, flipPct: number): number {
  return round2(trailLow * (1 + flipPct / 100));
}

export function longStop(buyAvg: number): number {
  return round2(buyAvg * TASF.longStopFrac);
}

export function makeShort(args: {
  side: Side;
  strike: number;
  instrumentId: number;
  qty: number;
  fill: number;
  flipPct: number;
}): ShortLeg {
  return {
    position: "SHORT",
    side: args.side,
    strike: args.strike,
    instrumentId: args.instrumentId,
    qty: args.qty,
    fill: args.fill,
    trailLow: args.fill,
    trigger: shortTrigger(args.fill, args.flipPct),
  };
}

export function makeLong(args: {
  side: Side;
  strike: number;
  instrumentId: number;
  qty: number;
  buyAvg: number;
}): LongLeg {
  return {
    position: "LONG",
    side: args.side,
    strike: args.strike,
    instrumentId: args.instrumentId,
    qty: args.qty,
    buyAvg: args.buyAvg,
    stop: longStop(args.buyAvg),
    armed: false,
    trailHigh: 0,
  };
}

export function inStageWindow(sec: number): boolean {
  return sec >= STAGE_START && sec < SELL_OPEN;
}

export function timerCanSell(sec: number): boolean {
  return sec >= SELL_OPEN;
}

export function flattenTime(sec: number): boolean {
  return sec >= FLAT_AT;
}

export function quotePx(px: number | null | undefined): number | null {
  if (typeof px !== "number" || !Number.isFinite(px) || px <= 0) return null;
  return px;
}

export function shortMark(fill: number, ltp: number | null, qty: number): number | null {
  const px = quotePx(ltp);
  if (!(fill > 0) || px == null || !(qty > 0)) return null;
  return (fill - px) * qty;
}

export function longMark(buyAvg: number, ltp: number | null, qty: number): number | null {
  const px = quotePx(ltp);
  if (!(buyAvg > 0) || px == null || !(qty > 0)) return null;
  return (px - buyAvg) * qty;
}

export function legMark(leg: Leg | null, ltp: number | null): number | null {
  if (!leg) return 0;
  if (leg.position === "SHORT") return shortMark(leg.fill, ltp, leg.qty);
  return longMark(leg.buyAvg, ltp, leg.qty);
}

/** Open marks plus this cycle's bookings. A flat book contributes 0. */
export function tradeMark(open: number | null, booked: number, anyOpen: boolean): number {
  if (!anyOpen || open == null) return 0;
  return open + booked;
}

export type ProfitRules = {
  step1PerLot: number;
  lockPerLot: number;
  trailPerLot: number;
  trailPct: number;
};

export function defaultProfitRules(): ProfitRules {
  return {
    step1PerLot: TASF.step1TriggerPerLot,
    lockPerLot: TASF.step1LockPerLot,
    trailPerLot: TASF.trailTriggerPerLot,
    trailPct: TASF.trailPct,
  };
}

export function updateLock(lock: LockState, mtm: number, lots: number, rules: ProfitRules = defaultProfitRules()): LockState {
  const step1Trigger = rules.step1PerLot * lots;
  const step1Lock = rules.lockPerLot * lots;
  const trailTrigger = rules.trailPerLot * lots;
  let { step1, trail, peak, floor } = lock;
  if (mtm >= step1Trigger) {
    step1 = true;
    floor = floor == null ? step1Lock : Math.max(floor, step1Lock);
  }
  if (mtm >= trailTrigger) trail = true;
  if (trail && mtm > peak) peak = mtm;
  if (trail && peak > 0) {
    const next = round2((rules.trailPct / 100) * peak);
    floor = floor == null ? next : Math.max(floor, next);
  }
  return { step1, trail, peak, floor };
}

export function lockHit(lock: LockState, mtm: number): boolean {
  if (lock.floor == null || !(lock.step1 || lock.trail)) return false;
  return mtm <= lock.floor + 1e-9;
}

export function dayStopLabel(dayMtm: number): HaltLabel | null {
  if (dayMtm <= TASF.dayLoss) return "DAY-LOSS";
  if (dayMtm >= TASF.dayTarget) return "DAY-TARGET";
  return null;
}

export function nextShortTrail(leg: ShortLeg, ltp: number, flipPct: number): { trailLow: number; trigger: number } | null {
  const px = quotePx(ltp);
  if (px == null || !(px < leg.trailLow)) return null;
  const trigger = Math.min(leg.trigger, shortTrigger(px, flipPct));
  return { trailLow: px, trigger };
}

export type LongMove =
  | { kind: "hold" }
  | { kind: "arm"; trailHigh: number }
  | { kind: "ratchet"; trailHigh: number }
  | { kind: "book" }
  | { kind: "reverse" };

export function nextLong(leg: LongLeg, ltp: number): LongMove {
  const px = quotePx(ltp);
  if (px == null) return { kind: "hold" };
  if (!leg.armed) {
    if (px + 1e-9 >= leg.buyAvg * TASF.longArmFrac) return { kind: "arm", trailHigh: px };
    if (px <= leg.stop + 1e-9) return { kind: "reverse" };
    return { kind: "hold" };
  }
  const high = Math.max(leg.trailHigh, px);
  if (px <= high * TASF.longPullFrac + 1e-9) return { kind: "book" };
  if (high > leg.trailHigh + 1e-9) return { kind: "ratchet", trailHigh: high };
  return { kind: "hold" };
}

export type FlipBook = "send" | "adopt" | "drop" | "hold";

export function flipBookAction(book: BookView, shortQty: number, working: boolean): FlipBook {
  if (working) return "hold";
  if (book.kind === "stale") return "send";
  if (book.kind === "short" && book.qty === shortQty) return "send";
  if (book.kind === "long" && book.avg != null && book.avg > 0) return "adopt";
  if (book.kind === "flat") return "drop";
  return "hold";
}

export function pickNearest70(
  rows: ChainQuote[],
  side: Side,
  spot: number,
  atm: number,
  closedStrike: number,
): { strike: number; ltp: number; instrumentId: number } | null {
  if (!(spot > 0) || !Number.isFinite(atm)) return null;
  const atmDist = Math.abs(atm - spot);
  const hits: { strike: number; ltp: number; instrumentId: number }[] = [];
  for (const row of rows) {
    if (!(row.strike > 0) || row.strike === closedStrike) continue;
    if (side === "CE" && !(row.strike > spot)) continue;
    if (side === "PE" && !(row.strike < spot)) continue;
    if (!(Math.abs(row.strike - spot) > atmDist)) continue;
    const ltp = quotePx(row.ltp);
    if (ltp == null || row.instrumentId == null || !(row.instrumentId > 0)) continue;
    hits.push({ strike: row.strike, ltp, instrumentId: row.instrumentId });
  }
  if (!hits.length) return null;
  hits.sort((a, b) => {
    const da = Math.abs(a.ltp - TASF.premiumTarget);
    const db = Math.abs(b.ltp - TASF.premiumTarget);
    if (Math.abs(da - db) > 1e-9) return da - db;
    return side === "CE" ? b.strike - a.strike : a.strike - b.strike;
  });
  return hits[0] ?? null;
}

export function applyFlipFill(leg: ShortLeg, buyFill: number, filledQty: number): { covered: boolean; booked: number; next: Leg | null } {
  if (!(buyFill > 0) || filledQty < leg.qty) return { covered: false, booked: 0, next: leg };
  const booked = (leg.fill - buyFill) * leg.qty;
  const fresh = filledQty - leg.qty;
  if (fresh <= 0) return { covered: true, booked, next: null };
  return {
    covered: true,
    booked,
    next: makeLong({ side: leg.side, strike: leg.strike, instrumentId: leg.instrumentId, qty: fresh, buyAvg: buyFill }),
  };
}

export function applyReverseFill(
  leg: LongLeg,
  sellFill: number,
  filledQty: number,
  flipPct: number,
): { covered: boolean; booked: number; next: Leg | null } {
  if (!(sellFill > 0) || filledQty < leg.qty) return { covered: false, booked: 0, next: leg };
  const booked = (sellFill - leg.buyAvg) * leg.qty;
  const extra = filledQty - leg.qty;
  if (extra <= 0) return { covered: true, booked, next: null };
  return {
    covered: true,
    booked,
    next: makeShort({
      side: leg.side,
      strike: leg.strike,
      instrumentId: leg.instrumentId,
      qty: extra,
      fill: sellFill,
      flipPct,
    }),
  };
}

export function applyBookFill(leg: LongLeg, sellFill: number, filledQty: number): { covered: boolean; booked: number } {
  if (!(sellFill > 0) || filledQty < leg.qty) return { covered: false, booked: 0 };
  return { covered: true, booked: (sellFill - leg.buyAvg) * leg.qty };
}

export function istClock(now = new Date()): { hh: number; mm: number; ss: number; date: string; sec: number } {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const pick = (type: string) => Number(parts.find((part) => part.type === type)?.value || 0);
  let hh = pick("hour");
  if (hh === 24) hh = 0;
  const year = pick("year");
  const month = pick("month");
  const day = pick("day");
  const mm = pick("minute");
  const ss = pick("second");
  const date = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  return { hh, mm, ss, date, sec: hh * 3600 + mm * 60 + ss };
}

export type FlipSettings = { lots: number; flipPct: number } & ProfitRules;

function draftNumber(raw: string, label: string, min: number, max: number): { ok: true; value: number } | { ok: false; reason: string } {
  const text = raw.trim().replace(/,/g, "");
  if (!/^\d+(\.\d{1,2})?$/.test(text)) return { ok: false, reason: `${label} must be a number.` };
  const value = Number(text);
  if (value < min || value > max) return { ok: false, reason: `${label} must be from ${min} to ${max}.` };
  return { ok: true, value };
}

export function validateFlipDraft(
  lotsRaw: string,
  flipRaw: string,
  stepRaw = String(TASF.step1TriggerPerLot),
  lockRaw = String(TASF.step1LockPerLot),
  trailRaw = String(TASF.trailTriggerPerLot),
  trailPctRaw = String(TASF.trailPct),
): ({ ok: true } & FlipSettings) | { ok: false; reason: string } {
  const lotsText = lotsRaw.trim();
  if (!/^\d+$/.test(lotsText)) return { ok: false, reason: "Lots must be a whole number from 1 to 50." };
  const lots = Number(lotsText);
  if (lots < 1 || lots > 50) return { ok: false, reason: "Lots must be a whole number from 1 to 50." };
  const flip = draftNumber(flipRaw, "Flip trigger %", 1, 50);
  if (!flip.ok) return flip;
  const step1 = draftNumber(stepRaw, "Step 1 ₹/lot", 1, 100000);
  if (!step1.ok) return step1;
  const lock = draftNumber(lockRaw, "Lock ₹/lot", 0, 100000);
  if (!lock.ok) return lock;
  if (lock.value > step1.value) return { ok: false, reason: "Lock ₹/lot cannot be above Step 1 ₹/lot." };
  const trail = draftNumber(trailRaw, "Trail ₹/lot", 1, 100000);
  if (!trail.ok) return trail;
  const trailPct = draftNumber(trailPctRaw, "Trail %", 1, 99);
  if (!trailPct.ok) return trailPct;
  return {
    ok: true,
    lots,
    flipPct: flip.value,
    step1PerLot: step1.value,
    lockPerLot: lock.value,
    trailPerLot: trail.value,
    trailPct: trailPct.value,
  };
}

export function legView(leg: Leg): LegView {
  if (leg.position === "SHORT") {
    return {
      side: leg.side,
      strike: leg.strike,
      position: "SHORT",
      qty: leg.qty,
      trailOrStop: `trail ${leg.trailLow.toFixed(2)} trigger ${leg.trigger.toFixed(2)}`,
    };
  }
  const trailOrStop = leg.armed
    ? `trail high ${leg.trailHigh.toFixed(2)} book ${(leg.trailHigh * TASF.longPullFrac).toFixed(2)}`
    : `stop ${leg.stop.toFixed(2)}`;
  return { side: leg.side, strike: leg.strike, position: "LONG", qty: leg.qty, trailOrStop };
}

export function deskState(ce: Leg | null, pe: Leg | null): DeskState {
  const ceLong = ce?.position === "LONG";
  const peLong = pe?.position === "LONG";
  if (ceLong && peLong) return "BLOCKED";
  if (ceLong) return "STATE_B_BULLISH";
  if (peLong) return "STATE_C_BEARISH";
  if (ce?.position === "SHORT" || pe?.position === "SHORT") return "STATE_A_SIDEWAYS";
  return "FLAT";
}

export function orderText(orders: BrokerOrder[]): string {
  if (!orders.length) return "HOLD";
  return orders.map(oneOrder).join(" + ");
}

function oneOrder(order: BrokerOrder): string {
  if (order.type === "sell") return `SELL ${order.side} ${order.strike} x ${order.qty}`;
  if (order.type === "flip-buy") return `BUY ${order.side} x ${order.qty} flip`;
  if (order.type === "reverse-sell") return `SELL ${order.side} x ${order.qty} reverse`;
  if (order.type === "book-long") return `SELL ${order.side} x ${order.qty} book`;
  const sideWord = order.position === "SHORT" ? "BUY" : "SELL";
  return `${sideWord} ${order.side} x ${order.qty} ${order.label}`;
}

export function formatDecision(d: Pick<Decision, "state" | "legs" | "order" | "reason">): string {
  const legs = d.legs.length
    ? d.legs.map((leg) => `${leg.side} ${leg.strike} ${leg.position} qty ${leg.qty} ${leg.trailOrStop}`).join(" | ")
    : "flat";
  return `${d.state} · ${legs} · ${d.order} · ${d.reason}`;
}

function otherSide(side: Side): Side {
  return side === "CE" ? "PE" : "CE";
}

function legOf(engine: FlipEngine, side: Side): Leg | null {
  return side === "CE" ? engine.ce : engine.pe;
}

function bookOf(input: DeskInput, side: Side): BookView {
  return side === "CE" ? input.ceBook : input.peBook;
}

function ltpOf(input: DeskInput, side: Side): number | null {
  return quotePx(side === "CE" ? input.ceLtp : input.peLtp);
}

function workingOf(input: DeskInput, side: Side): boolean {
  return side === "CE" ? input.ceWorking : input.peWorking;
}

function attemptOf(engine: FlipEngine, side: Side): boolean {
  return side === "CE" ? engine.ceAttempt : engine.peAttempt;
}

function staleBlockOf(engine: FlipEngine, side: Side): boolean {
  return side === "CE" ? engine.ceStaleBlock : engine.peStaleBlock;
}

function finish(
  engine: FlipEngine,
  orders: BrokerOrder[],
  quiet: Quiet[],
  reason: string,
  log: boolean,
  lock: LockState,
  cycleMtm: number,
  dayMtm: number,
): Decision {
  const ce = engine.ce;
  const pe = engine.pe;
  return {
    state: deskState(ce, pe),
    legs: [ce, pe].filter((leg): leg is Leg => leg != null).map(legView),
    order: orderText(orders),
    reason,
    log,
    quiet,
    orders,
    lock,
    cycleMtm,
    dayMtm,
  };
}

function squareOrders(engine: FlipEngine, label: string, cePx: number | null, pePx: number | null): BrokerOrder[] {
  const orders: BrokerOrder[] = [];
  if (engine.ce && cePx != null) {
    orders.push({
      type: "square",
      side: "CE",
      instrumentId: engine.ce.instrumentId,
      qty: engine.ce.qty,
      position: engine.ce.position,
      label,
    });
  }
  if (engine.pe && pePx != null) {
    orders.push({
      type: "square",
      side: "PE",
      instrumentId: engine.pe.instrumentId,
      qty: engine.pe.qty,
      position: engine.pe.position,
      label,
    });
  }
  return orders;
}

function marks(engine: FlipEngine, ceLtp: number | null, peLtp: number | null): { open: number | null; anyOpen: boolean } {
  const anyOpen = engine.ce != null || engine.pe != null;
  if (!anyOpen) return { open: 0, anyOpen: false };
  const ce = legMark(engine.ce, ceLtp);
  const pe = legMark(engine.pe, peLtp);
  if (ce == null || pe == null) return { open: null, anyOpen: true };
  return { open: ce + pe, anyOpen: true };
}

export function decide(input: DeskInput): Decision {
  const engine = input.engine;
  const cePx = ltpOf(input, "CE");
  const pePx = ltpOf(input, "PE");
  const marked = marks(engine, cePx, pePx);
  const useActual = typeof input.actualMtm === "number" && Number.isFinite(input.actualMtm);
  const cycleMtm = useActual ? input.actualMtm! : tradeMark(marked.open, engine.cycleBooked, marked.anyOpen);
  const dayCheck = useActual
    ? input.actualMtm!
    : !marked.anyOpen
      ? engine.dayRealized
      : marked.open == null
        ? null
        : engine.dayRealized + marked.open;
  const dayMtm = useActual ? input.actualMtm! : (dayCheck ?? engine.dayRealized);
  const lots = engine.cycle?.lots ?? input.lots;
  const bookOpen = input.bookOpen !== false && (input.bookOpen === true || marked.anyOpen);
  const profit = input.profit ?? defaultProfitRules();
  const nextLock = !useActual && marked.open == null && marked.anyOpen ? engine.lock : updateLock(engine.lock, cycleMtm, lots, profit);
  const quiet: Quiet[] = [];
  if (nextLock !== engine.lock && (nextLock.step1 !== engine.lock.step1 || nextLock.trail !== engine.lock.trail || nextLock.peak !== engine.lock.peak || nextLock.floor !== engine.lock.floor)) {
    // lock is returned on the decision; the panel copies decision.lock
  }

  const hold = (reason: string, log = false, orders: BrokerOrder[] = [], extra: Quiet[] = []): Decision =>
    finish(engine, orders, extra, reason, log, nextLock, cycleMtm, dayMtm);

  if (input.bookOpen === false && marked.anyOpen) {
    for (const side of ["CE", "PE"] as const) {
      const leg = legOf(engine, side);
      const book = bookOf(input, side);
      if (leg && !workingOf(input, side) && book.kind === "flat") quiet.push({ type: "drop", side });
    }
    if (flattenTime(input.clockSec)) quiet.push({ type: "halt", label: "15:15" });
    else if (dayCheck != null) {
      const stop = dayStopLabel(dayCheck);
      if (stop) quiet.push({ type: "halt", label: stop });
    }
    const halted = quiet.some((row) => row.type === "halt");
    return hold(halted ? "Book is flat." : "Book is flat. Position is already booked.", true, [], quiet);
  }

  if (engine.halt && marked.anyOpen) {
    const orders = squareOrders(engine, engine.halt, cePx, pePx);
    if (!orders.length) return hold("No live price.");
    return hold(`${engine.halt} flatten.`, false, orders);
  }
  if (engine.halt) return hold(`Halted ${engine.halt}.`);

  if (flattenTime(input.clockSec)) {
    const orders = squareOrders(engine, "15:15", cePx, pePx);
    if (marked.anyOpen && !orders.length) return hold("No live price.");
    const extra: Quiet[] = [{ type: "halt", label: "15:15" }];
    if (!marked.anyOpen) return hold("Halted 15:15.", true, [], extra);
    return hold("15:15 flatten.", true, orders, extra);
  }

  if (marked.anyOpen && marked.open == null) return hold("No live price.");

  if (dayCheck != null) {
    const stop = dayStopLabel(dayCheck);
    if (stop) {
      const orders = marked.anyOpen ? squareOrders(engine, stop, cePx, pePx) : [];
      if (marked.anyOpen && !orders.length) return hold("No live price.");
      const reason = stop === "DAY-LOSS" ? "Day MTM at loss. Exit all." : "Day MTM at target. Exit all.";
      return hold(reason, true, orders, [{ type: "halt", label: stop }]);
    }
  }

  if (bookOpen && (lockHit(nextLock, cycleMtm) || engine.awaitStart)) {
    const orders = squareOrders(engine, "PROFIT-LOCK", cePx, pePx);
    if (orders.length) {
      const extra: Quiet[] = engine.awaitStart ? [] : [{ type: "await-start" }];
      return hold("Profit lock. Square every leg.", !engine.awaitStart, orders, extra);
    }
  }

  if (!input.running && !engine.halt) {
    for (const side of ["CE", "PE"] as const) {
      const leg = legOf(engine, side);
      const book = bookOf(input, side);
      if (leg && !workingOf(input, side) && book.kind === "flat") quiet.push({ type: "drop", side });
    }
    return hold(quiet.length ? "Book is flat. Position is already booked." : "Stopped.", quiet.length > 0, [], quiet);
  }

  if (deskState(engine.ce, engine.pe) === "BLOCKED") return hold("Both long is blocked.", true);

  const cycle = engine.cycle;
  const flipPct = input.flipPct;
  const flipQty = cycle?.flipQty ?? flipBuyQtyFor(input.lots, input.lotSize);
  const savedSell = cycle?.sellQty ?? sellQtyFor(input.lots, input.lotSize);
  const orders: BrokerOrder[] = [];
  let reason = "";
  let log = false;
  let flipSent = false;

  const manageSide = (side: Side) => {
    const leg = legOf(engine, side);
    if (!leg) return;
    const px = ltpOf(input, side);
    if (px == null) return;
    if (!workingOf(input, side) && bookOf(input, side).kind === "flat") {
      quiet.push({ type: "drop", side });
      reason = "Book is flat. Drop the leg. Do not buy.";
      log = true;
      return;
    }
    if (leg.position === "SHORT") {
      const capped = shortTrigger(leg.trailLow, flipPct);
      const base = Math.abs(leg.trigger - capped) > 1e-9 ? { ...leg, trigger: capped } : leg;
      if (base !== leg) quiet.push({ type: "ratchet-short", side, trailLow: leg.trailLow, trigger: capped });
      const moved = nextShortTrail(base, px, flipPct);
      const trailLow = moved?.trailLow ?? leg.trailLow;
      const trigger = moved?.trigger ?? leg.trigger;
      if (moved) quiet.push({ type: "ratchet-short", side, trailLow: moved.trailLow, trigger: moved.trigger });
      if (!(px >= trigger)) return;
      const other = legOf(engine, otherSide(side));
      if (other?.position === "LONG" || flipSent) {
        if (!orders.length) {
          reason = "Both long is blocked.";
          log = true;
        }
        return;
      }
      const book = bookOf(input, side);
      const working = workingOf(input, side);
      const action = flipBookAction(book, leg.qty, working);
      if (action === "send" && book.kind === "stale" && staleBlockOf(engine, side)) {
        reason = "Flip is not working. Book is stale. Hold.";
        return;
      }
      if (action === "hold") {
        reason = working ? "Flip buy is working. Hold." : "Book size does not match. Hold the flip.";
        return;
      }
      if (action === "drop") {
        quiet.push({ type: "drop", side });
        reason = "Book is flat. Drop the short.";
        log = true;
        return;
      }
      if (action === "adopt") {
        if (book.kind === "long" && book.avg != null) {
          quiet.push({
            type: "adopt-long",
            leg: makeLong({ side, strike: leg.strike, instrumentId: leg.instrumentId, qty: book.qty, buyAvg: book.avg }),
          });
          reason = "Book is already long. Adopt it.";
          log = true;
        }
        return;
      }
      if (flipQty < leg.qty) {
        reason = "Flip buy is below the open short.";
        return;
      }
      orders.push({ type: "flip-buy", side, instrumentId: leg.instrumentId, qty: flipQty, shortQty: leg.qty });
      flipSent = true;
      reason = book.kind === "stale" ? "Book is stale. Flip the short this desk sold." : "Short hit the flip trigger.";
      log = true;
      return;
    }

    const move = nextLong(leg, px);
    if (move.kind === "arm") {
      quiet.push({ type: "arm-long", side, trailHigh: move.trailHigh });
      if (!orders.length) {
        reason = "Long printed +15%. Trail is armed.";
        log = true;
      }
      return;
    }
    if (move.kind === "ratchet") {
      quiet.push({ type: "ratchet-long", side, trailHigh: move.trailHigh });
      return;
    }
    if (move.kind === "book") {
      if (workingOf(input, side)) return;
      orders.push({ type: "book-long", side, instrumentId: leg.instrumentId, qty: leg.qty });
      if (!reason) reason = "Long +15% trail. Book the pullback.";
      log = true;
      return;
    }
    if (move.kind === "reverse") {
      if (workingOf(input, side)) return;
      const qty = leg.qty + savedSell;
      orders.push({
        type: "reverse-sell",
        side,
        instrumentId: leg.instrumentId,
        qty,
        longQty: leg.qty,
        newShortQty: savedSell,
      });
      if (!reason) reason = "Long stop. Reverse to short.";
      log = true;
    }
  };

  manageSide("CE");
  manageSide("PE");
  if (orders.length || reason) {
    return finish(engine, orders, quiet, reason || "Short trail. No flip.", log, nextLock, cycleMtm, dayMtm);
  }

  const rebalance = engine.rebalance;
  if (rebalance && input.running) {
    const open = legOf(engine, rebalance.side);
    if (open) {
      quiet.push({ type: "clear-rebalance" });
    } else if (input.spot != null && input.spot > 0) {
      const atm = engine.forceLiveAtm ? roundStrike(input.spot) : (engine.lockedStrike ?? roundStrike(input.spot));
      const pick = pickNearest70(input.rows, rebalance.side, input.spot, atm, rebalance.closedStrike);
      if (!pick) return finish(engine, [], quiet, "No ₹70 quote. Retry.", false, nextLock, cycleMtm, dayMtm);
      if (!workingOf(input, rebalance.side)) {
        orders.push({
          type: "sell",
          side: rebalance.side,
          strike: pick.strike,
          instrumentId: pick.instrumentId,
          qty: savedSell,
          role: "REBALANCE",
        });
        return finish(engine, orders, quiet, `Rebalance ${rebalance.side} nearest 70 at ${pick.strike}.`, true, nextLock, cycleMtm, dayMtm);
      }
    }
  }

  const canSeek = input.running && input.seekEntry && !engine.paired && !engine.awaitStart;
  if (!canSeek) {
    if (engine.awaitStart && !marked.anyOpen) return finish(engine, [], quiet, "Wait for START after the profit lock.", false, nextLock, cycleMtm, dayMtm);
    if (marked.anyOpen) {
      const ceLeg = engine.ce;
      const peLeg = engine.pe;
      const longArmed = (ceLeg?.position === "LONG" && ceLeg.armed) || (peLeg?.position === "LONG" && peLeg.armed);
      const anyLong = ceLeg?.position === "LONG" || peLeg?.position === "LONG";
      const why = anyLong ? (longArmed ? "Long trail is armed." : "Long stop is live.") : "Short trail. No flip.";
      return finish(engine, [], quiet, why, false, nextLock, cycleMtm, dayMtm);
    }
    if (!input.running) return finish(engine, [], quiet, "Stopped.", false, nextLock, cycleMtm, dayMtm);
    return finish(engine, [], quiet, "Stopped.", false, nextLock, cycleMtm, dayMtm);
  }

  if (inStageWindow(input.clockSec)) {
    if (engine.stagedAtm == null && input.spot != null && input.spot > 0) {
      quiet.push({ type: "stage", atm: roundStrike(input.spot) });
    }
    return finish(engine, [], quiet, "Stage only. No sell.", quiet.some((row) => row.type === "stage"), nextLock, cycleMtm, dayMtm);
  }

  const timerOpen = input.mode === "timer" ? timerCanSell(input.clockSec) : true;
  if (!timerOpen) {
    return finish(engine, [], quiet, "Timer waits for 09:15:01.", false, nextLock, cycleMtm, dayMtm);
  }

  if (input.spot == null || !(input.spot > 0)) return finish(engine, [], quiet, "No live spot.", false, nextLock, cycleMtm, dayMtm);

  const strike = input.engine.forceLiveAtm
    ? roundStrike(input.spot)
    : engine.lockedStrike ?? entryStrike(input.spot, engine.stagedAtm);

  const missing = (["CE", "PE"] as const).filter((side) => legOf(engine, side) == null);
  if (!missing.length) return finish(engine, [], quiet, "Short trail. No flip.", false, nextLock, cycleMtm, dayMtm);

  const ceLive = quotePx(input.ceLtp);
  const peLive = quotePx(input.peLtp);
  if (input.ceId == null && input.peId == null) {
    return finish(engine, [], quiet, "No instrument for the strike.", false, nextLock, cycleMtm, dayMtm);
  }

  const cyclePlan: CycleQty = cycle ?? {
    lots: input.lots,
    flipPct: input.flipPct,
    sellQty: sellQtyFor(input.lots, input.lotSize),
    flipQty: flipBuyQtyFor(input.lots, input.lotSize),
  };

  for (const side of missing) {
    const id = side === "CE" ? input.ceId : input.peId;
    const px = side === "CE" ? ceLive : peLive;
    const book = bookOf(input, side);
    const working = workingOf(input, side);
    const attempt = attemptOf(engine, side);
    if (working) continue;
    if (book.kind === "long") {
      return finish(engine, [], quiet, `${side} already long. No entry.`, true, nextLock, cycleMtm, dayMtm);
    }
    if (book.kind === "short") {
      const fill = book.avg != null && book.avg > 0 ? book.avg : px;
      if (fill == null || id == null) continue;
      quiet.push({
        type: "adopt-short",
        leg: makeShort({ side, strike, instrumentId: id, qty: book.qty, fill, flipPct: cyclePlan.flipPct }),
      });
      reason = "Adopt the open short. Do not sell again.";
      log = true;
      continue;
    }
    if (book.kind === "other") {
      return finish(engine, [], quiet, "Book size does not match. Hold the flip.", true, nextLock, cycleMtm, dayMtm);
    }
    if (attempt && book.kind === "stale") continue;
    if (attempt && book.kind === "flat") quiet.push({ type: "clear-attempt", side });
    if (engine.ce == null && engine.pe == null && (ceLive == null || peLive == null)) continue;
    if (id == null || px == null) continue;
    orders.push({ type: "sell", side, strike, instrumentId: id, qty: cyclePlan.sellQty, role: "ENTRY" });
  }

  if (orders.length || quiet.some((row) => row.type === "adopt-short")) {
    if (!cycle) quiet.push({ type: "capture", cycle: cyclePlan });
    if (engine.lockedStrike == null) quiet.push({ type: "lock-strike", strike });
    if (engine.forceLiveAtm) quiet.push({ type: "clear-force" });
  }

  if (!orders.length && !reason) {
    if (missing.some((side) => attemptOf(engine, side) && bookOf(input, side).kind === "stale")) {
      return finish(engine, [], quiet, "Missed sell is still unproven. Hold.", false, nextLock, cycleMtm, dayMtm);
    }
    return finish(engine, [], quiet, "CE and PE need a live premium.", false, nextLock, cycleMtm, dayMtm);
  }

  if (orders.some((order) => order.type === "sell" && order.role === "ENTRY") && engine.ce == null && engine.pe == null && ceLive != null && peLive != null) {
    const syn = syntheticFuture(strike, ceLive, peLive);
    const adopted = quiet.some((row) => row.type === "adopt-short");
    const retry = attemptOf(engine, "CE") || attemptOf(engine, "PE");
    reason = adopted
      ? `Synthetic ${syn.toFixed(2)}. Adopt the open short and sell ${strike}.`
      : retry
        ? `Synthetic ${syn.toFixed(2)}. Missed sell failed. Sell again.`
        : `Synthetic ${syn.toFixed(2)}. Sell both ${strike}.`;
    log = true;
  } else if (orders.length && !reason) {
    reason = attemptOf(engine, "CE") || attemptOf(engine, "PE") ? "Missed sell failed. Sell again." : `Sell ${strike}.`;
    log = true;
  }

  return finish(engine, orders, quiet, reason || "Hold.", log, nextLock, cycleMtm, dayMtm);
}

export function applyQuiet(engine: FlipEngine, quiet: Quiet[]): FlipEngine {
  let next: FlipEngine = engine;
  const clone = (): FlipEngine => {
    if (next === engine) next = { ...engine, ce: engine.ce, pe: engine.pe, lock: engine.lock, cycle: engine.cycle, rebalance: engine.rebalance };
    return next;
  };
  for (const step of quiet) {
    if (step.type === "stage" && next.stagedAtm == null) {
      clone().stagedAtm = step.atm;
    } else if (step.type === "lock-strike" && next.lockedStrike == null) {
      clone().lockedStrike = step.strike;
    } else if (step.type === "clear-force") {
      clone().forceLiveAtm = false;
    } else if (step.type === "capture" && next.cycle == null) {
      clone().cycle = step.cycle;
    } else if (step.type === "ratchet-short") {
      const leg = legOf(next, step.side);
      if (leg && leg.position === "SHORT" && step.trailLow <= leg.trailLow + 1e-9) {
        const updated: ShortLeg = { ...leg, trailLow: step.trailLow, trigger: step.trigger };
        const row = clone();
        if (step.side === "CE") row.ce = updated;
        else row.pe = updated;
      }
    } else if (step.type === "arm-long") {
      const leg = legOf(next, step.side);
      if (leg && leg.position === "LONG" && !leg.armed) {
        const updated: LongLeg = { ...leg, armed: true, trailHigh: step.trailHigh };
        const row = clone();
        if (step.side === "CE") row.ce = updated;
        else row.pe = updated;
      }
    } else if (step.type === "ratchet-long") {
      const leg = legOf(next, step.side);
      if (leg && leg.position === "LONG" && leg.armed && step.trailHigh > leg.trailHigh) {
        const updated: LongLeg = { ...leg, trailHigh: step.trailHigh };
        const row = clone();
        if (step.side === "CE") row.ce = updated;
        else row.pe = updated;
      }
    } else if (step.type === "adopt-short") {
      const row = clone();
      if (step.leg.side === "CE") row.ce = step.leg;
      else row.pe = step.leg;
    } else if (step.type === "adopt-long") {
      const other = legOf(next, otherSide(step.leg.side));
      if (other?.position === "LONG") continue;
      const row = clone();
      if (step.leg.side === "CE") row.ce = step.leg;
      else row.pe = step.leg;
    } else if (step.type === "drop") {
      const row = clone();
      if (step.side === "CE") row.ce = null;
      else row.pe = null;
    } else if (step.type === "clear-attempt") {
      const row = clone();
      if (step.side === "CE") row.ceAttempt = false;
      else row.peAttempt = false;
    } else if (step.type === "halt") {
      clone().halt = step.label;
    } else if (step.type === "await-start") {
      const row = clone();
      row.awaitStart = true;
      row.rebalance = null;
    } else if (step.type === "clear-rebalance") {
      clone().rebalance = null;
    } else if (step.type === "paired") {
      clone().paired = true;
    } else if (step.type === "stale-block") {
      const row = clone();
      if (step.side === "CE") row.ceStaleBlock = step.on;
      else row.peStaleBlock = step.on;
    }
  }
  return next;
}

export function needsFreshBook(orders: BrokerOrder[]): boolean {
  return orders.some((order) => order.type === "sell" || order.type === "flip-buy" || order.type === "reverse-sell");
}

export function flipSessionPinned(): boolean {
  if (typeof sessionStorage === "undefined") return false;
  try {
    const raw = sessionStorage.getItem(TASF.storeKey);
    if (!raw) return false;
    const parsed = JSON.parse(raw) as { sessionDate?: string; running?: boolean; engine?: FlipEngine };
    if (!parsed || parsed.sessionDate !== istClock().date) return false;
    const engine = parsed.engine;
    return parsed.running === true || engine?.ce != null || engine?.pe != null || engine?.rebalance != null || engine?.awaitStart === true;
  } catch {
    return false;
  }
}
