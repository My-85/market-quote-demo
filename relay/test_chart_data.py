"""Tests for the whitelisted chart upstream adapter (chart_data.py).

Covers:
- whitelist / validation (rejected securities and out-of-range parameters),
- mocked-upstream request/response for each endpoint family,
- live (real HTTP) smoke tests for at least one stock and one futures contract.

Run from the ``github-pages`` directory (the relay lives in a namespace package):
    python -m unittest relay.test_chart_data
"""
import asyncio
from unittest import IsolatedAsyncioTestCase

import httpx
from fastapi import FastAPI

from .chart_data import _ChartState, _TTLCache, _strip_jsonp, router


def make_mock_app(handler):
    async def send(request):
        return await handler(request)

    app = FastAPI()
    app.include_router(router)
    state = object.__new__(_ChartState)
    state.client = httpx.AsyncClient(transport=httpx.MockTransport(send))
    state.cache = _TTLCache()
    state.sem = asyncio.Semaphore(4)
    app.state._chart_data = state
    return app


def live_app():
    app = FastAPI()
    app.include_router(router)
    return app


async def _get(app, path):
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        return await client.get(path)


async def _post(app, path, json):
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        return await client.post(path, json=json)


class ChartValidationTests(IsolatedAsyncioTestCase):
    async def test_strip_jsonp(self):
        self.assertEqual(_strip_jsonp('var __chart=[{"a":1}];'), [{"a": 1}])
        self.assertEqual(_strip_jsonp('  __x=({"b":[1,2]});  '), {"b": [1, 2]})
        with self.assertRaises(ValueError):
            _strip_jsonp("no json here")

    async def test_quote_rejects_bad_symbol(self):
        calls = []

        async def handler(request):
            calls.append(str(request.url))
            return httpx.Response(200, text="")

        app = make_mock_app(handler)
        response = await _get(app, "/api/chart/quote/123456")
        self.assertEqual(response.status_code, 422)
        self.assertEqual(calls, [])

    async def test_quote_passes_gb18030_text_through(self):
        body = 'v_sh600519="1~贵州茅台~600519~1500.00~0.00~";'.encode("gb18030")

        async def handler(request):
            self.assertIn("qt.gtimg.cn/q=sh600519", str(request.url))
            return httpx.Response(200, content=body)

        app = make_mock_app(handler)
        response = await _get(app, "/api/chart/quote/sh600519")
        self.assertEqual(response.status_code, 200)
        self.assertIn('v_sh600519="', response.json()["text"])
        self.assertIn("贵州茅台", response.json()["text"])

    async def test_bulk_quotes_dedupe_and_reject(self):
        calls = []

        async def handler(request):
            calls.append(str(request.url))
            return httpx.Response(200, content=b'v_sh600519="a";\nv_sz000001="b";')

        app = make_mock_app(handler)

        bad = await _post(app, "/api/chart/quotes", {"symbols": ["sh600519", "hack"]})
        self.assertEqual(bad.status_code, 422)
        self.assertEqual(calls, [])

        ok = await _post(app, "/api/chart/quotes",
                         {"symbols": ["sh600519", "sz000001", "sh600519"]})
        self.assertEqual(ok.status_code, 200)
        self.assertEqual(len(calls), 1)
        self.assertIn("q=sh600519,sz000001", calls[0])
        self.assertNotIn("sh600519,sz000001,sh600519", calls[0])

    async def test_kline_extracts_symbol_object(self):
        async def handler(request):
            self.assertIn("fqkline/get", str(request.url))
            return httpx.Response(200, json={
                "code": 0, "msg": "",
                "data": {"sh600519": {"day": [["2024-01-02", "1", "2", "3", "4", "5"]], "qt": {}}},
            })

        app = make_mock_app(handler)
        response = await _get(app, "/api/chart/kline/sh600519?period=week&limit=100")
        self.assertEqual(response.status_code, 200)
        self.assertIn("day", response.json())
        self.assertNotIn("sh600519", response.json())

    async def test_minute_extracts_symbol_object(self):
        async def handler(request):
            return httpx.Response(200, json={
                "code": 0, "msg": "",
                "data": {"sz000001": {"data": {"date": "20240102", "data": ["0930 10.0 100"]}, "qt": {}}},
            })

        app = make_mock_app(handler)
        response = await _get(app, "/api/chart/minute/sz000001")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["data"]["date"], "20240102")

    async def test_futures_validation_and_type(self):
        calls = []

        async def handler(request):
            calls.append(str(request.url))
            return httpx.Response(200, text='var __chart=[{"d":"2024-01-02 09:31:00"}];')

        app = make_mock_app(handler)

        for bad in ("/api/chart/futures/minutes/XX9999",
                    "/api/chart/futures/minutes/IF2612?type=99",
                    "/api/chart/futures/unknown/IF2612"):
            self.assertEqual((await _get(app, bad)).status_code, 422, bad)
        self.assertEqual(calls, [])

        ok = await _get(app, "/api/chart/futures/minutes/RB2601?type=5")
        self.assertEqual(ok.status_code, 200)
        self.assertIsInstance(ok.json(), list)
        self.assertIn("getFewMinLine", calls[0])
        self.assertIn("symbol=RB2601", calls[0])
        self.assertIn("type=5", calls[0])

        bars = await _get(app, "/api/chart/futures/bars/AU2612")
        self.assertEqual(bars.status_code, 200)
        self.assertIn("getDailyKLine", calls[1])
        self.assertNotIn("type=", calls[1])

    async def test_eastmoney_kline_and_trends(self):
        async def handler(request):
            if "kline/get" in str(request.url):
                return httpx.Response(200, json={"rc": 0, "data": {"code": "600519", "klines": ["2024-01-02,1,2,3,4"]}})
            return httpx.Response(200, json={"rc": 0, "data": {"code": "600519", "trends": ["2024-01-02 09:30,10.0"]}})

        app = make_mock_app(handler)
        kline = await _get(app, "/api/chart/eastmoney/kline?secid=1.600519&klt=101&lmt=30")
        self.assertEqual(kline.status_code, 200)
        self.assertIn("klines", kline.json())

        trends = await _get(app, "/api/chart/eastmoney/trends?secid=1.600519&ndays=1")
        self.assertEqual(trends.status_code, 200)
        self.assertIn("trends", trends.json())

        bad = await _get(app, "/api/chart/eastmoney/kline?secid=9.600519")
        self.assertEqual(bad.status_code, 422)

    async def test_futures_market_flat_rows(self):
        async def handler(request):
            market = int(request.url.path.rsplit("/", 1)[1])
            return httpx.Response(200, json={
                "total": 1,
                "list": [{"dm": "IF2612", "sc": market, "name": "合约"}],
            })

        app = make_mock_app(handler)
        response = await _get(app, "/api/chart/futures-market")
        self.assertEqual(response.status_code, 200)
        rows = response.json()
        self.assertEqual(len(rows), 6)
        self.assertEqual({row["sc"] for row in rows}, {8, 113, 114, 115, 142, 225})


class ChartLiveTests(IsolatedAsyncioTestCase):
    """Real upstream smoke tests: one A-share quote and one futures kline."""

    async def test_live_stock_quote(self):
        app = live_app()
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            response = await client.get("/api/chart/quote/sh600519")
        state = getattr(app.state, "_chart_data", None)
        if state is not None:
            await state.client.aclose()
        self.assertEqual(response.status_code, 200)
        text = response.json()["text"]
        self.assertIn('v_sh600519="', text)

    async def test_live_futures_bars(self):
        app = live_app()
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            response = await client.get("/api/chart/futures/bars/AU2612")
        state = getattr(app.state, "_chart_data", None)
        if state is not None:
            await state.client.aclose()
        self.assertEqual(response.status_code, 200)
        rows = response.json()
        self.assertIsInstance(rows, list)
        self.assertTrue(rows, "expected non-empty futures daily bars")
