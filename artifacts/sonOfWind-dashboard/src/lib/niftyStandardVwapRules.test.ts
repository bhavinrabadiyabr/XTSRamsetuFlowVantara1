/**
 * Nifty Standard VWAP rules.
 * Run: node --experimental-strip-types src/lib/niftyStandardVwapRules.test.ts
 */
import {
  BAR_KEY,
  BOOK_DEMO_KEY,
  BOOK_LIVE_KEY,
  DEFAULT_SETTINGS,
  EMPTY_LOG,
  HOLD_MS,
  SETTINGS_KEY,
  applyCandles,
  bookedRupees,
  bookIsHot,
  canLockNow,
  canSendNow,
  chooseStrike,
  closeJob,
  commitWatch,
  cycleMark,
  deskState,
  draftFromSettings,
  draftsMatch,
  appendLog,
  emptyBook,
  engineRupees,
  foldPrint,
  followMark,
  freshMark,
  freshWatch,
  jobAllowed,
  legMark,
  liveSide,
  memoryFor,
  onOrderFail,
  optionPx,
  orderQty,
  perLotFromTotal,
  expiryDayKey,
  isNiftyExpiryDay,
  pickFill,
  pickPremiumStrike,
  positionDeltaFill,
  premiumsReady,
  rollFloor,
  rollSessionDay,
  roundVwapStrike,
  scaleDraftLots,
  sessionVwap,
  settleFill,
  slipRupees,
  slLine,
  stopHit,
  syntheticFuture,
  validateDraft,
  watchStep,
  type Job,
  type Leg,
} from "./niftyStandardVwapRules.ts";
import { runMorningDesk } from "./morningDesk.ts";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

const memLocal = new Map<string, string>();
const memSession = new Map<string, string>();
const store = (mem: Map<string, string>) => ({
  getItem: (key: string) => (mem.has(key) ? mem.get(key)! : null),
  setItem: (key: string, value: string) => {
    mem.set(key, value);
  },
  removeItem: (key: string) => {
    mem.delete(key);
  },
});
Object.defineProperty(globalThis, "localStorage", { value: store(memLocal), configurable: true });
Object.defineProperty(globalThis, "sessionStorage", { value: store(memSession), configurable: true });

assert(orderQty(1) === 65, "one lot is 65");
assert(orderQty(2) === 130, "two lots are 130");
assert(orderQty(200) === 13000, "200 lots is the top");
assert(orderQty(0) == null && orderQty(201) == null && orderQty(1.5) == null, "lots stay inside 1 to 200");

assert(roundVwapStrike(25926) === 25950, "25926 rounds to 25950");
assert(roundVwapStrike(25974) === 25950, "25974 rounds to 25950");
assert(roundVwapStrike(25975) === 26000, "25975 takes the hundred");
assert(roundVwapStrike(26025) === 26000, "26025 keeps the hundred");
assert(roundVwapStrike(26026) === 26050, "26026 rounds to 26050");
assert(roundVwapStrike(26074) === 26050, "26074 rounds to 26050");
assert(roundVwapStrike(25925) === 25900, "25925 keeps the hundred");
const worked = syntheticFuture(25850, 249.05, 211.25);
assert(Math.abs(worked - 25887.8) < 1e-9, "worked synthetic is 25887.80");
assert(roundVwapStrike(worked) === 25900, "25887.80 rounds to 25900");
assert(
  chooseStrike({
    seed: 25850,
    seedCe: 249.05,
    seedPe: 211.25,
    roundedCeId: 11,
    roundedPeId: 12,
    roundedCeLtp: 200,
    roundedPeLtp: 180,
  }) === 25900,
  "strike locks only when both rounded ids and premiums are live",
);
assert(
  chooseStrike({
    seed: 25850,
    seedCe: 249.05,
    seedPe: 0,
    roundedCeId: 11,
    roundedPeId: 12,
    roundedCeLtp: 1,
    roundedPeLtp: 1,
  }) == null,
  "a dead seed premium does not lock",
);

assert(expiryDayKey("22Dec2026") === "2026-12-22", "expiry api 22Dec2026 parses");
assert(expiryDayKey("22DEC26") === "2026-12-22", "a two-digit expiry year parses");
assert(expiryDayKey("2026-12-22T00:00:00") === "2026-12-22", "an ISO expiry parses");
assert(isNiftyExpiryDay("2026-12-21", "22Dec2026") === false, "Monday before expiry keeps strike sync");
assert(isNiftyExpiryDay("2026-12-22", "22Dec2026") === true, "the chain expiry day uses premium strikes");
assert(isNiftyExpiryDay("2026-12-21", "21Dec2026") === true, "a holiday-shifted expiry still counts");
assert(isNiftyExpiryDay("2026-12-22", null) === true, "with no chain date, Tuesday is expiry");
assert(isNiftyExpiryDay("2026-12-21", null) === false, "with no chain date, Monday is not expiry");
const cePick = pickPremiumStrike([
  { strike: 25900, premium: 95 },
  { strike: 25850, premium: 102 },
  { strike: 25800, premium: 110 },
  { strike: 25750, premium: 118 },
  { strike: 25700, premium: 125 },
]);
assert(cePick?.premium === 118 && cePick.strike === 25750, "CE takes the highest premium inside 95 to 120");
const pePick = pickPremiumStrike([
  { strike: 25900, premium: 96 },
  { strike: 25950, premium: 105 },
  { strike: 26000, premium: 115 },
  { strike: 26050, premium: 119 },
  { strike: 26100, premium: 123 },
]);
assert(pePick?.premium === 119 && pePick.strike === 26050, "PE takes its own highest premium inside 95 to 120");
assert(pickPremiumStrike([{ strike: 1, premium: 95 }, { strike: 2, premium: 120 }])?.premium === 120, "95 and 120 stay inside the range");
assert(pickPremiumStrike([{ strike: 1, premium: 94.95 }, { strike: 2, premium: 120.05 }]) == null, "a premium outside 95 to 120 selects nothing");
assert(pickPremiumStrike([{ strike: 26000, premium: 110 }, { strike: 25950, premium: 110 }])?.strike === 25950, "the same premium keeps the lower strike");
assert(premiumsReady([{ strike: 25900, premium: 110 }, { strike: 25950, premium: null }]) === false, "a missing premium is not a finished scan");
assert(premiumsReady([{ strike: 25900, premium: 110 }, { strike: 25950, premium: 80 }]) === true, "every live premium finishes the scan");

assert(canLockNow("timer", 9 * 3600 + 14 * 60 + 54) === false, "timer does not lock before 09:14:55");
assert(canLockNow("timer", 9 * 3600 + 14 * 60 + 55) === true, "timer locks at 09:14:55");
assert(canSendNow("timer", 9 * 3600 + 14 * 60 + 59) === false, "timer sends nothing before 09:15:00");
assert(canSendNow("timer", 9 * 3600 + 15 * 60) === true, "timer can send at 09:15:00");
assert(canLockNow("normal", 9 * 3600) && canSendNow("normal", 9 * 3600), "normal does not wait for the clock");

const inside = followMark(freshMark(), 100, 99, 101);
assert(inside.px === 100, "a print inside the bid-ask is the trade");
const outside = followMark(inside.state, 102, 99, 101);
assert(outside.px == null && outside.state.last === 100, "a print outside the bid-ask stays off");
const jump = followMark(inside.state, 140, 139, 141);
assert(jump.px == null && jump.state.last === 100, "one jump off the last price stays off");
const confirmed = followMark(jump.state, 140, 139, 141);
assert(confirmed.px === 140, "the same price printed again is a real move");

const stuck = optionPx({ ltp: 110, atp: 100, bid: 109, ask: 111, ts: 0, now: 15_001, mark: freshMark() });
assert(stuck.bias === "missing" && stuck.ltp == null, "a quote older than 15 seconds is missing");
const freshTs = optionPx({ ltp: 110, atp: 100, bid: 109, ask: 111, ts: null, now: 99_000, mark: freshMark() });
assert(freshTs.bias === "above", "a tick with no timestamp is fresh");
const equal = optionPx({ ltp: 10.004, atp: 10.001, bid: 10, ask: 10.05, ts: null, now: 0, mark: freshMark() });
assert(equal.bias === "equal", "prices that round to the same paisa are equal");

let watch = freshWatch();
let step = watchStep({ now: 1_000, bias: "above", watch, position: null, positionQty: 0, selectedQty: 65, canTrade: true });
assert(step.action === "remember" && step.watch.memory === "above" && step.watch.pending == null, "the first look only remembers");
const stayed = watchStep({ now: 10_000, bias: "above", watch: step.watch, position: null, positionQty: 0, selectedQty: 65, canTrade: true });
assert(stayed.action === "hold", "a side that never crosses ATP does not trade");
watch = step.watch;
step = watchStep({ now: 1_200, bias: "below", watch, position: null, positionQty: 0, selectedQty: 65, canTrade: true });
assert(step.action === "pend" && step.watch.pendingAt === 1_200, "a new side starts the 500 ms hold");
watch = step.watch;
const back = watchStep({ now: 1_400, bias: "above", watch, position: null, positionQty: 0, selectedQty: 65, canTrade: true });
assert(typeof back.action === "string" && back.watch.memory === "above" && back.watch.pending == null, "a return to the old side clears the pending cross");
step = watchStep({ now: 1_200 + HOLD_MS - 1, bias: "below", watch, position: null, positionQty: 0, selectedQty: 65, canTrade: true });
assert(typeof step.action === "string", "499 ms does not trade");
step = watchStep({ now: 1_200 + HOLD_MS, bias: "below", watch, position: null, positionQty: 0, selectedQty: 65, canTrade: true });
assert(typeof step.action === "object" && step.action.orderSide === "SELL" && step.action.qty === 65 && step.action.target === "SHORT", "flat and below for 500 ms sells");
step = watchStep({ now: 2_000, bias: "equal", watch: { ...freshWatch(), memory: "above", pending: "below", pendingAt: 1_900 }, position: null, positionQty: 0, selectedQty: 65, canTrade: true });
assert(step.action === "clear" && step.watch.memory === "above", "equal clears the pending cross and keeps memory");
step = watchStep({ now: 3_000, bias: "missing", watch: step.watch, position: "LONG", positionQty: 65, selectedQty: 65, canTrade: true });
assert(step.action === "hold" && step.watch.memory === "above", "a missing side does not trade and does not close");
step = watchStep({ now: 4_000, bias: "above", watch: { memory: "below", pending: "above", pendingAt: 3_000, quietUntil: 0 }, position: "SHORT", positionQty: 65, selectedQty: 65, canTrade: true });
assert(typeof step.action === "object" && step.action.orderSide === "BUY" && step.action.qty === 130 && step.action.reason === "flip", "a short crossing above buys double");
step = watchStep({ now: 4_000, bias: "below", watch: { memory: "above", pending: "below", pendingAt: 3_000, quietUntil: 0 }, position: "LONG", positionQty: 65, selectedQty: 65, canTrade: true });
assert(typeof step.action === "object" && step.action.orderSide === "SELL" && step.action.qty === 130, "a long crossing below sells double");
step = watchStep({ now: 4_000, bias: "above", watch: { memory: "above", pending: null, pendingAt: null, quietUntil: 0 }, position: "LONG", positionQty: 65, selectedQty: 65, canTrade: true });
assert(step.action === "hold", "a long that is still above does not add");

const long: Leg = { side: "CE", position: "LONG", strike: 25900, instrumentId: 7, qty: 65, fill: 100 };
const flip: Job = { side: "CE", orderSide: "SELL", qty: 130, reason: "flip", target: "SHORT", closeQty: 65, strike: 25900, instrumentId: 7 };
let settled = settleFill(long, flip, 130, 94, 65);
assert(settled.leg?.position === "SHORT" && settled.leg.qty === 65 && settled.leg.fill === 94, "a full flip leaves the new short");
assert(settled.bookedDelta === -390 && settled.memory === "below", "the first flip books (94-100) x 65");
const short = settled.leg!;
const flipBack: Job = { ...flip, orderSide: "BUY", target: "LONG", closeQty: 65 };
settled = settleFill(short, flipBack, 130, 96, 65);
assert(settled.bookedDelta === -130 && settled.leg?.position === "LONG" && settled.leg.fill === 96, "the second flip books (94-96) x 65");
assert(cycleMark(-520, [legMark("LONG", 96, 96, 65)]) === -520, "the new long adds 0 at the fill");
assert(cycleMark(-520, [legMark("LONG", 96, 98, 65)]) === -390, "LTP 98 on that long adds +130");
assert(bookedRupees("LONG", 100, 94, 65) === -390, "booked rupees use sell minus buy");
assert(slipRupees("BUY", 100, 100.2, 65) === -13, "a buy above the screen price is slippage");
assert(slipRupees("SELL", 100, 99.8, 65) === -13, "a sell under the screen price is slippage");
assert(cycleMark(435.5, [legMark("SHORT", 127.05, 127.05, 65)]) === 435.5, "a flip keeps the booked profit instead of starting again at zero");

const partial = settleFill(long, flip, 30, 94, 65);
assert(partial.leg?.position === "LONG" && partial.leg.qty === 35 && partial.nextJob?.reason === "finish" && partial.nextJob.qty === 35, "a partial fill still on the old side finishes the close");
assert(partial.memory == null, "memory stays on the old side until the fill commits");
const finished = settleFill(partial.leg, partial.nextJob!, 35, 94, 65);
assert(finished.leg == null && finished.nextJob?.reason === "open-new" && finished.nextJob.qty === 65 && finished.nextJob.orderSide === "SELL", "after the close, the next job opens the new side");
const opened = settleFill(null, finished.nextJob!, 65, 94, 65);
assert(opened.leg?.position === "SHORT" && opened.memory === "below", "open-new commits the new side");
assert(jobAllowed(finished.nextJob, opened.leg) == null, "an open-new is dropped when that side already has quantity");

const failed = onOrderFail(flip, { memory: "above", pending: "below", pendingAt: 1, quietUntil: 0 }, 5_000);
assert(failed.job == null && failed.watch.memory === "above" && failed.watch.quietUntil === 5_500, "a failed flip drops the job and stays quiet 500 ms");
const finishJob = partial.nextJob!;
const retry = onOrderFail(finishJob, freshWatch(), 8_000);
assert(retry.job?.reason === "finish" && retry.watch.quietUntil === 8_500, "a failed finish retries after 500 ms");
assert(memoryFor("LONG") === "above" && commitWatch(freshWatch(), "above").pending == null, "a committed fill clears the pending cross");

assert(slLine(2500, 1) === -2500 && slLine(-2500, 1) === -2500, "a typed loss and a minus sign are the same per-lot stop");
assert(slLine(2500, 2) === -5000, "two lots stop at -5000");
assert(stopHit(-2500, -2500) && !stopHit(-2499, -2500) && !stopHit(100, -2500) && !stopHit(null, -2500), "only a mark at or through the loss stops");
const firstFloor = rollFloor(1500, 0, 0, 1500, 1200);
assert(firstFloor.floor === 1200 && firstFloor.peak === 1500 && !firstFloor.close, "the step sets the floor to the lock");
const lifted = rollFloor(2000, firstFloor.floor, firstFloor.peak, 1500, 1200);
assert(lifted.floor === 1600 && lifted.peak === 2000 && !lifted.close, "a new peak lifts the floor to 80 percent");
const held = rollFloor(1900, lifted.floor, lifted.peak, 1500, 1200);
assert(held.floor === 1600 && held.peak === 2000 && !held.close, "the floor does not fall");
const touched = rollFloor(1600, held.floor, held.peak, 1500, 1200);
assert(touched.close && touched.floor === 1600, "a mark on the floor closes");
assert(!rollFloor(-400, 0, 0, 1500, 1200).close, "a loss while the floor is 0 does not close");
const highTrail = rollFloor(3000, 1600, 2000, 1500, 1200);
assert(highTrail.floor === 2700 && highTrail.peak === 3000 && !highTrail.close, "from 3000 the floor keeps 90 percent of the peak");
const highHeld = rollFloor(2800, highTrail.floor, highTrail.peak, 1500, 1200);
assert(highHeld.floor === 2700 && highHeld.peak === 3000 && !highHeld.close, "the 90 percent floor does not fall");
const highTouched = rollFloor(2700, highHeld.floor, highHeld.peak, 1500, 1200);
assert(highTouched.close && highTouched.floor === 2700, "a mark on the 90 percent floor closes");
const twoLotHigh = rollFloor(6000, 3200, 4000, 3000, 2400, 6000);
assert(twoLotHigh.floor === 5400 && twoLotHigh.peak === 6000, "two lots switch to 90 percent at 6000");
const twoLotBelow = rollFloor(4000, 2400, 3000, 3000, 2400, 6000);
assert(twoLotBelow.floor === 3200 && twoLotBelow.peak === 4000, "two lots stay on 80 percent below 6000");
assert(engineRupees({ ...DEFAULT_SETTINGS, lots: 2 }, 2).step === 3000, "two lots show step 3000");
assert(engineRupees({ ...DEFAULT_SETTINGS, lots: 2 }, 2).lock === 2400, "two lots show lock 2400");
assert(perLotFromTotal(-2500, 1) === 2500 && perLotFromTotal(2500, 1) === 2500, "save stores the loss per lot");

const scaled = scaleDraftLots(draftFromSettings(DEFAULT_SETTINGS), "2");
assert(scaled.step === "3000" && scaled.lock === "2400" && scaled.sl === "5000", "a new lot count scales the boxes before save");
const saved = validateDraft(scaled);
assert(saved.ok && saved.settings.stepPerLot === 1500 && saved.settings.slPerLot === 2500 && saved.settings.lots === 2, "save converts the totals back to per lot");
assert(!draftsMatch(DEFAULT_SETTINGS, scaled), "a scaled card is not saved yet");
assert(closeJob(long).orderSide === "SELL" && closeJob(long).reason === "close" && closeJob(long).target === "FLAT", "a close sells the long back to flat");

assert(pickFill(94, 94.1) === 94.1, "a position delta 0.05 or more away replaces the ack");
assert(pickFill(94, 94.04) === 94, "a tighter delta keeps the ack");
assert(positionDeltaFill(0, null, -65, 94) === 94, "a new short uses the position average");
assert(deskState({ indexOk: false, flattening: false, legs: { CE: null, PE: null }, armed: true, launch: "timer", lockedStrike: null, sec: 40_000 }) === "NIFTY only", "another index shows NIFTY only");
assert(deskState({ indexOk: true, flattening: true, legs: { CE: long, PE: null }, armed: false, launch: "timer", lockedStrike: 25900, sec: 40_000 }) === "Flattening", "a halt shows Flattening");
assert(deskState({ indexOk: true, flattening: false, legs: { CE: long, PE: { ...long, side: "PE", position: "SHORT" } }, armed: true, launch: "normal", lockedStrike: 25900, sec: 40_000 }) === "CE LONG · PE SHORT", "open sides name themselves");
assert(deskState({ indexOk: true, flattening: false, legs: { CE: null, PE: null }, armed: true, launch: "timer", lockedStrike: null, sec: 9 * 3600 + 14 * 60 }) === "Wait 09:14:55", "before the freeze the state waits");
assert(deskState({ indexOk: true, flattening: false, legs: { CE: null, PE: null }, armed: true, launch: "timer", lockedStrike: 25900, sec: 9 * 3600 + 14 * 60 + 56 }) === "Price locked", "between freeze and the open the price is locked");
assert(deskState({ indexOk: true, flattening: false, legs: { CE: null, PE: null }, armed: true, launch: "normal", lockedStrike: 25900, sec: 40_000 }) === "Watching", "a live normal watch is Watching");
assert(deskState({ indexOk: true, flattening: false, legs: { CE: null, PE: null }, armed: false, launch: "timer", lockedStrike: null, sec: 40_000 }) === "START is off", "a stopped card says START is off");
assert(EMPTY_LOG.includes("500 ms"), "the empty log tells the hold");

let bars = applyCandles([], { ts: 60_000, px: 100, vol: 1 });
bars = applyCandles(bars, { ts: 60_100, px: 110, vol: 1 });
assert(bars.length === 1 && foldPrint(null, { ts: 60_000, px: 100, vol: 1 }).o === 100, "prints in one minute fold into one bar");
assert(sessionVwap(bars) === 105, "session vwap is ohlc4 times volume");
assert(BAR_KEY === "sow_std_vwap_bars_v1", "the bar key stays");

const yesterday = emptyBook("2020-01-01");
yesterday.armed = true;
yesterday.booked = 40;
const rolled = rollSessionDay(yesterday, "2020-01-02");
assert(!rolled.armed && rolled.booked === 0 && rolled.floor === 0 && rolled.lockedStrike == null, "a flat card clears on the new IST date");
const heldOpen = rollSessionDay({ ...yesterday, day: "2020-01-01", legs: { CE: long, PE: null } }, "2020-01-02");
assert(heldOpen.legs.CE?.qty === 65 && heldOpen.booked === 40, "open legs stay in memory across the date change");
assert(bookIsHot(emptyBook("2020-01-02")) === false, "a flat book is not hot");
assert(bookIsHot({ ...emptyBook("2020-01-02"), armed: true }) === true, "an armed book is hot");

localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...DEFAULT_SETTINGS, lots: 3, launch: "normal" }));
sessionStorage.setItem(BOOK_LIVE_KEY, JSON.stringify({ ...emptyBook("2099-01-01"), armed: true }));
sessionStorage.setItem(BAR_KEY, "[]");
runMorningDesk(new Date("2099-01-01T04:00:00.000Z"));
assert(localStorage.getItem(SETTINGS_KEY)?.includes("\"lots\":3"), "morning keeps lots, step, lock, SL, and launch");
assert(!sessionStorage.getItem(BAR_KEY) && !localStorage.getItem(BAR_KEY), "morning drops the bar key");
const wiped = JSON.parse(sessionStorage.getItem(BOOK_LIVE_KEY) || "{}") as { armed?: boolean; day?: string };
const wipedDemo = JSON.parse(sessionStorage.getItem(BOOK_DEMO_KEY) || "{}") as { armed?: boolean };
assert(wiped.day === "2099-01-01" && wiped.armed === false && wipedDemo.armed === false, "morning writes a flat book for both modes");
sessionStorage.setItem(BOOK_LIVE_KEY, JSON.stringify({ ...emptyBook("2099-01-01"), armed: true }));
runMorningDesk(new Date("2099-01-01T05:00:00.000Z"));
assert(JSON.parse(sessionStorage.getItem(BOOK_LIVE_KEY) || "{}").armed === true, "the same IST day does not wipe again");

const stamped = appendLog(emptyBook("2026-12-18", 1), "START");
assert(/^\d{2}:\d{2}:\d{2}  START$/.test(stamped.logs[0]?.text ?? ""), "a log line starts with the IST time");
const tape = liveSide(116.05, 80.2);
assert(tape.bias === "above" && tape.ltp === 116.05, "the price on the card is the side, even outside the bid-ask");
const tapeBelow = liveSide(133.7, 180.54);
assert(tapeBelow.bias === "below", "a premium under ATP is below");

console.log("nifty standard vwap rules ok");
