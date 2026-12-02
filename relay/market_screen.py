"""跨市场筛选；路由独立导出，不修改主应用。

挂载本模块 router 后提供 POST /api/research/screen。
归档仅用于审计，绝不作为当前行情回退。时间政策不推断交易所节假日。
"""
from __future__ import annotations

from decimal import Decimal
import asyncio
import gzip
import importlib
import inspect
import json
import math
import os
import re
from contextlib import closing
import sqlite3
import weakref
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Literal, Optional, Union
from zoneinfo import ZoneInfo

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, StrictFloat, StrictInt, StrictStr, conint, validator

Market = Literal["cn", "futures", "us", "fx", "globalfutures", "crypto"]
Basis = Literal["prev_close", "prev_settlement", "reference"]
MARKETS = ("cn", "futures", "us", "fx", "globalfutures", "crypto")
ROOT = Path(__file__).resolve().parent
UTC = timezone.utc
CACHE_SECONDS = 15
SOURCE_TIMEOUT = 35
EXCHANGES = {
    8: "CFFEX", 113: "SHFE", 114: "DCE",
    115: "CZCE", 142: "INE", 225: "GFEX",
}
EXCHANGE_ALIASES = {
    "中金所": "CFFEX", "上期所": "SHFE", "大商所": "DCE",
    "郑商所": "CZCE", "能源中心": "INE", "广期所": "GFEX",
}
COMPARATORS = {
    "gt": lambda a, b: a > b,
    "gte": lambda a, b: a >= b,
    "lt": lambda a, b: a < b,
    "lte": lambda a, b: a <= b,
}


class ScreenQuery(BaseModel):
    markets: list[Market]
    field: Literal["price", "change_pct", "abs_change_pct"]
    op: Literal["gt", "gte", "lt", "lte"]
    value: Union[StrictInt, StrictFloat]
    unit: Optional[StrictStr] = None
    basis: Optional[Basis] = None
    limit: conint(strict=True, ge=1, le=1000) = 100
    offset: conint(strict=True, ge=0) = 0

    class Config:
        extra = "forbid"

    @validator("markets", pre=True)
    def strict_markets(cls, value):
        if type(value) is not list or not value:
            raise ValueError("markets 必须是非空数组")
        if any(type(item) is not str for item in value):
            raise ValueError("market 必须是字符串")
        if len(value) != len(set(value)):
            raise ValueError("markets 不得重复")
        return value

    @validator("value")
    def finite_value(cls, value):
        if not math.isfinite(value):
            raise ValueError("value 必须是有限数值")
        return value

    @validator("unit")
    def valid_unit(cls, value):
        if value is not None and (not value.strip() or value != value.strip()):
            raise ValueError("unit 不得为空或包含首尾空白")
        return value


router = APIRouter()


@router.post("/api/research/screen")
async def screen_endpoint(request: Request, spec: ScreenQuery):
    return await run_screen(request, spec)


def _module(name):
    return importlib.import_module(f"{__package__}.{name}" if __package__ else name)


def _number(value):
    if isinstance(value, bool):
        return None
    try:
        result = float(value)
        return result if math.isfinite(result) else None
    except (ValueError, TypeError, OverflowError):
        return None


def _timestamp(value, market):
    if value is None or isinstance(value, bool):
        return None
    try:
        if isinstance(value, datetime):
            result = value
        elif re.fullmatch(r"\d{14}", str(value)):
            result = datetime.strptime(str(value), "%Y%m%d%H%M%S")
        elif isinstance(value, (int, float)) or re.fullmatch(
            r"\d{10}(?:\.\d+)?|\d{13}", str(value)
        ):
            epoch = float(value)
            result = datetime.fromtimestamp(
                epoch / 1000 if epoch > 10**12 else epoch, UTC
            )
        else:
            result = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
        if result.tzinfo is None:
            # 不擅自猜测海外源无时区时间。
            if market not in ("cn", "futures"):
                return None
            result = result.replace(tzinfo=ZoneInfo("Asia/Shanghai"))
        return result.astimezone(UTC)
    except (ValueError, TypeError, OverflowError, OSError):
        return None


def _freshness(stamp, market, now):
    """返回不可作为当前行情的原因；闭市时允许明确的最近交易日快照。"""
    if stamp is None:
        return "缺少可解释的源时间"
    if stamp > now + timedelta(minutes=5):
        return "源时间超前"
    age = now - stamp
    if market == "crypto":
        return None if age <= timedelta(minutes=10) else "源行情超过10分钟"
    zone = ZoneInfo("America/New_York" if market == "us" else "Asia/Shanghai")
    local, source = now.astimezone(zone), stamp.astimezone(zone)
    if market in ("fx", "globalfutures"):
        utc = now.astimezone(UTC)
        weekend = (
            utc.weekday() == 5
            or (utc.weekday() == 4 and utc.hour >= 22)
            or (utc.weekday() == 6 and utc.hour < 22)
        )
        if not weekend:
            return None if age <= timedelta(minutes=30) else "源行情超过30分钟"
        friday = utc.date()
        while friday.weekday() != 4:
            friday -= timedelta(days=1)
        return None if stamp.date() >= friday else "早于最近周五行情"
    weekday = local.weekday() < 5
    minute = local.hour * 60 + local.minute
    start, end = (570, 960) if market == "us" else (570, 900)
    active = weekday and start <= minute <= end
    if market == "futures":
        active = active or (weekday and minute >= 1260) or (
            local.weekday() in (1, 2, 3, 4, 5) and minute < 150
        )
    if active:
        if market in ("cn", "futures") and 690 <= minute < 780:
            if source.date() == local.date() and source.hour * 60 + source.minute >= 660:
                return None
        return None if age <= timedelta(minutes=30) else "交易窗口内源行情超过30分钟"
    day = local.date()
    if not weekday or minute < start:
        day -= timedelta(days=1)
    while day.weekday() >= 5:
        day -= timedelta(days=1)
    return None if source.date() >= day else "早于最近工作日行情"


def _rows(payload):
    if isinstance(payload, list):
        return payload
    if isinstance(payload, dict):
        for key in ("rows", "quotes", "items", "data", "diff"):
            if key in payload:
                return _rows(payload[key])
        if payload and all(isinstance(v, dict) for v in payload.values()):
            return [dict(v, symbol=v.get("symbol", k)) for k, v in payload.items()]
    return []


def _json_directory(path, javascript=False):
    text = path.read_text(encoding="utf-8-sig")
    if javascript:
        match = re.search(r"window\.marketSnapshot\s*=", text)
        if not match:
            raise ValueError("market-universe.js 缺少 window.marketSnapshot")
        payload, _ = json.JSONDecoder().raw_decode(text[match.end():].lstrip())
    else:
        payload = json.loads(text)
    result = []
    for row in _rows(payload):
        if isinstance(row, (list, tuple)) and len(row) >= 2:
            result.append({"symbol": str(row[0]), "name": str(row[1])})
        elif isinstance(row, dict) and row.get("symbol"):
            result.append({"symbol": str(row["symbol"]), "name": row.get("name", "")})
    if not result:
        raise ValueError(f"目录为空：{path.name}")
    return result


def _cn_key(value):
    match = re.search(r"(\d{6})$", str(value))
    return match.group(1) if match else str(value).lower()


def _normalize(raw, market):
    symbol = str(raw.get("symbol") or raw.get("contract") or "")
    price = _number(raw.get("price", raw.get("f2", raw.get("p"))))
    unit = raw.get("unit") or raw.get("price_unit")
    if market in ("cn", "us"):
        unit = unit or ("元" if market == "cn" else "美元")
    stamp = _timestamp(
        raw.get("source_time") or raw.get("sourceTime") or raw.get("stamp")
        or raw.get("timestamp") or raw.get("f124") or raw.get("utime"), market
    )
    basis = raw.get("basis")
    if market == "cn":
        basis = "prev_close"
    elif market == "futures":
        basis = "prev_settlement"
    if basis not in ("prev_close", "prev_settlement", "reference"):
        basis = None

    previous = {
        "prev_close": raw.get("prev_close", raw.get("prevClose", raw.get("prev"))),
        "prev_settlement": raw.get(
            "prev_settlement", raw.get("prevSettlement", raw.get("f28", raw.get("zjsj")))
        ),
        "reference": raw.get("reference_price"),
    }
    # 海外仅在字段明确表达基准时推导，不把普通 pct 当作昨收涨幅。
    if basis is None:
        for candidate in ("prev_close", "prev_settlement", "reference"):
            if _number(previous[candidate]) is not None:
                basis = candidate
                break
    base = _number(previous.get(basis))
    pct = None
    if market == "cn" and _number(raw.get("pct")) is not None:
        pct = _number(raw["pct"])
    elif price is not None and base is not None and base > 0:
        pct = float((Decimal(str(price)) - Decimal(str(base))) * 100 / Decimal(str(base)))
    elif basis and market != "futures":
        pct = _number(raw.get("change_pct", raw.get("pct")))
    return {
        "symbol": symbol,
        "name": str(raw.get("name") or symbol),
        "market": market,
        "price": price,
        "unit": str(unit) if unit else None,
        "change_pct": pct,
        "basis": basis,
        "source_time": stamp.isoformat() if stamp else None,
        "source": raw.get("source") or ("腾讯行情" if market == "cn" else None),
        "prev_close": _number(previous["prev_close"]), "prev_settlement": _number(previous["prev_settlement"]),
        "reason": None,
    }


async def _load_cn(request):
    stream = _module("stream")
    directory = _json_directory(ROOT.parent / "market-universe.js", True)
    # 使用 WorldHub 的共享 httpx 客户端，不创建无关闭机制的客户端。
    hub = await _module("world")._get_world(request)
    heat = stream.HeatmapHub(stream.market_ids(), hub.client)
    quotes = await heat._collect(heat.ids)
    mapped = {}
    for key, quote in quotes.items():
        mapped[key.lower()] = quote
    rows = []
    for item in directory:
        quote = mapped.get(item["symbol"].lower())
        if quote:
            rows.append(_normalize({**quote, **item}, "cn"))
    return {
        "rows": rows, "expected": len(directory),
        "scope": "market-universe.js A股目录；腾讯批量行情",
        "warning": [],
    }


async def _load_futures(request):
    response = await _module("chart_data").chart_futures_market(request)
    if hasattr(response, "body"):
        body = response.body
        if getattr(response, "headers", {}).get("content-encoding") == "gzip":
            body = gzip.decompress(body)
        payload = json.loads(body)
    else:
        payload = response
    rows, exchanges = [], set()
    for raw in _rows(payload):
        if not isinstance(raw, dict):
            continue
        code = str(raw.get("contract") or raw.get("f12") or raw.get("dm") or "")
        if not code and raw.get("symbol"):
            code = str(raw["symbol"]).split(".")[-1]
        if raw.get("f13", raw.get("sc")) == 8 and code.isdigit():
            label = str(raw.get("name") or raw.get("f14") or "")
            prefixes = {"沪深":"IF", "上证":"IH", "中证500股指":"IC", "中证1000股指":"IM", "五债":"TF", "十债":"T", "二债":"TS", "三十债":"TL"}
            contract = re.fullmatch(r"(.+?)([0-9]{4})", label)
            if contract:
                code = prefixes.get(contract[1], contract[1]) + contract[2]
        match = re.fullmatch(r"([A-Za-z]+)(\d{3,4})(F?)", code)
        if not match or not 1 <= int(match[2][-2:]) <= 12:
            continue  # 排除主连、指数、连续合约。
        exchange = raw.get("exchange")
        exchange = EXCHANGE_ALIASES.get(exchange, exchange)
        if not exchange:
            try:
                exchange = EXCHANGES.get(int(raw.get("f13", raw.get("sc"))))
            except (ValueError, TypeError):
                exchange = None
        if exchange not in EXCHANGES.values():
            continue
        exchanges.add(exchange)
        item = dict(raw)
        item["symbol"] = f"{exchange}.{code.upper()}"
        item["name"] = raw.get("name") or raw.get("f14") or code
        product = match[1].upper()
        units = {"IF":"点", "IH":"点", "IC":"点", "IM":"点", "EC":"点",
                 "T":"元（百元面值）", "TS":"元（百元面值）", "TF":"元（百元面值）", "TL":"元（百元面值）",
                 "AU":"元/克", "AG":"元/千克", "SC":"元/桶", "JD":"元/500千克", "FB":"元/张"}
        per_ton = "CU AL ZN PB NI SN BC AO AD LC SI PS RB HC SS WR I J JM SF SM FG SCF FU LU BU PG ZC RU NR BR MA TA EG EB PP V L BZ PL PR PX PF SA UR SH A B M Y P OI RM RS PK C CS RR RI JR WH PM CF CY SR AP CJ LH SP".split()
        item["unit"] = item.get("unit") or units.get(product) or ("元/吨" if product in per_ton else None)
        item.update(source="东方财富期货", prev_close=raw.get("qrspj", raw.get("f18")))
        rows.append(_normalize(item, "futures"))
    missing = sorted(set(EXCHANGES.values()) - exchanges)
    return {
        "rows": rows, "expected": None,
        "scope": "六所实际返回的月份合约；非完整上市合约目录",
        "warning": (
            ["缺失交易所：" + ",".join(missing)] if missing else []
        ) + ["国内期货价格单位以源字段为准；未提供单位时不参与价格筛选"],
        "exchanges": sorted(exchanges),
    }


async def _load_world(request, market):
    world = _module("world")
    hub = await world._get_world(request)
    adapter = world._adapter_for(hub, market)
    packet = await adapter.board()
    rows = []
    for raw in packet["rows"]:
        item = dict(raw)
        source = item.get("source") or packet.get("source")
        if market == "us":
            item["unit"] = "美元"
            item.update(basis="prev_close", prev_close=item.get("previous", item.get("prev_close")))
        elif market in ("globalfutures", "fx", "crypto"):
            item.update(basis="reference", reference_price=item.get("previous"))
        if market == "fx" and len(item["symbol"]) == 6:
            item["unit"] = item["symbol"][3:] + "/" + item["symbol"][:3]
        if source == "frankfurter" or item.get("archived"):
            item["source_time"] = None
        item["source"] = source
        rows.append(_normalize(item, market))
    return {"rows": rows, "expected": len(rows), "scope": "本项目收录的市场目录",
            "warning": [packet["warning"]] if packet.get("warning") else []}


async def _load_market(request, market):
    if market == "cn":
        return await _load_cn(request)
    if market == "futures":
        return await _load_futures(request)
    return await _load_world(request, market)


_STATES = weakref.WeakKeyDictionary()


def _state(request):
    loop = asyncio.get_running_loop()
    states = _STATES.setdefault(loop, {})
    # 不跨应用、数据源客户端或数据库共享缓存。
    key = (id(getattr(request, "app", request)),
           os.environ.get("MARKET_RESEARCH_DB", "data/research.db"))
    if key not in states:
        states[key] = {
            "cache": {}, "locks": {m: asyncio.Lock() for m in MARKETS},
            "semaphore": asyncio.Semaphore(3),
        }
    return states[key]


def _archive(snapshot):
    path = Path(os.environ.get("MARKET_RESEARCH_DB", "data/research.db"))
    path.parent.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(str(path), timeout=10)) as db, db:
        db.execute("""
            CREATE TABLE IF NOT EXISTS market_screen_snapshots(
                id INTEGER PRIMARY KEY,
                market TEXT NOT NULL,
                fetched_at TEXT NOT NULL,
                status TEXT NOT NULL,
                payload TEXT NOT NULL
            )
        """)
        db.execute("""
            CREATE INDEX IF NOT EXISTS market_screen_snapshots_market
            ON market_screen_snapshots(market, id)
        """)
        previous = db.execute("""
            SELECT fetched_at FROM market_screen_snapshots
            WHERE market=? AND status='ok' ORDER BY id DESC LIMIT 1
        """, (snapshot["market"],)).fetchone()
        db.execute("""
            INSERT INTO market_screen_snapshots(market,fetched_at,status,payload)
            VALUES(?,?,?,?)
        """, (
            snapshot["market"], snapshot["fetched_at"], snapshot["status"],
            json.dumps(snapshot, ensure_ascii=False, allow_nan=False),
        ))
        db.execute("""DELETE FROM market_screen_snapshots WHERE market=? AND id NOT IN
                      (SELECT id FROM market_screen_snapshots WHERE market=? ORDER BY id DESC LIMIT 4)""",
                   (snapshot["market"], snapshot["market"]))
    return previous[0] if previous else None


async def _snapshot(request, market):
    state = _state(request)
    async with state["locks"][market]:
        clock = asyncio.get_running_loop().time()
        cached = state["cache"].get(market)
        if cached and clock - cached[0] < CACHE_SECONDS:
            return cached[1]
        snapshot = {
            "market": market, "fetched_at": datetime.now(UTC).isoformat(),
            "rows": [], "expected": None, "scope": "来源不可用",
            "warning": [], "status": "failed",
        }
        try:
            async with state["semaphore"]:
                data = await asyncio.wait_for(
                    _load_market(request, market), SOURCE_TIMEOUT
                )
            snapshot.update(data)
            snapshot["status"] = "ok" if snapshot["rows"] else "empty"
            if not snapshot["rows"]:
                snapshot["warning"].append("源未返回行情；不读取归档替代")
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            snapshot["warning"].append(
                f"行情源失败：{type(exc).__name__}；不读取归档替代"
            )
        try:
            previous = await asyncio.to_thread(_archive, snapshot)
            if snapshot["status"] != "ok" and previous:
                snapshot["warning"].append(
                    f"存在 {previous} 归档，仅供审计，未计入当前行情"
                )
        except Exception as exc:
            snapshot["warning"].append(f"快照持久化失败：{type(exc).__name__}")
        state["cache"][market] = (asyncio.get_running_loop().time(), snapshot)
        return snapshot


async def run_screen(request, spec) -> dict:
    if not isinstance(spec, ScreenQuery):
        try:
            spec = ScreenQuery.parse_obj(spec)
        except (ValueError, TypeError) as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
    snapshots = await asyncio.gather(
        *(_snapshot(request, market) for market in spec.markets)
    )
    now = datetime.now(UTC)
    matches, coverage, warnings = [], {}, []
    groups = {}
    for snapshot in snapshots:
        market = snapshot["market"]
        counts = {
            "received": 0, "current": 0, "comparable": 0, "matched": 0,
            "missing_price": 0, "missing_unit": 0, "missing_basis": 0,
            "stale_or_undated": 0, "duplicates": 0,
        }
        seen = set()
        for original in snapshot["rows"]:
            row = dict(original)
            symbol = row.get("symbol")
            if not symbol:
                continue
            if symbol in seen:
                counts["duplicates"] += 1
                continue
            seen.add(symbol)
            counts["received"] += 1
            price = _number(row.get("price"))
            if price is None or (market != "globalfutures" and price <= 0):
                counts["missing_price"] += 1
                continue
            stale = _freshness(
                _timestamp(row.get("source_time"), market), market, now
            )
            if stale:
                counts["stale_or_undated"] += 1
                continue
            counts["current"] += 1
            if market == "futures" and spec.basis == "prev_close":
                close = _number(row.get("prev_close"))
                row["basis"] = "prev_close"
                row["change_pct"] = (float((Decimal(str(price)) - Decimal(str(close))) * 100 /
                                           Decimal(str(close))) if close and close > 0 else None)
            unit, basis = row.get("unit"), row.get("basis")
            if spec.field == "price" and not unit:
                counts["missing_unit"] += 1
                continue
            if spec.field != "price" and (
                basis not in ("prev_close", "prev_settlement", "reference")
                or _number(row.get("change_pct")) is None
            ):
                counts["missing_basis"] += 1
                continue
            if spec.unit is not None and unit != spec.unit:
                continue
            if spec.basis is not None and basis != spec.basis:
                continue
            counts["comparable"] += 1
            value = price if spec.field == "price" else float(row["change_pct"])
            if spec.field == "abs_change_pct":
                value = abs(value)
            if not COMPARATORS[spec.op](value, spec.value):
                continue
            counts["matched"] += 1
            field_name = {"price":"价格", "change_pct":"涨跌幅", "abs_change_pct":"涨跌幅绝对值"}[spec.field]
            suffix = unit if spec.field == "price" else "%"
            operator = {"gt":">", "gte":"≥", "lt":"<", "lte":"≤"}[spec.op]
            row["reason"] = f"{field_name} {value:g}{suffix} {operator} {spec.value:g}{suffix}"
            matches.append(row)
            key = (unit, basis)
            groups[key] = groups.get(key, 0) + 1
        expected = snapshot.get("expected")
        coverage[market] = {
            **counts, "expected": expected,
            "missing": max(0, expected - counts["received"])
            if expected is not None else None,
            "scope": snapshot["scope"], "status": snapshot["status"],
            "fetched_at": snapshot["fetched_at"],
            "exchanges": snapshot.get("exchanges"),
            "coverage_ratio": counts["current"] / expected
            if expected else None,
        }
        warnings.extend(f"{market}: {w}" for w in snapshot["warning"])
        if counts["stale_or_undated"]:
            warnings.append(
                f"{market}: {counts['stale_or_undated']}项陈旧或无源时间，已排除"
            )
        if counts["missing_unit"] or counts["missing_basis"]:
            warnings.append(
                f"{market}: 缺少价格单位{counts['missing_unit']}项，"
                f"缺少可比涨跌基准{counts['missing_basis']}项"
            )
        if expected is None:
            warnings.append(f"{market}: 无完整目录分母，不能宣称全市场覆盖")
        elif counts["received"] < expected:
            warnings.append(f"{market}: 缺失{expected - counts['received']}项目录行情")
    if spec.field == "price" and spec.unit is None:
        warnings.append("未指定unit：阈值分别作用于各原始单位，不换汇、不换算、不跨单位排名")
    if spec.field != "price" and spec.basis is None:
        warnings.append("未指定basis：昨收、昨结、参考价分别解释，不视为同一基准")
    warnings.append(
        "时间界定：交易窗口排除超过30分钟行情，加密10分钟；"
        "闭市允许最近工作日/周五的源快照。未接入节假日日历，"
        "不认定休市、不开盘状态；午休等窗口采用保守排除。"
    )
    matches.sort(key=lambda r: (r["market"], r["unit"] or "", r["symbol"]))
    total = len(matches)
    return {
        "rows": matches[spec.offset:spec.offset + spec.limit],
        "total": total,
        "coverage": coverage,
        "warning": list(dict.fromkeys(warnings)),
        "groups": [
            {"unit": unit, "basis": basis, "matched": count}
            for (unit, basis), count in sorted(
                groups.items(), key=lambda item: (item[0][0] or "", item[0][1] or "")
            )
        ],
        "as_of": now.isoformat(),
    }
