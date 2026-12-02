"""Run with: python -m pytest github-pages/relay/test_research_assistant.py -q"""
import asyncio
import json
from types import SimpleNamespace

import httpx
import pytest
from pydantic import ValidationError

try:
    from . import research_assistant as ra
except ImportError:
    from relay import research_assistant as ra


def run(awaitable):
    return asyncio.run(awaitable)


@pytest.fixture(autouse=True)
def isolated(monkeypatch):
    monkeypatch.delenv("EFUNDS_API_KEY", raising=False)
    monkeypatch.setattr(ra, "_slots", asyncio.Semaphore(4))
    monkeypatch.setattr(ra, "_model_slots", asyncio.Semaphore(2))
    for queue in (ra._recent, ra._daily, ra._model_recent, ra._model_daily):
        queue.clear()


@pytest.fixture
def api_request():
    return SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace()))


@pytest.fixture
def catalogue(monkeypatch):
    rows = [
        {
            "symbol": "sh600519", "name": "贵州茅台", "market": "cn",
            "aliases": {"sh600519", "600519", "贵州茅台"},
        },
        {
            "symbol": "AAPL", "name": "Apple", "market": "us",
            "aliases": {"AAPL", "Apple", "苹果"},
        },
        {
            "symbol": "MSFT", "name": "Microsoft", "market": "us",
            "aliases": {"MSFT", "Microsoft", "微软"},
        },
        {
            "symbol": "BTCUSDT", "name": "Bitcoin", "market": "crypto",
            "aliases": {"BTCUSDT", "Bitcoin", "比特币"},
        },
    ]

    async def load(api_request, markets):
        return rows

    monkeypatch.setattr(ra, "_catalogue", load)
    return rows


@pytest.mark.parametrize(
    "question,field,op,value",
    [
        ("筛选A股价格大于10元", "price", "gt", 10),
        ("筛选A股价格不低于0元", "price", "gte", 0),
        ("筛选国内期货价格小于-5点", "price", "lt", -5),
        ("筛选美股涨跌幅不超过-3%", "change_pct", "lte", -3),
        ("筛选美股涨幅超过3%", "change_pct", "gt", 3),
        ("筛选美股跌幅超过3%", "change_pct", "lt", -3),
        ("筛选A股跌幅不超过3%", "change_pct", "gte", -3),
        ("筛选美股涨跌幅绝对值不低于3%", "abs_change_pct", "gte", 3),
        ("筛选A股涨幅超过3%或跌幅超过3%", "abs_change_pct", "gt", 3),
        ("筛选A股涨跌幅>=3%或<=-3%", "abs_change_pct", "gte", 3),
        ("筛选跨市场绝对涨跌幅>0%", "abs_change_pct", "gt", 0),
    ],
)
def test_rules_boundaries_negative_and_or(question, field, op, value):
    plan = ra._screen_plan(question, "")
    assert (plan.field, plan.op, plan.value) == (field, op, value)
    if "跨市场" in question:
        assert plan.markets == list(ra.MARKETS)


@pytest.mark.parametrize(
    "question",
    [
        "筛选A股价格大于10元且市盈率低于20",
        "筛选A股价格大于10元且盈利",
        "筛选A股价格大于10元且质量好",
        "筛选A股价格大于10元或价格小于5元",
        "筛选A股涨幅超过3%或跌幅超过5%",
        "筛选A股涨幅超过3%或跌幅不低于3%",
        "筛选A股价格大于10元和涨幅超过3%",
        "筛选A股价格介于10和20元之间",
        "筛选A股价格大于10%",
        "筛选A股涨幅超过3元",
        "筛选港股价格大于10元",
        "筛选A股价格大于10元前0条",
        "筛选A股价格大于10元前101条",
        "筛选A股价格大于10元跳过10001条",
    ],
)
def test_unsupported_conditions_never_silently_dropped(question):
    with pytest.raises(ra.Refusal):
        ra._screen_plan(question, "")


def test_paging_and_market_array():
    plan = ra._screen_plan("筛选A股和美股价格>=10前5条跳过10条", "")
    assert plan.markets == ["cn", "us"]
    assert (plan.limit, plan.offset) == (5, 10)


@pytest.mark.parametrize("market_label", ["A股", "A 股", "Ａ　股"])
def test_heatmap_screen_with_pasted_spacing(market_label):
    plan = ra._screen_plan(f"当前 {market_label}涨幅超过 3% 或跌幅超过 3% 的股票有哪些？", "us")
    assert (plan.markets, plan.field, plan.op, plan.value) == (["cn"], "abs_change_pct", "gt", 3)


def test_revenue_on_rule_fallback(monkeypatch, api_request):
    async def plan(*args):
        return ra.Plan(kind="fundamentals", markets=["cn"], symbol="sh688256", name="寒武纪")
    async def fallback(question, candidate):
        return candidate, "模型暂不可用，使用完整的确定性规则计划。"
    async def data(*args):
        return {"items": [{"label":"营业总收入", "unit":"元", "value":9526401914.25,
                           "period":"2026-09-30", "period_label":"2026年前三季度", "source":"东方财富·财务报表"}],
                "warning":"", "source":"东方财富", "url":"https://data.eastmoney.com/"}
    monkeypatch.setattr(ra, "_company_plan", plan)
    monkeypatch.setattr(ra, "_model_plan", fallback)
    monkeypatch.setattr(ra, "get_fundamentals", data)
    result = run(ra.ask(api_request, ra.ResearchQuestion(question="查一下寒武纪最新营收", market="cn")))
    assert "2026年前三季度" in result["answer"] and "95.26 亿元" in result["answer"]
    assert not result["warning"] and result["parser"] == "rules"


@pytest.mark.parametrize(
    "question",
    ["现在价格多少", "当前涨幅", "MACD怎么样", "帮我看均线", "当前报价"],
)
def test_legacy_assistant_passthrough(api_request, question):
    result = run(ra.ask(api_request, ra.ResearchQuestion(question=question, market="cn")))
    assert result["handled"] is False


def test_body_and_plan_reject_extra_fields():
    with pytest.raises(ValidationError):
        ra.ResearchQuestion(question="新闻", api_key="secret")
    with pytest.raises(ValidationError):
        ra.ResearchQuestion(question="新闻", market=123)
    with pytest.raises(ValidationError):
        ra.Plan(kind="screen", markets=["hk"])
    with pytest.raises(ValidationError):
        ra.Plan(kind="screen", markets=["cn"], url="https://example.org")
    assert any(route.path == "/api/research/ask" for route in ra.router.routes)


def test_screen_uses_existing_contract_and_preserves_metadata(monkeypatch, api_request):
    captured = []

    async def screen(req, spec):
        captured.append((req, spec))
        return {
            "rows": [{
                "symbol": "600519", "name": "贵州茅台", "market": "cn",
                "price": 10, "unit": "元", "change_pct": -3,
                "basis": "previous_close", "source_time": "2026-01-01T07:00:00Z",
                "source": "official",
            }],
            "total": 1, "coverage": {"cn": {"available": 1}},
            "warning": "部分停牌证券缺失",
        }

    monkeypatch.setattr(ra, "run_screen", screen)
    result = run(ra.ask(
        api_request, ra.ResearchQuestion(question="筛选A股涨跌幅<=-3%")
    ))
    assert result["handled"] is True
    assert captured[0][0] is api_request
    assert isinstance(captured[0][1], ra.ScreenQuery)
    assert captured[0][1].markets == ["cn"]
    assert result["rows"][0]["change_pct"] == -3
    assert result["rows"][0]["source_time"] == "2026-01-01T07:00:00Z"
    assert result["coverage"] == {"cn": {"available": 1}}
    assert result["warning"] == "部分停牌证券缺失"
    assert result["total"] == result["returned"] == 1
    assert result["sources"] == ["official"]
    assert "reason" in result["rows"][0]


def test_strict_boundary_and_bad_provider_result_rejected(monkeypatch, api_request):
    async def screen(req, spec):
        return {
            "rows": [{"symbol": "x", "market": "cn", "price": 10}],
            "total": 1,
        }

    monkeypatch.setattr(ra, "run_screen", screen)
    result = run(ra.ask(
        api_request, ra.ResearchQuestion(question="筛选A股价格>10元")
    ))
    assert result["handled"] is True
    assert not result["rows"]
    assert "不符合条件" in result["warning"]


def test_decimal_boundaries_and_absolute_value():
    plan = ra._screen_plan("筛选A股涨跌幅绝对值>=3%", "")
    assert ra._satisfies({"change_pct": "-3"}, plan)
    assert not ra._satisfies({"change_pct": "-2.999999"}, plan)
    assert not ra._satisfies({"change_pct": "NaN"}, plan)
    assert not ra._satisfies({"change_pct": None}, plan)


def test_missing_fields_are_not_invented(monkeypatch, api_request):
    async def screen(req, spec):
        return {
            "rows": [{"symbol": "x", "name": "X", "market": "cn", "price": 11}],
            "total": 1, "coverage": {"missing": 4},
        }

    monkeypatch.setattr(ra, "run_screen", screen)
    result = run(ra.ask(
        api_request, ra.ResearchQuestion(question="筛选A股价格>10")
    ))
    assert result["rows"][0]["source_time"] is None
    assert result["rows"][0]["basis"] is None
    assert result["rows"][0]["unit"] is None
    assert "source_time" in result["missing"][0]["fields"]


def test_mixed_condition_and_replay_do_not_call_tools(monkeypatch, api_request):
    async def forbidden(*args, **kwargs):
        pytest.fail("Unsupported or historical question must not execute tools")

    monkeypatch.setattr(ra, "run_screen", forbidden)
    for question in (
        "筛选A股价格>10且市盈率<20",
        "回放筛选A股价格>10",
        "截至2024年筛选A股价格>10",
    ):
        result = run(ra.ask(api_request, ra.ResearchQuestion(question=question)))
        assert result["handled"] is True
        assert not result["rows"]
        assert result["warning"]


def test_named_current_and_market_news(monkeypatch, api_request, catalogue):
    calls = []

    async def news(req, symbol, name):
        calls.append((req, symbol, name))
        return {
            "items": [{
                "title": "公告", "source": "official",
                "url": "https://example.org/announcement", "date": "2026-01-01",
            }],
            "coverage": {"available": True},
        }

    monkeypatch.setattr(ra, "get_news", news)
    named = run(ra.ask(api_request, ra.ResearchQuestion(
        question="查询苹果新闻", current="sh600519", market="cn", name="贵州茅台",
    )))
    assert calls[-1] == (api_request, "AAPL", "Apple")
    assert named["items"][0]["title"] == "公告"
    assert "https://example.org/announcement" in named["sources"]
    current = run(ra.ask(api_request, ra.ResearchQuestion(
        question="当前公司新闻", current="sh600519", market="cn", name="贵州茅台",
    )))
    assert calls[-1][1:] == ("sh600519", "贵州茅台")
    market = run(ra.ask(api_request, ra.ResearchQuestion(question="美股市场新闻", market="cn")))
    assert calls[-1][1:] == ("", "美股")
    assert named["total"] == current["total"] == market["total"] == 1


def test_fundamentals_calls_two_argument_provider(monkeypatch, api_request, catalogue):
    calls = []

    async def fundamentals(req, symbol):
        calls.append((req, symbol))
        return {"items": [{"metric": "revenue", "value": 100, "period": "2025"}]}

    monkeypatch.setattr(ra, "get_fundamentals", fundamentals)
    result = run(ra.ask(api_request, ra.ResearchQuestion(
        question="微软基本面", current="sh600519", market="cn",
    )))
    assert calls == [(api_request, "MSFT")]
    assert result["items"][0]["period"] == "2025"
    assert result["symbol"] == "MSFT"


@pytest.mark.parametrize(
    "question",
    ["不存在公司新闻", "苹果和不存在公司新闻", "苹果和微软新闻", "1234567新闻"],
)
def test_unknown_or_multiple_company_never_uses_current(
    monkeypatch, api_request, catalogue, question
):
    async def forbidden(*args):
        pytest.fail("Must not guess a company")

    monkeypatch.setattr(ra, "get_news", forbidden)
    result = run(ra.ask(api_request, ra.ResearchQuestion(
        question=question, current="sh600519", market="cn", name="贵州茅台",
    )))
    assert result["handled"] is True
    assert not result["items"]
    assert result["warning"]


def test_ambiguous_alias_rejected(api_request, catalogue):
    catalogue.append({
        "symbol": "OTHER", "name": "Other Apple", "market": "crypto",
        "aliases": {"OTHER", "苹果"},
    })
    result = run(ra.ask(api_request, ra.ResearchQuestion(
        question="苹果新闻", current="sh600519", market="cn",
    )))
    assert "多个标的" in result["warning"]


def test_current_name_mismatch_rejected(api_request, catalogue):
    result = run(ra.ask(api_request, ra.ResearchQuestion(
        question="当前公司新闻", current="sh600519", market="cn", name="苹果",
    )))
    assert "不一致" in result["warning"]


def test_cross_market_quote_uses_named_symbol(monkeypatch, api_request, catalogue):
    calls = []

    async def world(req, market):
        calls.append(market)
        return [{
            "symbol": "AAPL", "name": "Apple", "price": 200, "pct": -1.25,
            "unit": "USD", "basis": "previous_close", "stamp": "provider-time",
        }]

    monkeypatch.setattr(ra, "_world_records", world)
    result = run(ra.ask(api_request, ra.ResearchQuestion(
        question="苹果报价", current="sh600519", market="cn", name="贵州茅台",
    )))
    assert calls == ["us"]
    assert result["rows"][0]["symbol"] == "AAPL"
    assert result["rows"][0]["market"] == "us"
    assert result["rows"][0]["price"] == 200
    assert result["rows"][0]["source_time"] == "provider-time"


def test_same_symbol_quote_remains_legacy(api_request, catalogue):
    result = run(ra.ask(api_request, ra.ResearchQuestion(
        question="贵州茅台股价", current="sh600519", market="cn",
    )))
    assert result["handled"] is False


def test_no_quote_does_not_invent_or_claim_absence(monkeypatch, api_request, catalogue):
    async def world(*args):
        return []

    async def scan(*args, **kwargs):
        return [], {"partial": True}, None, False

    monkeypatch.setattr(ra, "_world_records", world)
    monkeypatch.setattr(ra, "_scan_market", scan)
    result = run(ra.ask(api_request, ra.ResearchQuestion(
        question="比特币报价", current="sh600519", market="cn",
    )))
    assert result["rows"] == []
    assert result["missing"][0]["symbol"] == "BTCUSDT"
    assert "不能据此断言" in result["warning"]


def test_catalogue_js_is_parsed_as_data_and_us_chinese_labels(
    monkeypatch, tmp_path
):
    relay = tmp_path / "relay"
    relay.mkdir()
    module_file = relay / "research_assistant.py"
    module_file.write_text("", encoding="utf-8")
    (tmp_path / "market-universe.js").write_text(
        'window.marketSnapshot = {"rows":[["sh600519","贵州茅台",999]]};',
        encoding="utf-8",
    )
    (relay / "us-screener.json").write_text(
        '{"rows":[{"symbol":"AAPL","name":"Apple"}]}', encoding="utf-8",
    )
    (tmp_path / "us-labels.json").write_text(
        '{"AAPL":["苹果","NASDAQ","","普通股",""]}', encoding="utf-8",
    )
    monkeypatch.setattr(ra, "__file__", str(module_file))
    ra._local_catalogue.cache_clear()
    records = ra._local_catalogue()
    ra._local_catalogue.cache_clear()
    apple = next(row for row in records if row["symbol"] == "AAPL")
    assert "苹果" in apple["aliases"]
    assert any("600519" in row["aliases"] for row in records)
    assert all("price" not in row for row in records)


def test_continuous_futures_are_filtered():
    rows = ra._catalogue_records({
        "rows": [
            {"symbol": "RB0", "name": "螺纹钢主连"},
            {"symbol": "RB2610", "name": "螺纹钢2610"},
        ]
    }, "futures")
    assert [row["symbol"] for row in rows] == ["RB2610"]


def test_model_is_fixed_endpoint_and_strictly_checked(monkeypatch):
    monkeypatch.setenv("EFUNDS_API_KEY", "test-only")
    candidate = ra._screen_plan("筛选A股价格>=10", "")
    calls = []

    class Client:
        def __init__(self, **kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            pass

        async def post(self, url, **kwargs):
            calls.append((url, kwargs))
            return httpx.Response(
                200,
                request=httpx.Request("POST", url),
                json={"choices": [{"message": {
                    "content": json.dumps(candidate.dict())
                }}]},
            )

    monkeypatch.setattr(ra.httpx, "AsyncClient", Client)
    plan, warning = run(ra._model_plan("筛选A股价格>=10", candidate))
    assert plan == candidate
    assert warning is None
    assert calls[0][0] == "https://aigc.efunds.com.cn/v1/chat/completions"
    assert calls[0][1]["json"]["model"] == ra.MODEL
    assert calls[0][1]["headers"]["Authorization"] == "Bearer test-only"


@pytest.mark.parametrize("mutation", ["boundary", "extra", "missing"])
def test_model_cannot_change_boundary_or_add_tools(monkeypatch, mutation):
    monkeypatch.setenv("EFUNDS_API_KEY", "test-only")
    candidate = ra._screen_plan("筛选A股价格>=10", "")
    raw = candidate.dict()
    if mutation == "boundary":
        raw["op"] = "gt"
    elif mutation == "extra":
        raw["url"] = "https://attacker.invalid"
    else:
        raw.pop("offset")

    class Client:
        def __init__(self, **kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            pass

        async def post(self, url, **kwargs):
            return httpx.Response(
                200, request=httpx.Request("POST", url),
                json={"choices": [{"message": {"content": json.dumps(raw)}}]},
            )

    monkeypatch.setattr(ra.httpx, "AsyncClient", Client)
    with pytest.raises(ra.Refusal):
        run(ra._model_plan("筛选A股价格>=10", candidate))


def test_model_timeout_falls_back_without_leaking_key(monkeypatch):
    monkeypatch.setenv("EFUNDS_API_KEY", "never-output-this")
    candidate = ra._screen_plan("筛选A股价格>=10", "")

    class Client:
        def __init__(self, **kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            pass

        async def post(self, *args, **kwargs):
            raise httpx.ReadTimeout("never-output-this")

    monkeypatch.setattr(ra.httpx, "AsyncClient", Client)
    plan, warning = run(ra._model_plan("筛选A股价格>=10", candidate))
    assert plan == candidate
    assert "确定性规则" in warning
    assert "never-output-this" not in warning


def test_rate_limit_before_tool_execution(monkeypatch, api_request):
    async def forbidden(*args):
        pytest.fail("Rate limited api_request must not execute")

    monkeypatch.setattr(ra, "run_screen", forbidden)
    now = ra.monotonic()
    ra._recent.extend([now] * 30)
    result = run(ra.ask(api_request, ra.ResearchQuestion(question="筛选A股价格>10")))
    assert "额度" in result["warning"]


def test_busy_slot_is_bounded_and_no_partial_results(monkeypatch, api_request):
    monkeypatch.setattr(ra, "_slots", asyncio.Semaphore(0))
    result = run(ra.ask(api_request, ra.ResearchQuestion(question="筛选A股价格>10")))
    assert result["handled"] is True
    assert result["rows"] == []
    assert "超时" in result["warning"]


def test_provider_error_is_sanitized(monkeypatch, api_request):
    async def failing(*args):
        raise RuntimeError("Authorization: Bearer do-not-leak")

    monkeypatch.setattr(ra, "run_screen", failing)
    result = run(ra.ask(api_request, ra.ResearchQuestion(question="筛选A股价格>10")))
    assert result["handled"] is True
    assert "do-not-leak" not in json.dumps(result, ensure_ascii=False)
    assert result["rows"] == []
