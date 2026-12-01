"""Whitelisted upstream adapter for public A-share and domestic-futures charts.

Every endpoint under ``/api/chart/*`` is strict: a fixed upstream host and path
per route, a fixed query-parameter range, and regex-validated securities. There
is no arbitrary-URL passthrough, so this router is not an open proxy.

The router is included into both the local ``app.py`` and the public Render
relay (``github-pages/relay/app.py``) via ``include_router(router)``. It never
relies on ``app.state.http``; each app lazily creates its own httpx client, a
TTL cache and a concurrency gate on first use.
"""
from __future__ import annotations

import asyncio
import gzip
import json as _json
import re
import threading
import time
from collections import OrderedDict
from typing import Any, Dict, List, Optional
from urllib.parse import urlencode

import httpx
from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import Response
from pydantic import BaseModel, Field

router = APIRouter()

# --------------------------------------------------------------------------
# Securities and parameter whitelists
# --------------------------------------------------------------------------
# A-share securities and indices: sh/sz/bj + six digits.
_SYMBOL_RE = re.compile(r"^(?:sh|sz|bj)[0-9]{6}$")

# Domestic-futures products accepted on the Sina futures endpoints. Digits
# disambiguate one-letter vs two-letter products, so a product whitelist plus a
# strict shape keeps this closed.
_FUTURE_PRODUCTS = frozenset((
    "IF IH IC IM T TF TS TL "                                  # CFFEX
    "CU AL ZN PB NI SN AU AG RB HC SS WR BU RU FU SP AO BR AD "  # SHFE
    "SC LU NR BC EC "                                          # INE
    "A B M Y P C CS JD RR L V PP J JM I EG EB PG LH FB BB LG "  # DCE
    "SR CF CY AP CJ OI RM RS TA MA FG SA UR PF PX SH WH PM RI JR LR SF SM ZC PK SO "  # CZCE
    "SI LC LI PS "                                             # GFEX
    "PL PR BZ"                                                 # newer products
).split())
_FUTURES_RE = re.compile(r"^([A-Z]{1,2})(\d{2})(0[1-9]|1[0-2])$")

# Eastmoney secid: market prefix + "." + code. Stock markets 0/1; futures
# markets 8/113/114/115/142/225.
_SECID_RE = re.compile(r"^(?:0|1|8|113|114|115|142|225)\.[A-Za-z0-9]{1,12}$")

_EM_MARKETS = (8, 113, 114, 115, 142, 225)
_EM_FIELDS = "dm,sc,name,p,zjsj,vol,cje,ccl,h,l,o,qrspj,utime,spsj,mmpjg,mmpl"
_EM_KLT = frozenset({5, 15, 30, 60, 101, 102, 103})

_QT_BATCH = 240
_QT_CONCURRENCY = 4
_QT_MAX_SYMBOLS = 6000
_CACHE_MAXSIZE = 512
_CACHE_TTL = 30.0

_FUTURE_MINUTE_TYPES = frozenset({1, 5, 15, 30, 60})
_FUTURE_KINDS = frozenset({"minutes", "quarter", "bars"})


# --------------------------------------------------------------------------
# Per-app state: a lazily created httpx client, TTL cache and concurrency gate
# --------------------------------------------------------------------------
class _TTLCache:
    def __init__(self, maxsize: int = _CACHE_MAXSIZE, ttl: float = _CACHE_TTL) -> None:
        self._maxsize = maxsize
        self._ttl = ttl
        self._items: "OrderedDict[str, tuple[float, Any]]" = OrderedDict()

    def get(self, key: str) -> Any:
        item = self._items.get(key)
        if item is None:
            return None
        created, value = item
        if time.monotonic() - created > self._ttl:
            self._items.pop(key, None)
            return None
        self._items.move_to_end(key)
        return value

    def set(self, key: str, value: Any) -> None:
        self._items[key] = (time.monotonic(), value)
        self._items.move_to_end(key)
        while len(self._items) > self._maxsize:
            self._items.popitem(last=False)


class _ChartState:
    def __init__(self) -> None:
        self.client = httpx.AsyncClient(
            timeout=httpx.Timeout(12.0, connect=6.0),
            follow_redirects=False,
            headers={"User-Agent": "Mozilla/5.0"},
        )
        self.cache = _TTLCache()
        self.sem = asyncio.Semaphore(_QT_CONCURRENCY)


_init_lock = threading.Lock()


def _state(app) -> _ChartState:
    state = getattr(app.state, "_chart_data", None)
    if state is None:
        with _init_lock:
            state = getattr(app.state, "_chart_data", None)
            if state is None:
                state = _ChartState()
                app.state._chart_data = state
    return state


# --------------------------------------------------------------------------
# Helpers
# --------------------------------------------------------------------------
def _json_response(payload: Any) -> Response:
    data = _json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    if len(data) >= 1024:
        return Response(
            content=gzip.compress(data, compresslevel=3),
            media_type="application/json",
            headers={"Content-Encoding": "gzip", "Cache-Control": "no-store"},
        )
    return Response(content=data, media_type="application/json",
                    headers={"Cache-Control": "no-store"})


def _strip_jsonp(text: str) -> Any:
    """Extract the first balanced JSON array/object from a JSONP assignment."""
    decoder = _json.JSONDecoder()
    body = text.lstrip("\ufeff").strip()
    for index, char in enumerate(body):
        if char in "[{":
            try:
                value, _ = decoder.raw_decode(body[index:])
                return value
            except _json.JSONDecodeError:
                continue
    raise ValueError("no JSON payload in jsonp response")


def _valid_futures(symbol: str) -> bool:
    match = _FUTURES_RE.fullmatch(symbol)
    return bool(match) and match.group(1) in _FUTURE_PRODUCTS


async def _fetch_text(request: Request, key: str, url: str,
                      encoding: Optional[str] = None,
                      headers: Optional[Dict[str, str]] = None) -> str:
    state = _state(request.app)
    cached = state.cache.get(key)
    if cached is not None:
        return cached
    try:
        async with state.sem:
            response = await state.client.get(url, headers=headers)
            response.raise_for_status()
    except httpx.HTTPError as exc:
        raise HTTPException(502, "行情源暂不可用") from exc
    if encoding:
        text = response.content.decode(encoding, errors="replace")
    else:
        text = response.text
    state.cache.set(key, text)
    return text


async def _fetch_json(request: Request, key: str, url: str,
                      headers: Optional[Dict[str, str]] = None) -> Dict[str, Any]:
    state = _state(request.app)
    cached = state.cache.get(key)
    if cached is not None:
        return cached
    try:
        async with state.sem:
            response = await state.client.get(url, headers=headers)
            response.raise_for_status()
            payload = response.json()
    except httpx.HTTPError as exc:
        raise HTTPException(502, "行情源暂不可用") from exc
    except ValueError as exc:
        raise HTTPException(502, "行情源响应格式无效") from exc
    if not isinstance(payload, dict):
        raise HTTPException(502, "行情源响应格式无效")
    state.cache.set(key, payload)
    return payload


# --------------------------------------------------------------------------
# Tencent quote endpoints (gb18030 assignment text)
# --------------------------------------------------------------------------
async def _quote_text(request: Request, symbols: List[str]) -> str:
    state = _state(request.app)
    cache_key = ("quote", tuple(symbols))
    cached = state.cache.get(cache_key)
    if cached is not None:
        return cached
    chunks = [symbols[i:i + _QT_BATCH] for i in range(0, len(symbols), _QT_BATCH)]

    async def one(chunk: List[str]) -> str:
        async with state.sem:
            response = await state.client.get("https://qt.gtimg.cn/q=" + ",".join(chunk))
            response.raise_for_status()
            return response.content.decode("gb18030", errors="replace")

    try:
        parts = await asyncio.gather(*(one(chunk) for chunk in chunks))
    except httpx.HTTPError as exc:
        raise HTTPException(502, "行情源暂不可用") from exc
    text = "".join(parts)
    state.cache.set(cache_key, text)
    return text


@router.get("/api/chart/quote/{symbol}")
async def chart_quote(symbol: str, request: Request):
    if not _SYMBOL_RE.fullmatch(symbol):
        raise HTTPException(422, "不支持的证券代码")
    return _json_response({"symbol": symbol, "text": await _quote_text(request, [symbol])})


class _QuotesRequest(BaseModel):
    symbols: List[str] = Field(min_length=1, max_length=_QT_MAX_SYMBOLS)

    class Config:
        extra = "forbid"


@router.post("/api/chart/quotes")
async def chart_quotes(body: _QuotesRequest, request: Request):
    seen: set = set()
    symbols: List[str] = []
    for symbol in body.symbols:
        if not _SYMBOL_RE.fullmatch(symbol):
            raise HTTPException(422, "不支持的证券代码")
        if symbol not in seen:
            seen.add(symbol)
            symbols.append(symbol)
    if not symbols:
        raise HTTPException(422, "缺少证券代码")
    return _json_response({"text": await _quote_text(request, symbols)})


# --------------------------------------------------------------------------
# Tencent kline / minute endpoints
# --------------------------------------------------------------------------
@router.get("/api/chart/kline/{symbol}")
async def chart_kline(symbol: str, request: Request,
                      period: str = Query("day"), limit: int = Query(320)):
    if not _SYMBOL_RE.fullmatch(symbol):
        raise HTTPException(422, "不支持的证券代码")
    if period not in ("day", "week", "month"):
        raise HTTPException(422, "不支持的K线周期")
    if not 1 <= limit <= 320:
        raise HTTPException(422, "K线数量超出范围")
    url = f"https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param={symbol},{period},,,{limit},"
    payload = await _fetch_json(request, f"kline/{symbol}/{period}/{limit}", url)
    data = payload.get("data", {}).get(symbol)
    if not isinstance(data, dict):
        raise HTTPException(502, "K线响应格式无效")
    return _json_response(data)


@router.get("/api/chart/minute/{symbol}")
async def chart_minute(symbol: str, request: Request):
    if not _SYMBOL_RE.fullmatch(symbol):
        raise HTTPException(422, "不支持的证券代码")
    url = f"https://web.ifzq.gtimg.cn/appstock/app/minute/query?code={symbol}"
    payload = await _fetch_json(request, f"minute/{symbol}", url)
    data = payload.get("data", {}).get(symbol)
    if not isinstance(data, dict):
        raise HTTPException(502, "分时响应格式无效")
    return _json_response(data)


# --------------------------------------------------------------------------
# Sina endpoints (equity intraday and futures, JSONP stripped)
# --------------------------------------------------------------------------
@router.get("/api/chart/intraday/{symbol}")
async def chart_intraday(symbol: str, request: Request, scale: int = Query(5)):
    if not _SYMBOL_RE.fullmatch(symbol):
        raise HTTPException(422, "不支持的证券代码")
    if scale not in (5, 15, 30, 60):
        raise HTTPException(422, "不支持的分钟周期")
    url = (f"https://quotes.sina.cn/cn/api/jsonp_v2.php/var%20__chart={symbol}"
           f"/CN_MarketDataService.getKLineData?symbol={symbol}&scale={scale}&ma=no&datalen=320")
    text = await _fetch_text(request, f"sina/intraday/{symbol}/{scale}", url,
                             headers={"Referer": "https://finance.sina.com.cn/"})
    try:
        rows = _strip_jsonp(text)
    except (ValueError, _json.JSONDecodeError) as exc:
        raise HTTPException(502, "分钟K线响应格式无效") from exc
    if not isinstance(rows, list):
        raise HTTPException(502, "分钟K线响应格式无效")
    return _json_response(rows)


@router.get("/api/chart/futures/{kind}/{symbol}")
async def chart_futures(kind: str, symbol: str, request: Request,
                        type_: Optional[int] = Query(None, alias="type")):
    if kind not in _FUTURE_KINDS:
        raise HTTPException(422, "不支持的期货周期")
    if not _valid_futures(symbol):
        raise HTTPException(422, "不支持的期货合约代码")
    service = "getFewMinLine" if kind in ("minutes", "quarter") else "getDailyKLine"
    if kind == "minutes":
        if type_ is None:
            type_ = 1
        elif type_ not in _FUTURE_MINUTE_TYPES:
            raise HTTPException(422, "不支持的分钟周期")
    elif kind == "quarter":
        type_ = 15
    else:
        type_ = None
    params = {"symbol": symbol}
    if type_ is not None:
        params["type"] = str(type_)
    url = ("https://stock2.finance.sina.com.cn/futures/api/json.php/InnerFuturesNewService."
           + service + "?" + urlencode(params))
    text = await _fetch_text(request, f"sina/futures/{kind}/{symbol}/{type_}", url,
                             headers={"Referer": "https://finance.sina.com.cn/"})
    try:
        rows = _strip_jsonp(text)
    except (ValueError, _json.JSONDecodeError) as exc:
        raise HTTPException(502, "期货行情响应格式无效") from exc
    if not isinstance(rows, list):
        raise HTTPException(502, "期货行情响应格式无效")
    return _json_response(rows)


# --------------------------------------------------------------------------
# Eastmoney endpoints (futures market list, generic kline / trends)
# --------------------------------------------------------------------------
@router.get("/api/chart/futures-market")
async def chart_futures_market(request: Request):
    state = _state(request.app)
    cached = state.cache.get("futures-market")
    if cached is not None:
        return _json_response(cached)

    async def one(market: int):
        url = (f"https://futsseapi.eastmoney.com/list/{market}?"
               f"orderBy=dm&sort=asc&pageIndex=0&pageSize=500&field={_EM_FIELDS}")
        async with state.sem:
            response = await state.client.get(url)
            response.raise_for_status()
            return market, response.json()

    try:
        results = await asyncio.gather(*(one(market) for market in _EM_MARKETS))
    except httpx.HTTPError as exc:
        raise HTTPException(502, "市场行情不可用") from exc
    except ValueError as exc:
        raise HTTPException(502, "市场行情响应格式无效") from exc

    rows: List[dict] = []
    for market, payload in results:
        listing = payload.get("list")
        total = payload.get("total")
        if (not isinstance(listing, list) or not listing or listing.__len__() != total
                or len({row.get("dm") for row in listing}) != total
                or not all(row.get("sc") == market for row in listing)):
            raise HTTPException(502, "月份合约清单不完整")
        rows.extend(listing)
    state.cache.set("futures-market", rows)
    return _json_response(rows)


@router.get("/api/chart/eastmoney/kline")
async def chart_eastmoney_kline(request: Request, secid: str, klt: int = Query(101),
                                fqt: int = Query(0), end: str = Query("20500101"),
                                lmt: int = Query(320)):
    if not _SECID_RE.fullmatch(secid):
        raise HTTPException(422, "不支持的证券标识")
    if klt not in _EM_KLT:
        raise HTTPException(422, "不支持的K线周期")
    if fqt not in (0, 1):
        raise HTTPException(422, "不支持的复权参数")
    if not re.fullmatch(r"\d{8}", end):
        raise HTTPException(422, "日期格式无效")
    if not 1 <= lmt <= 320:
        raise HTTPException(422, "K线数量超出范围")
    params = {"secid": secid, "klt": str(klt), "fqt": str(fqt), "end": end,
              "lmt": str(lmt),
              "fields1": "f1,f2,f3,f4,f5,f6",
              "fields2": "f51,f52,f53,f54,f55,f56,f57"}
    url = "https://push2his.eastmoney.com/api/qt/stock/kline/get?" + urlencode(params)
    payload = await _fetch_json(request, f"em/kline/{secid}/{klt}/{fqt}/{end}/{lmt}", url)
    data = payload.get("data")
    if payload.get("rc") != 0 or not isinstance(data, dict):
        raise HTTPException(502, "K线响应格式无效")
    return _json_response(data)


@router.get("/api/chart/eastmoney/trends")
async def chart_eastmoney_trends(request: Request, secid: str, ndays: int = Query(1)):
    if not _SECID_RE.fullmatch(secid):
        raise HTTPException(422, "不支持的证券标识")
    if ndays not in (1, 5):
        raise HTTPException(422, "不支持的天数")
    params = {"secid": secid, "ndays": str(ndays),
              "fields1": "f1,f2,f3,f4,f5",
              "fields2": "f51,f52,f53,f54,f55,f56,f57,f58"}
    url = "https://push2his.eastmoney.com/api/qt/stock/trends2/get?" + urlencode(params)
    payload = await _fetch_json(request, f"em/trends/{secid}/{ndays}", url)
    data = payload.get("data")
    if payload.get("rc") != 0 or not isinstance(data, dict):
        raise HTTPException(502, "分时响应格式无效")
    return _json_response(data)
