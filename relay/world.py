"""世界行情（美股 / 外汇）适配器与 FastAPI 路由。

两个市场（market=us / fx）各提供一个适配器，共用同一套批量轮询 + 后端缓存 + 超时 + 降级逻辑：

- 行情快照（board）：后台批量轮询，失败时保留上一次成功的数据并保留其原始
  ``source_time``，绝不伪造。
- 历史 K 线（history）：按 ``(symbol, period)`` 缓存，区分「缺档 / 无数据」与
  「无成交量」（外汇 OTC 无成交量 => volume=None，与美股整型股数区分）。
- 源优先级为「粘连式健康检查」：某个源失败后进入冷却（cooldown），冷却期跳过，
  到期重试；成功即恢复。源顺序：
    - 美股报价：  [腾讯批量, Yahoo]
    - 美股历史：  [Yahoo, 腾讯 K 线]
    - 外汇报价：  [腾讯批量, Yahoo, Frankfurter(日参考, 仅降级)]
    - 外汇历史：  [Yahoo, 腾讯 K 线(日/周/月), Frankfurter(日参考聚合)]

时区约定（source_time 一律带 ISO8601 偏移，明确来源时区）：
    - 美股：America/New_York（Yahoo 用其 meta.gmtoffset；腾讯用本地美东 DST 规则，
      Windows 无 tzdata 时自动回退到内置 DST 计算）。
    - 外汇：UTC（腾讯报价为北京时间，转换为 UTC）。
    - Frankfurter 日参考：仅 ``YYYY-MM-DD`` 日期。

单位约定：美股 ``unit="share"``（USD/股，volume=股数）；外汇 ``unit="base"``
（报价为 1 单位基准货币兑换的计价货币，volume=None）。

接入方式（不修改 app.py 亦可运行）：
    - 公开 relay：在 app.py 里 ``from .world import router as world_router`` 后
      ``app.include_router(world_router)``（本模块只导出 router，不改 app.py）。
    - 本机独立运行：``uvicorn relay.world:app``（自带 lifespan 创建/关闭 hub）。
"""
from __future__ import annotations

import json
from pathlib import Path

import asyncio
import math
import re
from contextlib import asynccontextmanager
from datetime import date, datetime, timedelta, timezone
from time import monotonic
from typing import Any, Optional

import httpx
from fastapi import APIRouter, FastAPI, HTTPException, Request

# --------------------------------------------------------------------------- #
# 常量
# --------------------------------------------------------------------------- #
_HTTP_TIMEOUT = 12.0
_TENCENT_QUOTE = "https://qt.gtimg.cn/q="
_TENCENT_KLINE = "https://web.ifzq.gtimg.cn/appstock/app/kline/kline"
_YAHOO_CHART = "https://query1.finance.yahoo.com/v8/finance/chart/"
_FRANKFURTER = "https://api.frankfurter.dev/v1"

_UTC = timezone.utc
_CST = timezone(timedelta(hours=8))  # Asia/Shanghai（无夏令时）

_QUOTE_POLL_SECONDS = 15.0
_STALE_SECONDS = 120.0  # 快照超过该时长未刷新 => 判定为「旧数据」

VALID_PERIODS = ("1m", "5m", "15m", "30m", "60m", "1d", "1wk", "1mo")
INTRADAY_PERIODS = {"1m", "5m", "15m", "30m", "60m"}

# period -> Yahoo interval/range、腾讯 ktype、回看天数、腾讯 count
_PERIODS: dict[str, dict[str, Any]] = {
    "1m":  dict(interval="1m",  rng="1d",  ktype="m1",    days=2,    count=5000),
    "5m":  dict(interval="5m",  rng="5d",  ktype="m5",    days=5,    count=5000),
    "15m": dict(interval="15m", rng="1mo", ktype="m15",   days=30,   count=5000),
    "30m": dict(interval="30m", rng="1mo", ktype="m30",   days=30,   count=5000),
    "60m": dict(interval="60m", rng="3mo", ktype="m60",   days=90,   count=5000),
    "1d":  dict(interval="1d",  rng="2y",  ktype="day",   days=500,  count=800),
    "1wk": dict(interval="1wk", rng="10y", ktype="week",  days=2600, count=400),
    "1mo": dict(interval="1mo", rng="max", ktype="month", days=6000, count=240),
}

_HISTORY_TTL: dict[str, float] = {
    "1m": 30.0, "5m": 30.0, "15m": 60.0, "30m": 60.0, "60m": 60.0,
    "1d": 300.0, "1wk": 3600.0, "1mo": 3600.0,
}

_CURRENCY_CN = {
    "EUR": "欧元", "USD": "美元", "JPY": "日元", "GBP": "英镑", "CHF": "瑞郎",
    "AUD": "澳元", "NZD": "纽元", "CAD": "加元", "CNY": "人民币", "HKD": "港元",
    "SGD": "新加坡元", "KRW": "韩元",
}


# --------------------------------------------------------------------------- #
# 时区工具（Windows 无 tzdata 时用内置美东 DST 规则回退）
# --------------------------------------------------------------------------- #
def _nth_sunday(year: int, month: int, nth: int) -> int:
    first = date(year, month, 1)
    first_sunday = 1 + (6 - first.weekday()) % 7
    return first_sunday + 7 * (nth - 1)


def _is_ny_dst(dt_naive: datetime) -> bool:
    """美东夏令时（2007 起）：3 月第二个周日 02:00 ~ 11 月第一个周日 02:00。"""
    start = datetime(dt_naive.year, 3, _nth_sunday(dt_naive.year, 3, 2), 2, 0, 0)
    end = datetime(dt_naive.year, 11, _nth_sunday(dt_naive.year, 11, 1), 2, 0, 0)
    return start <= dt_naive < end


_NY_STD = timezone(-timedelta(hours=5))
_NY_DST = timezone(-timedelta(hours=4))

try:
    from zoneinfo import ZoneInfo
    _NY_TZ: Optional[Any] = ZoneInfo("America/New_York")
    _HAVE_ZONEINFO = True
except Exception:  # pragma: no cover - Windows 无 tzdata
    _NY_TZ = None
    _HAVE_ZONEINFO = False


def _ny_localize(dt_naive: datetime) -> datetime:
    if _HAVE_ZONEINFO:
        return dt_naive.replace(tzinfo=_NY_TZ)
    return dt_naive.replace(tzinfo=_NY_DST if _is_ny_dst(dt_naive) else _NY_STD)


def _utc_localize(dt_naive: datetime) -> datetime:
    return dt_naive.replace(tzinfo=_UTC)


# --------------------------------------------------------------------------- #
# 数值工具
# --------------------------------------------------------------------------- #
def _num(value: Any) -> Optional[float]:
    if value is None:
        return None
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        f = float(value)
        return f if math.isfinite(f) else None
    s = str(value).strip()
    if not s or s in ("-", "--", "null", "None", "nan", "NaN"):
        return None
    try:
        f = float(s)
    except (TypeError, ValueError):
        return None
    return f if math.isfinite(f) else None


def _int(value: Any) -> Optional[int]:
    f = _num(value)
    return int(f) if f is not None else None


def _change_pct(price: Optional[float], previous: Optional[float]) -> Optional[float]:
    if price is None or not previous:
        return None
    return round((price - previous) / previous * 100.0, 2)


# --------------------------------------------------------------------------- #
# 腾讯行情解析（GBK 批量，~ 分隔）
# --------------------------------------------------------------------------- #
_TENCENT_US_KEY = re.compile(r"^v_us([A-Za-z0-9.\-]+)$")
_TENCENT_FX_KEY = re.compile(r"^v_wh([A-Za-z0-9]+)$")


def _parse_tencent_quote_lines(text: str, fx: bool) -> dict[str, dict[str, Any]]:
    """解析 qt.gtimg.cn 批量报价文本。返回 {symbol: quote_dict}。"""
    key_re = _TENCENT_FX_KEY if fx else _TENCENT_US_KEY
    out: dict[str, dict[str, Any]] = {}
    for line in text.splitlines():
        line = line.strip()
        if "=" not in line:
            continue
        key, _, rest = line.partition("=")
        key = key.strip()
        value = rest.strip().strip('"').rstrip(";")
        m = key_re.match(key)
        if not m:
            continue
        symbol = m.group(1)
        fields = value.split("~")
        if fx:
            if len(fields) < 22:
                continue
            price = _num(fields[3])
            previous = _num(fields[6])
            raw_time = fields[5].strip()
            source_time = None
            if raw_time:
                try:
                    dt = datetime.strptime(raw_time, "%Y%m%d%H%M%S").replace(tzinfo=_CST)
                    source_time = dt.astimezone(_UTC).isoformat()
                except ValueError:
                    source_time = raw_time
            out[symbol] = {
                "price": price,
                "previous": previous,
                "change_pct": _change_pct(price, previous),
                "volume": None,  # 外汇 OTC 无成交量
                "source_time": source_time,
            }
        else:
            if len(fields) < 40:
                continue
            price = _num(fields[3])
            previous = _num(fields[4])
            volume = _int(fields[6])
            raw_time = fields[30].strip()
            source_time = None
            if raw_time:
                try:
                    dt = datetime.strptime(raw_time, "%Y-%m-%d %H:%M:%S")
                    source_time = _ny_localize(dt).isoformat()
                except ValueError:
                    source_time = raw_time
            out[symbol] = {
                "price": price,
                "previous": previous,
                "change_pct": _change_pct(price, previous),
                "volume": volume,
                "source_time": source_time,
            }
    return out


def _tencent_bar_time(raw: str, intraday: bool, localize) -> Optional[str]:
    raw = raw.strip()
    if " " in raw:
        for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%d %H:%M"):
            try:
                dt = datetime.strptime(raw, fmt)
                return localize(dt).isoformat()
            except ValueError:
                continue
        return None
    if intraday:
        # 请求的是分时，却只拿到「日期」——源把当日数据折叠成日线，视为无分时。
        return None
    return raw  # "YYYY-MM-DD"


def _parse_tencent_bars(raw: list, intraday: bool, localize, fx: bool) -> list[dict[str, Any]]:
    """腾讯 K 线 bar 顺序为 [date, open, CLOSE, high, low, volume]。"""
    bars: list[dict[str, Any]] = []
    for item in raw:
        if not isinstance(item, (list, tuple)) or len(item) < 6:
            continue
        o = _num(item[1])
        c = _num(item[2])  # 收盘价在第 2 位，不是第 4 位
        h = _num(item[3])
        low = _num(item[4])
        if o is None or c is None or h is None or low is None:
            continue
        t = _tencent_bar_time(str(item[0]), intraday, localize)
        if t is None:
            continue
        bars.append({
            "time": t,
            "open": o,
            "high": h,
            "low": low,
            "close": c,
            "volume": None if fx else _int(item[5]),
        })
    return bars


# --------------------------------------------------------------------------- #
# Yahoo Finance chart v8 解析
# --------------------------------------------------------------------------- #
def _parse_yahoo(payload: dict, fx: bool) -> tuple[Optional[dict[str, Any]], list[dict[str, Any]]]:
    chart = payload.get("chart") or {}
    if chart.get("error"):
        return None, []
    results = chart.get("result") or []
    if not results:
        return None, []
    r = results[0]
    meta = r.get("meta") or {}

    price = _num(meta.get("regularMarketPrice"))
    previous = _num(meta.get("chartPreviousClose")) or _num(meta.get("previousClose"))
    volume = None if fx else _int(meta.get("regularMarketVolume"))
    offset = meta.get("gmtoffset") or 0
    try:
        tz = timezone(timedelta(seconds=int(offset)))
    except (TypeError, ValueError):
        tz = _UTC
    raw_ts = meta.get("regularMarketTime")
    source_time = None
    if raw_ts is not None:
        try:
            source_time = datetime.fromtimestamp(int(raw_ts), tz=tz).isoformat()
        except (TypeError, ValueError, OSError, OverflowError):
            source_time = None

    quote = {
        "price": price,
        "previous": previous,
        "change_pct": _change_pct(price, previous),
        "volume": volume,
        "source_time": source_time,
    }

    timestamps = r.get("timestamp") or []
    indicators = (r.get("indicators") or {}).get("quote") or []
    q = indicators[0] if indicators else {}
    opens = q.get("open") or []
    highs = q.get("high") or []
    lows = q.get("low") or []
    closes = q.get("close") or []
    volumes = q.get("volume") or []

    bars: list[dict[str, Any]] = []
    for i, ts in enumerate(timestamps):
        c = _num(closes[i] if i < len(closes) else None)
        if c is None:
            continue
        o = _num(opens[i] if i < len(opens) else None)
        h = _num(highs[i] if i < len(highs) else None)
        low = _num(lows[i] if i < len(lows) else None)
        o = o if o is not None else c
        h = h if h is not None else max(o, c)
        low = low if low is not None else min(o, c)
        v = None if fx else _int(volumes[i] if i < len(volumes) else None)
        try:
            dt = datetime.fromtimestamp(int(ts), tz=tz)
        except (TypeError, ValueError, OSError, OverflowError):
            continue
        bars.append({"time": dt.isoformat(), "open": o, "high": h, "low": low, "close": c, "volume": v})
    return quote, bars


# --------------------------------------------------------------------------- #
# Frankfurter（仅外汇、仅日参考、仅明确降级）
# --------------------------------------------------------------------------- #
def _derive_rate(rates: dict, base: str, quote: str) -> Optional[float]:
    """由 EUR 基准汇率推导任意货币对 XXXYYY = EURYYY / EURXXX。"""
    if base == "EUR":
        return _num(rates.get(quote))
    if quote == "EUR":
        r = _num(rates.get(base))
        return round(1.0 / r, 6) if r else None
    rb = _num(rates.get(base))
    rq = _num(rates.get(quote))
    if rb and rq:
        return round(rq / rb, 6)
    return None


def _aggregate_bars(bars: list[dict[str, Any]], period: str) -> list[dict[str, Any]]:
    """把日参考聚合成周/月（仅外汇，volume=None）。"""
    groups: dict[tuple, list[dict[str, Any]]] = {}
    for b in bars:
        d = date.fromisoformat(b["time"])
        if period == "1wk":
            iso = d.isocalendar()
            key = (iso[0], iso[1])
        else:
            key = (d.year, d.month)
        groups.setdefault(key, []).append(b)
    out: list[dict[str, Any]] = []
    for key in sorted(groups):
        g = groups[key]
        out.append({
            "time": g[-1]["time"],
            "open": g[0]["open"],
            "high": max(x["high"] for x in g),
            "low": min(x["low"] for x in g),
            "close": g[-1]["close"],
            "volume": None,
        })
    return out


def _finalize_bars(bars: list[dict[str, Any]], period: str) -> list[dict[str, Any]]:
    """日/周/月统一为 YYYY-MM-DD；分时保留带偏移的 ISO 时间。"""
    if period not in INTRADAY_PERIODS:
        for b in bars:
            t = str(b["time"])
            if "T" in t:
                b["time"] = t.split("T", 1)[0]
    return bars


# --------------------------------------------------------------------------- #
# 品种清单
# --------------------------------------------------------------------------- #
def _us_universe() -> list[dict[str, str]]:
    rows = []
    for sym, name, group, exchange in [
        # 科技（NASDAQ）
        ("AAPL", "Apple", "科技", "NASDAQ"), ("MSFT", "Microsoft", "科技", "NASDAQ"),
        ("NVDA", "NVIDIA", "科技", "NASDAQ"), ("GOOGL", "Alphabet", "科技", "NASDAQ"),
        ("AMZN", "Amazon", "科技", "NASDAQ"), ("META", "Meta Platforms", "科技", "NASDAQ"),
        ("TSLA", "Tesla", "科技", "NASDAQ"), ("AVGO", "Broadcom", "科技", "NASDAQ"),
        ("AMD", "AMD", "科技", "NASDAQ"), ("NFLX", "Netflix", "科技", "NASDAQ"),
        ("INTC", "Intel", "科技", "NASDAQ"), ("ORCL", "Oracle", "科技", "NASDAQ"),
        ("CRM", "Salesforce", "科技", "NASDAQ"), ("ADBE", "Adobe", "科技", "NASDAQ"),
        ("CSCO", "Cisco", "科技", "NASDAQ"),
        # 金融（NYSE）
        ("JPM", "JPMorgan Chase", "金融", "NYSE"), ("BAC", "Bank of America", "金融", "NYSE"),
        ("GS", "Goldman Sachs", "金融", "NYSE"), ("MS", "Morgan Stanley", "金融", "NYSE"),
        ("V", "Visa", "金融", "NYSE"), ("MA", "Mastercard", "金融", "NYSE"),
        ("WFC", "Wells Fargo", "金融", "NYSE"), ("BRK.B", "Berkshire Hathaway", "金融", "NYSE"),
        # 医疗保健（NYSE）
        ("UNH", "UnitedHealth", "医疗保健", "NYSE"), ("JNJ", "Johnson & Johnson", "医疗保健", "NYSE"),
        ("LLY", "Eli Lilly", "医疗保健", "NYSE"), ("PFE", "Pfizer", "医疗保健", "NYSE"),
        ("MRK", "Merck", "医疗保健", "NYSE"), ("ABBV", "AbbVie", "医疗保健", "NYSE"),
        # 消费
        ("PG", "Procter & Gamble", "消费", "NYSE"), ("KO", "Coca-Cola", "消费", "NYSE"),
        ("PEP", "PepsiCo", "消费", "NASDAQ"), ("WMT", "Walmart", "消费", "NYSE"),
        ("COST", "Costco", "消费", "NASDAQ"), ("MCD", "McDonald's", "消费", "NYSE"),
        ("NKE", "Nike", "消费", "NYSE"), ("SBUX", "Starbucks", "消费", "NASDAQ"),
        ("DIS", "Walt Disney", "消费", "NYSE"),
        # 能源工业
        ("XOM", "Exxon Mobil", "能源工业", "NYSE"), ("CVX", "Chevron", "能源工业", "NYSE"),
        ("CAT", "Caterpillar", "能源工业", "NYSE"), ("BA", "Boeing", "能源工业", "NYSE"),
        ("HON", "Honeywell", "能源工业", "NASDAQ"),
        # 指数 ETF
        ("SPY", "SPDR S&P 500 ETF", "指数ETF", "NYSE Arca"),
        ("QQQ", "Invesco QQQ ETF", "指数ETF", "NASDAQ"),
        ("DIA", "SPDR Dow Jones ETF", "指数ETF", "NYSE Arca"),
        ("IWM", "iShares Russell 2000 ETF", "指数ETF", "NYSE Arca"),
    ]:
        rows.append({
            "symbol": sym, "name": name, "group": group, "exchange": exchange,
            "currency": "USD", "unit": "share",
        })
    return rows


_EXTRA = json.loads(Path(__file__).with_name("world-extra.json").read_text(encoding="utf-8"))


def _fx_universe() -> list[dict[str, str]]:
    rows = []
    for sym, group in [
        # 主要货币对
        ("EURUSD", "主要货币对"), ("USDJPY", "主要货币对"), ("GBPUSD", "主要货币对"),
        ("USDCHF", "主要货币对"), ("AUDUSD", "主要货币对"), ("NZDUSD", "主要货币对"),
        ("USDCAD", "主要货币对"),
        # 交叉盘
        ("EURGBP", "交叉货币对"), ("EURJPY", "交叉货币对"), ("EURCHF", "交叉货币对"),
        ("EURAUD", "交叉货币对"), ("EURCAD", "交叉货币对"), ("EURNZD", "交叉货币对"),
        # 亚洲货币
        ("USDCNY", "亚洲货币"), ("USDHKD", "亚洲货币"), ("USDSGD", "亚洲货币"),
        ("USDKRW", "亚洲货币"),
        ("GBPJPY", "交叉货币对"), ("GBPCHF", "交叉货币对"),
        ("GBPCAD", "交叉货币对"), ("GBPAUD", "交叉货币对"), ("GBPNZD", "交叉货币对"),
        ("AUDJPY", "交叉货币对"), ("AUDNZD", "交叉货币对"), ("AUDCAD", "交叉货币对"), ("AUDCHF", "交叉货币对"),
        ("CADJPY", "交叉货币对"), ("CADCHF", "交叉货币对"), ("CHFJPY", "交叉货币对"),
        ("NZDJPY", "交叉货币对"), ("NZDCAD", "交叉货币对"), ("NZDCHF", "交叉货币对"),
        ("USDCNH", "亚洲货币"), ("USDINR", "亚洲货币"), ("USDTHB", "亚洲货币"),
        ("USDSEK", "欧洲货币"), ("USDNOK", "欧洲货币"), ("USDDKK", "欧洲货币"),
        ("USDPLN", "欧洲货币"), ("USDTRY", "新兴市场"), ("USDZAR", "新兴市场"), ("USDMXN", "新兴市场"),
    ]:
        base, quote = sym[:3], sym[3:6]
        name = f"{_CURRENCY_CN.get(base, base)}/{_CURRENCY_CN.get(quote, quote)}"
        rows.append({
            "symbol": sym, "name": name, "group": group, "exchange": "OTC",
            "currency": quote, "unit": "base",
        })
    rows.extend(dict(symbol=s, name=n, group=g, exchange=e, unit=u, currency=s[3:])
                for s, n, g, e, u in _EXTRA["fx"])
    return rows


# --------------------------------------------------------------------------- #
# 适配器基类
# --------------------------------------------------------------------------- #
class MarketAdapter:
    market = ""
    quote_sources: tuple[str, ...] = ()
    cooldown = 120.0

    def __init__(self, client: httpx.AsyncClient):
        self.client = client
        self.universe = self.build_universe()
        self._meta = {u["symbol"]: u for u in self.universe}
        self._down: dict[str, float] = {}
        self._quotes: dict[str, dict[str, Any]] = {}
        self._quote_source: Optional[str] = None
        self._quotes_at = 0.0
        self._history: dict[tuple, dict[str, Any]] = {}
        self._refresh_lock = asyncio.Lock()
        self._attempted_at = -float("inf")

    # ---- 子类实现 ------------------------------------------------------- #
    def build_universe(self) -> list[dict[str, str]]:
        raise NotImplementedError

    def _yahoo_symbol(self, symbol: str) -> str:
        raise NotImplementedError

    def _localize(self) -> Any:
        raise NotImplementedError

    def _history_source_names(self, period: str) -> tuple[str, ...]:
        raise NotImplementedError

    # ---- 源健康 / 可用性 ------------------------------------------------- #
    def _available_sources(self, names: tuple[str, ...]) -> list[str]:
        now = monotonic()
        avail = [n for n in names if now >= self._down.get(n, 0.0)]
        avail.sort(key=names.index)
        return avail

    def _mark_down(self, name: str, cooldown: Optional[float] = None) -> None:
        self._down[name] = monotonic() + (cooldown if cooldown is not None else self.cooldown)

    def _mark_up(self, name: str) -> None:
        self._down.pop(name, None)

    # ---- 报价刷新 -------------------------------------------------------- #
    async def refresh_quotes(self) -> bool:
        for name in self._available_sources(self.quote_sources):
            try:
                rows = await self._fetch_quotes_from(name)
            except Exception:
                self._mark_down(name)
                continue
            if rows:
                self._mark_up(name)
                now = monotonic()
                for sym, q in rows.items():
                    q.setdefault("source", name)
                    q["_updated"] = now
                    self._quotes[sym] = q
                self._quote_source = name
                self._quotes_at = now
                return True
            self._mark_down(name, cooldown=60.0)
        return False

    async def _fetch_quotes_from(self, name: str) -> dict[str, dict[str, Any]]:
        if name == "tencent":
            return await self._quote_tencent()
        if name == "yahoo":
            return await self._quote_yahoo()
        if name == "frankfurter":
            return await self._quote_frankfurter()
        return {}

    async def board(self) -> dict[str, Any]:
        async with self._refresh_lock:
            if monotonic() - self._attempted_at >= _QUOTE_POLL_SECONDS:
                self._attempted_at = monotonic()
                await self.refresh_quotes()
        rows = []
        missing = []
        for u in self.universe:
            q = self._quotes.get(u["symbol"])
            if q is None:
                missing.append(u["symbol"])
            rows.append(self._render_row(u, q))
        return {"rows": rows, "source": self._quote_source, "warning": self._board_warning(missing)}

    def _render_row(self, u: dict[str, str], q: Optional[dict[str, Any]]) -> dict[str, Any]:
        row = {
            "symbol": u["symbol"], "name": u["name"], "group": u["group"],
            "exchange": u["exchange"], "currency": u["currency"], "unit": u["unit"],
        }
        if q is None:
            row.update(price=None, previous=None, change_pct=None, volume=None, source_time=None)
        else:
            row.update(price=q["price"], previous=q["previous"], change_pct=q["change_pct"],
                       volume=q["volume"], source_time=q["source_time"], source=q.get("source", self._quote_source))
        return row

    def _board_warning(self, missing: list[str]) -> Optional[str]:
        parts = []
        if not self._quotes:
            parts.append("行情源不可用，暂无报价数据")
        elif missing:
            parts.append(f"{len(missing)} 个品种暂无报价")
        if self._quote_source == "frankfurter":
            parts.append("Frankfurter 每日参考价（降级）")
        if self._quotes and self._quotes_at and monotonic() - self._quotes_at > _STALE_SECONDS:
            parts.append("行情源更新失败，展示旧数据")
        return "；".join(parts) if parts else None

    # ---- 历史 ----------------------------------------------------------- #
    async def history(self, symbol: str, period: str) -> dict[str, Any]:
        if period not in VALID_PERIODS:
            raise HTTPException(422, f"period 必须为 {'/'.join(VALID_PERIODS)}")
        if symbol not in self._meta:
            raise HTTPException(404, f"未知代码 {symbol}")
        key = (symbol, period)
        cached = self._history.get(key)
        ttl = _HISTORY_TTL[period]
        if cached and monotonic() - cached["at"] < ttl:
            return {"bars": cached["bars"], "source": cached["source"], "warning": cached["warning"]}

        names = self._history_source_names(period)
        result = None
        for name in names:
            try:
                got = await self._history_source(name, symbol, period)
            except Exception:
                continue
            if got:
                result = got
                break

        if result:
            bars, source = result
            warning = self._history_warning(source, period)
            self._history[key] = {"bars": bars, "source": source, "at": monotonic(), "warning": warning}
            if len(self._history) > 256:
                self._history.pop(next(iter(self._history)))
            return {"bars": bars, "source": source, "warning": warning}

        if cached:  # 源暂不可用，保留旧数据
            stale = "；".join(x for x in [cached["warning"], "历史源暂不可用，展示旧数据"] if x)
            return {"bars": cached["bars"], "source": cached["source"], "warning": stale}

        return {"bars": [], "source": None, "warning": self._history_failure_warning(symbol, period, names)}

    async def _history_source(self, name: str, symbol: str, period: str):
        if name == "yahoo":
            return await self._history_yahoo(symbol, period)
        if name == "tencent":
            return await self._history_tencent(symbol, period)
        if name == "frankfurter":
            return await self._history_frankfurter(symbol, period)
        return None

    def _history_warning(self, source: str, period: str) -> Optional[str]:
        if source == "frankfurter":
            if period in ("1wk", "1mo"):
                return "Frankfurter 日参考聚合为周/月（降级）"
            return "Frankfurter 每日参考价（降级，无涨跌幅/成交量）"
        return None

    def _history_failure_warning(self, symbol: str, period: str, names: tuple[str, ...]) -> str:
        if self.market == "fx" and period in INTRADAY_PERIODS:
            return "外汇分时在本环境不可用（腾讯外汇仅日线，Yahoo 地域受限）"
        return f"历史行情源（{'、'.join(names)}）暂不可用"

    # ---- 具体数据源 ------------------------------------------------------ #
    async def _quote_tencent(self) -> dict[str, dict[str, Any]]:
        prefix = "wh" if self.market == "fx" else "us"
        codes = [prefix + u["symbol"] for u in self.universe]
        merged: dict[str, dict[str, Any]] = {}
        for i in range(0, len(codes), 80):
            chunk = codes[i:i + 80]
            r = await self.client.get(_TENCENT_QUOTE + ",".join(chunk), timeout=_HTTP_TIMEOUT)
            if r.status_code != 200:
                raise RuntimeError(f"tencent quote {r.status_code}")
            text = r.content.decode("gb18030", errors="replace")
            merged.update(_parse_tencent_quote_lines(text, fx=(self.market == "fx")))
        return merged

    async def _quote_yahoo(self) -> dict[str, dict[str, Any]]:
        sem = asyncio.Semaphore(6)

        async def one(symbol: str):
            async with sem:
                payload = await self._yahoo_chart_json(symbol, "1d", "1d")
                quote, _ = _parse_yahoo(payload, fx=(self.market == "fx"))
                return symbol, quote

        results = await asyncio.gather(
            *(one(u["symbol"]) for u in self.universe), return_exceptions=True
        )
        out: dict[str, dict[str, Any]] = {}
        for item in results:
            if isinstance(item, BaseException):
                continue
            symbol, quote = item
            if quote and quote.get("price") is not None:
                out[symbol] = quote
        return out

    async def _yahoo_chart_json(self, symbol: str, rng: str, interval: str) -> dict:
        url = _YAHOO_CHART + self._yahoo_symbol(symbol)
        r = await self.client.get(
            url,
            params={"range": rng, "interval": interval, "includePrePost": "false", "events": "div,split"},
            timeout=_HTTP_TIMEOUT,
        )
        if r.status_code in (401, 403, 429):
            raise RuntimeError(f"yahoo blocked {r.status_code}")
        if r.status_code != 200:
            raise RuntimeError(f"yahoo {r.status_code}")
        return r.json()

    async def _history_yahoo(self, symbol: str, period: str):
        cfg = _PERIODS[period]
        payload = await self._yahoo_chart_json(symbol, cfg["rng"], cfg["interval"])
        _, bars = _parse_yahoo(payload, fx=(self.market == "fx"))
        bars = _finalize_bars(bars, period)
        if not bars:
            return None
        return bars, "yahoo"

    async def _history_tencent(self, symbol: str, period: str):
        cfg = _PERIODS[period]
        code = ("wh" if self.market == "fx" else "us") + symbol
        end = datetime.now(_CST).date()
        start = end - timedelta(days=cfg["days"])
        param = f"{code},{cfg['ktype']},{start.isoformat()},{end.isoformat()},{cfg['count']},"
        r = await self.client.get(_TENCENT_KLINE + "?param=" + param, timeout=_HTTP_TIMEOUT)
        if r.status_code != 200:
            raise RuntimeError(f"tencent kline {r.status_code}")
        payload = r.json()
        if payload.get("code") != 0:
            return None
        node = (payload.get("data") or {}).get(code) or {}
        raw = node.get(cfg["ktype"]) or []
        bars = _parse_tencent_bars(
            raw, intraday=(period in INTRADAY_PERIODS),
            localize=self._localize(), fx=(self.market == "fx"),
        )
        bars = _finalize_bars(bars, period)
        if not bars:
            return None
        return bars, "tencent"

    async def _quote_frankfurter(self) -> dict[str, dict[str, Any]]:  # 仅外汇
        raise RuntimeError("unsupported")

    async def _history_frankfurter(self, symbol: str, period: str):  # 仅外汇
        raise RuntimeError("unsupported")


# --------------------------------------------------------------------------- #
# 美股适配器
# --------------------------------------------------------------------------- #
class UsAdapter(MarketAdapter):
    market = "us"
    quote_sources = ("tencent", "yahoo")

    def __init__(self, client):
        from .us_directory import USDirectory
        super().__init__(client)
        self.directory = USDirectory()

    async def board(self):
        liquid, directory = await asyncio.gather(super().board(), self.directory.get(self.client))
        if not directory:
            return liquid
        merged = {row["symbol"]: row for row in directory["rows"]}
        self._meta.update(merged)
        for row in liquid["rows"]:
            stored = merged.get(row["symbol"], {})
            if row["price"] is not None or not stored:
                merged[row["symbol"]] = {**stored, **row, "market_cap": stored.get("market_cap")}
        return {"rows": list(merged.values()), "source": "Nasdaq Stock Screener / " + (liquid["source"] or "缓存"),
                "observed_at": directory["observed_at"],
                "warning": "筛选快照采集于 " + directory["observed_at"] + "；仅部分报价带源时间。"}

    async def history(self, symbol, period):
        if symbol not in self._meta:
            directory = await self.directory.get(self.client)
            if directory:
                self._meta.update({r["symbol"]: r for r in directory["rows"]})
        return await super().history(symbol, period)

    def build_universe(self):
        return _us_universe()

    def _yahoo_symbol(self, symbol: str) -> str:
        return symbol

    def _localize(self):
        return _ny_localize

    def _history_source_names(self, period: str) -> tuple[str, ...]:
        return ("yahoo", "tencent")


# --------------------------------------------------------------------------- #
# 外汇适配器
# --------------------------------------------------------------------------- #
class FxAdapter(MarketAdapter):
    market = "fx"
    quote_sources = ("tencent", "yahoo", "frankfurter")

    async def _quote_tencent(self):
        result = await super()._quote_tencent()
        if not result:
            return result
        missing = [u["symbol"] for u in self.universe if not (result.get(u["symbol"]) or {}).get("price")]
        if not missing:
            return result
        sem = asyncio.Semaphore(4)
        async def supplement(code):
            async with sem:
                try:
                    raw = await self._yahoo_chart_json(code, "1d", "1d")
                    quote, _ = _parse_yahoo(raw, fx=True)
                    if quote and quote["price"] is not None:
                        result[code] = {**quote, "source": "yahoo"}
                except (httpx.HTTPError, ValueError, RuntimeError):
                    pass
        await asyncio.gather(*(supplement(code) for code in missing))
        return result

    def build_universe(self):
        return _fx_universe()

    def _yahoo_symbol(self, symbol: str) -> str:
        return symbol + "=X"

    def _localize(self):
        return _utc_localize

    def _history_source_names(self, period: str) -> tuple[str, ...]:
        if period in INTRADAY_PERIODS:
            return ("yahoo",)  # 腾讯外汇分时返回 bad params，Frankfurter 仅日线
        return ("yahoo", "tencent", "frankfurter")

    def _frankfurter_currencies(self) -> str:
        s = set()
        for u in self.universe:
            base, quote = u["symbol"][:3], u["symbol"][3:6]
            if base != "EUR":
                s.add(base)
            if quote != "EUR":
                s.add(quote)
        return ",".join(sorted(s))

    async def _frankfurter_latest(self) -> dict[str, Any]:
        r = await self.client.get(
            _FRANKFURTER + "/latest",
            params={"base": "EUR", "symbols": self._frankfurter_currencies()},
            timeout=_HTTP_TIMEOUT,
        )
        if r.status_code != 200:
            raise RuntimeError(f"frankfurter {r.status_code}")
        data = r.json()
        rates = data.get("rates") or {}
        rates["_date"] = data.get("date")
        return rates

    async def _quote_frankfurter(self) -> dict[str, dict[str, Any]]:
        rates = await self._frankfurter_latest()
        if not rates:
            return {}
        out: dict[str, dict[str, Any]] = {}
        date_str = rates.get("_date")
        for u in self.universe:
            base, quote = u["symbol"][:3], u["symbol"][3:6]
            rate = _derive_rate(rates, base, quote)
            if rate is None:
                continue
            out[u["symbol"]] = {
                "price": rate, "previous": None, "change_pct": None,
                "volume": None, "source_time": date_str,
            }
        return out

    async def _history_frankfurter(self, symbol: str, period: str):
        cfg = _PERIODS[period]
        base, quote = symbol[:3], symbol[3:6]
        cur = ",".join(sorted({base, quote} - {"EUR"}))
        end = datetime.now(_CST).date()
        start = end - timedelta(days=cfg["days"])
        r = await self.client.get(
            f"{_FRANKFURTER}/{start.isoformat()}..{end.isoformat()}",
            params={"base": "EUR", "symbols": cur},
            timeout=_HTTP_TIMEOUT,
        )
        if r.status_code != 200:
            raise RuntimeError(f"frankfurter {r.status_code}")
        rates_by_date = (r.json().get("rates") or {})
        bars = []
        for d in sorted(rates_by_date):
            rate = _derive_rate(rates_by_date[d], base, quote)
            if rate is None:
                continue
            bars.append({"time": d, "open": rate, "high": rate, "low": rate, "close": rate, "volume": None})
        if period in ("1wk", "1mo"):
            bars = _aggregate_bars(bars, period)
        if not bars:
            return None
        return bars, "frankfurter"


# --------------------------------------------------------------------------- #
# Hub：后台批量轮询 + 两个市场适配器
# --------------------------------------------------------------------------- #
# Symbols follow the provider's front-contract series or USD spot composite.
_GLOBAL_ASSETS = {
    "globalfutures": [
        ("GC=F", "黄金期货", "金属", "纽约商品交易所", "美元/金衡盎司"),
        ("SI=F", "白银期货", "金属", "纽约商品交易所", "美元/金衡盎司"),
        ("HG=F", "铜期货", "金属", "纽约商品交易所", "美元/磅"),
        ("PL=F", "铂金期货", "金属", "纽约商业交易所", "美元/金衡盎司"),
        ("CL=F", "西得州原油期货", "能源", "纽约商业交易所", "美元/桶"),
        ("BZ=F", "布伦特原油期货", "能源", "纽约商业交易所", "美元/桶"),
        ("NG=F", "天然气期货", "能源", "纽约商业交易所", "美元/百万英热单位"),
        ("RB=F", "汽油期货", "能源", "纽约商业交易所", "美元/加仑"),
        ("ZC=F", "玉米期货", "农产品", "芝加哥期货交易所", "美分/蒲式耳"),
        ("ZS=F", "大豆期货", "农产品", "芝加哥期货交易所", "美分/蒲式耳"),
        ("ZW=F", "小麦期货", "农产品", "芝加哥期货交易所", "美分/蒲式耳"),
        ("KC=F", "咖啡期货", "农产品", "美国洲际交易所", "美分/磅"),
        ("SB=F", "原糖期货", "农产品", "美国洲际交易所", "美分/磅"),
        ("ES=F", "标普500指数期货", "股指", "芝加哥商业交易所", "指数点"),
        ("NQ=F", "纳斯达克100指数期货", "股指", "芝加哥商业交易所", "指数点"),
        ("ZN=F", "十年期美债期货", "利率", "芝加哥期货交易所", "点（面值百分比）"),
        ("ZB=F", "长期美债期货", "利率", "芝加哥期货交易所", "点（面值百分比）"),
    ],
    "crypto": [
        ("BTC-USD", "比特币", "加密资产", "美元综合报价", "美元/BTC"),
        ("ETH-USD", "以太坊", "加密资产", "美元综合报价", "美元/ETH"),
        ("SOL-USD", "索拉纳", "加密资产", "美元综合报价", "美元/SOL"),
        ("BNB-USD", "币安币", "加密资产", "美元综合报价", "美元/BNB"),
        ("XRP-USD", "瑞波币", "加密资产", "美元综合报价", "美元/XRP"),
        ("ADA-USD", "艾达币", "加密资产", "美元综合报价", "美元/ADA"),
        ("DOGE-USD", "狗狗币", "加密资产", "美元综合报价", "美元/DOGE"),
        ("LTC-USD", "莱特币", "加密资产", "美元综合报价", "美元/LTC"),
        ("BCH-USD", "比特币现金", "加密资产", "美元综合报价", "美元/BCH"),
        ("LINK-USD", "Chainlink（预言机代币）", "加密资产", "美元综合报价", "美元/LINK"),
        ("AVAX-USD", "雪崩（Avalanche）", "加密资产", "美元综合报价", "美元/AVAX"),
        ("DOT-USD", "波卡", "加密资产", "美元综合报价", "美元/DOT"),
    ],
}


class GlobalAssetAdapter(MarketAdapter):
    quote_sources = ("yahoo",)

    def __init__(self, client, market):
        self.market = market
        super().__init__(client)

    def build_universe(self):
        return [dict(symbol=s, name=n, group=g, exchange=e, unit=u, currency="USD")
                for s, n, g, e, u in [*_GLOBAL_ASSETS[self.market], *_EXTRA[self.market]]]

    def _yahoo_symbol(self, symbol):
        return symbol

    def _history_source_names(self, period):
        return self.quote_sources


class WorldHub:
    def __init__(self, client: httpx.AsyncClient, poll_seconds: float = _QUOTE_POLL_SECONDS,
                 owns_client: bool = False):
        self.client = client
        self.poll_seconds = poll_seconds
        self.owns_client = owns_client
        self.us = UsAdapter(client)
        self.fx = FxAdapter(client)
        self.assets = {m: GlobalAssetAdapter(client, m) for m in _GLOBAL_ASSETS}
        self._poller: Optional[asyncio.Task] = None
        self._closed = False

    @classmethod
    async def create(cls, client: Optional[httpx.AsyncClient] = None,
                     poll_seconds: float = _QUOTE_POLL_SECONDS) -> "WorldHub":
        owns = client is None
        if client is None:
            client = httpx.AsyncClient(
                timeout=httpx.Timeout(_HTTP_TIMEOUT),
                headers={"User-Agent": "Mozilla/5.0"},
                follow_redirects=True,
                limits=httpx.Limits(max_connections=30, max_keepalive_connections=20),
            )
        hub = cls(client, poll_seconds=poll_seconds, owns_client=owns)
        return hub

    async def start(self) -> None:
        self._poller = asyncio.create_task(self._poll_loop())

    async def _poll_loop(self) -> None:
        while not self._closed:
            try:
                await asyncio.gather(self.us.refresh_quotes(), self.fx.refresh_quotes())
            except Exception:
                pass  # 轮询永不因单个异常退出
            await asyncio.sleep(self.poll_seconds)

    async def aclose(self) -> None:
        self._closed = True
        if self._poller is not None:
            self._poller.cancel()
            try:
                await self._poller
            except (asyncio.CancelledError, Exception):
                pass
            self._poller = None
        if self.owns_client:
            await self.client.aclose()


# --------------------------------------------------------------------------- #
# 路由
# --------------------------------------------------------------------------- #
router = APIRouter()
_world_lock = asyncio.Lock()


async def _get_world(request: Request) -> WorldHub:
    world = getattr(request.app.state, "world", None)
    if world is None:
        async with _world_lock:
            world = getattr(request.app.state, "world", None)
            if world is None:
                world = await WorldHub.create()
                request.app.state.world = world
    return world


def _adapter_for(hub: WorldHub, market: str) -> MarketAdapter:
    if market == "us":
        return hub.us
    if market == "fx":
        return hub.fx
    if market in hub.assets:
        return hub.assets[market]
    raise HTTPException(404, "不支持的市场")


@router.get("/api/world/globalfutures/contracts")
async def contract_directory(request: Request):
    hub = await _get_world(request)
    cached = getattr(hub, "contract_directory", None)
    if cached and monotonic() - cached[0] < 60:
        return cached[1]
    url = "https://futsseapi.eastmoney.com/list/COMEX,NYMEX,COBOT,SGX,NYBOT,LME,MDEX,TOCOM,IPE"
    fields = "sc,dm,name,p,zdf,zjsj"
    try:
        response = await hub.client.get(url, params={
            "orderBy":"dm", "sort":"desc", "pageSize":9999, "pageIndex":0,
            "token":"58b2fa8f54638b60b87d69b31969089c", "field":fields, "blockName":"callback",
        }, timeout=8)
        response.raise_for_status()
        rows = response.json()["list"]
        if not rows:
            raise ValueError("empty contract directory")
    except (httpx.HTTPError, ValueError, KeyError) as error:
        raise HTTPException(503, "合约目录暂不可用") from error
    packet = {"rows":rows, "label":"东方财富更新于", "recorded_at":datetime.now(_UTC).isoformat()}
    hub.contract_directory = monotonic(), packet
    return packet


@router.get("/api/world/{market}/board")
async def world_board(market: str, request: Request):
    return await _adapter_for(await _get_world(request), market).board()


@router.get("/api/world/{market}/history")
async def world_history(market: str, request: Request, symbol: str, period: str = "1d"):
    if period not in VALID_PERIODS:
        raise HTTPException(422, f"period 必须为 {'/'.join(VALID_PERIODS)}")
    return await _adapter_for(await _get_world(request), market).history(symbol.upper(), period)


# --------------------------------------------------------------------------- #
# 本机独立运行：uvicorn relay.world:app
# --------------------------------------------------------------------------- #
def create_app() -> FastAPI:
    @asynccontextmanager
    async def lifespan(app: FastAPI):
        app.state.world = await WorldHub.create()
        try:
            yield
        finally:
            await app.state.world.aclose()

    application = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
    application.include_router(router)
    return application


app = create_app()
