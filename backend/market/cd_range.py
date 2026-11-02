"""
CD desk range: HIGH / LOW / MID from the active monthly SENSEX futures contract.

Bars are the front-month BSEFO future (series IF), not SENSEX spot. The contract
stays on until its expiry date, then the next month is used. The forming candle
is never included. A live wick does not move HIGH or LOW. Bars are session-aligned
from 09:15 IST. The first entry is 09:15 + N × TF.
"""

from __future__ import annotations

import logging
import re
import threading
import time
from datetime import date, datetime
from pathlib import Path
from typing import Any, Callable

from market.dada_range import (
    IST,
    OhlcBar,
    _minute_key_to_dt,
    aggregate_1m_to_tf,
    closed_tf_bars,
    fetch_session_1m_bars,
)

BSEFO_SEGMENT = 12
CANDLES = 4
MIN_GAP = 50.0
TF_MINUTES = 15
CACHE_SECONDS = 2.0
_FUTURES_SERIES = {"IF", "FUTIDX"}
_FUTURES_TYPES = {"1", "FUTIDX", "FUTURE", "FUTURES"}

_log = logging.getLogger(__name__)
_LOCK = threading.Lock()
_CACHE: dict[str, Any] = {"at": 0.0, "day": "", "payload": None}
_CONTRACT_CACHE: dict[str, Any] = {"day": "", "contract": None}


def parse_range_params(tf: str, candles: str, min_gap: str) -> dict[str, Any] | None:
    """Saved CD range inputs. Whole minutes and candles, gap from 0 to 5000."""
    tf_text = str(tf or "").strip()
    candle_text = str(candles or "").strip()
    gap_text = str(min_gap or "").strip()
    if not re.fullmatch(r"\d+", tf_text) or not re.fullmatch(r"\d+", candle_text):
        return None
    if not re.fullmatch(r"\d+(\.\d+)?", gap_text):
        return None
    tf_i = int(tf_text)
    n = int(candle_text)
    gap = float(gap_text)
    if not (1 <= tf_i <= 60 and 1 <= n <= 20 and 0 <= gap <= 5000):
        return None
    return {"tf_minutes": tf_i, "candles": n, "min_gap": gap}


def first_entry_label(candles: int, tf_minutes: int) -> str:
    total = 9 * 60 + 15 + int(candles) * int(tf_minutes)
    days, mins = divmod(total, 24 * 60)
    hh, mm = divmod(mins, 60)
    clock = f"{hh:02d}:{mm:02d}"
    return f"{clock} +{days}d" if days else clock


def _label(minute_key: int) -> str:
    text = str(int(minute_key))
    if len(text) != 12:
        return text
    return f"{text[8:10]}:{text[10:12]}"


def _today_bars(bars: list[OhlcBar], now: datetime) -> list[OhlcBar]:
    day = now.astimezone(IST).date()
    out: list[OhlcBar] = []
    for bar in bars or []:
        dt = _minute_key_to_dt(bar.minute_key)
        if dt is not None and dt.date() == day:
            out.append(bar)
    return out


def build_cd_range(
    bars_1m: list[OhlcBar],
    now: datetime | None = None,
    *,
    candles: int = CANDLES,
    min_gap: float = MIN_GAP,
    tf_minutes: int = TF_MINUTES,
) -> dict[str, Any]:
    """Last `candles` fully closed TF bars. The live bar is left out."""
    now = (now or datetime.now(IST)).astimezone(IST)
    tf = max(1, int(tf_minutes))
    n = max(1, int(candles))
    closed = closed_tf_bars(aggregate_1m_to_tf(_today_bars(bars_1m, now), tf), tf, now)
    window = closed[-n:] if len(closed) >= n else []
    ready = len(window) == n
    high = max((bar.high for bar in window), default=0.0) if ready else 0.0
    low = min((bar.low for bar in window), default=0.0) if ready else 0.0
    gap = high - low if ready else 0.0
    tradable = ready and gap + 1e-9 >= float(min_gap)
    first_entry = first_entry_label(n, tf)
    return {
        "ok": True,
        "ready": ready,
        "tradable": tradable,
        "high": round(high, 2) if ready else None,
        "low": round(low, 2) if ready else None,
        "mid": round((high + low) / 2, 2) if ready else None,
        "gap": round(gap, 2) if ready else None,
        "closedCount": len(closed),
        "candles": n,
        "tfMinutes": tf,
        "minGap": float(min_gap),
        "firstEntry": first_entry,
        "sessionDate": now.date().isoformat(),
        "firstBar": _label(window[0].minute_key) if ready else None,
        "lastBar": _label(window[-1].minute_key) if ready else None,
        "error": None if ready else f"{n} closed {tf}-minute bars are required. The first entry is {first_entry}.",
    }


_MD_CLIENT: Callable[[], Any] | None = None


def set_md_client(getter: Callable[[], Any] | None) -> None:
    """XTS market-data client used to fetch Sensex bars. Set from the API route."""
    global _MD_CLIENT
    _MD_CLIENT = getter


def _xts_client() -> Any:
    if _MD_CLIENT is None:
        raise RuntimeError("XTS history is not configured")
    client = _MD_CLIENT()
    if client is None:
        raise RuntimeError("XTS history is not configured")
    return client


def _segment_id(raw: str) -> int | None:
    key = str(raw or "").strip().upper()
    if key in ("BSEFO", "12"):
        return BSEFO_SEGMENT
    return None


def _parse_future_line(line: str) -> dict[str, Any] | None:
    """One BSEFO SENSEX monthly future. SENSEX50 and options are left out."""
    if "|IF|" not in line and "|FUTIDX|" not in line:
        return None
    parts = [part.strip() for part in line.split("|")]
    if len(parts) < 17:
        return None
    segment = _segment_id(parts[0])
    if segment is None or parts[2].strip().upper() not in _FUTURES_TYPES:
        return None
    if parts[3].strip().upper() != "SENSEX":
        return None
    if parts[5].strip().upper() not in _FUTURES_SERIES:
        return None
    symbol = parts[4].strip().upper()
    if not symbol.endswith("FUT"):
        return None
    matched = re.match(r"(\d{4})-(\d{2})-(\d{2})", parts[16].strip())
    if not matched:
        return None
    try:
        expiry = date(int(matched.group(1)), int(matched.group(2)), int(matched.group(3)))
        instrument_id = int(parts[1])
    except ValueError:
        return None
    if instrument_id <= 0:
        return None
    label = parts[17].strip() if len(parts) > 17 and parts[17].strip() else symbol
    return {
        "expiryDate": expiry,
        "exchangeSegment": segment,
        "exchangeInstrumentID": instrument_id,
        "contract": symbol,
        "contractLabel": label,
        "expiry": expiry.isoformat(),
        "source": "FUTURE",
    }


def select_active_sensex_future(lines: list[str], today: date) -> dict[str, Any] | None:
    """Front month whose expiry is today or later. The next day rolls forward."""
    found: list[tuple[date, dict[str, Any]]] = []
    for line in lines or []:
        row = _parse_future_line(line)
        if row is None or row["expiryDate"] < today:
            continue
        found.append((row["expiryDate"], row))
    if not found:
        return None
    found.sort(key=lambda item: (item[0], item[1]["exchangeInstrumentID"]))
    picked = dict(found[0][1])
    picked.pop("expiryDate", None)
    return picked


def _cache_master_lines() -> list[str]:
    cache_dir = Path(__file__).resolve().parents[1] / "cache"
    if not cache_dir.exists():
        return []
    paths = sorted(
        cache_dir.glob("instruments_master_*BSEFO*.txt"),
        key=lambda path: path.stat().st_mtime,
        reverse=True,
    )
    for path in paths[:4]:
        try:
            text = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        if "|1|SENSEX|" in text and "|IF|" in text:
            return text.splitlines()
    return []


def _lines_from_master_response(resp: Any) -> list[str]:
    result = resp.get("result") if isinstance(resp, dict) else resp
    if isinstance(result, list):
        return [str(row) for row in result]
    if isinstance(result, str):
        return result.splitlines()
    return []


def resolve_active_sensex_future(today: date, client: Any | None = None) -> dict[str, Any] | None:
    """Active monthly SENSEX future. Cached for the session date after the first hit."""
    key = today.isoformat()
    with _LOCK:
        cached = _CONTRACT_CACHE.get("contract")
        if _CONTRACT_CACHE.get("day") == key and isinstance(cached, dict):
            return cached
    lines = _cache_master_lines()
    picked = select_active_sensex_future(lines, today)
    if picked is None and client is not None:
        try:
            fetched = _lines_from_master_response(client.instruments_master(["BSEFO"]))
        except Exception as exc:
            _log.warning("CD futures master fetch failed: %s", exc)
            fetched = []
        picked = select_active_sensex_future(fetched, today)
    if picked is None:
        return None
    _log.info(
        "CD futures %s id=%s expiry=%s",
        picked.get("contract"),
        picked.get("exchangeInstrumentID"),
        picked.get("expiry"),
    )
    with _LOCK:
        _CONTRACT_CACHE["day"] = key
        _CONTRACT_CACHE["contract"] = picked
    return picked


def _attach_contract(payload: dict[str, Any], contract: dict[str, Any] | None) -> dict[str, Any]:
    if not contract:
        payload.setdefault("source", "FUTURE")
        payload.setdefault("contract", None)
        payload.setdefault("contractLabel", None)
        payload.setdefault("expiry", None)
        payload.setdefault("exchangeSegment", None)
        payload.setdefault("exchangeInstrumentID", None)
        return payload
    payload.update(contract)
    return payload


def _fetch_bars(contract: dict[str, Any]) -> list[OhlcBar]:
    return fetch_session_1m_bars(
        _xts_client(),
        exchange_segment=int(contract["exchangeSegment"]),
        exchange_instrument_id=int(contract["exchangeInstrumentID"]),
    )


def _empty_range(**kwargs: Any) -> dict[str, Any]:
    return {
        "ok": False,
        "ready": False,
        "tradable": False,
        "high": None,
        "low": None,
        "mid": None,
        "gap": None,
        "closedCount": 0,
        "sessionDate": kwargs.get("sessionDate"),
        "firstBar": None,
        "lastBar": None,
        "error": kwargs.get("error") or "Sensex futures range is not in yet.",
    }


def get_range(
    *,
    now: datetime | None = None,
    bars: list[OhlcBar] | None = None,
    tf_minutes: int = TF_MINUTES,
    candles: int = CANDLES,
    min_gap: float = MIN_GAP,
    contract: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Today's rolling range from the active SENSEX future. Pass `bars` to skip the broker fetch."""
    now = (now or datetime.now(IST)).astimezone(IST)
    tf = int(tf_minutes)
    n = int(candles)
    gap = float(min_gap)
    if bars is not None:
        payload = build_cd_range(bars, now, tf_minutes=tf, candles=n, min_gap=gap)
        return _attach_contract(payload, contract)
    client: Any | None = None
    if contract is None:
        try:
            client = _xts_client()
        except Exception:
            client = None
        contract = resolve_active_sensex_future(now.date(), client)
    if not contract:
        return _attach_contract(
            _empty_range(sessionDate=now.date().isoformat(), error="No active SENSEX futures contract."),
            None,
        )
    if now.weekday() >= 5:
        payload = build_cd_range([], now, tf_minutes=tf, candles=n, min_gap=gap)
        payload["error"] = "Market is closed."
        return _attach_contract(payload, contract)
    day = now.date().isoformat()
    instrument_id = int(contract["exchangeInstrumentID"])
    cache_key = f"{day}|{tf}|{n}|{gap}|{instrument_id}"
    with _LOCK:
        cached = _CACHE.get("payload")
        age = time.monotonic() - float(_CACHE.get("at") or 0)
        if _CACHE.get("day") == cache_key and isinstance(cached, dict) and age < CACHE_SECONDS:
            return cached
    try:
        fetched = _fetch_bars(contract)
    except Exception as exc:
        return _attach_contract(
            _empty_range(sessionDate=day, error=str(exc) or "Sensex futures range is not in yet."),
            contract,
        )
    payload = _attach_contract(build_cd_range(fetched, now, tf_minutes=tf, candles=n, min_gap=gap), contract)
    with _LOCK:
        _CACHE["at"] = time.monotonic()
        _CACHE["day"] = cache_key
        _CACHE["payload"] = payload
    return payload
