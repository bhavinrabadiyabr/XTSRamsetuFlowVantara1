/**
 * TASF flip rules. Run: node --experimental-strip-types src/lib/tasfFlipRules.test.ts
 */
import {
  applyBookFill,
  applyFlipFill,
  applyQuiet,
  applyReverseFill,
  decide,
  deskState,
  entryStrike,
  flipBookAction,
  flipBuyQtyFor,
  freshEngine,
  lockHit,
  longStop,
  makeLong,
  makeShort,
  nextLong,
  nextShortTrail,
  pickNearest70,
  roundStrike,
  sellQtyFor,
  shortTrigger,
  tradeMark,
  updateLock,
  validateFlipDraft,
  type DeskInput,
  type FlipEngine,
  type Leg,
} from "./tasfFlipRules.ts";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

function clock(hh: number, mm: number, ss = 0): number {
  return hh * 3600 + mm * 60 + ss;
}

function desk(over: Partial<Omit<DeskInput, "engine">> & { engine?: Partial<FlipEngine> } = {}): DeskInput {
  const { engine: patch, ...rest } = over;
  return {
    running: true,
    seekEntry: true,
    mode: "timer",
    lots: 2,
    lotSize: 65,
    flipPct: 15,
    clockSec: clock(9, 15, 1),
    spot: 24520,
    ceLtp: 100,
    peLtp: 90,
    ceId: 11,
    peId: 22,
    ceBook: { kind: "flat" },
    peBook: { kind: "flat" },
    ceWorking: false,
    peWorking: false,
    rows: [],
    ...rest,
    engine: { ...freshEngine(), ...patch },
  };
}

assert(sellQtyFor(1, 65) === 65 && flipBuyQtyFor(1, 65) === 130, "1 NIFTY lot sells 65 and flip-buys 130");
assert(sellQtyFor(3, 65) === 195 && flipBuyQtyFor(3, 65) === 390, "3 NIFTY lots sell 195 and flip-buy 390");
assert(sellQtyFor(2, 20) === 40 && flipBuyQtyFor(2, 20) === 80, "2 SENSEX lots sell 40 and flip-buy 80");
assert(sellQtyFor(2, 65) === 130 && flipBuyQtyFor(2, 65) === 260, "default 2 NIFTY lots sell 130 and flip-buy 260");

assert(roundStrike(24524) === 24500, "pre-open 24524 stages 24500");
assert(roundStrike(24525) === 24550, "pre-open 24525 stages 24550");
assert(entryStrike(24560, 24500) === 24500, "anchor 60 keeps the staged strike");
assert(entryStrike(24561, 24500) === 24550, "a wider gap uses the live ATM");
assert(entryStrike(24439, 24500) === 24450, "a wider gap below spot rounds to 50");
assert(shortTrigger(10.03, 15) === 11.53, "flip trigger rounds to 2 decimals");
assert(longStop(100.05) === 90.05, "long stop is buy average × 0.90 rounded");

const staged = decide(desk({ clockSec: clock(9, 12), mode: "normal", spot: 24524 }));
assert(staged.order === "HOLD" && staged.reason === "Stage only. No sell.", "09:12 stages and does not sell");
assert(staged.quiet.some((row) => row.type === "stage" && row.atm === 24500), "staged ATM is 24500");

const tooEarly = decide(desk({ clockSec: clock(9, 9), mode: "timer" }));
assert(tooEarly.order === "HOLD" && tooEarly.reason === "Timer waits for 09:15:01.", "timer does not sell before 09:15:01");

const normalEarly = decide(desk({ clockSec: clock(9, 9), mode: "normal", spot: 24520 }));
assert(normalEarly.orders.length === 2 && normalEarly.orders.every((row) => row.type === "sell" && row.qty === 130), "normal sells both as soon as START is on");
assert(normalEarly.reason.includes("Synthetic"), "entry logs the synthetic");
assert(normalEarly.quiet.some((row) => row.type === "lock-strike" && row.strike === 24500), "entry locks the strike");

const opened = decide(desk());
assert(opened.order.includes("SELL CE 24500 x 130") && opened.order.includes("SELL PE 24500 x 130"), "timer at 09:15:01 sells both");
assert(opened.reason.includes("Synthetic 24510.00"), "synthetic is ATM + CE − PE");

const adopt = decide(desk({
  ceBook: { kind: "short", qty: 130, avg: 101 },
  peBook: { kind: "short", qty: 130, avg: 88 },
}));
assert(adopt.orders.length === 0, "an existing short is not sold again");
assert(adopt.quiet.filter((row) => row.type === "adopt-short").length === 2, "both open shorts are adopted");

const missed = decide(desk({
  engine: { ceAttempt: true, peAttempt: true },
  ceBook: { kind: "stale" },
  peBook: { kind: "stale" },
}));
assert(missed.orders.length === 0 && missed.reason.includes("unproven"), "a missed sell is not a second sell while the book is stale");

const failed = decide(desk({
  engine: { ceAttempt: true, peAttempt: true, lockedStrike: 24500 },
  ceBook: { kind: "flat" },
  peBook: { kind: "flat" },
}));
assert(failed.orders.length === 2 && failed.reason.includes("Missed sell failed"), "a flat book proves the sell failed");

const ce = makeShort({ side: "CE", strike: 24500, instrumentId: 11, qty: 130, fill: 100, flipPct: 15 });
const pe = makeShort({ side: "PE", strike: 24500, instrumentId: 22, qty: 130, fill: 80, flipPct: 15 });
let engine: FlipEngine = { ...freshEngine(), ce, pe, paired: true, cycle: { lots: 2, flipPct: 15, sellQty: 130, flipQty: 260 } };
let step = decide(desk({ seekEntry: false, engine, ceLtp: 90, peLtp: 80, ceBook: { kind: "short", qty: 130, avg: 100 }, peBook: { kind: "short", qty: 130, avg: 80 } }));
engine = { ...applyQuiet(engine, step.quiet), lock: step.lock };
assert(engine.ce?.position === "SHORT" && engine.ce.trailLow === 90 && engine.ce.trigger === 103.5, "a lower print ratchets the trail and the trigger");
step = decide(desk({ seekEntry: false, engine, ceLtp: 95, peLtp: 80, ceBook: { kind: "short", qty: 130, avg: 100 }, peBook: { kind: "short", qty: 130, avg: 80 } }));
engine = applyQuiet(engine, step.quiet);
assert(engine.ce?.position === "SHORT" && engine.ce.trailLow === 90 && engine.ce.trigger === 103.5, "the trigger never rises while short");
step = decide(desk({ seekEntry: false, engine, ceLtp: 103.5, peLtp: 80, ceBook: { kind: "short", qty: 130, avg: 100 }, peBook: { kind: "short", qty: 130, avg: 80 } }));
assert(step.orders.length === 1 && step.orders[0]?.type === "flip-buy" && step.orders[0].qty === 260 && step.orders[0].shortQty === 130, "flip buys the saved quantity");

const dropped = decide(desk({
  seekEntry: false,
  engine,
  ceLtp: 103.5,
  peLtp: 80,
  ceBook: { kind: "flat" },
  peBook: { kind: "short", qty: 130, avg: 80 },
}));
assert(dropped.orders.length === 0 && dropped.quiet.some((row) => row.type === "drop" && row.side === "CE"), "a flat book drops the short");

const adoptedLong = decide(desk({
  seekEntry: false,
  engine,
  ceLtp: 103.5,
  peLtp: 80,
  ceBook: { kind: "long", qty: 130, avg: 104 },
  peBook: { kind: "short", qty: 130, avg: 80 },
}));
assert(adoptedLong.orders.length === 0 && adoptedLong.quiet.some((row) => row.type === "adopt-long"), "a long book is adopted and not bought again");

const other = decide(desk({
  seekEntry: false,
  engine,
  ceLtp: 103.5,
  peLtp: 80,
  ceBook: { kind: "other", net: -40 },
  peBook: { kind: "short", qty: 130, avg: 80 },
}));
assert(other.orders.length === 0 && other.reason.includes("does not match"), "a different net size holds the flip");

const staleFlip = decide(desk({
  seekEntry: false,
  engine,
  ceLtp: 103.5,
  peLtp: 80,
  ceBook: { kind: "stale" },
  peBook: { kind: "short", qty: 130, avg: 80 },
}));
assert(staleFlip.orders[0]?.type === "flip-buy" && staleFlip.reason.includes("stale"), "a stale book still flips the short this desk sold");

const staleHold = decide(desk({
  seekEntry: false,
  engine: { ...engine, ceStaleBlock: true },
  ceLtp: 103.5,
  peLtp: 80,
  ceBook: { kind: "stale" },
  peBook: { kind: "short", qty: 130, avg: 80 },
}));
assert(staleHold.orders.length === 0, "a second stale flip waits while the book is missing");

const working = decide(desk({
  seekEntry: false,
  engine,
  ceLtp: 103.5,
  peLtp: 80,
  ceWorking: true,
  ceBook: { kind: "short", qty: 130, avg: 100 },
  peBook: { kind: "short", qty: 130, avg: 80 },
}));
assert(working.orders.length === 0 && working.reason.includes("working"), "a working flip is not sent again");

const blocked = decide(desk({
  seekEntry: false,
  engine: {
    ...engine,
    ce: makeLong({ side: "CE", strike: 24500, instrumentId: 11, qty: 130, buyAvg: 110 }),
  },
  ceLtp: 112,
  peLtp: 92,
  peBook: { kind: "short", qty: 130, avg: 80 },
}));
assert(blocked.orders.length === 0 && blocked.state === "STATE_B_BULLISH" && blocked.reason.includes("blocked"), "the second leg does not flip into both long");

const tooSmall = decide(desk({
  seekEntry: false,
  engine: { ...engine, cycle: { lots: 1, flipPct: 15, sellQty: 65, flipQty: 65 }, ce: { ...ce, qty: 130 } },
  ceLtp: 115,
  peLtp: 80,
  ceBook: { kind: "short", qty: 130, avg: 100 },
  peBook: { kind: "short", qty: 130, avg: 80 },
}));
assert(tooSmall.orders.length === 0 && tooSmall.reason.includes("below"), "flip buy must cover the open short");

const long = makeLong({ side: "CE", strike: 24500, instrumentId: 11, qty: 130, buyAvg: 100 });
const reverse = decide(desk({
  seekEntry: false,
  engine: { ...engine, ce: long, pe: null },
  ceLtp: 90,
  peLtp: null,
  ceBook: { kind: "long", qty: 130, avg: 100 },
}));
assert(reverse.orders[0]?.type === "reverse-sell" && reverse.orders[0].qty === 260, "reverse sells the long plus the saved short");
assert(reverse.state === "STATE_B_BULLISH", "CE long is the bullish state");

const armed = nextLong(long, 115);
assert(armed.kind === "arm" && armed.trailHigh === 115, "+15% arms the trail high");
const armedLeg = { ...long, armed: true, trailHigh: 115 };
assert(nextLong(armedLeg, 90).kind === "book", "after the arm the −10% stop is not used");
assert(nextLong(armedLeg, 120).kind === "ratchet", "the trail high only ratchets up");
assert(nextLong({ ...armedLeg, trailHigh: 120 }, 114).kind === "book", "a −5% pullback from the high books the long");
assert(nextShortTrail(ce, 110, 15) == null, "a higher print does not lift the short trail");

const rows = [
  { strike: 24500, ltp: 80, instrumentId: 1 },
  { strike: 24550, ltp: 72, instrumentId: 2 },
  { strike: 24600, ltp: 68, instrumentId: 3 },
  { strike: 24450, ltp: 72, instrumentId: 4 },
  { strike: 24400, ltp: 68, instrumentId: 5 },
];
const cePick = pickNearest70(rows, "CE", 24520, 24500, 24500);
assert(cePick?.strike === 24600, "an equal ₹70 distance keeps the higher CE");
const pePick = pickNearest70(rows, "PE", 24520, 24500, 24450);
assert(pePick?.strike === 24400, "an equal ₹70 distance keeps the lower PE");
assert(pickNearest70(rows, "CE", 24520, 24500, 24600)?.strike === 24550, "the closed strike is not reused");
assert(pickNearest70([{ strike: 24600, ltp: 0, instrumentId: 3 }], "CE", 24520, 24500, 24500) == null, "a non-positive price is not a quote");

const rebalance = decide(desk({
  seekEntry: false,
  running: true,
  engine: { ...freshEngine(), paired: true, rebalance: { side: "CE", closedStrike: 24500 }, cycle: engine.cycle },
  rows,
  ceLtp: null,
  peLtp: null,
}));
assert(rebalance.orders[0]?.type === "sell" && rebalance.orders[0].strike === 24600 && rebalance.orders[0].role === "REBALANCE", "after the book, sell the CE nearest ₹70");

let lock = updateLock({ step1: false, trail: false, peak: 0, floor: null }, 3120, 2);
assert(lock.step1 && lock.floor === 2000 && !lock.trail, "2 lots arm the ₹3,000 step and lock ₹2,000");
assert(!lockHit(lock, 3120), "the first print above the floor does not square");
lock = updateLock(lock, 4000, 2);
assert(lock.trail && lock.floor === 3200, "the trail floor is 80% of the peak and scales in rupees only");
lock = updateLock(lock, 5000, 2);
assert(lock.peak === 5000 && lock.floor === 4000, "the floor rises with the peak");
lock = updateLock(lock, 4500, 2);
assert(lock.floor === 4000 && lock.peak === 5000, "the floor does not fall");
assert(lockHit(lock, 4000), "a print on the floor squares");

const rich = decide(desk({
  seekEntry: false,
  engine: { ...engine, lock, ce: { ...ce, fill: 100, trailLow: 100, trigger: 115 }, pe: { ...pe, fill: 100, qty: 130 } },
  ceLtp: 90,
  peLtp: 90,
  ceBook: { kind: "short", qty: 130, avg: 100 },
  peBook: { kind: "short", qty: 130, avg: 100 },
}));
assert(rich.orders.length === 2 && rich.orders.every((row) => row.type === "square" && row.label === "PROFIT-LOCK"), "profit lock squares every leg");
assert(rich.quiet.some((row) => row.type === "await-start"), "the next entry waits for START");

const loss = decide(desk({
  seekEntry: false,
  lots: 10,
  engine: { ...engine, ce, pe: null },
  ceLtp: 140,
  peLtp: null,
  ceBook: { kind: "short", qty: 130, avg: 100 },
}));
assert(loss.orders[0]?.type === "square" && loss.orders[0].label === "DAY-LOSS", "day loss is −₹5,000 on the whole book");

const target = decide(desk({
  seekEntry: false,
  running: true,
  engine: { ...freshEngine(), dayRealized: 15000 },
}));
assert(target.orders.length === 0 && target.quiet.some((row) => row.type === "halt" && row.label === "DAY-TARGET"), "a flat book at +₹15,000 still halts the day");

const square = decide(desk({
  seekEntry: false,
  clockSec: clock(15, 15),
  engine,
  ceLtp: 100,
  peLtp: 80,
}));
assert(square.orders.length === 2 && square.orders.every((row) => row.type === "square" && row.label === "15:15"), "15:15 flattens every leg");

assert(tradeMark(250, 100, false) === 0, "a flat book is 0");
assert(tradeMark(250, 100, true) === 350, "trade mark adds the open mark and this cycle");

const flipped = applyFlipFill(ce, 110, 260);
assert(flipped.covered && flipped.booked === (100 - 110) * 130 && flipped.next?.position === "LONG" && flipped.next.qty === 130, "fresh long is flip buy minus the short");
assert(deskState(flipped.next, pe) === "STATE_B_BULLISH", "CE flip is bullish");
const reversed = applyReverseFill(long, 90, 260, 15);
assert(reversed.next?.position === "SHORT" && reversed.next.qty === 130 && reversed.next.trigger === shortTrigger(90, 15), "reverse opens a new short with a fresh trail");
assert(applyBookFill(long, 130, 130).booked === 30 * 130, "booking the long uses the sell fill");
assert(flipBookAction({ kind: "flat" }, 130, false) === "drop", "net 0 drops");
assert(flipBookAction({ kind: "stale" }, 130, true) === "hold", "a working flip is held");

const bothLong: Leg = makeLong({ side: "PE", strike: 24000, instrumentId: 9, qty: 20, buyAvg: 70 });
assert(deskState(flipped.next, bothLong) === "BLOCKED", "both legs long is blocked");

const stopped = decide(desk({
  running: false,
  seekEntry: false,
  engine,
  ceLtp: 103.5,
  peLtp: 80,
  ceBook: { kind: "short", qty: 130, avg: 100 },
  peBook: { kind: "short", qty: 130, avg: 80 },
}));
assert(stopped.orders.length === 0, "stop does not send another flip");

const flatEarly = decide(desk({
  seekEntry: false,
  engine: { ...freshEngine(), ce, pe: null, paired: true, cycle: engine.cycle },
  ceLtp: 90,
  ceBook: { kind: "flat" },
}));
assert(flatEarly.orders.length === 0 && flatEarly.quiet.some((row) => row.type === "drop" && row.side === "CE"), "a flat book drops the short before the flip");

const stuck = { ...ce, trailLow: 86.86, trigger: 111.49 };
const repaired = decide(desk({
  seekEntry: false,
  engine: { ...freshEngine(), ce: stuck, pe: null, paired: true, cycle: engine.cycle },
  ceLtp: 90,
  ceBook: { kind: "short", qty: 130, avg: 100 },
}));
const repairedEngine = applyQuiet({ ...freshEngine(), ce: stuck }, repaired.quiet);
assert(repairedEngine.ce?.position === "SHORT" && repairedEngine.ce.trigger <= shortTrigger(repairedEngine.ce.trailLow, 15) + 1e-9 && repairedEngine.ce.trigger < 111, "a trigger above the trail is pulled down");

const broker = decide(desk({
  seekEntry: false,
  lots: 1,
  actualMtm: 4000,
  bookOpen: true,
  engine: { ...freshEngine(), ce, pe, paired: true, cycle: { lots: 1, flipPct: 15, sellQty: 65, flipQty: 130 } },
  ceLtp: 100,
  peLtp: 80,
  ceBook: { kind: "short", qty: 65, avg: 100 },
  peBook: { kind: "short", qty: 65, avg: 80 },
}));
assert(broker.dayMtm === 4000 && broker.cycleMtm === 4000, "day uses the broker MTM");
assert(broker.lock.trail && broker.lock.floor === 3200, "the profit trail arms from the broker MTM");
assert(broker.orders.length === 0, "the arming print does not square");

const pulled = decide(desk({
  seekEntry: false,
  lots: 1,
  actualMtm: 3200,
  bookOpen: true,
  engine: { ...freshEngine(), ce, pe, paired: true, lock: broker.lock, cycle: { lots: 1, flipPct: 15, sellQty: 65, flipQty: 130 } },
  ceLtp: 100,
  peLtp: 80,
  ceBook: { kind: "short", qty: 65, avg: 100 },
  peBook: { kind: "short", qty: 65, avg: 80 },
}));
assert(pulled.orders.length === 2 && pulled.orders.every((row) => row.type === "square" && row.label === "PROFIT-LOCK"), "a later print on the floor squares");

const realized = decide(desk({
  running: true,
  seekEntry: false,
  actualMtm: 4725.5,
  bookOpen: false,
  engine,
  ceLtp: 130,
  peLtp: 105,
  ceBook: { kind: "flat" },
  peBook: { kind: "flat" },
}));
assert(realized.orders.length === 0 && realized.dayMtm === 4725.5, "a flat book shows the realized MTM and does not buy");
assert(realized.quiet.filter((row) => row.type === "drop").length === 2, "a flat book drops the phantom legs");

const customLock = updateLock(
  { step1: false, trail: false, peak: 0, floor: null },
  600,
  1,
  { step1PerLot: 500, lockPerLot: 300, trailPerLot: 900, trailPct: 50 },
);
assert(customLock.step1 && customLock.floor === 300 && !customLock.trail, "saved step and lock rupees arm the floor");
const customTrail = updateLock(customLock, 1000, 1, { step1PerLot: 500, lockPerLot: 300, trailPerLot: 900, trailPct: 50 });
assert(customTrail.trail && customTrail.floor === 500, "saved trail percent is half the peak");

const saved = validateFlipDraft("1", "12", "800", "400", "1200", "70");
assert(saved.ok && saved.flipPct === 12 && saved.step1PerLot === 800 && saved.lockPerLot === 400 && saved.trailPerLot === 1200 && saved.trailPct === 70, "the text boxes save the five settings");
assert(!validateFlipDraft("1", "12", "400", "800", "1200", "70").ok, "lock cannot sit above step 1");

const openShort = makeShort({ side: "CE", strike: 24500, instrumentId: 11, qty: 65, fill: 100, flipPct: 15 });
const retuned = decide(desk({
  seekEntry: false,
  flipPct: 10,
  engine: { ...freshEngine(), ce: openShort, paired: true, cycle: { lots: 1, flipPct: 15, sellQty: 65, flipQty: 130 } },
  ceLtp: 100,
  peLtp: null,
  ceBook: { kind: "short", qty: 65, avg: 100 },
}));
const retunedEngine = applyQuiet({ ...freshEngine(), ce: openShort }, retuned.quiet);
assert(retunedEngine.ce?.position === "SHORT" && retunedEngine.ce.trigger === shortTrigger(100, 10), "a saved flip trigger percent moves the live trigger");

console.log("tasf flip rules ok");
