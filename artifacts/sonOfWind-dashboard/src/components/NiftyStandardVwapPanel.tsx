import { useEffect, useMemo, useRef, useState } from "react";
import { peekLiveTick, useLiveAtp, useLiveLtp } from "@/context/LiveLtpContext";
import { apiFetch } from "@/lib/backend";
import { fmtPnl, fmtPrice, fmtQty } from "@/lib/formatNumber";
import { bumpPositionsRefresh, clearLocalPosition, fetchIxPositions, setLocalShortPosition } from "@/lib/ixPortfolio";
import { runMorningDesk } from "@/lib/morningDesk";
import { useSubscribeTouchline } from "@/lib/mdRegistry";
import {
  EMPTY_LOG,
  ENGINE_MS,
  LOT_SIZE,
  POS_REREAD_MS,
  QUIET_MS,
  STUCK_MS,
  appendLog,
  canLockNow,
  canSendNow,
  chooseStrike,
  closeJob,
  commitWatch,
  cycleMark,
  deskState,
  draftFromSettings,
  draftsMatch,
  emptyBook,
  engineLots,
  engineRupees,
  freshWatch,
  hasLegs,
  HIGH_TRAIL_PER_LOT,
  isNiftyExpiryDay,
  istClock,
  jobAllowed,
  legMark,
  liveSide,
  loadBook,
  loadMode,
  loadSettings,
  onOrderFail,
  orderQty,
  pickFill,
  pickPremiumStrike,
  positionDeltaFill,
  premiumsReady,
  rollFloor,
  rollSessionDay,
  round2,
  roundMoney,
  roundVwapStrike,
  saveBook,
  saveMode,
  saveSettings,
  scaleDraftLots,
  settleFill,
  slipRupees,
  slLine,
  stopHit,
  syntheticFuture,
  validateDraft,
  watchStep,
  type Book,
  type DeskMode,
  type Draft,
  type Job,
  type Leg,
  type OptionSide,
  type Settings,
} from "@/lib/niftyStandardVwapRules";
import type { ChainResolved } from "@/types/market";
import { xtsOrderFillPx } from "@/lib/xtsOrder";

type Flight = { CE: boolean; PE: boolean };
type Jobs = { CE: Job | null; PE: Job | null };

function boot(): { mode: DeskMode; settings: Settings; book: Book; draft: Draft } {
  runMorningDesk();
  const mode = loadMode();
  const settings = loadSettings();
  const today = istClock().date;
  return { mode, settings, book: loadBook(mode, today) ?? emptyBook(today, settings.lots), draft: draftFromSettings(settings) };
}

function num(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const n = Number(value.replace(/,/g, "").trim());
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function positionRows(data: unknown): Record<string, unknown>[] {
  const obj = data && typeof data === "object" ? (data as Record<string, unknown>) : null;
  if (!obj) return [];
  const raw = obj.raw && typeof obj.raw === "object" ? (obj.raw as Record<string, unknown>) : obj;
  const res = (raw.result ?? raw.Result ?? raw) as Record<string, unknown> | unknown[];
  if (Array.isArray(res)) return res as Record<string, unknown>[];
  if (res && typeof res === "object") {
    const list = res.positionList ?? res.PositionList ?? res.positions;
    if (Array.isArray(list)) return list as Record<string, unknown>[];
  }
  return [];
}

function positionIid(row: Record<string, unknown>): number | null {
  const n = num(row.ExchangeInstrumentID ?? row.ExchangeInstrumentId ?? row.exchangeInstrumentID);
  return n != null && n > 0 ? Math.floor(n) : null;
}

function positionNet(row: Record<string, unknown>): number {
  const qty = num(row.NetPosition ?? row.netPosition ?? row.Quantity ?? row.quantity);
  if (qty != null && qty !== 0) return qty;
  const buy = num(row.OpenBuyQuantity ?? row.openBuyQuantity) ?? 0;
  const sell = num(row.OpenSellQuantity ?? row.openSellQuantity) ?? 0;
  return buy - sell;
}

function positionAvg(row: Record<string, unknown>, qty: number): number | null {
  if (qty < 0) return num(row.SellAveragePrice ?? row.sellAveragePrice ?? row.AveragePrice ?? row.averagePrice);
  if (qty > 0) return num(row.BuyAveragePrice ?? row.buyAveragePrice ?? row.ActualBuyAveragePrice ?? row.AveragePrice ?? row.averagePrice);
  return num(row.AveragePrice ?? row.averagePrice);
}

function tapeLtp(id: number | null, map: Record<number, number>): { px: number | null; at: number | null } {
  if (id == null || !(id > 0)) return { px: null, at: null };
  const tick = peekLiveTick(id);
  if (tick && tick.ltp > 0) return { px: tick.ltp, at: typeof tick.at === "number" ? tick.at : null };
  const mapped = map[id];
  return { px: typeof mapped === "number" && mapped > 0 ? mapped : null, at: null };
}

function quoteAge(at: number | null, now: number): string {
  if (at == null) return "";
  const label = istClock(new Date(at)).label;
  return now - at > STUCK_MS ? `no print since ${label}` : label;
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

export default function NiftyStandardVwapPanel({ chain }: { chain: ChainResolved }) {
  const booted = useRef(boot());
  const ltps = useLiveLtp();
  const atps = useLiveAtp();
  const [mode, setMode] = useState<DeskMode>(booted.current.mode);
  const [settings, setSettings] = useState<Settings>(booted.current.settings);
  const [draft, setDraft] = useState<Draft>(booted.current.draft);
  const [book, setBook] = useState<Book>(booted.current.book);
  const [working, setWorking] = useState(false);
  const [clock, setClock] = useState(() => istClock());

  const bookRef = useRef(book);
  const settingsRef = useRef(settings);
  const modeRef = useRef(mode);
  const chainRef = useRef(chain);
  const ltpsRef = useRef(ltps);
  const atpsRef = useRef(atps);
  const jobsRef = useRef<Jobs>({ CE: null, PE: null });
  const flightRef = useRef<Flight>({ CE: false, PE: false });
  const haltReq = useRef(book.halt);
  const actRef = useRef<(side: OptionSide) => Promise<void>>(async () => {});
  const logBoxRef = useRef<HTMLDivElement | null>(null);

  bookRef.current = book;
  settingsRef.current = settings;
  modeRef.current = mode;
  chainRef.current = chain;
  ltpsRef.current = ltps;
  atpsRef.current = atps;

  const indexOk = String(chain.index || "").trim().toUpperCase() === "NIFTY";
  const indexOkRef = useRef(indexOk);
  indexOkRef.current = indexOk;

  const publish = (next: Book, persistMode = modeRef.current) => {
    if (haltReq.current && (hasLegs(next) || jobsRef.current.CE || jobsRef.current.PE || flightRef.current.CE || flightRef.current.PE)) {
      next = { ...next, halt: true, armed: false };
    }
    if ((next.halt || haltReq.current) && !hasLegs(next) && !jobsRef.current.CE && !jobsRef.current.PE && !flightRef.current.CE && !flightRef.current.PE) {
      haltReq.current = false;
      next = { ...next, armed: false, halt: false, lockedStrike: null, lockedCe: null, lockedPe: null, warnedCe: false, warnedPe: false, watches: { CE: freshWatch(), PE: freshWatch() } };
    }
    bookRef.current = next;
    setBook(next);
    saveBook(persistMode, next);
  };

  const setFlight = (side: OptionSide, on: boolean) => {
    flightRef.current = { ...flightRef.current, [side]: on };
    setWorking(flightRef.current.CE || flightRef.current.PE);
  };

  const quoteOf = (iid: number | null) => {
    if (iid == null) return { ltp: null as number | null, atp: null as number | null, bid: null as number | null, ask: null as number | null };
    const tick = peekLiveTick(iid);
    const mapped = ltpsRef.current[iid];
    const ltp = tick && tick.ltp > 0 ? tick.ltp : typeof mapped === "number" && mapped > 0 ? mapped : null;
    const atpRaw = atpsRef.current[iid];
    const atp = typeof atpRaw === "number" && atpRaw > 0 ? atpRaw : null;
    return { ltp, atp, bid: tick?.bid ?? null, ask: tick?.ask ?? null };
  };

  const tapePx = (iid: number | null): number | null => {
    const quote = quoteOf(iid);
    return quote.ltp != null && quote.ltp > 0 ? round2(quote.ltp) : null;
  };

  const idsAt = (strike: number) => {
    const row = chainRef.current.instrumentMap[String(strike)];
    return {
      ce: row && row.ce > 0 ? row.ce : null,
      pe: row && row.pe > 0 ? row.pe : null,
    };
  };

  const readPosition = async (iid: number) => {
    const raw = await fetchIxPositions("NetWise", { bypassCache: true, skipOverlay: true, fresh: true });
    const rows = positionRows(raw).filter((row) => positionIid(row) === iid);
    const row = rows.find((item) => String(item.ProductType ?? item.productType ?? "").toUpperCase() === "NRML") ?? rows[0];
    if (!row) return { qty: 0, avg: null as number | null };
    const qty = positionNet(row);
    return { qty, avg: positionAvg(row, qty) };
  };

  const syncShort = (prev: Leg | null, next: Leg | null) => {
    if (modeRef.current !== "live") return;
    const iid = next?.instrumentId ?? prev?.instrumentId;
    if (iid == null) return;
    if (next && next.position === "SHORT") {
      setLocalShortPosition({
        exchangeInstrumentID: iid,
        exchangeSegment: chainRef.current.optionSegment,
        qty: next.qty,
        fillPx: next.fill,
        tradingSymbol: `NIFTY ${next.strike} ${next.side}`,
        productType: "NRML",
      });
    } else {
      clearLocalPosition(iid);
    }
    bumpPositionsRefresh();
  };

  const sendLive = async (job: Job, ltp: number, bid: number | null, ask: number | null) => {
    const before = await readPosition(job.instrumentId).catch(() => ({ qty: 0, avg: null as number | null }));
    const response = (await apiFetch("/api/ix/place_order", {
      method: "POST",
      body: JSON.stringify({
        orderType: "MARKET",
        productType: "NRML",
        timeInForce: "IOC",
        keepMarket: true,
        bookOnlyIfFilled: true,
        limitPrice: 0,
        stopPrice: 0,
        disclosedQuantity: 0,
        apiOrderSource: "WEBAPI",
        ltp,
        ...(typeof bid === "number" && bid > 0 ? { bid } : {}),
        ...(typeof ask === "number" && ask > 0 ? { ask } : {}),
        exchangeSegment: chainRef.current.optionSegment,
        exchangeInstrumentID: job.instrumentId,
        orderSide: job.orderSide,
        orderQuantity: job.qty,
      }),
    })) as { ok?: boolean; error?: string; filledQty?: number; raw?: unknown };
    bumpPositionsRefresh();
    if (response?.ok !== true) return { ok: false as const, error: response?.error || "Order not filled" };
    const ackQty = typeof response.filledQty === "number" && response.filledQty > 0 ? Math.floor(response.filledQty) : 0;
    const ackPx = xtsOrderFillPx(response.raw) ?? (ltp > 0 ? ltp : null);
    let after = await readPosition(job.instrumentId).catch(() => ({ qty: before.qty, avg: null as number | null }));
    if (after.qty === before.qty) {
      await wait(POS_REREAD_MS);
      after = await readPosition(job.instrumentId).catch(() => after);
    }
    const moved = Math.abs(after.qty - before.qty);
    const filledQty = moved > 0 ? Math.min(job.qty, Math.floor(moved)) : ackQty;
    const fill = pickFill(ackPx, positionDeltaFill(before.qty, before.avg, after.qty, after.avg));
    if (!(filledQty > 0) || !(fill != null && fill > 0)) return { ok: false as const, error: "Order not filled" };
    return { ok: true as const, filledQty, fill };
  };

  useEffect(() => {
    const id = window.setInterval(() => setClock(istClock()), 250);
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => {
    if (mode !== "live") return;
    for (const side of ["CE", "PE"] as const) {
      const leg = bookRef.current.legs[side];
      if (!leg || leg.position !== "SHORT") continue;
      setLocalShortPosition({
        exchangeInstrumentID: leg.instrumentId,
        exchangeSegment: chain.optionSegment,
        qty: leg.qty,
        fillPx: leg.fill,
        tradingSymbol: `NIFTY ${leg.strike} ${leg.side}`,
        productType: "NRML",
      });
    }
    bumpPositionsRefresh();
  }, [chain.optionSegment, mode]);

  useEffect(() => {
    const box = logBoxRef.current;
    if (!box) return;
    box.scrollTop = 0;
  }, [book.logs.length]);

  const watchKey = useMemo(() => {
    const ids = new Set<number>();
    const add = (strike: number | null) => {
      if (strike == null) return;
      const row = chain.instrumentMap[String(strike)];
      if (row && row.ce > 0) ids.add(row.ce);
      if (row && row.pe > 0) ids.add(row.pe);
    };
    add(chain.atmStrike);
    add(book.lockedStrike);
    add(book.lockedCe);
    add(book.lockedPe);
    if (isNiftyExpiryDay(clock.date, chain.expiryApi) && (book.lockedCe == null || book.lockedPe == null)) {
      for (const row of Object.values(chain.instrumentMap)) {
        if (row.ce > 0) ids.add(row.ce);
        if (row.pe > 0) ids.add(row.pe);
      }
    }
    if (indexOk && chain.atmStrike > 0) {
      const row = chain.instrumentMap[String(chain.atmStrike)];
      const ce = row ? tapeLtp(row.ce, ltps).px : null;
      const pe = row ? tapeLtp(row.pe, ltps).px : null;
      if (ce != null && pe != null) add(roundVwapStrike(syntheticFuture(chain.atmStrike, ce, pe)));
    }
    return Array.from(ids)
      .sort((a, b) => a - b)
      .join(",");
  }, [book.lockedCe, book.lockedPe, book.lockedStrike, chain, clock.date, clock.sec, indexOk, ltps]);
  const watchIds = useMemo(() => (watchKey ? watchKey.split(",").map(Number) : []), [watchKey]);

  useSubscribeTouchline(chain.optionSegment, watchIds);

  useEffect(() => {
    if (!watchIds.length || !(chain.optionSegment > 0)) return;
    const instruments = watchIds.map((id) => ({
      exchangeSegment: chain.optionSegment,
      exchangeInstrumentID: id,
    }));
    void apiFetch("/api/md/focus", {
      method: "POST",
      body: JSON.stringify({ channel: "stdvwap", instruments }),
    }).catch(() => {});
  }, [chain.optionSegment, watchIds]);

  useEffect(() => {
    let stop = false;
    let gate = false;
    const run = async () => {
      if (stop || gate) return;
      gate = true;
      try {
        const now = Date.now();
        const clockNow = istClock(new Date(now));
        let next = bookRef.current;
        if (next.day !== clockNow.date) {
          const rolled = rollSessionDay(next, clockNow.date);
          if (rolled !== next) {
            next = rolled;
            publish(next);
          }
        }
        if (!indexOkRef.current) return;
        const saved = settingsRef.current;
        const expiryDay = isNiftyExpiryDay(clockNow.date, chainRef.current.expiryApi);
        if (expiryDay) {
          if (next.armed && !next.halt && !haltReq.current && canLockNow(saved.launch, clockNow.sec)) {
            let picked = next;
            let changed = false;
            for (const side of ["CE", "PE"] as const) {
              const already = side === "CE" ? picked.lockedCe : picked.lockedPe;
              if (already != null) continue;
              const rows = Object.entries(chainRef.current.instrumentMap).flatMap(([key, row]) => {
                const iid = side === "CE" ? row.ce : row.pe;
                if (!(iid > 0)) return [];
                return [{ strike: Number(key), premium: tapePx(iid) }];
              });
              const choice = premiumsReady(rows) ? pickPremiumStrike(rows) : null;
              if (choice) {
                picked = appendLog(
                  side === "CE" ? { ...picked, lockedCe: choice.strike, warnedCe: false } : { ...picked, lockedPe: choice.strike, warnedPe: false },
                  `${side} strike ${choice.strike.toLocaleString("en-IN")} locked at ${choice.premium.toFixed(2)}`,
                );
                changed = true;
              } else if (premiumsReady(rows) && !(side === "CE" ? picked.warnedCe : picked.warnedPe)) {
                picked = appendLog(
                  side === "CE" ? { ...picked, warnedCe: true } : { ...picked, warnedPe: true },
                  `${side} has no premium from 95 to 120. Strike not selected.`,
                  "error",
                );
                changed = true;
              }
            }
            if (changed) {
              publish(picked);
              return;
            }
          }
        } else if (next.armed && !next.halt && !haltReq.current && next.lockedStrike == null && canLockNow(saved.launch, clockNow.sec)) {
          const seed = chainRef.current.atmStrike;
          const seedIds = idsAt(seed);
          const seedCe = tapePx(seedIds.ce);
          const seedPe = tapePx(seedIds.pe);
          if (seed > 0 && seedCe != null && seedPe != null) {
            const rounded = roundVwapStrike(syntheticFuture(seed, seedCe, seedPe));
            const roundedIds = idsAt(rounded);
            const strike = chooseStrike({
              seed,
              seedCe,
              seedPe,
              roundedCeId: roundedIds.ce,
              roundedPeId: roundedIds.pe,
              roundedCeLtp: tapePx(roundedIds.ce),
              roundedPeLtp: tapePx(roundedIds.pe),
            });
            if (strike != null) {
              publish(appendLog({ ...next, lockedStrike: strike }, `Strike ${strike.toLocaleString("en-IN")} locked`));
              return;
            }
          }
        }
        next = bookRef.current;
        const selected = orderQty(next.startLots > 0 ? next.startLots : saved.lots) ?? 0;
        const tradable = canSendNow(saved.launch, clockNow.sec);
        const sideStrike = (side: OptionSide) => {
          if (expiryDay) return side === "CE" ? next.lockedCe : next.lockedPe;
          return next.lockedStrike;
        };
        const marks: Array<number | null> = [];
        for (const side of ["CE", "PE"] as const) {
          const leg = next.legs[side];
          if (!leg) continue;
          marks.push(legMark(leg.position, leg.fill, tapePx(leg.instrumentId), leg.qty));
        }
        const idle = !flightRef.current.CE && !flightRef.current.PE && !jobsRef.current.CE && !jobsRef.current.PE;
        if (next.armed && !next.halt && !haltReq.current && idle && hasLegs(next)) {
          const mark = cycleMark(next.booked, marks);
          const lots = next.startLots > 0 ? next.startLots : saved.lots;
          if (stopHit(mark, slLine(saved.slPerLot, lots))) {
            haltReq.current = true;
            next = appendLog({ ...next, armed: false, halt: true }, "Stop loss", "exit");
            for (const side of ["CE", "PE"] as const) {
              const leg = next.legs[side];
              if (leg && !jobsRef.current[side]) jobsRef.current[side] = closeJob(leg);
            }
          } else {
            const rolled = rollFloor(mark, next.floor, next.peak, saved.stepPerLot * lots, saved.lockPerLot * lots, HIGH_TRAIL_PER_LOT * lots);
            if (rolled.floor !== next.floor || rolled.peak !== next.peak) next = { ...next, floor: rolled.floor, peak: rolled.peak };
            if (rolled.close) {
              haltReq.current = true;
              next = appendLog({ ...next, armed: false, halt: true }, "Profit floor", "exit");
              for (const side of ["CE", "PE"] as const) {
                const leg = next.legs[side];
                if (leg && !jobsRef.current[side]) jobsRef.current[side] = closeJob(leg);
              }
            }
          }
        }
        if ((next.halt || haltReq.current) && hasLegs(next)) {
          next = { ...next, halt: true, armed: false };
          for (const side of ["CE", "PE"] as const) {
            const leg = next.legs[side];
            if (!leg || flightRef.current[side]) continue;
            const job = jobsRef.current[side];
            if (!job || (job.reason !== "close" && job.reason !== "finish")) jobsRef.current[side] = closeJob(leg);
          }
        }
        const due: OptionSide[] = [];
        if (next.armed && !next.halt && !haltReq.current) {
          for (const side of ["CE", "PE"] as const) {
            if (flightRef.current[side] || jobsRef.current[side]) continue;
            const locked = sideStrike(side);
            if (locked == null) continue;
            const ids = idsAt(locked);
            const iid = side === "CE" ? ids.ce : ids.pe;
            const quote = quoteOf(iid);
            const px = liveSide(quote.ltp, quote.atp);
            const leg = next.legs[side];
            const watched = watchStep({
              now,
              bias: px.bias,
              watch: next.watches[side],
              position: leg?.position ?? null,
              positionQty: leg?.qty ?? 0,
              selectedQty: selected,
              canTrade: tradable,
            });
            next = { ...next, watches: { ...next.watches, [side]: watched.watch } };
            if (typeof watched.action === "object" && iid != null) {
              jobsRef.current[side] = {
                side,
                orderSide: watched.action.orderSide,
                qty: watched.action.qty,
                reason: watched.action.reason,
                target: watched.action.target,
                closeQty: leg?.qty ?? 0,
                strike: locked,
                instrumentId: iid,
              };
              due.push(side);
            }
          }
        }
        for (const side of ["CE", "PE"] as const) {
          if (!due.includes(side) && jobsRef.current[side] && !flightRef.current[side]) due.push(side);
        }
        if (JSON.stringify(next) !== JSON.stringify(bookRef.current)) publish(next);
        for (const side of due) {
          if (stop) return;
          await execute(side);
        }
      } catch {
        /* a bad tick waits for the next one */
      } finally {
        gate = false;
      }
    };

    const execute = async (side: OptionSide) => {
      if (flightRef.current[side]) return;
      const current = bookRef.current;
      const allowed = jobAllowed(jobsRef.current[side], current.legs[side]);
      jobsRef.current[side] = allowed;
      if (!allowed) return;
      const now = Date.now();
      if (now < (current.watches[side]?.quietUntil || 0)) return;
      let quote = quoteOf(allowed.instrumentId);
      if (!(quote.ltp != null && quote.ltp > 0)) {
        const ids = idsAt(allowed.strike);
        const alt = allowed.side === "CE" ? ids.ce : ids.pe;
        if (alt != null) quote = quoteOf(alt);
      }
      const orderPx = quote.ltp != null && quote.ltp > 0 ? round2(quote.ltp) : null;
      if (orderPx == null) {
        if (allowed.reason === "finish" || allowed.reason === "open-new" || allowed.reason === "close") {
          publish({
            ...bookRef.current,
            watches: { ...bookRef.current.watches, [side]: { ...bookRef.current.watches[side], quietUntil: now + QUIET_MS } },
          });
        }
        return;
      }
      let flying = false;
      setFlight(side, true);
      flying = true;
      try {
        const result =
          modeRef.current === "demo"
            ? { ok: true as const, filledQty: allowed.qty, fill: orderPx }
            : await sendLive(allowed, orderPx, quote.bid, quote.ask);
        if (!result.ok) {
          const failed = onOrderFail(allowed, bookRef.current.watches[side], Date.now());
          jobsRef.current[side] = failed.job;
          publish(appendLog({ ...bookRef.current, watches: { ...bookRef.current.watches, [side]: failed.watch } }, `${side} order failed. Quiet 500 ms.`, "error"));
          return;
        }
        const selected = orderQty(bookRef.current.startLots) ?? allowed.qty;
        const settled = settleFill(bookRef.current.legs[side], allowed, result.filledQty, result.fill, selected);
        jobsRef.current[side] = jobAllowed(settled.nextJob, settled.leg);
        const prev = bookRef.current.legs[side];
        let watches = bookRef.current.watches;
        if (settled.memory) watches = { ...watches, [side]: commitWatch(watches[side], settled.memory) };
        const word = allowed.orderSide === "BUY" ? "BUY" : "SELL";
        const act = allowed.reason === "flip" ? "FLIP" : allowed.reason === "open" || allowed.reason === "open-new" ? "ENTRY" : "EXIT";
        const held = settled.leg ? `${settled.leg.position} ${settled.leg.qty}` : "FLAT";
        const bookedNow = roundMoney(bookRef.current.booked + settled.bookedDelta);
        const slip = slipRupees(allowed.orderSide, orderPx, result.fill, result.filledQty);
        const slipNow = roundMoney((bookRef.current.slip || 0) + slip);
        const live = settled.leg ? legMark(settled.leg.position, settled.leg.fill, orderPx, settled.leg.qty) ?? 0 : 0;
        const run = roundMoney(bookedNow + live);
        const slipBit = slip !== 0 ? `  SLIP ${fmtPnl(slip)}` : "";
        let logged = appendLog(
          {
            ...bookRef.current,
            booked: bookedNow,
            slip: slipNow,
            legs: { ...bookRef.current.legs, [side]: settled.leg },
            watches,
          },
          `${modeRef.current === "demo" ? "Demo " : ""}${allowed.strike.toLocaleString("en-IN")} ${side} ${act} ${word} ${result.filledQty} @ ${result.fill.toFixed(2)}  ${held}  RUN ${fmtPnl(run)}${slipBit}`,
          allowed.reason === "close" || allowed.reason === "finish" ? "exit" : "info",
        );
        if (prev?.position === "SHORT" && settled.leg?.position !== "SHORT") {
          logged = appendLog(logged, `Exit NIFTY ${prev.strike} ${prev.side}`, "exit");
        }
        syncShort(prev, settled.leg);
        publish(logged);
      } catch (err) {
        const failed = onOrderFail(allowed, bookRef.current.watches[side], Date.now());
        jobsRef.current[side] = failed.job;
        const message = err instanceof Error ? err.message : "Order failed";
        publish(appendLog({ ...bookRef.current, watches: { ...bookRef.current.watches, [side]: failed.watch } }, `${side} ${message}`, "error"));
      } finally {
        if (flying) {
          setFlight(side, false);
          const open = bookRef.current.legs[side];
          if ((bookRef.current.halt || haltReq.current) && open && jobsRef.current[side]?.reason !== "close" && jobsRef.current[side]?.reason !== "finish") {
            jobsRef.current[side] = closeJob(open);
          }
          publish(bookRef.current);
          if ((bookRef.current.halt || haltReq.current) && jobsRef.current[side]?.reason === "close") {
            void actRef.current(side);
          }
        }
      }
    };

    actRef.current = execute;
    const timer = window.setInterval(() => void run(), ENGINE_MS);
    return () => {
      stop = true;
      window.clearInterval(timer);
    };
    // The loop reads refs. It stays up for the life of the card, including while the tab is hidden.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const flatStopped = !book.armed && !book.halt && !hasLegs(book) && !working;

  const start = () => {
    if (!indexOkRef.current) {
      publish(appendLog(bookRef.current, "Another index sends no order.", "error"));
      return;
    }
    if (bookRef.current.armed || bookRef.current.halt || haltReq.current || hasLegs(bookRef.current) || flightRef.current.CE || flightRef.current.PE) return;
    const saved = settingsRef.current;
    if (orderQty(saved.lots) == null) return;
    haltReq.current = false;
    jobsRef.current = { CE: null, PE: null };
    const today = istClock().date;
    publish(
      appendLog(
        {
          ...emptyBook(today, saved.lots),
          armed: true,
          logs: bookRef.current.logs,
          nextLogId: bookRef.current.nextLogId,
        },
        "START",
      ),
    );
  };

  const stop = () => {
    const current = bookRef.current;
    if (!current.armed && !current.halt && !hasLegs(current)) return;
    haltReq.current = true;
    const watches = { ...current.watches };
    for (const side of ["CE", "PE"] as const) {
      const leg = current.legs[side];
      if (!leg) continue;
      watches[side] = { ...watches[side], quietUntil: 0, pending: null, pendingAt: null };
      if (!flightRef.current[side]) jobsRef.current[side] = closeJob(leg);
    }
    publish(appendLog({ ...current, armed: false, halt: true, watches }, "STOP"));
    void (async () => {
      for (const side of ["CE", "PE"] as const) {
        if (jobsRef.current[side]) await actRef.current(side);
      }
    })();
  };

  const save = () => {
    const parsed = validateDraft(draft);
    if (!parsed.ok) {
      publish(appendLog(bookRef.current, parsed.reason, "error"));
      return;
    }
    settingsRef.current = parsed.settings;
    setSettings(parsed.settings);
    setDraft(draftFromSettings(parsed.settings));
    saveSettings(parsed.settings);
    const totals = engineRupees(parsed.settings, engineLots(parsed.settings, bookRef.current));
    publish(appendLog(bookRef.current, `Saved step ${totals.step} lock ${totals.lock} SL ${Math.abs(totals.sl)} ${parsed.settings.launch}`, "info"));
  };

  const clearLogs = () => {
    if (bookRef.current.logs.length === 0) return;
    publish({ ...bookRef.current, logs: [] });
  };

  const switchMode = (nextMode: DeskMode) => {
    if (nextMode === modeRef.current || !flatStopped) return;
    saveBook(modeRef.current, bookRef.current);
    if (modeRef.current === "live") {
      for (const side of ["CE", "PE"] as const) {
        const leg = bookRef.current.legs[side];
        if (leg) clearLocalPosition(leg.instrumentId);
      }
    }
    const today = istClock().date;
    const loaded = loadBook(nextMode, today) ?? emptyBook(today, settingsRef.current.lots);
    jobsRef.current = { CE: null, PE: null };
    haltReq.current = loaded.halt;
    modeRef.current = nextMode;
    setMode(nextMode);
    saveMode(nextMode);
    publish(loaded, nextMode);
  };

  const setLaunch = (launch: Draft["launch"]) => {
    if (!flatStopped) return;
    setDraft((prev) => ({ ...prev, launch }));
  };

  const seed = chain.atmStrike;
  const seedRow = chain.instrumentMap[String(seed)];
  const seedCeId = seedRow != null && seedRow.ce > 0 ? seedRow.ce : null;
  const seedPeId = seedRow != null && seedRow.pe > 0 ? seedRow.pe : null;
  const nowMs = Date.now();
  const seedCeTap = tapeLtp(seedCeId, ltps);
  const seedPeTap = tapeLtp(seedPeId, ltps);
  const seedCe = seedCeTap.px;
  const seedPe = seedPeTap.px;
  const synthetic = seed > 0 && seedCe != null && seedPe != null ? syntheticFuture(seed, seedCe, seedPe) : null;
  const preview = synthetic != null ? roundVwapStrike(synthetic) : null;
  const strike = book.lockedStrike ?? preview;
  const strikeRow = strike != null ? chain.instrumentMap[String(strike)] : undefined;
  const expiryDay = isNiftyExpiryDay(clock.date, chain.expiryApi);
  const premiumRows = (side: OptionSide) =>
    Object.entries(chain.instrumentMap).flatMap(([key, row]) => {
      const iid = side === "CE" ? row.ce : row.pe;
      if (!(iid > 0)) return [];
      return [{ strike: Number(key), premium: tapeLtp(iid, ltps).px }];
    });
  const ceStrike = expiryDay ? (book.lockedCe ?? pickPremiumStrike(premiumRows("CE"))?.strike ?? null) : strike;
  const peStrike = expiryDay ? (book.lockedPe ?? pickPremiumStrike(premiumRows("PE"))?.strike ?? null) : strike;
  const ceRow = ceStrike != null ? chain.instrumentMap[String(ceStrike)] : undefined;
  const peRow = peStrike != null ? chain.instrumentMap[String(peStrike)] : undefined;
  const ceId = expiryDay ? (ceRow != null && ceRow.ce > 0 ? ceRow.ce : null) : strikeRow != null && strikeRow.ce > 0 ? strikeRow.ce : null;
  const peId = expiryDay ? (peRow != null && peRow.pe > 0 ? peRow.pe : null) : strikeRow != null && strikeRow.pe > 0 ? strikeRow.pe : null;
  const expiryWarn = [
    book.warnedCe && book.lockedCe == null ? "CE has no premium from 95 to 120. Strike not selected." : "",
    book.warnedPe && book.lockedPe == null ? "PE has no premium from 95 to 120. Strike not selected." : "",
  ]
    .filter(Boolean)
    .join(" ");
  const strikeText = expiryDay
    ? `CE ${ceStrike != null ? ceStrike.toLocaleString("en-IN") : "—"} · PE ${peStrike != null ? peStrike.toLocaleString("en-IN") : "—"}`
    : strike != null
      ? strike.toLocaleString("en-IN")
      : "—";
  const strikeSub = expiryDay
    ? expiryWarn || (book.lockedCe != null || book.lockedPe != null ? "Expiry premium" : "95–120 premium")
    : book.lockedStrike != null
      ? "Locked ATM"
      : "Synthetic ATM";
  const ceTap = tapeLtp(ceId, ltps);
  const peTap = tapeLtp(peId, ltps);
  const ceLtp = ceTap.px;
  const peLtp = peTap.px;
  const ceAtp = ceId != null && atps[ceId] > 0 ? atps[ceId] : null;
  const peAtp = peId != null && atps[peId] > 0 ? atps[peId] : null;
  const cePos = book.legs.CE;
  const pePos = book.legs.PE;
  const cePosPx = cePos ? tapeLtp(cePos.instrumentId, ltps).px ?? ceLtp : null;
  const pePosPx = pePos ? tapeLtp(pePos.instrumentId, ltps).px ?? peLtp : null;
  const ceMtm = cePos ? legMark(cePos.position, cePos.fill, cePosPx, cePos.qty) : 0;
  const peMtm = pePos ? legMark(pePos.position, pePos.fill, pePosPx, pePos.qty) : 0;
  const openMtm = ceMtm == null || peMtm == null ? null : roundMoney(ceMtm + peMtm);
  const session = openMtm == null ? roundMoney(book.booked) : roundMoney(book.booked + openMtm);
  const state = deskState({
    indexOk,
    flattening: book.halt,
    legs: book.legs,
    armed: book.armed,
    launch: settings.launch,
    lockedStrike: book.lockedStrike,
    sec: clock.sec,
  });
  const rupees = engineRupees(settings, engineLots(settings, book));
  const dirty = !draftsMatch(settings, draft);
  const rows = (["CE", "PE"] as const)
    .map((side) => ({
      side,
      leg: book.legs[side],
      ltp: side === "CE" ? cePosPx : pePosPx,
      atp: side === "CE" ? ceAtp : peAtp,
    }))
    .filter((row) => row.leg != null);

  return (
    <div className="nw-desk flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="nw-stats shrink-0">
        <Stat tone={book.halt ? "down" : book.armed ? "up" : "flat"} label="State" value={state} sub={working ? "Order working" : clock.label + " IST"} />
        <Stat tone="vwap" label="Strike" value={strikeText} sub={strikeSub} />
        <Stat tone="spot" label="Synthetic" value={synthetic != null ? fmtPrice(synthetic) : "—"} sub="strike + CE − PE" />
        <Stat tone="ce" label="CE" value={ceLtp != null ? fmtPrice(ceLtp) : "—"} sub={`${expiryDay && ceStrike != null ? `${ceStrike.toLocaleString("en-IN")} · ` : ""}ATP ${ceAtp != null ? fmtPrice(ceAtp) : "—"} · ${quoteAge(ceTap.at, nowMs) || "—"} · MTM ${fmtPnl(cePos ? ceMtm : 0)}`} />
        <Stat tone="pe" label="PE" value={peLtp != null ? fmtPrice(peLtp) : "—"} sub={`${expiryDay && peStrike != null ? `${peStrike.toLocaleString("en-IN")} · ` : ""}ATP ${peAtp != null ? fmtPrice(peAtp) : "—"} · ${quoteAge(peTap.at, nowMs) || "—"} · MTM ${fmtPnl(pePos ? peMtm : 0)}`} />
        <Stat tone={session > 0 ? "up" : session < 0 ? "down" : "spot"} label="Mark" value={fmtPnl(session)} sub={`Open ${fmtPnl(openMtm)} · Booked ${fmtPnl(book.booked)} · Slip ${fmtPnl(book.slip || 0)}`} />
      </div>
      {expiryWarn ? <div className="nw-rule shrink-0 px-3 py-1 text-[12px] font-semibold">{expiryWarn}</div> : null}

      <div className="nw-tools shrink-0">
        <div className="nw-row nw-row--controls">
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" disabled={!flatStopped} onClick={() => switchMode("live")} className={`sow-glass-tab${mode === "live" ? " sow-glass-tab--active" : ""}`}>Live</button>
            <button type="button" disabled={!flatStopped} onClick={() => switchMode("demo")} className={`sow-glass-tab${mode === "demo" ? " sow-glass-tab--active" : ""}`}>Demo</button>
            <button type="button" disabled={!flatStopped} onClick={() => setLaunch("timer")} className={`sow-glass-tab${draft.launch === "timer" ? " sow-glass-tab--active" : ""}`}>Timer</button>
            <button type="button" disabled={!flatStopped} onClick={() => setLaunch("normal")} className={`sow-glass-tab${draft.launch === "normal" ? " sow-glass-tab--active" : ""}`}>Normal</button>
            <span className="text-[12px] font-semibold tabular-nums">{clock.label} IST</span>
          </div>
        </div>
        <div className="nw-settings">
          <Field label="Lots" value={draft.lots} onChange={(value) => setDraft((prev) => scaleDraftLots(prev, value))} />
          <Field label="Lot size" value={String(LOT_SIZE)} readOnly />
          <Field label="Step (₹)" value={draft.step} onChange={(value) => setDraft((prev) => ({ ...prev, step: value }))} />
          <Field label="Lock (₹)" value={draft.lock} onChange={(value) => setDraft((prev) => ({ ...prev, lock: value }))} />
          <Field label="SL (₹)" value={draft.sl} onChange={(value) => setDraft((prev) => ({ ...prev, sl: value }))} />
        </div>
        <div className="nw-rule text-[12px] font-semibold">
          {`Step ${fmtPrice(rupees.step)} · Lock ${fmtPrice(rupees.lock)} · SL ${fmtPnl(rupees.sl)} · Floor ${fmtPnl(book.floor)} · Trail ${book.peak + 1e-9 >= HIGH_TRAIL_PER_LOT * engineLots(settings, book) ? "90%" : "80%"} · ${settings.launch === "normal" ? "Normal" : "Timer"} · ${mode === "demo" ? "Demo" : "Live"} · ${dirty ? "Not saved" : "Saved"}`}
        </div>
        <div className="nw-row nw-row--actions">
          <button type="button" onClick={start} className="ramsetu-glass-exec min-w-[140px]">START</button>
          <button type="button" onClick={stop} className="ramsetu-glass-stop min-w-[140px]">STOP</button>
          <button type="button" onClick={save} className="ramsetu-glass-exec min-w-[140px]">Save</button>
          {working ? <span className="text-[12px] font-bold">Order working</span> : null}
        </div>
      </div>

      <div className="nw-pos shrink-0 px-3 py-2">
        {rows.length === 0 ? (
          <div className="text-[15px] font-bold">Flat · {state}</div>
        ) : (
          <div className="flex flex-col gap-1">
            {rows.map((row) => {
              const leg = row.leg!;
              const mtm = legMark(leg.position, leg.fill, row.ltp, leg.qty);
              return (
                <div key={leg.side} className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-[12px]">
                  <span className={`text-[18px] font-extrabold ${leg.side === "CE" ? "nw-up" : "nw-down"}`}>{leg.strike.toLocaleString("en-IN")}</span>
                  <span className="font-bold">{leg.side}</span>
                  <span className="font-bold">{leg.position}</span>
                  <span>Qty {fmtQty(leg.qty)}</span>
                  <span>{leg.position === "LONG" ? "Buy" : "Sell"} {fmtPrice(leg.fill)}</span>
                  <span>LTP {row.ltp != null ? fmtPrice(row.ltp) : "—"}</span>
                  <span>ATP {row.atp != null ? fmtPrice(row.atp) : "—"}</span>
                  <span className={`font-bold ${mtm == null ? "" : mtm >= 0 ? "nw-up" : "nw-down"}`}>MTM {fmtPnl(mtm)}</span>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div ref={logBoxRef} className="nw-log min-h-0 flex-1 overflow-auto px-3 py-2">
        <div className="mb-1 flex items-center justify-between">
          <div className="text-[11px] font-bold uppercase tracking-wide">Log</div>
          <button type="button" onClick={clearLogs} className="text-[11px] font-bold uppercase tracking-wide">Clear</button>
        </div>
        {book.logs.length === 0 ? (
          <p className="nw-empty text-[13px] font-medium leading-relaxed">{EMPTY_LOG}</p>
        ) : (
          <ul className="space-y-1">
            {[...book.logs].reverse().map((line) => {
              const timed = /^(\d{2}:\d{2}:\d{2})\s{2}([\s\S]*)$/.exec(line.text);
              return (
                <li key={line.id} className={`text-[11px] leading-snug ${line.kind === "error" ? "nw-warn-text" : line.kind === "exit" ? "nw-down" : "text-muted-foreground"}`}>
                  {timed ? (
                    <>
                      <span className="tabular-nums font-semibold">{timed[1]}</span>
                      {"  "}
                      {timed[2]}
                    </>
                  ) : (
                    line.text
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}

function Field({ label, value, onChange, readOnly = false }: { label: string; value: string; onChange?: (value: string) => void; readOnly?: boolean }) {
  return (
    <label className="nw-field">
      {label}
      <input value={value} readOnly={readOnly} onChange={(event) => onChange?.(event.target.value)} className="sow-glass-input nw-input" />
    </label>
  );
}

function Stat({ label, value, sub, tone }: { label: string; value: string; sub: string; tone: "vwap" | "spot" | "up" | "down" | "ce" | "pe" | "flat" }) {
  return (
    <div className={`nw-stat nw-stat--${tone}`}>
      <div className="nw-stat__label">{label}</div>
      <div className="nw-stat__value truncate tabular-nums">{value}</div>
      <div className="nw-stat__sub truncate">{sub}</div>
    </div>
  );
}
