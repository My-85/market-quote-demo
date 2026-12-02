"""Restricted, auditable research tools. No model-generated URLs, SQL or Python."""
import asyncio
from functools import lru_cache
import inspect
import json
import math
import os
import re
from collections import deque
from decimal import Decimal, InvalidOperation
from pathlib import Path
from time import monotonic
from typing import Literal, Optional

import httpx
from fastapi import APIRouter, Request
from pydantic import BaseModel, Field, StrictStr

from .company_data import get_fundamentals, get_news
from .market_screen import ScreenQuery, run_screen

router = APIRouter()
MODEL = "gpt-6.1-sol"
MODEL_URL = "https://aigc.efunds.com.cn/v1/chat/completions"
MARKETS = ("cn", "futures", "us", "fx", "globalfutures", "crypto")
LABELS = {
    "cn": "A股", "futures": "国内期货", "us": "美股",
    "fx": "外汇", "globalfutures": "国际期货", "crypto": "加密货币",
}
MARKET_PATTERNS = (
    ("globalfutures", r"国际期货|全球期货|海外期货"),
    ("futures", r"国内期货|中国期货|商品期货|期货"),
    ("cn", r"[AＡ]\s*股|沪深(?:股票)?|中国股票|国内股票"),
    ("us", r"美股|美国股票|\bUS\b"),
    ("fx", r"外汇|汇率"),
    ("crypto", r"加密货币|数字货币|虚拟货币|加密币|币圈"),
)
UNSUPPORTED = re.compile(
    r"港股|市盈率|市净率|市值|成交量|成交额|换手|量比|振幅|"
    r"行业|板块|概念|盈利|亏损|营收|利润|分红|股息|净资产|"
    r"涨停|跌停|均线|MACD|RSI|KDJ|排名|最高|最低|排序|"
    r"介于|之间|非(?:A股|美股)|不包括|排除|除外|结算价|昨收",
    re.I,
)
HISTORICAL = re.compile(
    r"回放|回测|历史|截至|截止|昨天|昨日|前天|上周|上月|去年|"
    r"过去\d|近\d+\s*(?:天|日|周|月|年)|"
    r"\b(?:19|20)\d{2}(?:[-/年]\d{1,2})?"
)
NEWS = re.compile(r"新闻|资讯|消息|公告|市场事件|快讯")
FUNDAMENTALS = re.compile(r"基本面|财务|财报|公司资料|公司概况|营业总?收入|营收|归母净利润|净利润|每股收益|市盈率|市净率|总市值|资产负债率")
QUOTE = re.compile(r"报价|股价|价格|行情|多少钱")
CURRENT = re.compile(r"当前(?:公司|标的|股票)?|这家(?:公司)?|这只(?:股票)?|本公司|该公司")
FILLER = re.compile(
    r"请问|请|帮我|帮忙|我想|想要|我要|给我|一下|看看|查看|查询|查找|查|"
    r"找出|找|筛选出|筛选|筛出|选出|列出|哪些|搜索|显示|看看|"
    r"满足|符合|条件|结果|列表|公司|股票|个股|标的|证券|合约|"
    r"市场|最新|最近|现在|今天|今日|当前|实时|相关|有什么|有哪些|"
    r"是多少|多少|怎么样|的|中|内|里|和|及|与|有|是"
)
PUNCTUATION = re.compile(r"[\s，,。.!！?？:：;；()（）、]+")
NUMBER = r"[+-]?(?:\d+(?:\.\d+)?|\.\d+)"
OPERATOR = r"不低于|不小于|不少于|至少|不高于|不大于|不超过|至多|大于等于|小于等于|超过|高于|大于|低于|小于|>=|<=|>|<|≥|≤"
FIELD = r"涨跌幅绝对值|绝对涨跌幅|绝对涨幅|涨跌幅|涨幅|跌幅|股价|价格|报价"
CONDITION = re.compile(
    rf"(?P<field>{FIELD})?\s*(?P<op>{OPERATOR})\s*"
    rf"(?P<absolute>±)?(?P<value>{NUMBER})\s*"
    r"(?P<unit>%|％|个百分点|百分比|美元|人民币|元|块|点)?",
    re.I,
)
OPS = {
    "不低于": "gte", "不小于": "gte", "不少于": "gte", "至少": "gte",
    "大于等于": "gte", ">=": "gte", "≥": "gte",
    "不高于": "lte", "不大于": "lte", "不超过": "lte", "至多": "lte",
    "小于等于": "lte", "<=": "lte", "≤": "lte",
    "超过": "gt", "高于": "gt", "大于": "gt", ">": "gt",
    "低于": "lt", "小于": "lt", "<": "lt",
}
FLIP = {"gt": "lt", "gte": "lte", "lt": "gt", "lte": "gte"}
_slots = asyncio.Semaphore(4)
_model_slots = asyncio.Semaphore(2)
_recent = deque()
_daily = deque()
_model_recent = deque()
_model_daily = deque()


class ResearchQuestion(BaseModel):
    question: StrictStr = Field(min_length=1, max_length=500)
    current: StrictStr = Field(default="", max_length=64)
    market: StrictStr = Field(default="", max_length=32)
    name: StrictStr = Field(default="", max_length=128)

    class Config:
        extra = "forbid"


class Plan(BaseModel):
    kind: Literal["screen", "quote", "news", "fundamentals"]
    markets: list[Literal["cn", "futures", "us", "fx", "globalfutures", "crypto"]]
    field: Optional[Literal["price", "change_pct", "abs_change_pct"]] = None
    op: Optional[Literal["gt", "gte", "lt", "lte"]] = None
    value: Optional[float] = None
    unit: Optional[str] = None
    basis: Optional[str] = None
    limit: int = Field(default=20, ge=1, le=100)
    offset: int = Field(default=0, ge=0, le=10000)
    symbol: Optional[str] = None
    name: Optional[str] = None

    class Config:
        extra = "forbid"


class Refusal(Exception):
    pass


def _budget(recent, daily, minute, day):
    now = monotonic()
    for queue, window in ((recent, 60), (daily, 86400)):
        while queue and queue[0] <= now - window:
            queue.popleft()
    if len(recent) >= minute or len(daily) >= day:
        return False
    recent.append(now)
    daily.append(now)
    return True


def _reply(answer, **extra):
    return {
        "handled": True, "answer": answer, "rows": [], "items": [],
        "total": 0, "coverage": None, "warning": None,
        "missing": [], "sources": [], **extra,
    }


def _reject(reason):
    return _reply("未执行查询：" + reason, warning=reason)


async def _await(value):
    return await value if inspect.isawaitable(value) else value


async def _payload(value):
    value = await _await(value)
    if hasattr(value, "body"):
        return json.loads(value.body)
    return value


def _number(value):
    if value is None or isinstance(value, bool):
        return None
    try:
        result = Decimal(str(value).replace(",", "").rstrip("%％").strip())
        return result if result.is_finite() else None
    except (InvalidOperation, ValueError):
        return None


def _scope(text, fallback=""):
    rest, found = text, []
    if re.search(r"跨市场|全部市场|所有市场", rest):
        rest = re.sub(r"跨市场|全部市场|所有市场", "", rest)
        found = list(MARKETS)
    for market, pattern in MARKET_PATTERNS:
        if re.search(pattern, rest, re.I):
            if market not in found:
                found.append(market)
            rest = re.sub(pattern, "", rest, flags=re.I)
    if not found and fallback:
        if fallback in MARKETS:
            found = [fallback]
        else:
            found, _ = _scope(fallback)
            if not found:
                raise Refusal("页面市场不在支持范围内。")
    return found, rest


def _residue(text):
    previous = None
    while previous != text:
        previous, text = text, FILLER.sub("", text)
    return PUNCTUATION.sub("", text)


def _screen_plan(text, market):
    markets, rest = _scope(text, market)
    if re.search(r"股票|个股", text):
        equities = [m for m in markets if m in ("cn", "us")]
        if not equities and any(re.search(p, text, re.I) for _, p in MARKET_PATTERNS):
            raise Refusal("股票筛选仅适用于 A 股和美股，请确认指定的市场。")
        markets = equities or (["cn", "us"] if market else ["cn"])
    basis = None
    for key, tokens in (("prev_settlement", r"昨结算价?|昨结|前结算价"), ("prev_close", r"昨收盘价?|昨收|前收盘价"),
                        ("reference", r"参考价")):
        if re.search(tokens, rest):
            if basis:
                raise Refusal("请指定一种涨跌基准。")
            basis = key
            rest = re.sub(r"(?:按|相对|基于|以)?(?:" + tokens + r")(?:为基准|计算)?", "", rest)
    markets = markets or ["cn"]
    limit, offset = 20, 0
    bounds = (
        (r"(?:最多|限|返回|显示|前)\s*(\d+)\s*(?:条|个|只|项)?", "limit"),
        (r"跳过\s*(\d+)\s*(?:条|个|只|项)?", "offset"),
    )
    for pattern, key in bounds:
        matches = list(re.finditer(pattern, rest))
        if len(matches) > 1:
            raise Refusal("重复的分页条件。")
        if matches:
            value = int(matches[0].group(1))
            if key == "limit":
                limit = value
            else:
                offset = value
            rest = re.sub(pattern, "", rest)
    if not 1 <= limit <= 100 or not 0 <= offset <= 10000:
        raise Refusal("limit 必须为 1–100，offset 必须为 0–10000。")
    if UNSUPPORTED.search(rest):
        raise Refusal("包含当前工具不支持的条件；不会忽略这些条件。")
    matches = list(CONDITION.finditer(rest))
    if not matches:
        raise Refusal("请指定价格或涨跌幅，以及明确的比较条件和数值。")
    conditions, inherited = [], None
    for match in matches:
        label = match.group("field") or inherited
        if label is None:
            raise Refusal("比较条件缺少字段。")
        inherited = label
        op = OPS[match.group("op")]
        value = _number(match.group("value"))
        if value is None or not math.isfinite(float(value)):
            raise Refusal("数值必须是有限数。")
        unit = match.group("unit")
        field = "price" if label in ("股价", "价格", "报价") else "change_pct"
        if "绝对" in label or match.group("absolute"):
            field = "abs_change_pct"
        if label == "跌幅":
            if value < 0:
                raise Refusal("跌幅大小应写正数；负涨跌幅请写“涨跌幅低于 -3%”。")
            op, value = FLIP[op], -value
        if field == "price" and unit in ("%", "％", "个百分点", "百分比"):
            raise Refusal("价格条件不能使用百分比单位。")
        if field != "price" and unit not in (None, "%", "％", "个百分点", "百分比"):
            raise Refusal("涨跌幅条件不能使用价格单位。")
        unit = {"块": "元", "人民币": "元"}.get(unit, unit) if field == "price" else None
        conditions.append((field, op, value, unit))
    remaining = CONDITION.sub("", rest)
    if len(conditions) == 2 and re.search(r"或|OR", remaining, re.I):
        a, b = conditions
        if a[1] in ("lt", "lte"):
            a, b = b, a
        if not (
            a[0] == b[0] == "change_pct"
            and a[1] in ("gt", "gte") and b[1] == FLIP[a[1]]
            and a[2] >= 0 and b[2] == -a[2]
        ):
            raise Refusal("仅支持对称 OR 涨跌条件，例如涨幅 >3% 或跌幅 >3%。")
        field, op, value, unit = "abs_change_pct", a[1], a[2], None
        remaining = re.sub(r"或者|或|OR", "", remaining, flags=re.I)
    elif len(conditions) == 1:
        field, op, value, unit = conditions[0]
    else:
        raise Refusal("当前工具不支持组合条件；不会只执行其中一项。")
    if _residue(remaining):
        raise Refusal("存在未识别的筛选条件或限定词；请拆分或明确问题。")
    return Plan(
        kind="screen", markets=markets, field=field, op=op,
        value=float(value), unit=unit, basis=basis, limit=limit, offset=offset,
    )


def _rows(data):
    """Extract only structural records, never executable catalogue content."""
    if isinstance(data, list):
        result = []
        for item in data:
            if isinstance(item, dict):
                result.append(item)
            elif isinstance(item, (list, tuple)) and len(item) >= 2:
                result.append({"symbol": item[0], "name": item[1]})
        return result
    if not isinstance(data, dict):
        return []
    if "symbol" in data:
        return [data]
    for key in ("rows", "items", "data", "result", "instruments"):
        if key in data:
            result = _rows(data[key])
            if result:
                return result
    result = []
    for symbol, item in data.items():
        if isinstance(item, dict) and any(k in item for k in ("name", "price", "pct")):
            result.append({"symbol": symbol, **item})
    return result


def _aliases(symbol, name, market):
    aliases = {str(symbol).strip(), str(name).strip()}
    if market == "cn":
        match = re.fullmatch(r"(?:sh|sz|bj)?(\d{6})(?:\.(?:SH|SZ|BJ))?", str(symbol), re.I)
        if match:
            aliases.add(match.group(1))
    if market == "us":
        match = re.fullmatch(r"(?:us[._:]?)([A-Z][A-Z0-9.-]*)", str(symbol), re.I)
        if match:
            aliases.add(match.group(1))
    return {alias for alias in aliases if alias}


def _continuous(row):
    return bool(
        re.search(r"主连|连续|主力", str(row.get("name", "")))
        or re.fullmatch(r"(?:[a-z]+)[_:-]?(?:0|888|999)", str(row.get("symbol", "")), re.I)
    )


def _catalogue_records(data, market):
    result = []
    for row in _rows(data):
        symbol, name = row.get("symbol"), row.get("name")
        if symbol is None or not name or (market == "futures" and _continuous(row)):
            continue
        result.append({
            "symbol": str(symbol), "name": str(name), "market": market,
            "aliases": _aliases(symbol, name, market),
        })
    return result


@lru_cache(maxsize=1)
def _local_catalogue():
    root = Path(__file__).resolve().parent
    records = []
    candidates = (root.parent / "market-universe.js", root / "market-universe.js")
    for path in candidates:
        if not path.is_file():
            continue
        try:
            text = path.read_text(encoding="utf-8-sig")
            match = re.search(r"window\.marketSnapshot\s*=\s*", text)
            if match:
                data, _ = json.JSONDecoder().raw_decode(text[match.end():].lstrip())
                records.extend(_catalogue_records(data, "cn"))
                break
        except (OSError, ValueError):
            continue
    try:
        records.extend(_catalogue_records(
            json.loads((root / "us-screener.json").read_text(encoding="utf-8-sig")), "us"
        ))
    except (OSError, ValueError):
        pass
    try:
        labels = json.loads((root.parent / "us-labels.json").read_text(encoding="utf-8-sig"))
        indexed = {}
        if isinstance(labels, dict):
            for symbol, value in labels.items():
                if isinstance(value, list) and value and isinstance(value[0], str):
                    indexed[symbol.upper()] = [value[0]]
                    for ending in ("公司普通股","公司","普通股"):
                        if value[0].endswith(ending):
                            indexed[symbol.upper()].append(value[0][:-len(ending)])
                elif isinstance(value, str):
                    indexed[symbol.upper()] = [value]
                elif isinstance(value, dict):
                    indexed[symbol.upper()] = [
                        value[k] for k in ("name", "zh", "cn", "label", "name_zh")
                        if isinstance(value.get(k), str)
                    ]
        for row in _rows(labels):
            if row.get("symbol"):
                indexed[str(row["symbol"]).upper()] = [
                    str(row[k]) for k in ("name", "zh", "cn", "label", "name_zh")
                    if row.get(k)
                ]
        for row in records:
            if row["market"] == "us":
                for alias in tuple(row["aliases"]):
                    row["aliases"].update(indexed.get(alias.upper(), []))
    except (OSError, ValueError):
        pass
    return records


async def _world_records(request, market):
    from . import world

    hub = await _await(world._get_world(request))
    adapter = await _await(world._adapter_for(hub, market))
    packet = await adapter.board()
    result = []
    for row in packet["rows"]:
        basis = "prev_close" if market == "us" else "reference"
        unit = "美元" if market == "us" else row["symbol"][3:] + "/" + row["symbol"][:3] if market == "fx" else row.get("unit")
        result.append({**row, "unit": unit, "basis": basis, "source": row.get("source") or packet.get("source")})
    return result


async def _futures_rows(request):
    from .market_screen import _snapshot
    return (await _snapshot(request, "futures"))["rows"]


async def _scan_market(request, market, max_pages=20):
    rows, coverage, warning = [], None, None
    for page in range(max_pages):
        spec = ScreenQuery(
            markets=[market], field="price", op="gte", value=-1e100,
            limit=100, offset=page * 100,
        )
        data = await _payload(run_screen(request, spec))
        if not isinstance(data, dict):
            raise Refusal("行情服务返回格式无效。")
        batch = _rows(data.get("rows", []))
        rows.extend(batch)
        coverage, warning = data.get("coverage"), data.get("warning")
        total = data.get("total")
        if len(batch) < 100 or (isinstance(total, int) and len(rows) >= total):
            return rows, coverage, warning, True
    return rows, coverage, warning, False


async def _catalogue(request, markets):
    records = _local_catalogue()

    async def load(market):
        try:
            if market == "futures":
                data = await _futures_rows(request)
            else:
                from . import world
                hub = await world._get_world(request)
                data = world._adapter_for(hub, market).universe
            return _catalogue_records(data, market)
        except (Exception,):
            return []

    needed = [market for market in markets
              if market not in ("cn", "us") or not any(r["market"] == market for r in records)]
    if needed:
        batches = await asyncio.gather(*(load(market) for market in needed))
        for batch in batches:
            records.extend(batch)
    unique = {}
    for row in records:
        key = (row["market"], row["symbol"].casefold())
        if key in unique:
            unique[key]["aliases"].update(row["aliases"])
        else:
            unique[key] = row
    return list(unique.values())


def _entity_text(question):
    _, text = _scope(question)
    text = NEWS.sub("", FUNDAMENTALS.sub("", QUOTE.sub("", text)))
    return _residue(CURRENT.sub("", text))


def _match_entity(text, records):
    hits = []
    folded = text.casefold()
    for row in records:
        for alias in row["aliases"]:
            if not alias or alias.casefold() not in folded:
                continue
            pattern = re.escape(alias)
            if re.fullmatch(r"[A-Za-z0-9._:-]+", alias):
                pattern = rf"(?<![A-Za-z0-9]){pattern}(?![A-Za-z0-9])"
            for match in re.finditer(pattern, text, re.I):
                hits.append((match.start(), match.end(), row))
    if not hits:
        return None
    # Prefer a full company name over a nested shorter alias, not over another entity.
    longest = max(hits, key=lambda hit: hit[1] - hit[0])
    candidates = {
        (row["market"], row["symbol"]): row
        for start, end, row in hits
        if not (longest[0] <= start and end <= longest[1]
                and (start, end) != longest[:2])
    }
    if len(candidates) != 1:
        raise Refusal("名称或代码对应多个标的，请提供市场和完整代码。")
    row = next(iter(candidates.values()))
    remaining = text
    for alias in sorted(row["aliases"], key=len, reverse=True):
        if len(alias) < 2:
            continue
        pattern = re.escape(alias)
        if re.fullmatch(r"[A-Za-z0-9._:-]+", alias):
            pattern = rf"(?<![A-Za-z0-9]){pattern}(?![A-Za-z0-9])"
        remaining = re.sub(pattern, "", remaining, flags=re.I)
    if _entity_text(remaining):
        raise Refusal("包含其他未解析的公司或限定词；不会绑定到已识别的一家公司。")
    return row


async def _company_plan(request, body, kind):
    explicit_markets, _ = _scope(body.question)
    entity_text = _entity_text(body.question)
    if not entity_text and not CURRENT.search(body.question) and kind == "news" and (not body.current or "市场" in body.question):
        markets, _ = _scope(body.question, body.market)
        markets = markets or ["cn"]
        if len(markets) != 1:
            raise Refusal("市场新闻请一次指定一个市场。")
        return Plan(kind="news", markets=markets, name=LABELS[markets[0]])
    search_markets = explicit_markets or (["cn", "us"] if kind in {"news", "fundamentals"} else list(MARKETS))
    records = await _catalogue(request, search_markets)
    if explicit_markets:
        records = [row for row in records if row["market"] in explicit_markets]
    row = _match_entity(body.question, records) if entity_text else None
    if row is None:
        if entity_text:
            raise Refusal("目录中未能唯一识别指定公司或代码；不会猜测或改用当前公司。")
        if not body.current:
            raise Refusal("当前页面没有可核验的公司代码。")
        context_markets, _ = _scope("", body.market)
        candidates = [
            record for record in records
            if body.current.casefold() in {a.casefold() for a in record["aliases"]}
            and (not context_markets or record["market"] in context_markets)
        ]
        if len(candidates) != 1:
            raise Refusal("当前代码在目录中不存在或不唯一。")
        row = candidates[0]
        if body.name and body.name.casefold() not in {a.casefold() for a in row["aliases"]}:
            raise Refusal("当前公司名称与目录代码不一致。")
    if kind == "quote":
        same = body.current.casefold() in {a.casefold() for a in row["aliases"]}
        context, _ = _scope("", body.market)
        if same and (not context or row["market"] in context):
            return None
    return Plan(
        kind=kind, markets=[row["market"]],
        symbol=row["symbol"], name=row["name"],
    )


async def _model_plan(question, candidate):
    """Model output is data only and must agree with the fully checked rule plan."""
    key = os.environ.get("EFUNDS_API_KEY")
    if not key:
        return candidate, None
    if not _budget(_model_recent, _model_daily, 10, 200):
        return candidate, "模型额度已达上限，使用完整的确定性规则计划。"
    acquired = False
    try:
        await asyncio.wait_for(_model_slots.acquire(), timeout=0.2)
        acquired = True
        prompt = (
            "把用户问题转为一个严格JSON工具计划，不回答行情、不执行工具。"
            "只能使用screen/quote/news/fundamentals；禁止SQL、代码、URL及新增字段。"
            "必须保留全部条件、负号、严格/包含边界及OR语义。"
            "只允许单条件；对称的上涨或下跌可变为abs_change_pct。"
            "以下候选已经由目录及规则核验，只能确认等价计划，不得猜测公司："
            + json.dumps(candidate.dict(), ensure_ascii=False)
            + "。输出必须包含且仅包含该候选的所有字段。"
        )
        if candidate.kind == "screen":
            # Decode the threshold independently; the executor compares it to the complete deterministic parse.
            hints = candidate.model_dump(exclude={"field", "op", "value"})
            prompt = ("Translate the Chinese question into JSON only. Complete the query template "
                      "by adding field (price/change_pct/abs_change_pct), op (gt/gte/lt/lte), value (number). "
                      "超过 means strict gt. 跌幅超过3 means change_pct lt -3. Symmetric OR means "
                      "abs_change_pct gt 3. Keep every other field unchanged. Template: "
                      + json.dumps(hints, ensure_ascii=False))
        async with httpx.AsyncClient(timeout=12, follow_redirects=False) as client:
            response = await client.post(
                MODEL_URL,
                headers={"Authorization": "Bearer " + key},
                json={
                    "model": MODEL, "max_completion_tokens": 900,
                    "messages": [
                        {"role": "system", "content": prompt},
                        {"role": "user", "content": question},
                    ],
                },
            )
            response.raise_for_status()
            content = response.json()["choices"][0]["message"]["content"]
        raw = json.loads(content)
        if not isinstance(raw, dict) or set(raw) != set(candidate.dict()):
            raise Refusal("模型计划字段不符合白名单；未执行。")
        parsed = Plan.parse_obj(raw)
        if parsed.dict() != candidate.dict():
            raise Refusal("模型计划与原问题的完整条件或目录标的不一致；未执行。")
        return parsed, None
    except Refusal:
        raise
    except (httpx.HTTPError, asyncio.TimeoutError):
        return candidate, "模型暂不可用，使用完整的确定性规则计划。"
    except (ValueError, TypeError, KeyError, IndexError):
        raise Refusal("模型未返回有效的受限计划；未执行。") from None
    finally:
        if acquired:
            _model_slots.release()


def _normal_row(row, market, reason):
    price = _number(row.get("price"))
    change = _number(row.get("change_pct", row.get("pct")))
    return {
        "symbol": str(row.get("symbol", "")),
        "name": str(row.get("name", "")),
        "market": row.get("market") or market,
        "price": float(price) if price is not None else None,
        "unit": row.get("unit"),
        "change_pct": float(change) if change is not None else None,
        "basis": row.get("basis"),
        "source_time": row.get("source_time", row.get("stamp")),
        "reason": row.get("reason") or reason,
        "source": row.get("source", "market_screen"),
    }


def _satisfies(row, plan):
    value = _number(row.get("price") if plan.field == "price"
                    else row.get("change_pct", row.get("pct")))
    if value is None:
        return False
    if plan.field == "abs_change_pct":
        value = abs(value)
    threshold = Decimal(str(plan.value))
    return {
        "gt": value > threshold, "gte": value >= threshold,
        "lt": value < threshold, "lte": value <= threshold,
    }[plan.op]


def _sources(rows):
    result = []
    for row in rows:
        for key in ("source", "url", "source_url"):
            value = row.get(key)
            if isinstance(value, str) and value and value not in result:
                result.append(value)
    return result


async def _execute_screen(request, plan):
    spec = ScreenQuery(**{
        key: getattr(plan, key)
        for key in ("markets", "field", "op", "value", "unit", "basis", "limit", "offset")
    })
    data = await _payload(run_screen(request, spec))
    if not isinstance(data, dict) or not isinstance(data.get("rows"), list):
        raise Refusal("筛选服务返回格式无效。")
    raw = data["rows"]
    if any(
        not isinstance(row, dict)
        or row.get("market") not in plan.markets
        or not row.get("symbol")
        or not _satisfies(row, plan)
        for row in raw
    ):
        raise Refusal("筛选服务返回了缺少字段或不符合条件的结果；未展示未经核验的结果。")
    metric = {"price":"价格", "change_pct":"涨跌幅", "abs_change_pct":"涨跌幅绝对值"}[plan.field]
    sign = {"gt":">", "lt":"<", "gte":"≥", "lte":"≤"}[plan.op]
    reason = f"{metric} {sign} {plan.value:g}" + ((plan.unit or "") if plan.field == "price" else "%")
    rows = [_normal_row(row, row["market"], reason) for row in raw]
    total = data.get("total")
    if not isinstance(total, int) or isinstance(total, bool) or total < plan.offset + len(rows):
        if rows or not isinstance(total, int) or total < 0:
            raise Refusal("筛选服务的结果总数无法核验。")
    missing = [
        {"symbol": row["symbol"], "fields": [
            key for key in ("price", "change_pct", "unit", "basis", "source_time")
            if row[key] is None
        ], "reason": "上游未提供这些字段，未推算或补造。"}
        for row in rows
        if any(row[key] is None for key in ("price", "change_pct", "unit", "basis", "source_time"))
    ]
    return _reply(
        f"条件：{reason}；市场：{'、'.join(LABELS[m] for m in plan.markets)}。"
        f"匹配 {total} 条，本页返回 {len(rows)} 条，跳过 {plan.offset} 条。"
        "时间、计价单位和涨跌基准以各来源字段为准。",
        rows=rows, total=total, returned=len(rows),
        coverage=data.get("coverage"), warning=data.get("warning"),
        missing=missing, sources=_sources(rows),
    )


async def _cn_quotes(request, symbol):
    from . import stream, world
    hub = await world._get_world(request)
    heatmap = stream.HeatmapHub([symbol], hub.client)
    quotes = await heatmap._collect(heatmap.ids)
    return [{"symbol": key, **row, "unit": "元", "basis": "prev_close"} for key,row in quotes.items()]


async def _execute_quote(request, plan):
    market = plan.markets[0]
    coverage, warning, complete = None, None, True
    if market == "cn":
        raw = await _cn_quotes(request, plan.symbol)
    elif market == "futures":
        raw = await _futures_rows(request)
    else:
        raw = await _world_records(request, market)
    wanted = _aliases(plan.symbol, plan.name, market)
    matches = [
        row for row in raw
        if str(row.get("symbol", "")).casefold()
        in {a.casefold() for a in wanted}
    ]
    if not matches:
        raw, coverage, warning, complete = await _scan_market(request, market)
        matches = [
            row for row in raw
            if str(row.get("symbol", "")).casefold()
            in {a.casefold() for a in wanted}
        ]
    if len(matches) > 1:
        raise Refusal("来源返回多个同代码记录，无法唯一核验报价。")
    if not matches or _number(matches[0].get("price")) is None:
        reason = "目录标的已识别，但本次来源未提供有效报价。"
        if not complete:
            reason += "扫描达到上限，不能据此断言该标的没有行情。"
        return _reply(
            reason, coverage=coverage, warning=warning or reason,
            missing=[{"symbol": plan.symbol, "market": market, "reason": reason}],
        )
    raw_row = {**matches[0], "market": market}
    if market == "cn":
        raw_row.setdefault("source", "腾讯行情")
    row = _normal_row(raw_row, market, "与目录中明确指定的市场和代码匹配。")
    row["name"] = plan.name
    from .market_screen import _timestamp, _freshness, UTC
    from datetime import datetime
    delayed = _freshness(_timestamp(row["source_time"], market), market, datetime.now(UTC))
    if delayed:
        warning = "仅供参考的快照：" + delayed
    missing = [key for key in ("unit", "change_pct", "basis", "source_time") if row[key] is None]
    return _reply(
        f"{plan.name}（{plan.symbol}，{LABELS[market]}）{'参考快照' if delayed else '报价'}：{row['price']} "
        f"{row['unit'] or '（来源未提供单位）'}。"
        "来源时间和涨跌基准见结果字段；不保证为实时成交价。",
        rows=[row], total=1, returned=1, coverage=coverage, warning=warning,
        sources=_sources([row]),
        missing=[{"symbol": plan.symbol, "fields": missing,
                  "reason": "上游未提供，未补造。"}] if missing else [],
    )


async def _execute_company(request, plan):
    if plan.kind == "news":
        data = await _payload(get_news(request, plan.symbol or "", plan.name or ""))
    else:
        data = await _payload(get_fundamentals(request, plan.symbol))
    if isinstance(data, list):
        data = {"items": data}
    if not isinstance(data, dict) or not isinstance(data.get("items"), list):
        raise Refusal("公司数据服务返回格式无效。")
    items = data["items"]
    if any(not isinstance(item, dict) for item in items):
        raise Refusal("公司数据 items 格式无效。")
    total = data.get("total", len(items))
    if not isinstance(total, int) or isinstance(total, bool) or total < len(items):
        raise Refusal("公司数据结果数无法核验。")
    label = "新闻/公告" if plan.kind == "news" else "基本面"
    missing = data.get("missing", [])
    if not items:
        missing = missing or [{
            "symbol": plan.symbol, "reason": "上游未返回数据；不代表没有新闻或财务资料。"
        }]
    return _reply(
        f"{plan.name}的{label}：返回 {len(items)} 条。"
        "请按每条记录的原始来源、发布日期或报告期核对；未生成额外事实。",
        items=items, total=total, returned=len(items),
        source=data.get("source"), as_of=data.get("as_of"), url=data.get("url"),
        coverage=data.get("coverage"), warning=data.get("warning"),
        missing=missing, sources=_sources(items),
        symbol=plan.symbol, market=plan.markets[0],
    )


async def _research(request, body, kind):
    if HISTORICAL.search(body.question):
        raise Refusal("该工具只查询当前来源，不支持历史/回放；不会混入当下结果。")
    if kind == "screen":
        plan = _screen_plan(body.question, body.market)
    else:
        plan = await _company_plan(request, body, kind)
        if plan is None:
            return {"handled": False, "answer": ""}
    plan, model_warning = await _model_plan(body.question, plan)
    if plan.kind == "screen":
        result = await _execute_screen(request, plan)
    elif plan.kind == "quote":
        result = await _execute_quote(request, plan)
    else:
        result = await _execute_company(request, plan)
    result["parser"] = MODEL if os.getenv("EFUNDS_API_KEY") and not model_warning else "rules"
    result["plan"] = plan.model_dump()
    result["conditions"] = {
        key: getattr(plan, key)
        for key in ("markets", "field", "op", "value", "unit", "basis", "limit", "offset")
    }
    if plan.kind == "fundamentals":
        metrics = {"营收":"营业收入", "营业收入":"营业收入", "营业总收入":"营业总收入", "净利润":"净利润", "每股收益":"每股收益", "市盈率":"市盈率", "市净率":"市净率", "总市值":"总市值"}
        wanted = {label for token,label in metrics.items() if token in body.question}
        if wanted:
            subset = [dict(item) for item in result.get("items", []) if
                      any(label in item["label"] for label in wanted)
                      or ("营业收入" in wanted and item["label"] == "营业总收入")]
            for item in subset:
                if item.get("unit") == "元" and isinstance(item.get("value"), (float, int)) and abs(item["value"]) >= 1e8:
                    item["display_value"] = f'{item["value"]/1e8:,.2f} 亿元'
            result.update(items=subset, returned=len(subset), total=len(subset))
            result["answer"] = f"{plan.name} · " + ("、".join(item["label"] for item in subset) if subset else "当前财务数据源未提供所问指标。")
            if len(subset) == 1:
                item = subset[0]
                when = item.get("period_label") or item.get("period") or ""
                amount = item.get("display_value") or f'{item["value"]} {item.get("unit", "")}'.strip()
                result["answer"] = f'{plan.name} {when}的{item["label"]}为 {amount}。'
                result["metric_detail"] = True
    return result


@router.post("/api/research/ask")
async def ask(request: Request, body: ResearchQuestion):
    question = body.question.strip()
    if not question:
        return _reject("请输入问题。")
    if CONDITION.search(question):
        kind = "screen"
    elif NEWS.search(question):
        kind = "news"
    elif FUNDAMENTALS.search(question):
        kind = "fundamentals"
    elif re.search(r"筛选出|筛选|筛出|选出|哪些|列出", question) or CONDITION.search(question):
        kind = "screen"
    elif QUOTE.search(question) and _entity_text(question):
        kind = "quote"
    else:
        # Keep ordinary prices, indicators and legacy assistant commands untouched.
        return {"handled": False, "answer": ""}
    if not _budget(_recent, _daily, 30, 500):
        return _reject("研究查询额度已达上限，请稍后再试。")
    acquired = False
    try:
        await asyncio.wait_for(_slots.acquire(), timeout=0.2)
        acquired = True
        return await asyncio.wait_for(_research(request, body, kind), timeout=55)
    except Refusal as error:
        return _reject(str(error))
    except asyncio.TimeoutError:
        return _reject("研究服务繁忙或查询超时；未展示部分或混合结果。")
    except Exception:
        # Never return provider bodies, Authorization headers or exception secrets.
        return _reject("上游服务暂不可用，未生成未经核验的答案。")
    finally:
        if acquired:
            _slots.release()
