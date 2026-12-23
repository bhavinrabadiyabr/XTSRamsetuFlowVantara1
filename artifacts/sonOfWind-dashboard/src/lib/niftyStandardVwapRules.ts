/**
 * Nifty Standard VWAP desk.
 * CE and PE each watch their own XTS Average Traded Price.
 * Premium above ATP for 500 ms is a long. Premium below ATP for 500 ms is a short.
 * A side change closes the old quantity and opens the same quantity, so the order is double.
 * The strike is the synthetic ATM, locked once for the watch.
 * On the chain expiry day that sync is off. CE and PE each take the highest premium from 95 to 120.
 * Stop loss is a fixed loss. The profit floor rises only after the step.
 * Below 3000 rupees a lot the floor keeps 80 percent of the peak. From 3000 rupees a lot it keeps 90 percent.
 *
 * Candle helpers (applyCandles, foldPrint, sessionVwap) stay for tests.
 * The running panel does not call them and does not read backend/market/nifty_vwap.py.
 */

export const LOT_SIZE = 65;
export const DEFAULT_LOTS = 1;
export const MIN_LOTS = 1;
export const MAX_LOTS = 200;
export const HOLD_MS = 500;
export const QUIET_MS = 500;
export const ENGINE_MS = 100;
export const STUCK_MS = 15_000;
export const FILL_GAP = 0.05;
export const POS_REREAD_MS = 400;
export const DEFAULT_STEP_PER_LOT = 1500;
export const DEFAULT_LOCK_PER_LOT = 1200;
export const DEFAULT_SL_PER_LOT = 2500;
export const FLOOR_KEEP = 0.8;
export const FLOOR_KEEP_HIGH = 0.9;
export const HIGH_TRAIL_PER_LOT = 3000;
export const JUMP_BAND = 0.15;
export const MAX_LOG = 80;
export const FREEZE_SEC = 9 * 3600 + 14 * 60 + 55;
export const OPEN_SEC = 9 * 3600 + 15 * 60;
export const BAR_MS = 60_000;

export const MODE_KEY = "sow_std_vwap_mode";
export const SETTINGS_KEY = "sow_std_vwap_settings_v1";
export const BOOK_LIVE_KEY = "sow_std_vwap_book_live_v1";
export const BOOK_DEMO_KEY = "sow_std_vwap_book_demo_v1";
export const BAR_KEY = "sow_std_vwap_bars_v1";
export const MORNING_KEY = "sow_morning_desk_day";

export const EMPTY_LOG =
  "CE and PE each watch their own XTS ATP. The first look only remembers the side. A new side has to hold for 500 ms.";

export type DeskMode = "live" | "demo";
export type LaunchMode = "timer" | "normal";
export type OptionSide = "CE" | "PE";
export type BookSide = "LONG" | "SHORT";
export type Bias = "above" | "below" | "equal" | "missing";
export type JobReason = "open" | "flip" | "finish" | "open-new" | "close";

export type MarkState = { last: number | null; held: number | null };

export type Watch = {
  memory: "above" | "below" | null;
  pending: "above" | "below" | null;
  pendingAt: number | null;
  quietUntil: number;
};

export type Leg = {
  side: OptionSide;
  position: BookSide;
  strike: number;
  instrumentId: number;
  qty: number;
  fill: number;
};

export type Job = {
  side: OptionSide;
  orderSide: "BUY" | "SELL";
  qty: number;
  reason: JobReason;
  target: BookSide | "FLAT";
  closeQty: number;
  strike: number;
  instrumentId: number;
};

export type Settings = {
  lots: number;
  stepPerLot: number;
  lockPerLot: number;
  slPerLot: number;
  launch: LaunchMode;
};

export type Draft = {
  lots: string;
  step: string;
  lock: string;
  sl: string;
  launch: LaunchMode;
};

export type LogLine = { id: number; text: string; kind: "info" | "error" | "exit" };

export type Book = {
  day: string;
  armed: boolean;
  halt: boolean;
  lockedStrike: number | null;
  lockedCe: number | null;
  lockedPe: number | null;
  warnedCe: boolean;
  warnedPe: boolean;
  legs: { CE: Leg | null; PE: Leg | null };
  watches: { CE: Watch; PE: Watch };
  booked: number;
  /** Rupees versus the screen price. Negative means the fill was worse. */
  slip: number;
  floor: number;
  peak: number;
  startLots: number;
  logs: LogLine[];
  nextLogId: number;
};

export type WatchOrder = {
  type: "order";
  orderSide: "BUY" | "SELL";
  qty: number;
  reason: "open" | "flip";
  target: BookSide;
};

export type WatchResult = {
  watch: Watch;
  action: "hold" | "remember" | "pend" | "clear" | WatchOrder;
};

export const DEFAULT_SETTINGS: Settings = {
  lots: DEFAULT_LOTS,
  stepPerLot: DEFAULT_STEP_PER_LOT,
  lockPerLot: DEFAULT_LOCK_PER_LOT,
  slPerLot: DEFAULT_SL_PER_LOT,
  launch: "timer",
};

export function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

export function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

export function freshMark(): MarkState {
  return { last: null, held: null };
}

export function freshWatch(): Watch {
  return { memory: null, pending: null, pendingAt: null, quietUntil: 0 };
}

export function istClock(now = new Date()): {
  year: number;
  month: number;
  day: number;
  hh: number;
  mm: number;
  ss: number;
  date: string;
  sec: number;
  label: string;
} {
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
  const label = `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}`;
  return { year, month, day, hh, mm, ss, date, sec: hh * 3600 + mm * 60 + ss, label };
}

export function orderQty(lots: number, lotSize = LOT_SIZE): number | null {
  if (!Number.isInteger(lots) || lots < MIN_LOTS || lots > MAX_LOTS) return null;
  if (!Number.isInteger(lotSize) || lotSize <= 0) return null;
  return lots * lotSize;
}

export function syntheticFuture(seed: number, ce: number, pe: number): number {
  return seed + ce - pe;
}

/** Nearest 50. A price exactly 25 points away keeps the strike that sits on a hundred. */
export function roundVwapStrike(px: number): number {
  if (!Number.isFinite(px)) return NaN;
  const base = Math.floor((px + 1e-9) / 50) * 50;
  const dist = px - base;
  if (dist > 25 + 1e-9) return base + 50;
  if (dist < 25 - 1e-9) return base;
  return base % 100 === 0 ? base : base + 50;
}

export function chooseStrike(input: {
  seed: number;
  seedCe: number | null;
  seedPe: number | null;
  roundedCeId: number | null;
  roundedPeId: number | null;
  roundedCeLtp: number | null;
  roundedPeLtp: number | null;
}): number | null {
  if (!(input.seed > 0)) return null;
  if (!(input.seedCe != null && input.seedCe > 0 && input.seedPe != null && input.seedPe > 0)) return null;
  const rounded = roundVwapStrike(syntheticFuture(input.seed, input.seedCe, input.seedPe));
  if (!Number.isFinite(rounded)) return null;
  if (!(input.roundedCeId != null && input.roundedCeId > 0 && input.roundedPeId != null && input.roundedPeId > 0)) return null;
  if (!(input.roundedCeLtp != null && input.roundedCeLtp > 0 && input.roundedPeLtp != null && input.roundedPeLtp > 0)) return null;
  return rounded;
}

export const PREMIUM_MIN = 95;
export const PREMIUM_MAX = 120;

const EXPIRY_MONTH: Record<string, number> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};

function dayKey(year: number, month: number, day: number): string | null {
  if (!(year >= 2000 && year <= 2100 && month >= 1 && month <= 12 && day >= 1 && day <= 31)) return null;
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** Chain expiry api looks like 22Dec2026, 22DEC26, or 2026-12-22. */
export function expiryDayKey(api: string | null | undefined, today?: string): string | null {
  const raw = String(api || "").trim();
  if (!raw) return null;
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(raw);
  if (iso) return dayKey(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  const compact = raw.replace(/[\s\-_/]/g, "");
  if (/^\d{8}$/.test(compact)) return dayKey(Number(compact.slice(0, 4)), Number(compact.slice(4, 6)), Number(compact.slice(6, 8)));
  const named = /^(\d{1,2})([A-Za-z]{3,9})(\d{2}|\d{4})?$/.exec(compact);
  if (!named) return null;
  const month = EXPIRY_MONTH[named[2].slice(0, 3).toLowerCase()];
  if (!month) return null;
  const yearText = named[3];
  const year = yearText ? (yearText.length === 2 ? 2000 + Number(yearText) : Number(yearText)) : Number(String(today || "").slice(0, 4));
  return dayKey(year, month, Number(named[1]));
}

/**
 * The chain expiry date is the expiry day, including a holiday shift.
 * With no chain date, Tuesday is the NIFTY weekly expiry.
 */
export function isNiftyExpiryDay(today: string, expiryApi?: string | null): boolean {
  const key = expiryDayKey(expiryApi, today);
  if (key) return key === today;
  const parts = today.split("-").map(Number);
  if (parts.length !== 3 || parts.some((part) => !Number.isFinite(part))) return false;
  return new Date(Date.UTC(parts[0], parts[1] - 1, parts[2], 12)).getUTCDay() === 2;
}

export type PremiumRow = { strike: number; premium: number | null };

/** Highest premium inside 95 to 120. A tie keeps the lower strike. */
export function pickPremiumStrike(rows: PremiumRow[]): { strike: number; premium: number } | null {
  let best: { strike: number; premium: number } | null = null;
  for (const row of rows) {
    if (!(row.strike > 0) || row.premium == null || !Number.isFinite(row.premium)) continue;
    const premium = round2(row.premium);
    if (premium < PREMIUM_MIN || premium > PREMIUM_MAX) continue;
    if (!best || premium > best.premium || (premium === best.premium && row.strike < best.strike)) {
      best = { strike: row.strike, premium };
    }
  }
  return best;
}

export function premiumsReady(rows: PremiumRow[]): boolean {
  return rows.length > 0 && rows.every((row) => row.premium != null && row.premium > 0);
}

export function canLockNow(launch: LaunchMode, sec: number): boolean {
  if (launch === "normal") return true;
  return sec >= FREEZE_SEC;
}

export function canSendNow(launch: LaunchMode, sec: number): boolean {
  if (launch === "normal") return true;
  return sec >= OPEN_SEC;
}

/**
 * A print outside the bid-ask stays off the trade.
 * One jump off the last price stays off until the same price prints again.
 */
export function followMark(
  state: MarkState,
  ltp: number | null,
  bid: number | null,
  ask: number | null,
): { px: number | null; state: MarkState } {
  if (ltp == null || !Number.isFinite(ltp) || !(ltp > 0)) return { px: null, state };
  const px = round2(ltp);
  const book = bid != null && ask != null && bid > 0 && ask > 0;
  const lo = book ? round2(Math.min(bid, ask)) : null;
  const hi = book ? round2(Math.max(bid, ask)) : null;
  if (lo != null && hi != null && (px < lo || px > hi)) return { px: null, state };
  if (state.last != null && state.last > 0) {
    const band = Math.max(Math.abs(state.last) * JUMP_BAND, 0.05);
    if (Math.abs(px - state.last) > band + 1e-9) {
      if (state.held != null && round2(state.held) === px) return { px, state: { last: px, held: null } };
      return { px: null, state: { last: state.last, held: px } };
    }
  }
  return { px, state: { last: px, held: null } };
}

export function optionPx(input: {
  ltp: number | null;
  atp: number | null;
  bid: number | null;
  ask: number | null;
  ts: number | null;
  now: number;
  mark: MarkState;
}): { ltp: number | null; atp: number | null; bias: Bias; mark: MarkState } {
  if (input.ts != null && input.now - input.ts > STUCK_MS) {
    return { ltp: null, atp: null, bias: "missing", mark: input.mark };
  }
  const followed = followMark(input.mark, input.ltp, input.bid, input.ask);
  const atp = input.atp != null && Number.isFinite(input.atp) && input.atp > 0 ? round2(input.atp) : null;
  if (followed.px == null || atp == null) return { ltp: followed.px, atp, bias: "missing", mark: followed.state };
  if (followed.px === atp) return { ltp: followed.px, atp, bias: "equal", mark: followed.state };
  return { ltp: followed.px, atp, bias: followed.px > atp ? "above" : "below", mark: followed.state };
}

/** The price on the card. A last trade outside the bid-ask still counts. */
export function liveSide(ltp: number | null, atp: number | null): { ltp: number | null; atp: number | null; bias: Bias } {
  const px = ltp != null && Number.isFinite(ltp) && ltp > 0 ? round2(ltp) : null;
  const avg = atp != null && Number.isFinite(atp) && atp > 0 ? round2(atp) : null;
  if (px == null || avg == null) return { ltp: px, atp: avg, bias: "missing" };
  if (px === avg) return { ltp: px, atp: avg, bias: "equal" };
  return { ltp: px, atp: avg, bias: px > avg ? "above" : "below" };
}

export function watchStep(input: {
  now: number;
  bias: Bias;
  watch: Watch;
  position: BookSide | null;
  positionQty: number;
  selectedQty: number;
  canTrade: boolean;
}): WatchResult {
  const watch = input.watch;
  if (input.bias === "missing") return { watch, action: "hold" };
  if (input.bias === "equal") {
    if (watch.pending == null && watch.pendingAt == null) return { watch, action: "hold" };
    return { watch: { ...watch, pending: null, pendingAt: null }, action: "clear" };
  }
  if (watch.memory == null) {
    return { watch: { ...watch, memory: input.bias, pending: null, pendingAt: null }, action: "remember" };
  }
  if (input.bias === watch.memory) {
    if (watch.pending == null && watch.pendingAt == null) return { watch, action: "hold" };
    return { watch: { ...watch, pending: null, pendingAt: null }, action: "clear" };
  }
  const pendingAt = watch.pending === input.bias && watch.pendingAt != null ? watch.pendingAt : input.now;
  const nextWatch: Watch = { ...watch, pending: input.bias, pendingAt };
  const held = input.now - pendingAt;
  if (held < HOLD_MS) return { watch: nextWatch, action: "pend" };
  if (!input.canTrade || input.now < watch.quietUntil) return { watch: nextWatch, action: "hold" };
  const qty = input.positionQty > 0 ? input.positionQty : 0;
  if (input.position == null) {
    if (!(input.selectedQty > 0)) return { watch: nextWatch, action: "hold" };
    if (input.bias === "above") {
      return {
        watch: nextWatch,
        action: { type: "order", orderSide: "BUY", qty: input.selectedQty, reason: "open", target: "LONG" },
      };
    }
    return {
      watch: nextWatch,
      action: { type: "order", orderSide: "SELL", qty: input.selectedQty, reason: "open", target: "SHORT" },
    };
  }
  if (input.position === "LONG" && input.bias === "above") return { watch: nextWatch, action: "hold" };
  if (input.position === "SHORT" && input.bias === "below") return { watch: nextWatch, action: "hold" };
  if (!(qty > 0)) return { watch: nextWatch, action: "hold" };
  if (input.position === "SHORT" && input.bias === "above") {
    return {
      watch: nextWatch,
      action: { type: "order", orderSide: "BUY", qty: qty * 2, reason: "flip", target: "LONG" },
    };
  }
  return {
    watch: nextWatch,
    action: { type: "order", orderSide: "SELL", qty: qty * 2, reason: "flip", target: "SHORT" },
  };
}

export function memoryFor(position: BookSide): "above" | "below" {
  return position === "LONG" ? "above" : "below";
}

/** Buy above the screen, or sell under it, is a loss. */
export function slipRupees(orderSide: "BUY" | "SELL", signal: number, fill: number, qty: number): number {
  if (!(signal > 0) || !(fill > 0) || !(qty > 0)) return 0;
  const pts = orderSide === "BUY" ? round2(signal) - round2(fill) : round2(fill) - round2(signal);
  return roundMoney(pts * qty);
}

export function bookedRupees(position: BookSide, openFill: number, closeFill: number, qty: number): number {
  const sell = position === "LONG" ? closeFill : openFill;
  const buy = position === "LONG" ? openFill : closeFill;
  return roundMoney((sell - buy) * qty);
}

export function legMark(position: BookSide, fill: number, ltp: number | null, qty: number): number | null {
  if (ltp == null || !Number.isFinite(ltp) || !(qty > 0)) return null;
  const px = round2(ltp);
  const raw = position === "LONG" ? (px - fill) * qty : (fill - px) * qty;
  return roundMoney(raw);
}

export function cycleMark(booked: number, marks: Array<number | null>): number | null {
  let sum = booked;
  for (const mark of marks) {
    if (mark == null || !Number.isFinite(mark)) return null;
    sum += mark;
  }
  return roundMoney(sum);
}

export type Settle = {
  leg: Leg | null;
  bookedDelta: number;
  nextJob: Job | null;
  memory: "above" | "below" | null;
  failed: boolean;
};

export function settleFill(leg: Leg | null, job: Job, filledQty: number, fill: number, selectedQty: number): Settle {
  const qty = Math.floor(filledQty);
  if (!(qty > 0) || !(fill > 0)) return { leg, bookedDelta: 0, nextJob: null, memory: null, failed: true };
  const px = round2(fill);
  if (job.reason === "open" || job.reason === "open-new") {
    if (leg && leg.qty > 0) return { leg, bookedDelta: 0, nextJob: null, memory: null, failed: false };
    const position: BookSide = job.target === "SHORT" ? "SHORT" : "LONG";
    const got = Math.min(qty, job.qty);
    return {
      leg: {
        side: job.side,
        position,
        strike: job.strike,
        instrumentId: job.instrumentId,
        qty: got,
        fill: px,
      },
      bookedDelta: 0,
      nextJob: null,
      memory: memoryFor(position),
      failed: false,
    };
  }
  if (!leg || !(leg.qty > 0)) return { leg: null, bookedDelta: 0, nextJob: null, memory: null, failed: false };
  if (job.reason === "close" || job.reason === "finish") {
    const closed = Math.min(qty, leg.qty);
    const bookedDelta = bookedRupees(leg.position, leg.fill, px, closed);
    const left = leg.qty - closed;
    if (left > 0) {
      return {
        leg: { ...leg, qty: left },
        bookedDelta,
        nextJob: { ...job, qty: left, closeQty: left, reason: job.reason },
        memory: null,
        failed: false,
      };
    }
    if (job.reason === "finish" && (job.target === "LONG" || job.target === "SHORT")) {
      return {
        leg: null,
        bookedDelta,
        nextJob: {
          ...job,
          reason: "open-new",
          orderSide: job.target === "LONG" ? "BUY" : "SELL",
          qty: selectedQty,
          closeQty: 0,
          target: job.target,
        },
        memory: null,
        failed: false,
      };
    }
    return { leg: null, bookedDelta, nextJob: null, memory: null, failed: false };
  }
  const closeQty = Math.min(job.closeQty > 0 ? job.closeQty : leg.qty, leg.qty);
  const closed = Math.min(qty, closeQty);
  const bookedDelta = bookedRupees(leg.position, leg.fill, px, closed);
  const leftClose = closeQty - closed;
  if (leftClose > 0) {
    return {
      leg: { ...leg, qty: leg.qty - closed },
      bookedDelta,
      nextJob: { ...job, reason: "finish", qty: leftClose, closeQty: leftClose },
      memory: null,
      failed: false,
    };
  }
  const opened = qty - closeQty;
  const target: BookSide = job.target === "SHORT" ? "SHORT" : "LONG";
  if (opened <= 0) {
    return {
      leg: null,
      bookedDelta,
      nextJob: {
        ...job,
        reason: "open-new",
        orderSide: target === "LONG" ? "BUY" : "SELL",
        qty: selectedQty,
        closeQty: 0,
        target,
      },
      memory: null,
      failed: false,
    };
  }
  return {
    leg: { ...leg, position: target, qty: opened, fill: px },
    bookedDelta,
    nextJob: null,
    memory: memoryFor(target),
    failed: false,
  };
}

export function onOrderFail(job: Job, watch: Watch, now: number): { job: Job | null; watch: Watch } {
  const quiet: Watch = { ...watch, quietUntil: now + QUIET_MS };
  if (job.reason === "open" || job.reason === "flip") return { job: null, watch: quiet };
  return { job, watch: quiet };
}

export function jobAllowed(job: Job | null, leg: Leg | null): Job | null {
  if (!job) return null;
  if ((job.reason === "open" || job.reason === "open-new") && leg && leg.qty > 0) return null;
  return job;
}

export function closeJob(leg: Leg): Job {
  return {
    side: leg.side,
    orderSide: leg.position === "LONG" ? "SELL" : "BUY",
    qty: leg.qty,
    reason: "close",
    target: "FLAT",
    closeQty: leg.qty,
    strike: leg.strike,
    instrumentId: leg.instrumentId,
  };
}

export function slLine(slPerLot: number, lots: number): number {
  const per = Number.isFinite(slPerLot) ? Math.abs(slPerLot) : 0;
  const n = Number.isFinite(lots) && lots > 0 ? lots : 0;
  return roundMoney(-per * n);
}

export function stopHit(mark: number | null, line: number): boolean {
  if (mark == null || !Number.isFinite(mark)) return false;
  if (mark > 0) return false;
  return mark <= line + 1e-9;
}

export function trailKeep(peak: number, highTrail: number): number {
  return highTrail > 0 && peak + 1e-9 >= highTrail ? FLOOR_KEEP_HIGH : FLOOR_KEEP;
}

export function rollFloor(
  mark: number | null,
  floor: number,
  peak: number,
  step: number,
  lock: number,
  highTrail = HIGH_TRAIL_PER_LOT,
): { floor: number; peak: number; close: boolean } {
  if (mark == null || !Number.isFinite(mark)) return { floor, peak, close: false };
  let nextFloor = floor;
  let nextPeak = peak;
  const trailOn = floor > 0 || (step > 0 && mark + 1e-9 >= step);
  if (trailOn) {
    if (mark > nextPeak + 1e-9) nextPeak = mark;
    const lifted = Math.max(lock, roundMoney(nextPeak * trailKeep(nextPeak, highTrail)));
    nextFloor = Math.max(floor, roundMoney(lifted));
  }
  if (nextFloor < floor) nextFloor = floor;
  const close = nextFloor > 0 && mark <= nextFloor + 1e-9;
  return { floor: nextFloor, peak: nextPeak, close };
}

export function perLotFromTotal(total: number, lots: number): number | null {
  if (!Number.isFinite(total) || !Number.isInteger(lots) || lots < MIN_LOTS || lots > MAX_LOTS) return null;
  return roundMoney(Math.abs(total) / lots);
}

export function engineLots(settings: Settings, book: Pick<Book, "startLots" | "legs">): number {
  if (book.legs.CE || book.legs.PE) return book.startLots > 0 ? book.startLots : settings.lots;
  return settings.lots;
}

export function engineRupees(settings: Settings, lots: number): { step: number; lock: number; sl: number } {
  const n = lots > 0 ? lots : 0;
  return {
    step: roundMoney(settings.stepPerLot * n),
    lock: roundMoney(settings.lockPerLot * n),
    sl: slLine(settings.slPerLot, n),
  };
}

export function draftFromSettings(settings: Settings): Draft {
  const totals = engineRupees(settings, settings.lots);
  return {
    lots: String(settings.lots),
    step: String(totals.step),
    lock: String(totals.lock),
    sl: String(Math.abs(totals.sl)),
    launch: settings.launch,
  };
}

function parseMoney(raw: string): number | null {
  const text = raw.trim().replace(/,/g, "").replace(/₹/g, "");
  if (!/^-?\d+(\.\d+)?$/.test(text)) return null;
  const n = Number(text);
  return Number.isFinite(n) ? n : null;
}

export function scaleDraftLots(draft: Draft, nextLots: string): Draft {
  const prev = Number(draft.lots);
  const next = Number(nextLots);
  if (!Number.isInteger(prev) || prev < 1 || !Number.isInteger(next) || next < 1) return { ...draft, lots: nextLots };
  const scale = next / prev;
  const scaleBox = (raw: string) => {
    const n = parseMoney(raw);
    if (n == null) return raw;
    return String(roundMoney(n * scale));
  };
  return { ...draft, lots: nextLots, step: scaleBox(draft.step), lock: scaleBox(draft.lock), sl: scaleBox(draft.sl) };
}

export function validateDraft(draft: Draft): { ok: true; settings: Settings } | { ok: false; reason: string } {
  const lotsText = draft.lots.trim();
  if (!/^\d+$/.test(lotsText)) return { ok: false, reason: "Lots must be a whole number from 1 to 200." };
  const lots = Number(lotsText);
  if (!Number.isInteger(lots) || lots < MIN_LOTS || lots > MAX_LOTS) {
    return { ok: false, reason: "Lots must be a whole number from 1 to 200." };
  }
  const stepTotal = parseMoney(draft.step);
  const lockTotal = parseMoney(draft.lock);
  const slTotal = parseMoney(draft.sl);
  if (stepTotal == null || stepTotal < 0) return { ok: false, reason: "Step must be a rupee total of 0 or more." };
  if (lockTotal == null || lockTotal < 0) return { ok: false, reason: "Lock must be a rupee total of 0 or more." };
  if (slTotal == null || slTotal === 0) return { ok: false, reason: "SL must be a loss amount." };
  const stepPerLot = perLotFromTotal(stepTotal, lots);
  const lockPerLot = perLotFromTotal(lockTotal, lots);
  const slPerLot = perLotFromTotal(slTotal, lots);
  if (stepPerLot == null || lockPerLot == null || slPerLot == null) {
    return { ok: false, reason: "Lots must be a whole number from 1 to 200." };
  }
  return {
    ok: true,
    settings: {
      lots,
      stepPerLot,
      lockPerLot,
      slPerLot,
      launch: draft.launch === "normal" ? "normal" : "timer",
    },
  };
}

export function draftsMatch(settings: Settings, draft: Draft): boolean {
  const saved = draftFromSettings(settings);
  return (
    saved.lots === draft.lots.trim() &&
    Number(saved.step) === Number(draft.step) &&
    Number(saved.lock) === Number(draft.lock) &&
    Number(saved.sl) === Math.abs(Number(draft.sl)) &&
    saved.launch === draft.launch
  );
}

export function deskState(input: {
  indexOk: boolean;
  flattening: boolean;
  legs: { CE: Leg | null; PE: Leg | null };
  armed: boolean;
  launch: LaunchMode;
  lockedStrike: number | null;
  sec: number;
}): string {
  if (!input.indexOk) return "NIFTY only";
  if (input.flattening) return "Flattening";
  const open: string[] = [];
  if (input.legs.CE) open.push(`CE ${input.legs.CE.position}`);
  if (input.legs.PE) open.push(`PE ${input.legs.PE.position}`);
  if (open.length) return open.join(" · ");
  if (!input.armed) return "START is off";
  if (input.launch === "timer" && input.sec < FREEZE_SEC) return "Wait 09:14:55";
  if (input.launch === "timer" && input.sec < OPEN_SEC) return "Price locked";
  return "Watching";
}

export function hasLegs(book: Pick<Book, "legs">): boolean {
  return Boolean(book.legs.CE || book.legs.PE);
}

export function bookIsHot(book: Pick<Book, "armed" | "legs"> | null): boolean {
  if (!book) return false;
  return book.armed || hasLegs(book);
}

export function emptyBook(day: string, startLots = DEFAULT_LOTS): Book {
  return {
    day,
    armed: false,
    halt: false,
    lockedStrike: null,
    lockedCe: null,
    lockedPe: null,
    warnedCe: false,
    warnedPe: false,
    legs: { CE: null, PE: null },
    watches: { CE: freshWatch(), PE: freshWatch() },
    booked: 0,
    slip: 0,
    floor: 0,
    peak: 0,
    startLots,
    logs: [],
    nextLogId: 1,
  };
}

export function rollSessionDay(book: Book, today: string): Book {
  if (book.day === today || hasLegs(book)) return book;
  return {
    ...book,
    day: today,
    armed: false,
    halt: false,
    lockedStrike: null,
    lockedCe: null,
    lockedPe: null,
    warnedCe: false,
    warnedPe: false,
    booked: 0,
    slip: 0,
    floor: 0,
    peak: 0,
    watches: { CE: freshWatch(), PE: freshWatch() },
  };
}

export function appendLog(book: Book, text: string, kind: LogLine["kind"] = "info", now = new Date()): Book {
  const stamp = istClock(now).label;
  const line = /^\d{2}:\d{2}:\d{2}\s/.test(text) ? text : `${stamp}  ${text}`;
  const logs = [...book.logs, { id: book.nextLogId, text: line, kind }];
  return { ...book, logs: logs.length > MAX_LOG ? logs.slice(logs.length - MAX_LOG) : logs, nextLogId: book.nextLogId + 1 };
}

export function commitWatch(watch: Watch, memory: "above" | "below"): Watch {
  return { ...watch, memory, pending: null, pendingAt: null };
}

export function pickFill(ack: number | null, positionDelta: number | null): number | null {
  if (positionDelta != null && positionDelta > 0 && ack != null && ack > 0 && Math.abs(positionDelta - ack) + 1e-9 >= FILL_GAP) {
    return round2(positionDelta);
  }
  if (ack != null && ack > 0) return round2(ack);
  if (positionDelta != null && positionDelta > 0) return round2(positionDelta);
  return null;
}

export function positionDeltaFill(
  beforeQty: number,
  beforeAvg: number | null,
  afterQty: number,
  afterAvg: number | null,
): number | null {
  if (!Number.isFinite(beforeQty) || !Number.isFinite(afterQty) || afterQty === beforeQty) return null;
  if (afterAvg == null || !(afterAvg > 0)) return null;
  if (beforeQty === 0 || beforeAvg == null || !(beforeAvg > 0)) return round2(afterAvg);
  const sameSide = (beforeQty > 0 && afterQty > 0) || (beforeQty < 0 && afterQty < 0);
  if (!sameSide) return round2(afterAvg);
  const beforeAbs = Math.abs(beforeQty);
  const afterAbs = Math.abs(afterQty);
  const delta = afterAbs - beforeAbs;
  if (delta === 0) return null;
  if (delta < 0) return round2(afterAvg);
  const px = (afterAvg * afterAbs - beforeAvg * beforeAbs) / delta;
  return px > 0 ? round2(px) : null;
}

export type Bar = { t: number; o: number; h: number; l: number; c: number; v: number };
export type Print = { ts: number; px: number; vol: number };

export function foldPrint(bar: Bar | null, print: Print, bucketMs = BAR_MS): Bar {
  const t = Math.floor(print.ts / bucketMs) * bucketMs;
  const vol = print.vol > 0 ? print.vol : 0;
  if (!bar || bar.t !== t) return { t, o: print.px, h: print.px, l: print.px, c: print.px, v: vol };
  return {
    t,
    o: bar.o,
    h: Math.max(bar.h, print.px),
    l: Math.min(bar.l, print.px),
    c: print.px,
    v: bar.v + vol,
  };
}

export function applyCandles(bars: Bar[], print: Print, bucketMs = BAR_MS): Bar[] {
  const next = foldPrint(bars.length ? bars[bars.length - 1] : null, print, bucketMs);
  if (!bars.length || bars[bars.length - 1].t !== next.t) return [...bars, next];
  return [...bars.slice(0, -1), next];
}

export function sessionVwap(bars: Bar[]): number | null {
  let pv = 0;
  let volume = 0;
  for (const bar of bars) {
    if (!(bar.v > 0)) continue;
    const ohlc4 = (bar.o + bar.h + bar.l + bar.c) / 4;
    pv += ohlc4 * bar.v;
    volume += bar.v;
  }
  return volume > 0 ? pv / volume : null;
}

function storageGet(key: string): string | null {
  try {
    if (typeof sessionStorage !== "undefined") {
      const session = sessionStorage.getItem(key);
      if (session) return session;
    }
  } catch {
    /* ignore */
  }
  try {
    if (typeof localStorage !== "undefined") return localStorage.getItem(key);
  } catch {
    /* ignore */
  }
  return null;
}

function storageSet(key: string, raw: string): void {
  try {
    if (typeof sessionStorage !== "undefined") sessionStorage.setItem(key, raw);
  } catch {
    /* ignore */
  }
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(key, raw);
  } catch {
    /* ignore */
  }
}

function storageDrop(key: string): void {
  try {
    if (typeof sessionStorage !== "undefined") sessionStorage.removeItem(key);
  } catch {
    /* ignore */
  }
  try {
    if (typeof localStorage !== "undefined") localStorage.removeItem(key);
  } catch {
    /* ignore */
  }
}

function bookKey(mode: DeskMode): string {
  return mode === "demo" ? BOOK_DEMO_KEY : BOOK_LIVE_KEY;
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function parseWatch(raw: unknown): Watch {
  const row = raw && typeof raw === "object" ? (raw as Watch) : null;
  const memory = row?.memory === "above" || row?.memory === "below" ? row.memory : null;
  const pending = row?.pending === "above" || row?.pending === "below" ? row.pending : null;
  return {
    memory,
    pending,
    pendingAt: pending && num(row?.pendingAt) != null ? Number(row?.pendingAt) : null,
    quietUntil: num(row?.quietUntil) ?? 0,
  };
}

function parseLeg(raw: unknown, side: OptionSide): Leg | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Leg;
  const position = row.position === "LONG" || row.position === "SHORT" ? row.position : null;
  const qty = num(row.qty);
  const fill = num(row.fill);
  const strike = num(row.strike);
  const instrumentId = num(row.instrumentId);
  if (!position || qty == null || !(qty > 0) || fill == null || !(fill > 0) || strike == null || instrumentId == null) return null;
  return { side, position, qty, fill, strike, instrumentId };
}

export function parseBook(raw: unknown, today: string): Book | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Book;
  if (row.day !== today) return null;
  const logs = Array.isArray(row.logs)
    ? row.logs
        .filter((line) => line && typeof line.text === "string")
        .slice(-MAX_LOG)
        .map((line, index) => ({
          id: num(line.id) ?? index + 1,
          text: line.text,
          kind: (line.kind === "error" || line.kind === "exit" ? line.kind : "info") as LogLine["kind"],
        }))
    : [];
  const nextLogId = logs.reduce((max, line) => Math.max(max, line.id), 0) + 1;
  return {
    day: today,
    armed: row.armed === true,
    halt: row.halt === true,
    lockedStrike: num(row.lockedStrike),
    lockedCe: num(row.lockedCe),
    lockedPe: num(row.lockedPe),
    warnedCe: row.warnedCe === true,
    warnedPe: row.warnedPe === true,
    legs: {
      CE: parseLeg(row.legs?.CE, "CE"),
      PE: parseLeg(row.legs?.PE, "PE"),
    },
    watches: { CE: parseWatch(row.watches?.CE), PE: parseWatch(row.watches?.PE) },
    booked: num(row.booked) ?? 0,
    slip: num(row.slip) ?? 0,
    floor: num(row.floor) ?? 0,
    peak: num(row.peak) ?? 0,
    startLots: num(row.startLots) && Number(row.startLots) > 0 ? Math.floor(Number(row.startLots)) : DEFAULT_LOTS,
    logs,
    nextLogId,
  };
}

export function parseSettings(raw: unknown): Settings {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_SETTINGS };
  const row = raw as Settings;
  const lots = num(row.lots);
  const stepPerLot = num(row.stepPerLot);
  const lockPerLot = num(row.lockPerLot);
  const slPerLot = num(row.slPerLot);
  return {
    lots: lots != null && Number.isInteger(lots) && lots >= MIN_LOTS && lots <= MAX_LOTS ? lots : DEFAULT_LOTS,
    stepPerLot: stepPerLot != null && stepPerLot >= 0 ? stepPerLot : DEFAULT_STEP_PER_LOT,
    lockPerLot: lockPerLot != null && lockPerLot >= 0 ? lockPerLot : DEFAULT_LOCK_PER_LOT,
    slPerLot: slPerLot != null && slPerLot > 0 ? Math.abs(slPerLot) : DEFAULT_SL_PER_LOT,
    launch: row.launch === "normal" ? "normal" : "timer",
  };
}

export function loadSettings(): Settings {
  try {
    const raw = storageGet(SETTINGS_KEY);
    return parseSettings(raw ? JSON.parse(raw) : null);
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(settings: Settings): void {
  storageSet(SETTINGS_KEY, JSON.stringify(settings));
}

export function loadBook(mode: DeskMode, today = istClock().date): Book | null {
  try {
    const raw = storageGet(bookKey(mode));
    if (!raw) return null;
    return parseBook(JSON.parse(raw), today);
  } catch {
    return null;
  }
}

export function saveBook(mode: DeskMode, book: Book): void {
  storageSet(bookKey(mode), JSON.stringify(book));
}

export function loadMode(): DeskMode {
  try {
    const raw = storageGet(MODE_KEY);
    return raw === "demo" ? "demo" : "live";
  } catch {
    return "live";
  }
}

export function saveMode(mode: DeskMode): void {
  storageSet(MODE_KEY, mode);
}

export function standardVwapHot(today = istClock().date): boolean {
  return bookIsHot(loadBook("live", today)) || bookIsHot(loadBook("demo", today));
}

export function writeFlatBooks(today: string, startLots = DEFAULT_LOTS): void {
  const flat = emptyBook(today, startLots);
  saveBook("live", flat);
  saveBook("demo", flat);
}

export function dropVwapDay(): void {
  storageDrop(BOOK_LIVE_KEY);
  storageDrop(BOOK_DEMO_KEY);
  storageDrop(BAR_KEY);
}
