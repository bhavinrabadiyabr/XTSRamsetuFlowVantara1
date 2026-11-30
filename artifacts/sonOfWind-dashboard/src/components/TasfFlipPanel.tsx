import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { peekLiveTick, useLiveLtp } from "@/context/LiveLtpContext";
import { apiFetch } from "@/lib/backend";
import { fmtPnl, fmtPrice, fmtQty } from "@/lib/formatNumber";
import { bumpPositionsRefresh, clearLocalPosition, fetchIxPositions, setLocalShortPosition } from "@/lib/ixPortfolio";
import { liveTapeLtp } from "@/lib/liveQuote";
import { useSubscribeTouchline } from "@/lib/mdRegistry";
import {
  EMPTY_LOG,
  TASF,
  applyBookFill,
  applyFlipFill,
  applyQuiet,
  applyReverseFill,
  decide,
  deskState,
  entryStrike,
  flipBuyQtyFor,
  flipMode,
  formatDecision,
  freshEngine,
  freshLock,
  istClock,
  legView,
  lotSizeFor,
  makeLong,
  makeShort,
  needsFreshBook,
  quotePx,
  roundStrike,
  sellQtyFor,
  strikeBracket,
  syntheticFuture,
  validateFlipDraft,
  type BookView,
  type BrokerOrder,
  type ChainQuote,
  type Decision,
  type DeskInput,
  type FlipEngine,
  type FlipMode,
  type Leg,
  type Side,
} from "@/lib/tasfFlipRules";
import type { ChainResolved } from "@/types/market";
import { ixOrderPricing, ixOrderRejectedMessage, orderLooksFilled, orderTradedQty, xtsOrderFillPx } from "@/lib/xtsOrder";

type LogKind = "info" | "entry" | "exit" | "error";
type FlipLog = { id: number; text: string; kind: LogKind };
type BookSnap = { stale: boolean; rows: Record<string, unknown>[] };

type Session = {
  v: 1;
  sessionDate: string;
  lots: number;
  flipPct: number;
  step1PerLot?: number;
  lockPerLot?: number;
  trailPerLot?: number;
  trailPct?: number;
  lotsDraft: string;
  flipDraft: string;
  stepDraft?: string;
  lockDraft?: string;
  trailDraft?: string;
  trailPctDraft?: string;
  mode: FlipMode;
  running: boolean;
  seekEntry: boolean;
  engine: FlipEngine;
  logs: FlipLog[];
  nextLogId: number;
  tradedIds?: number[];
};

const ONLY = "Flip trades NIFTY and SENSEX weekly options only. Switch the top index.";

function loadSession(): Session | null {
  try {
    const raw = sessionStorage.getItem(TASF.storeKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Session;
    if (!parsed || parsed.v !== 1 || parsed.sessionDate !== istClock().date || !parsed.engine) return null;
    return parsed;
  } catch {
    return null;
  }
}

function num(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string") {
    const n = Number(v.replace(/,/g, "").trim());
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function extractPosList(raw: unknown): Record<string, unknown>[] {
  const obj = (raw as { raw?: unknown })?.raw ?? raw;
  const res = (obj as { result?: unknown; Result?: unknown })?.result ?? (obj as { Result?: unknown })?.Result ?? obj;
  const lst =
    (res as { positionList?: unknown; PositionList?: unknown; positions?: unknown })?.positionList ??
    (res as { PositionList?: unknown })?.PositionList ??
    (res as { positions?: unknown })?.positions ??
    res;
  return Array.isArray(lst) ? (lst as Record<string, unknown>[]) : [];
}

function rowIid(row: Record<string, unknown>): number | null {
  const n = num(row.ExchangeInstrumentID ?? row.ExchangeInstrumentId ?? row.exchangeInstrumentID ?? row.exchangeInstrumentId);
  return n != null && n > 0 ? Math.floor(n) : null;
}

function rowNet(row: Record<string, unknown>): number {
  const explicit = num(
    row.NetQty ?? row.netQty ?? row.NetPosition ?? row.netPosition ?? row.Quantity ?? row.quantity ?? row.NetQuantity ?? row.netQuantity,
  );
  if (explicit === 0) return 0;
  if (explicit != null) return explicit;
  const obq = num(row.OpenBuyQuantity ?? row.openBuyQuantity);
  const osq = num(row.OpenSellQuantity ?? row.openSellQuantity);
  if (obq == null && osq == null) return 0;
  return (obq ?? 0) - (osq ?? 0);
}

function brokerMtm(row: Record<string, unknown>): number | null {
  const keys = [
    row.ActualMarkToMarket,
    row.actualMarkToMarket,
    row["Actual Mark To Market"],
    row.MarkToMarket,
    row.markToMarket,
    row.MTM,
    row.mtm,
    row["Mark To Market"],
    row.ActualMTM,
    row.actualMTM,
    row.NetAmount,
    row.netAmount,
    row.NetValue,
    row.netValue,
  ];
  let zero: number | null = null;
  for (const v of keys) {
    const n = num(v);
    if (n == null) continue;
    if (Math.abs(n) > 1e-9) return n;
    zero = n;
  }
  return zero;
}

function rowLiveMtm(row: Record<string, unknown>, ltp: number | null): number {
  const qty = rowNet(row);
  const broker = brokerMtm(row);
  if (!qty) {
    if (broker != null) return broker;
    const sellAvg = num(row.SellAveragePrice ?? row.sellAvgPrice ?? row.SellAvgPrice);
    const buyAvg = num(row.BuyAveragePrice ?? row.buyAvgPrice ?? row.BuyAvgPrice);
    const sellQty = num(row.SellQty ?? row.sellQty ?? row.OpenSellQuantity ?? row.CumulativeQuantity) ?? 0;
    const buyQty = num(row.BuyQty ?? row.buyQty ?? row.OpenBuyQuantity) ?? 0;
    const traded = Math.min(Math.abs(sellQty), Math.abs(buyQty));
    if (sellAvg != null && buyAvg != null && traded > 0) return (sellAvg - buyAvg) * traded;
    return broker ?? 0;
  }
  const actSell = num(row.ActualSellAmount ?? row.actualSellAmount);
  const actBuy = num(row.ActualBuyAmount ?? row.actualBuyAmount);
  if (ltp != null && ltp > 0 && actSell != null && actBuy != null) return actSell - actBuy + qty * ltp;
  if (ltp != null && ltp > 0) {
    const avg =
      qty < 0
        ? num(row.SellAveragePrice ?? row.sellAvgPrice ?? row.SellAvgPrice ?? row.AveragePrice ?? row.averagePrice)
        : num(row.BuyAveragePrice ?? row.buyAvgPrice ?? row.BuyAvgPrice ?? row.AveragePrice ?? row.averagePrice);
    if (avg != null && avg > 0) return qty * (ltp - avg);
  }
  return broker ?? 0;
}

function rowAvg(row: Record<string, unknown>, keys: string[]): number | null {
  for (const key of keys) {
    const n = num(row[key]);
    if (n != null && n > 0) return n;
  }
  return null;
}

function bookView(snap: BookSnap, instrumentId: number | null): BookView {
  if (snap.stale || instrumentId == null) return { kind: "stale" };
  const hits = snap.rows.filter((row) => rowIid(row) === instrumentId);
  if (!hits.length) return { kind: "flat" };
  const nrml = hits.find((row) => String(row.ProductType ?? row.productType ?? "").toUpperCase() === "NRML");
  const row = nrml ?? hits[0]!;
  const net = rowNet(row);
  if (net === 0) return { kind: "flat" };
  if (net < 0) {
    return {
      kind: "short",
      qty: Math.abs(net),
      avg: rowAvg(row, ["SellAveragePrice", "sellAveragePrice", "ActualSellAveragePrice", "AveragePrice", "averagePrice"]),
    };
  }
  if (net > 0) {
    return {
      kind: "long",
      qty: net,
      avg: rowAvg(row, ["BuyAveragePrice", "buyAveragePrice", "ActualBuyAveragePrice", "AveragePrice", "averagePrice"]),
    };
  }
  return { kind: "other", net };
}

function signedNet(view: BookView): number | null {
  if (view.kind === "stale") return null;
  if (view.kind === "flat") return 0;
  if (view.kind === "short") return -view.qty;
  if (view.kind === "long") return view.qty;
  return view.net;
}

function bookRow(snap: BookSnap, instrumentId: number): Record<string, unknown> | null {
  const hits = snap.rows.filter((row) => rowIid(row) === instrumentId);
  if (!hits.length) return null;
  return hits.find((row) => String(row.ProductType ?? row.productType ?? "").toUpperCase() === "NRML") ?? hits[0]!;
}

function flipBookMtm(snap: BookSnap, ids: number[], ltps: Record<number, number>): { mtm: number | null; open: boolean } {
  if (snap.stale || !ids.length) return { mtm: null, open: false };
  let sum = 0;
  let seen = false;
  let open = false;
  for (const id of ids) {
    const row = bookRow(snap, id);
    if (!row) continue;
    seen = true;
    const net = rowNet(row);
    if (net !== 0) open = true;
    sum += rowLiveMtm(row, livePx(id, ltps));
  }
  return { mtm: seen ? sum : 0, open };
}

function livePx(instrumentId: number | null, ltps: Record<number, number>): number | null {
  if (instrumentId == null) return null;
  const tick = peekLiveTick(instrumentId);
  const peeked = quotePx(tick?.ltp);
  if (peeked != null) return peeked;
  return liveTapeLtp(instrumentId, ltps);
}

function mapId(chain: ChainResolved, strike: number | null, side: Side): number | null {
  if (strike == null) return null;
  const row = chain.instrumentMap?.[String(strike)];
  const id = side === "CE" ? row?.ce : row?.pe;
  return typeof id === "number" && id > 0 ? id : null;
}

export default function TasfFlipPanel({ chain, active = true }: { chain: ChainResolved; active?: boolean }) {
  const lot = lotSizeFor(chain.index);
  const restored = useRef(loadSession());
  const initial = restored.current;
  const ltps = useLiveLtp();
  const [lots, setLots] = useState(initial?.lots ?? TASF.defaultLots);
  const [flipPct, setFlipPct] = useState(initial?.flipPct ?? TASF.flipPctDefault);
  const [step1PerLot, setStep1PerLot] = useState(initial?.step1PerLot ?? TASF.step1TriggerPerLot);
  const [lockPerLot, setLockPerLot] = useState(initial?.lockPerLot ?? TASF.step1LockPerLot);
  const [trailPerLot, setTrailPerLot] = useState(initial?.trailPerLot ?? TASF.trailTriggerPerLot);
  const [trailPct, setTrailPct] = useState(initial?.trailPct ?? TASF.trailPct);
  const [lotsDraft, setLotsDraft] = useState(initial?.lotsDraft ?? String(initial?.lots ?? TASF.defaultLots));
  const [flipDraft, setFlipDraft] = useState(initial?.flipDraft ?? String(initial?.flipPct ?? TASF.flipPctDefault));
  const [stepDraft, setStepDraft] = useState(initial?.stepDraft ?? String(initial?.step1PerLot ?? TASF.step1TriggerPerLot));
  const [lockDraft, setLockDraft] = useState(initial?.lockDraft ?? String(initial?.lockPerLot ?? TASF.step1LockPerLot));
  const [trailDraft, setTrailDraft] = useState(initial?.trailDraft ?? String(initial?.trailPerLot ?? TASF.trailTriggerPerLot));
  const [trailPctDraft, setTrailPctDraft] = useState(initial?.trailPctDraft ?? String(initial?.trailPct ?? TASF.trailPct));
  const [mode, setMode] = useState<FlipMode>(flipMode(initial?.mode));
  const [running, setRunning] = useState(initial?.running ?? false);
  const [seekEntry, setSeekEntry] = useState(initial?.seekEntry ?? false);
  const [engine, setEngine] = useState<FlipEngine>(initial?.engine ?? freshEngine());
  const [logs, setLogs] = useState<FlipLog[]>(initial?.logs ?? []);
  const [decision, setDecision] = useState<Decision | null>(null);
  const [busy, setBusy] = useState(false);
  const [bookSnap, setBookSnap] = useState<BookSnap>({ stale: true, rows: [] });
  const [tradedIds, setTradedIds] = useState<number[]>(initial?.tradedIds ?? []);

  const engineRef = useRef(engine);
  const runningRef = useRef(running);
  const seekRef = useRef(seekEntry);
  const modeRef = useRef(mode);
  const lotsRef = useRef(lots);
  const flipRef = useRef(flipPct);
  const stepRef = useRef(step1PerLot);
  const lockRef = useRef(lockPerLot);
  const trailRef = useRef(trailPerLot);
  const trailPctRef = useRef(trailPct);
  const chainRef = useRef(chain);
  const ltpsRef = useRef(ltps);
  const bookRef = useRef<BookSnap>({ stale: true, rows: [] });
  const logIdRef = useRef(initial?.nextLogId ?? 1);
  const lastLogRef = useRef("");
  const decisionSigRef = useRef("");
  const busyRef = useRef(false);
  const retryRef = useRef<{ CE: number; PE: number }>({ CE: 0, PE: 0 });
  const workingRef = useRef<{ CE: boolean; PE: boolean }>({ CE: false, PE: false });
  const heldNetRef = useRef<{ CE: number | null; PE: number | null }>({ CE: null, PE: null });
  const seenNetRef = useRef<{ CE: number | null; PE: number | null }>({ CE: null, PE: null });
  const tradedRef = useRef<number[]>(initial?.tradedIds ?? []);
  const stopReqRef = useRef(false);
  const bookingRef = useRef(false);
  const bookAtRef = useRef(0);

  if (engine.ce?.instrumentId && !tradedRef.current.includes(engine.ce.instrumentId)) tradedRef.current = [...tradedRef.current, engine.ce.instrumentId];
  if (engine.pe?.instrumentId && !tradedRef.current.includes(engine.pe.instrumentId)) tradedRef.current = [...tradedRef.current, engine.pe.instrumentId];

  modeRef.current = mode;
  lotsRef.current = lots;
  flipRef.current = flipPct;
  stepRef.current = step1PerLot;
  lockRef.current = lockPerLot;
  trailRef.current = trailPerLot;
  trailPctRef.current = trailPct;
  chainRef.current = chain;
  ltpsRef.current = ltps;

  const commit = useCallback((next: FlipEngine) => {
    engineRef.current = next;
    setEngine(next);
  }, []);

  const rememberTraded = useCallback((id: number | null) => {
    if (id == null || id <= 0 || tradedRef.current.includes(id)) return;
    tradedRef.current = [...tradedRef.current, id];
    setTradedIds(tradedRef.current);
  }, []);

  const pushLog = useCallback((text: string, kind: LogKind) => {
    const clock = istClock();
    const stamp = `${String(clock.hh).padStart(2, "0")}:${String(clock.mm).padStart(2, "0")}:${String(clock.ss).padStart(2, "0")}`;
    const id = logIdRef.current++;
    setLogs((prev) => [{ id, text: `${stamp}  ${text}`, kind }, ...prev].slice(0, 80));
  }, []);

  const spot = livePx(chain.spotToken > 0 ? chain.spotToken : null, ltps) ?? quotePx(chain.spotLtp);
  const strike = useMemo(() => {
    if (spot == null) return engine.lockedStrike;
    if (engine.forceLiveAtm) return roundStrike(spot);
    if (engine.lockedStrike != null) return engine.lockedStrike;
    return entryStrike(spot, engine.stagedAtm);
  }, [engine.forceLiveAtm, engine.lockedStrike, engine.stagedAtm, spot]);

  const ceIid = engine.ce?.instrumentId ?? mapId(chain, strike, "CE");
  const peIid = engine.pe?.instrumentId ?? mapId(chain, strike, "PE");
  const cePx = livePx(ceIid, ltps);
  const pePx = livePx(peIid, ltps);

  const watchIds = useMemo(() => {
    const ids = [ceIid, peIid].filter((id): id is number => id != null && id > 0);
    if (engine.rebalance) {
      for (const [key, row] of Object.entries(chain.instrumentMap || {})) {
        const id = engine.rebalance.side === "CE" ? row?.ce : row?.pe;
        if (typeof id === "number" && id > 0) ids.push(id);
        if (!Number.isFinite(Number(key))) continue;
      }
    }
    return Array.from(new Set(ids));
  }, [ceIid, chain.instrumentMap, engine.rebalance, peIid]);

  const spotWatch = useMemo(() => (chain.spotToken > 0 ? [chain.spotToken] : []), [chain.spotToken]);
  useSubscribeTouchline(chain.optionSegment, watchIds);
  useSubscribeTouchline(chain.spotSegment, spotWatch);

  useEffect(() => {
    const row: Session = {
      v: 1,
      sessionDate: istClock().date,
      lots,
      flipPct,
      step1PerLot,
      lockPerLot,
      trailPerLot,
      trailPct,
      lotsDraft,
      flipDraft,
      stepDraft,
      lockDraft,
      trailDraft,
      trailPctDraft,
      mode,
      running,
      seekEntry,
      engine,
      logs,
      nextLogId: logIdRef.current,
      tradedIds: tradedRef.current,
    };
    try {
      sessionStorage.setItem(TASF.storeKey, JSON.stringify(row));
    } catch {
      /* ignore */
    }
  }, [engine, flipDraft, flipPct, lockDraft, lockPerLot, logs, lots, lotsDraft, mode, running, seekEntry, step1PerLot, stepDraft, tradedIds, trailDraft, trailPct, trailPctDraft, trailPerLot]);

  useEffect(() => {
    if (lot == null) return;
    const instruments = [
      ...(chain.spotToken > 0 ? [{ exchangeSegment: chain.spotSegment, exchangeInstrumentID: chain.spotToken }] : []),
      ...watchIds.map((id) => ({ exchangeSegment: chain.optionSegment, exchangeInstrumentID: id })),
    ];
    void apiFetch("/api/md/focus", {
      method: "POST",
      body: JSON.stringify({ channel: TASF.focusChannel, instruments }),
    }).catch(() => {});
  }, [chain.optionSegment, chain.spotSegment, chain.spotToken, lot, watchIds]);

  const refreshBook = useCallback(async () => {
    try {
      const raw = (await fetchIxPositions("NetWise", { bypassCache: true, skipOverlay: true, fresh: true })) as { stale?: boolean };
      if (raw?.stale) {
        bookRef.current = { stale: true, rows: bookRef.current.rows };
        return;
      }
      const snap = { stale: false, rows: extractPosList(raw) };
      bookRef.current = snap;
      bookAtRef.current = Date.now();
      setBookSnap(snap);
    } catch {
      bookRef.current = { stale: true, rows: bookRef.current.rows };
    }
  }, []);

  const rememberShort = useCallback((leg: Leg) => {
    if (leg.position !== "SHORT") {
      clearLocalPosition(leg.instrumentId);
      return;
    }
    setLocalShortPosition({
      exchangeInstrumentID: leg.instrumentId,
      exchangeSegment: chainRef.current.optionSegment,
      qty: leg.qty,
      fillPx: leg.fill,
      tradingSymbol: `${String(chainRef.current.index || "").toUpperCase()} ${leg.strike} ${leg.side}`,
      productType: "NRML",
    });
  }, []);

  const place = useCallback(async (orderSide: "BUY" | "SELL", instrumentId: number, qty: number) => {
    const ltp = livePx(instrumentId, ltpsRef.current);
    if (ltp == null) return { ok: false as const, rejected: false, error: "No live price" };
    const priced = ixOrderPricing(orderSide, ltp);
    if (!(priced.limitPrice > 0)) return { ok: false as const, rejected: false, error: "No live price" };
    try {
      const tick = peekLiveTick(instrumentId);
      const r = (await apiFetch("/api/ix/place_order", {
        method: "POST",
        body: JSON.stringify({
          orderType: priced.orderType,
          productType: "NRML",
          timeInForce: priced.timeInForce,
          apiOrderSource: "WEBAPI",
          disclosedQuantity: 0,
          limitPrice: priced.limitPrice,
          stopPrice: 0,
          bookOnlyIfFilled: true,
          ltp,
          ...(typeof tick?.bid === "number" && tick.bid > 0 ? { bid: tick.bid } : {}),
          ...(typeof tick?.ask === "number" && tick.ask > 0 ? { ask: tick.ask } : {}),
          exchangeSegment: chainRef.current.optionSegment,
          exchangeInstrumentID: instrumentId,
          orderSide,
          orderQuantity: qty,
        }),
      })) as { ok?: boolean; error?: string; filledQty?: number; raw?: unknown };
      bumpPositionsRefresh();
      const rejected = ixOrderRejectedMessage(r?.raw) || ixOrderRejectedMessage(r);
      if (rejected || r?.ok === false) return { ok: false as const, rejected: true, error: rejected || r?.error || "Order rejected" };
      const traded = Math.max(typeof r.filledQty === "number" ? Math.floor(r.filledQty) : 0, orderTradedQty(r.raw));
      const filledQty = traded > 0 ? Math.min(qty, traded) : orderLooksFilled(r.raw, qty) ? qty : 0;
      const fill = xtsOrderFillPx(r.raw) || ltp;
      if (!(filledQty > 0) || !(fill > 0)) return { ok: false as const, rejected: false, error: r?.error || "Order not filled" };
      return { ok: true as const, filledQty, fill };
    } catch (err) {
      return { ok: false as const, rejected: false, error: err instanceof Error ? err.message : "Order failed" };
    }
  }, []);

  useEffect(() => {
    rememberTraded(engine.ce?.instrumentId ?? null);
    rememberTraded(engine.pe?.instrumentId ?? null);
  }, [engine.ce?.instrumentId, engine.pe?.instrumentId, rememberTraded]);

  const addPnl = (current: FlipEngine, pnl: number): FlipEngine => ({
    ...current,
    cycleBooked: current.cycleBooked + pnl,
    dayRealized: current.dayRealized + pnl,
  });

  const runOrder = useCallback(
    async (order: BrokerOrder, current: FlipEngine): Promise<FlipEngine> => {
      const side = order.side;
      workingRef.current = { ...workingRef.current, [side]: true };
      const fail = (error: string, rejected: boolean): FlipEngine => {
        workingRef.current = { ...workingRef.current, [side]: false };
        retryRef.current[side] = Date.now() + 1000;
        pushLog(error, "error");
        if (order.type === "sell" && order.role === "ENTRY") {
          const next = { ...current };
          if (side === "CE") next.ceAttempt = !rejected;
          else next.peAttempt = !rejected;
          return next;
        }
        if (order.type === "flip-buy" && !rejected) return current;
        return current;
      };
      const guardSend = async (orderSide: "BUY" | "SELL", instrumentId: number, qty: number, fallbackNet: number) => {
        rememberTraded(instrumentId);
        const before = signedNet(bookView(bookRef.current, instrumentId));
        const res = await place(orderSide, instrumentId, qty);
        if (res.ok || res.rejected) heldNetRef.current[side] = null;
        else heldNetRef.current[side] = before == null ? fallbackNet : before;
        return res;
      };
      try {
        if (order.type === "sell") {
          if (order.role === "ENTRY") {
            const next = { ...current };
            if (side === "CE") next.ceAttempt = true;
            else next.peAttempt = true;
            current = next;
            commit(next);
          }
          const res = await guardSend("SELL", order.instrumentId, order.qty, 0);
          workingRef.current = { ...workingRef.current, [side]: false };
          if (!res.ok) {
            if (!res.rejected) {
              let view = bookView(bookRef.current, order.instrumentId);
              for (let attempt = 0; attempt < 3 && !(view.kind === "short" && view.avg != null && view.avg > 0); attempt++) {
                await refreshBook();
                view = bookView(bookRef.current, order.instrumentId);
                if (view.kind === "short" && view.avg != null && view.avg > 0) break;
                if (attempt < 2) await new Promise((resolve) => window.setTimeout(resolve, 300));
              }
              if (view.kind === "short" && view.avg != null && view.avg > 0) {
                heldNetRef.current[side] = null;
                const filled = makeShort({
                  side,
                  strike: order.strike,
                  instrumentId: order.instrumentId,
                  qty: view.qty,
                  fill: view.avg,
                  flipPct: flipRef.current,
                });
                const adopted = {
                  ...current,
                  ce: side === "CE" ? filled : current.ce,
                  pe: side === "PE" ? filled : current.pe,
                  ceAttempt: side === "CE" ? false : current.ceAttempt,
                  peAttempt: side === "PE" ? false : current.peAttempt,
                };
                if (adopted.ce && adopted.pe) adopted.paired = true;
                rememberShort(filled);
                pushLog(`SELL ${side} ${order.strike} x ${fmtQty(view.qty)} @ ${view.avg.toFixed(2)}`, "entry");
                return adopted;
              }
            }
            return fail(res.error, res.rejected);
          }
          const flipPctNow = flipRef.current;
          const leg = makeShort({ side, strike: order.strike, instrumentId: order.instrumentId, qty: res.filledQty, fill: res.fill, flipPct: flipPctNow });
          const next = { ...current, ce: side === "CE" ? leg : current.ce, pe: side === "PE" ? leg : current.pe };
          if (side === "CE") next.ceAttempt = false;
          else next.peAttempt = false;
          if (order.role === "REBALANCE") next.rebalance = null;
          if (next.ce && next.pe) next.paired = true;
          rememberShort(leg);
          pushLog(`SELL ${side} ${order.strike} x ${fmtQty(res.filledQty)} @ ${res.fill.toFixed(2)}`, "entry");
          return next;
        }
        if (order.type === "flip-buy") {
          const leg = side === "CE" ? current.ce : current.pe;
          if (!leg || leg.position !== "SHORT") return current;
          const res = await guardSend("BUY", order.instrumentId, order.qty, -leg.qty);
          workingRef.current = { ...workingRef.current, [side]: false };
          if (res.ok) {
            const applied = applyFlipFill(leg, res.fill, res.filledQty);
            if (applied.covered) {
              let next = addPnl(current, applied.booked);
              if (side === "CE") next.ce = applied.next;
              else next.pe = applied.next;
              if (side === "CE") next.ceStaleBlock = false;
              else next.peStaleBlock = false;
              clearLocalPosition(leg.instrumentId);
              pushLog(`BUY ${side} x ${fmtQty(res.filledQty)} @ ${res.fill.toFixed(2)} · short ${fmtPnl(applied.booked)}`, applied.booked >= 0 ? "exit" : "error");
              return next;
            }
          }
          retryRef.current[side] = Date.now() + 1000;
          await refreshBook();
          const view = bookView(bookRef.current, order.instrumentId);
          const net = signedNet(view);
          const next = { ...current };
          if (view.kind === "long" && view.avg != null) {
            heldNetRef.current[side] = null;
            const adopted = makeLong({ side, strike: leg.strike, instrumentId: leg.instrumentId, qty: view.qty, buyAvg: view.avg });
            if (side === "CE") next.ce = adopted;
            else next.pe = adopted;
            if (side === "CE") next.ceStaleBlock = false;
            else next.peStaleBlock = false;
            clearLocalPosition(leg.instrumentId);
            pushLog(`${side} book is already long. Adopted. Not bought again.`, "info");
            return next;
          }
          if (view.kind === "flat") {
            heldNetRef.current[side] = null;
            if (side === "CE") next.ce = null;
            else next.pe = null;
            if (side === "CE") next.ceStaleBlock = false;
            else next.peStaleBlock = false;
            clearLocalPosition(leg.instrumentId);
            pushLog(`${side} book is flat. Short dropped. Not bought again.`, "info");
            return next;
          }
          if (net == null || net === -leg.qty) {
            heldNetRef.current[side] = net == null ? -leg.qty : net;
            if (side === "CE") next.ceStaleBlock = true;
            else next.peStaleBlock = true;
          }
          pushLog(`${res.ok ? "Flip buy did not cover the short." : res.error} Holding until the book quantity changes.`, "error");
          return next;
        }
        if (order.type === "reverse-sell") {
          const leg = side === "CE" ? current.ce : current.pe;
          if (!leg || leg.position !== "LONG") return current;
          const res = await guardSend("SELL", order.instrumentId, order.qty, leg.qty);
          workingRef.current = { ...workingRef.current, [side]: false };
          if (!res.ok) return fail(res.error, res.rejected);
          const applied = applyReverseFill(leg, res.fill, res.filledQty, flipRef.current);
          if (!applied.covered) return fail("Reverse did not close the long.", false);
          let next = addPnl(current, applied.booked);
          if (side === "CE") next.ce = applied.next;
          else next.pe = applied.next;
          if (applied.next?.position === "SHORT") rememberShort(applied.next);
          pushLog(`SELL ${side} x ${fmtQty(res.filledQty)} @ ${res.fill.toFixed(2)} reverse · ${fmtPnl(applied.booked)}`, "exit");
          return next;
        }
        if (order.type === "book-long") {
          const leg = side === "CE" ? current.ce : current.pe;
          if (!leg || leg.position !== "LONG") return current;
          const res = await guardSend("SELL", order.instrumentId, order.qty, leg.qty);
          workingRef.current = { ...workingRef.current, [side]: false };
          if (!res.ok) return fail(res.error, res.rejected);
          const applied = applyBookFill(leg, res.fill, res.filledQty);
          if (!applied.covered) return fail("Book did not close the long.", false);
          const next = addPnl(current, applied.booked);
          if (side === "CE") next.ce = null;
          else next.pe = null;
          if (!next.halt && !next.awaitStart) next.rebalance = { side, closedStrike: leg.strike };
          pushLog(`SELL ${side} ${leg.strike} x ${fmtQty(res.filledQty)} @ ${res.fill.toFixed(2)} book · ${fmtPnl(applied.booked)}`, "exit");
          return next;
        }
        if (order.type !== "square") return current;
        await refreshBook();
        const view = bookView(bookRef.current, order.instrumentId);
        const next = { ...current };
        if (view.kind === "stale") {
          pushLog(`${side} book is stale. Not adding quantity.`, "error");
          return current;
        }
        if (view.kind === "flat") {
          if (side === "CE") next.ce = null;
          else next.pe = null;
          clearLocalPosition(order.instrumentId);
          pushLog(`${side} is already flat. Not adding quantity.`, "info");
          return next;
        }
        const qty = view.kind === "other" ? Math.abs(view.net) : view.qty;
        const closingShort = view.kind === "short" || (view.kind === "other" && view.net < 0);
        if (!(qty > 0)) return current;
        const res = await guardSend(closingShort ? "BUY" : "SELL", order.instrumentId, qty, closingShort ? -qty : qty);
        workingRef.current = { ...workingRef.current, [side]: false };
        if (!res.ok) return fail(res.error, res.rejected);
        if (side === "CE") next.ce = null;
        else next.pe = null;
        clearLocalPosition(order.instrumentId);
        pushLog(`${order.label} ${closingShort ? "BUY" : "SELL"} ${side} x ${fmtQty(res.filledQty)} @ ${res.fill.toFixed(2)}`, "exit");
        return next;
      } finally {
        workingRef.current = { ...workingRef.current, [side]: false };
      }
    },
    [commit, place, pushLog, refreshBook, rememberShort, rememberTraded],
  );

  const bookLive = useCallback(async () => {
    if (bookingRef.current) return;
    bookingRef.current = true;
    const ownBusy = !busyRef.current;
    if (ownBusy) busyRef.current = true;
    stopReqRef.current = false;
    runningRef.current = false;
    seekRef.current = false;
    setRunning(false);
    setSeekEntry(false);
    try {
      await refreshBook();
      let next: FlipEngine = { ...engineRef.current, rebalance: null, ceAttempt: false, peAttempt: false };
      const ids = Array.from(new Set([next.ce?.instrumentId ?? 0, next.pe?.instrumentId ?? 0, ...tradedRef.current].filter((id) => id > 0)));
      let closed = 0;
      let stale = false;
      for (const id of ids) {
        const view = bookView(bookRef.current, id);
        const legSide: Side | null = next.ce?.instrumentId === id ? "CE" : next.pe?.instrumentId === id ? "PE" : null;
        if (view.kind === "stale") {
          stale = true;
          pushLog("Book is stale. Not adding quantity.", "error");
          continue;
        }
        if (view.kind === "flat") {
          if (legSide === "CE") next = { ...next, ce: null, ceStaleBlock: false };
          else if (legSide === "PE") next = { ...next, pe: null, peStaleBlock: false };
          if (legSide) heldNetRef.current[legSide] = null;
          clearLocalPosition(id);
          continue;
        }
        const qty = view.kind === "other" ? Math.abs(view.net) : view.qty;
        if (!(qty > 0)) continue;
        const buy = view.kind === "short" || (view.kind === "other" && view.net < 0);
        const res = await place(buy ? "BUY" : "SELL", id, qty);
        if (!res.ok) {
          pushLog(res.error, "error");
          if (legSide && !res.rejected) heldNetRef.current[legSide] = buy ? -qty : qty;
          continue;
        }
        closed += 1;
        if (legSide === "CE") next = { ...next, ce: null, ceStaleBlock: false };
        else if (legSide === "PE") next = { ...next, pe: null, peStaleBlock: false };
        if (legSide) heldNetRef.current[legSide] = null;
        clearLocalPosition(id);
        pushLog(`STOP ${buy ? "BUY" : "SELL"} x ${fmtQty(res.filledQty)} @ ${res.fill.toFixed(2)}`, "exit");
      }
      commit(next);
      if (!closed && !stale) pushLog("Position is already booked.", "info");
    } finally {
      bookingRef.current = false;
      if (ownBusy) busyRef.current = false;
    }
  }, [commit, place, pushLog, refreshBook]);

  const buildInput = useCallback((): DeskInput => {
    const current = engineRef.current;
    const ch = chainRef.current;
    const tape = ltpsRef.current;
    const spotPx = livePx(ch.spotToken > 0 ? ch.spotToken : null, tape) ?? quotePx(ch.spotLtp);
    const locked = current.forceLiveAtm && spotPx != null ? roundStrike(spotPx) : current.lockedStrike ?? (spotPx != null ? entryStrike(spotPx, current.stagedAtm) : null);
    const ceId = current.ce?.instrumentId ?? mapId(ch, locked, "CE");
    const peId = current.pe?.instrumentId ?? mapId(ch, locked, "PE");
    const rows: ChainQuote[] = [];
    if (current.rebalance) {
      for (const [key, row] of Object.entries(ch.instrumentMap || {})) {
        const strikeNo = Number(key);
        if (!Number.isFinite(strikeNo) || strikeNo <= 0) continue;
        const id = current.rebalance.side === "CE" ? row?.ce : row?.pe;
        rows.push({
          strike: strikeNo,
          instrumentId: typeof id === "number" && id > 0 ? id : null,
          ltp: livePx(typeof id === "number" ? id : null, tape),
        });
      }
    }
    const ceBook = bookView(bookRef.current, ceId);
    const peBook = bookView(bookRef.current, peId);
    const ceNet = signedNet(ceBook);
    const peNet = signedNet(peBook);
    let next = current;
    const release = (side: Side, net: number | null) => {
      if (net == null) return;
      const prev = seenNetRef.current[side];
      seenNetRef.current[side] = net;
      const held = heldNetRef.current[side];
      if (held != null && net !== held) heldNetRef.current[side] = null;
      const blocked = side === "CE" ? next.ceStaleBlock : next.peStaleBlock;
      if (blocked && (net === 0 || (prev != null && net !== prev))) {
        next = side === "CE" ? { ...next, ceStaleBlock: false } : { ...next, peStaleBlock: false };
      }
    };
    release("CE", ceNet);
    release("PE", peNet);
    if (next !== current) engineRef.current = next;
    const quote = flipBookMtm(bookRef.current, tradedRef.current, tape);
    const tracked = tradedRef.current.length > 0 && !bookRef.current.stale;
    const ceHeld = heldNetRef.current.CE != null && (ceNet == null || ceNet === heldNetRef.current.CE);
    const peHeld = heldNetRef.current.PE != null && (peNet == null || peNet === heldNetRef.current.PE);
    return {
      running: runningRef.current && !stopReqRef.current,
      seekEntry: seekRef.current && !stopReqRef.current,
      mode: modeRef.current,
      lots: next.cycle?.lots ?? lotsRef.current,
      lotSize: lotSizeFor(ch.index) || 0,
      flipPct: flipRef.current,
      profit: {
        step1PerLot: stepRef.current,
        lockPerLot: lockRef.current,
        trailPerLot: trailRef.current,
        trailPct: trailPctRef.current,
      },
      clockSec: istClock().sec,
      spot: spotPx,
      ceLtp: livePx(ceId, tape),
      peLtp: livePx(peId, tape),
      ceId,
      peId,
      ceBook,
      peBook,
      ceWorking: workingRef.current.CE || ceHeld || (next.ceStaleBlock && ceNet !== 0),
      peWorking: workingRef.current.PE || peHeld || (next.peStaleBlock && peNet !== 0),
      engine: next,
      rows,
      actualMtm: tracked ? quote.mtm : undefined,
      bookOpen: tracked ? quote.open : undefined,
    };
  }, []);

  useEffect(() => {
    if (lot == null) return;
    let stop = false;
    const step = async () => {
      if (stop || busyRef.current) return;
      if (!active && !runningRef.current && !engineRef.current.ce && !engineRef.current.pe && !engineRef.current.rebalance) return;
      busyRef.current = true;
      let markedBusy = false;
      try {
        if (Date.now() - bookAtRef.current > 1000) await refreshBook();
        if (stop) return;
        if (stopReqRef.current) {
          await bookLive();
          return;
        }
        let input = buildInput();
        let d = decide(input);
        if (d.orders.length && needsFreshBook(d.orders)) {
          await refreshBook();
          if (stop) return;
          input = buildInput();
          d = decide(input);
        }
        const ready = d.orders.filter((order) => Date.now() >= (retryRef.current[order.side] || 0));
        if (ready.length !== d.orders.length) {
          d = { ...d, orders: ready, log: ready.length > 0 && d.log, order: ready.length ? d.order : "HOLD", reason: ready.length ? d.reason : "Order cooling. Hold." };
        }
        if (d.orders.length) {
          markedBusy = true;
          setBusy(true);
        }
        let next = applyQuiet(input.engine, d.quiet);
        next = { ...next, lock: d.lock };
        if (next.ce && next.pe && (!next.paired || seekRef.current)) {
          next.paired = true;
          seekRef.current = false;
          setSeekEntry(false);
        }
        if (d.quiet.some((row) => row.type === "halt" || row.type === "await-start")) {
          runningRef.current = false;
          seekRef.current = false;
          setRunning(false);
          setSeekEntry(false);
        }
        const lockChanged =
          next.lock.step1 !== input.engine.lock.step1 ||
          next.lock.trail !== input.engine.lock.trail ||
          next.lock.peak !== input.engine.lock.peak ||
          next.lock.floor !== input.engine.lock.floor;
        if (d.quiet.length || lockChanged || next.halt !== input.engine.halt || next.awaitStart !== input.engine.awaitStart) commit(next);
        const shown: Decision = {
          ...d,
          state: deskState(next.ce, next.pe),
          legs: [next.ce, next.pe].filter((leg): leg is Leg => leg != null).map(legView),
        };
        const sig = `${shown.state}|${shown.order}|${shown.reason}|${shown.cycleMtm.toFixed(2)}|${shown.dayMtm.toFixed(2)}`;
        if (sig !== decisionSigRef.current) {
          decisionSigRef.current = sig;
          setDecision(shown);
        }
        if (d.log) {
          const key = `${shown.order}|${shown.reason}`;
          if (key !== lastLogRef.current) {
            lastLogRef.current = key;
            pushLog(`${shown.state} · ${shown.order} · ${shown.reason}`, d.orders.length ? "entry" : "info");
          }
        }
        let booked = next;
        for (const order of d.orders) {
          if (stop || stopReqRef.current || !runningRef.current) break;
          booked = await runOrder(order, booked);
          commit(booked);
        }
        if (stopReqRef.current) await bookLive();
      } finally {
        busyRef.current = false;
        if (markedBusy) setBusy(false);
      }
    };
    const timer = window.setInterval(() => void step(), TASF.engineMs);
    void step();
    return () => {
      stop = true;
      window.clearInterval(timer);
    };
  }, [active, bookLive, buildInput, commit, lot, pushLog, refreshBook, runOrder]);

  const save = () => {
    const parsed = validateFlipDraft(lotsDraft, flipDraft, stepDraft, lockDraft, trailDraft, trailPctDraft);
    if (!parsed.ok) {
      pushLog(parsed.reason, "error");
      return;
    }
    setLots(parsed.lots);
    setFlipPct(parsed.flipPct);
    setStep1PerLot(parsed.step1PerLot);
    setLockPerLot(parsed.lockPerLot);
    setTrailPerLot(parsed.trailPerLot);
    setTrailPct(parsed.trailPct);
    setLotsDraft(String(parsed.lots));
    setFlipDraft(String(parsed.flipPct));
    setStepDraft(String(parsed.step1PerLot));
    setLockDraft(String(parsed.lockPerLot));
    setTrailDraft(String(parsed.trailPerLot));
    setTrailPctDraft(String(parsed.trailPct));
    pushLog(
      `Saved lots ${parsed.lots}, flip ${parsed.flipPct}%, step ${parsed.step1PerLot}, lock ${parsed.lockPerLot}, trail ${parsed.trailPerLot} at ${parsed.trailPct}%.`,
      "info",
    );
  };

  const start = () => {
    stopReqRef.current = false;
    const current = engineRef.current;
    if (current.halt) {
      pushLog(`No new sell after ${current.halt}.`, "error");
      return;
    }
    let next = current;
    if (current.awaitStart || (!current.ce && !current.pe && !current.rebalance)) {
      next = {
        ...current,
        awaitStart: false,
        forceLiveAtm: current.awaitStart,
        lockedStrike: current.awaitStart ? null : current.lockedStrike,
        cycle: current.awaitStart ? null : current.cycle,
        cycleBooked: current.awaitStart ? 0 : current.cycleBooked,
        lock: current.awaitStart ? freshLock() : current.lock,
        paired: false,
        ceAttempt: false,
        peAttempt: false,
        rebalance: current.awaitStart ? null : current.rebalance,
        ceStaleBlock: false,
        peStaleBlock: false,
      };
      seekRef.current = true;
      setSeekEntry(true);
    }
    runningRef.current = true;
    setRunning(true);
    commit(next);
    pushLog(next.forceLiveAtm ? "START. Sell the live ATM." : "START.", "info");
  };

  const stop = () => {
    stopReqRef.current = true;
    runningRef.current = false;
    seekRef.current = false;
    setRunning(false);
    setSeekEntry(false);
    pushLog("STOP. Booking the live net.", "exit");
    if (!busyRef.current) void bookLive();
  };

  const squareNow = () => {
    stopReqRef.current = true;
    runningRef.current = false;
    seekRef.current = false;
    setRunning(false);
    setSeekEntry(false);
    if (!busyRef.current) void bookLive();
    else pushLog("Booking as soon as the working order finishes.", "info");
  };

  if (lot == null) {
    return <div className="nw-desk flex flex-1 items-center justify-center p-6 text-center text-[15px] font-semibold">{ONLY}</div>;
  }

  const sellQty = engine.cycle?.sellQty ?? sellQtyFor(lots, lot);
  const flipQty = engine.cycle?.flipQty ?? flipBuyQtyFor(lots, lot);
  const unsaved =
    lotsDraft.trim() !== String(lots) ||
    flipDraft.trim() !== String(flipPct) ||
    stepDraft.trim() !== String(step1PerLot) ||
    lockDraft.trim() !== String(lockPerLot) ||
    trailDraft.trim() !== String(trailPerLot) ||
    trailPctDraft.trim() !== String(trailPct);
  const bracketAtm = engine.stagedAtm ?? strike;
  const bracket = bracketAtm != null ? strikeBracket(bracketAtm) : null;
  const synthetic = strike != null && cePx != null && pePx != null ? syntheticFuture(strike, cePx, pePx) : null;
  const state = decision?.state ?? deskState(engine.ce, engine.pe);
  const halted = engine.halt != null || engine.awaitStart;
  const liveBook = flipBookMtm(bookSnap, tradedIds, ltps);
  const dayValue = liveBook.mtm != null ? liveBook.mtm : (decision?.dayMtm ?? engine.dayRealized);
  const tradeValue = liveBook.mtm != null ? liveBook.mtm : (decision?.cycleMtm ?? 0);

  return (
    <div className="nw-desk flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="nw-stats shrink-0">
        <Stat tone={state === "STATE_B_BULLISH" ? "up" : state === "STATE_C_BEARISH" ? "down" : state === "BLOCKED" ? "down" : "spot"} label="State" value={state === "FLAT" ? "Flat" : state.replace("STATE_", "").replace("_", " ")} sub={mode === "timer" ? "Timer 09:15:01" : "Normal"} />
        <Stat tone="spot" label="Spot" value={spot != null ? fmtPrice(spot) : "—"} sub={strike != null ? `strike ${strike.toLocaleString("en-IN")}` : "—"} />
        <Stat tone="vwap" label="Synthetic" value={synthetic != null ? fmtPrice(synthetic) : "—"} sub={bracket ? `${bracket[0].toLocaleString("en-IN")} · ${bracket[1].toLocaleString("en-IN")} · ${bracket[2].toLocaleString("en-IN")}` : "ATM bracket"} />
        <Stat tone={tradeValue >= 0 ? "up" : "down"} label="Trade" value={liveBook.mtm != null || decision ? fmtPnl(tradeValue) : "—"} sub={engine.lock.floor != null ? `floor ${fmtPnl(engine.lock.floor)}` : "no floor"} />
        <Stat tone={dayValue >= 0 ? "up" : "down"} label="Day" value={fmtPnl(dayValue)} sub={engine.halt ?? (engine.awaitStart ? "wait START" : "−5,000 / +15,000")} />
        <Stat tone="flat" label="Size" value={`${lots} × ${lot}`} sub={`sell ${fmtQty(sellQty)} · flip ${fmtQty(flipQty)}`} />
      </div>

      <div className="nw-tools shrink-0">
        <div className="nw-settings">
          <label className="nw-field">
            Mode
            <select value={mode} onChange={(e) => setMode(flipMode(e.target.value))} className="sow-glass-input nw-input">
              <option value="timer">Timer</option>
              <option value="normal">Normal</option>
            </select>
          </label>
          <Field label="Lots" value={lotsDraft} onChange={setLotsDraft} />
          <Field label="Flip trigger %" value={flipDraft} onChange={setFlipDraft} />
          <Field label="Step 1 ₹/lot" value={stepDraft} onChange={setStepDraft} />
          <Field label="Lock ₹/lot" value={lockDraft} onChange={setLockDraft} />
          <Field label="Trail ₹/lot" value={trailDraft} onChange={setTrailDraft} />
          <Field label="Trail %" value={trailPctDraft} onChange={setTrailPctDraft} />
          <div className="nw-qty">
            Flip {flipPct}% · step {step1PerLot.toLocaleString("en-IN")} · lock {lockPerLot.toLocaleString("en-IN")} · trail {trailPerLot.toLocaleString("en-IN")} @ {trailPct}%
          </div>
          <div className="nw-quotes">
            <span className="nw-quote">{String(chain.index || "").toUpperCase()} lot {lot}</span>
            <span className={`nw-quote${engine.ce ? " nw-quote--on nw-quote--ce" : ""}`}>
              CE {engine.ce ? engine.ce.strike.toLocaleString("en-IN") : strike?.toLocaleString("en-IN") ?? "—"}
              {cePx != null ? ` @ ${cePx.toFixed(2)}` : ""}
            </span>
            <span className={`nw-quote${engine.pe ? " nw-quote--on nw-quote--pe" : ""}`}>
              PE {engine.pe ? engine.pe.strike.toLocaleString("en-IN") : strike?.toLocaleString("en-IN") ?? "—"}
              {pePx != null ? ` @ ${pePx.toFixed(2)}` : ""}
            </span>
          </div>
        </div>
        {unsaved ? <div className="nw-unsaved nw-warn-text">Unsaved. Save to apply.</div> : null}
        <div className="nw-rule text-[12px] font-semibold">{decision ? formatDecision(decision) : "HOLD · waiting for the 200 ms tick."}</div>
        <div className="nw-row nw-row--actions">
          {running ? (
            <button type="button" onClick={stop} className="ramsetu-glass-stop min-w-[140px]">STOP</button>
          ) : (
            <button type="button" disabled={busy || engine.halt != null} onClick={start} className="ramsetu-glass-exec min-w-[140px]">START</button>
          )}
          <button type="button" onClick={squareNow} className="ramsetu-glass-stop">SQUARE ALL</button>
          <button type="button" onClick={save} className="ramsetu-glass-exec min-w-[140px]">SAVE</button>
        </div>
      </div>

      <div className="nw-pos shrink-0 px-3 py-2">
        {!engine.ce && !engine.pe ? (
          <div className="text-[15px] font-bold">Flat · {halted ? engine.halt ?? "Wait for START" : running ? "Hunting" : "Stopped"}</div>
        ) : (
          <div className="flex flex-col gap-1">
            {[engine.ce, engine.pe].filter((leg): leg is Leg => leg != null).map((leg) => {
              const view = legView(leg);
              const px = leg.side === "CE" ? cePx : pePx;
              return (
                <div key={leg.side} className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-[12px]">
                  <span className={`text-[18px] font-extrabold ${leg.side === "CE" ? "nw-up" : "nw-down"}`}>
                    {view.strike.toLocaleString("en-IN")} {view.side} {view.position}
                  </span>
                  <span>Qty {fmtQty(view.qty)}</span>
                  <span>{view.trailOrStop}</span>
                  {px != null && <span>LTP {px.toFixed(2)}</span>}
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div className="nw-log min-h-0 flex-1 overflow-auto px-3 py-2">
        <div className="mb-1 flex items-center justify-between">
          <span className="text-[11px] font-bold uppercase tracking-wide">Log</span>
          <button type="button" className="text-[11px] font-semibold" onClick={() => setLogs([])}>Clear</button>
        </div>
        {logs.length === 0 ? (
          <p className="nw-empty text-[13px] font-medium leading-relaxed">{EMPTY_LOG}</p>
        ) : (
          <ul className="space-y-1">
            {logs.map((line) => (
              <li
                key={line.id}
                className={`text-[11px] leading-snug ${
                  line.kind === "entry" ? "nw-up" : line.kind === "exit" ? "nw-down" : line.kind === "error" ? "nw-warn-text" : "text-muted-foreground"
                }`}
              >
                {line.text}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

function Field({ label, value, onChange }: { label: string; value: string; onChange: (value: string) => void }) {
  return (
    <label className="nw-field">
      {label}
      <input value={value} onChange={(e) => onChange(e.target.value)} className="sow-glass-input nw-input" />
    </label>
  );
}

function Stat({ label, value, sub, tone }: { label: string; value: string; sub: string; tone: "vwap" | "spot" | "up" | "down" | "flat" }) {
  return (
    <div className={`nw-stat nw-stat--${tone}`}>
      <div className="nw-stat__label">{label}</div>
      <div className="nw-stat__value truncate tabular-nums">{value}</div>
      <div className="nw-stat__sub truncate">{sub}</div>
    </div>
  );
}
