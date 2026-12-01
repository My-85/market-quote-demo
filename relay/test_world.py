"""world.py 的单元测试（unittest + httpx.MockTransport，与 test_stream.py 同风格）。

覆盖：腾讯报价字段映射、腾讯 K 线 bar 顺序（close 在第 2 位）、分时折叠检测、
Yahoo 解析、Frankfurter 交叉推导与聚合、board/history 契约、失败保留旧数据、
路由层 404/422。
"""
import unittest
from unittest.mock import AsyncMock
from datetime import datetime, timedelta, timezone
from time import monotonic

import httpx
from fastapi import FastAPI

from .world import (
    FxAdapter,
    UsAdapter,
    WorldHub,
    _aggregate_bars,
    _derive_rate,
    _finalize_bars,
    _ny_localize,
    _parse_tencent_bars,
    _parse_tencent_quote_lines,
    _parse_yahoo,
    router,
)


def _us_line(symbol, price="100.0", prev="98.0", volume="1234567",
             time="2026-11-30 16:00:01"):
    f = [""] * 50
    f[0] = "200"
    f[1] = "苹果"
    f[2] = symbol + ".OQ"
    f[3] = price
    f[4] = prev
    f[5] = prev
    f[6] = volume
    f[30] = time
    f[35] = "USD"
    f[46] = "Apple"
    return f'v_us{symbol}="{"~".join(f)}";\n'


def _fx_line(symbol, price="1.0917", prev="1.0880", time="20261201163819"):
    f = [""] * 22
    f[0] = "310"
    f[1] = "欧元美元"
    f[2] = symbol
    f[3] = price
    f[5] = time
    f[6] = prev
    f[7] = prev
    f[8] = price
    f[9] = prev
    f[12] = "0.0037"
    f[13] = "0.34"
    return f'v_wh{symbol}="{"~".join(f)}";\n'


class ParserTests(unittest.TestCase):
    def test_tencent_us_quote_fields(self):
        q = _parse_tencent_quote_lines(_us_line("AAPL", "354.00", "358.54", "62214861"), fx=False)
        a = q["AAPL"]
        self.assertEqual(a["price"], 354.0)
        self.assertEqual(a["previous"], 358.54)
        self.assertEqual(a["change_pct"], round((354.0 - 358.54) / 358.54 * 100, 2))
        self.assertEqual(a["volume"], 62214861)
        # 美东 16:00:01（11 月 30 日已结束夏令时）=> -05:00
        self.assertEqual(a["source_time"], "2026-11-30T16:00:01-05:00")

    def test_tencent_fx_quote_fields(self):
        q = _parse_tencent_quote_lines(_fx_line("EURUSD"), fx=True)
        e = q["EURUSD"]
        self.assertEqual(e["price"], 1.0917)
        self.assertEqual(e["previous"], 1.0880)
        self.assertEqual(e["change_pct"], round(0.0037 / 1.0880 * 100, 2))
        self.assertIsNone(e["volume"])  # 外汇 OTC 无成交量
        # 北京时间 16:38:19 => UTC 08:38:19
        self.assertEqual(e["source_time"], "2026-12-01T08:38:19+00:00")

    def test_tencent_bars_order_and_collapse(self):
        # 腾讯 bar 顺序 [date, open, CLOSE, high, low, volume]，close 在第 2 位
        raw = [["2026-11-30", "359.05", "354.00", "359.44", "352.11", "62214861"]]
        # 分时：仅拿到「日期」=> 折叠为日线，视为无分时数据
        self.assertEqual(_parse_tencent_bars(raw, True, _ny_localize, False), [])
        daily = _parse_tencent_bars(raw, False, _ny_localize, False)
        b = daily[0]
        self.assertEqual(b["time"], "2026-11-30")
        self.assertEqual((b["open"], b["close"], b["high"], b["low"]),
                         (359.05, 354.00, 359.44, 352.11))
        self.assertEqual(b["volume"], 62214861)
        self.assertIsNone(_parse_tencent_bars(raw, False, _ny_localize, True)[0]["volume"])

    def test_yahoo_parse(self):
        tz = timezone(-timedelta(hours=5))
        dt = datetime(2025, 11, 30, 16, 0, 1, tzinfo=tz)
        ts = int(dt.timestamp())
        ts2 = int((dt + timedelta(days=1)).timestamp())
        payload = {
            "chart": {"result": [{
                "meta": {"currency": "USD", "symbol": "AAPL", "regularMarketPrice": 100.5,
                         "chartPreviousClose": 99.0, "regularMarketTime": ts,
                         "regularMarketVolume": 5000000, "gmtoffset": -18000},
                "timestamp": [ts, ts2],
                "indicators": {"quote": [{"open": [99.0, None], "high": [101.0, None],
                                          "low": [98.0, None], "close": [100.5, 101.0],
                                          "volume": [5000000, None]}]},
            }]},
        }
        quote, bars = _parse_yahoo(payload, fx=False)
        self.assertEqual(quote["price"], 100.5)
        self.assertEqual(quote["previous"], 99.0)
        self.assertEqual(quote["volume"], 5000000)
        self.assertEqual(quote["source_time"], dt.isoformat())  # 用 gmtoffset 定位
        self.assertEqual(len(bars), 2)
        self.assertEqual((bars[0]["close"], bars[0]["volume"]), (100.5, 5000000))
        # 缺失 open/high/low 用 close 补齐
        self.assertEqual(bars[1], {"time": (dt + timedelta(days=1)).isoformat(),
                                   "open": 101.0, "high": 101.0, "low": 101.0,
                                   "close": 101.0, "volume": None})
        # 外汇：报价与 K 线 volume 均为 None
        quote_fx, bars_fx = _parse_yahoo(payload, fx=True)
        self.assertIsNone(quote_fx["volume"])
        self.assertTrue(all(b["volume"] is None for b in bars_fx))

    def test_finalize_bars(self):
        bars = [{"time": "2025-11-30T16:00:01-05:00", "open": 1, "high": 2, "low": 0.5,
                 "close": 1.5, "volume": 10}]
        self.assertEqual(_finalize_bars([dict(bars[0])], "1d")[0]["time"], "2025-11-30")
        self.assertEqual(_finalize_bars([dict(bars[0])], "5m")[0]["time"],
                         "2025-11-30T16:00:01-05:00")

    def test_aggregate_bars(self):
        bars = [
            {"time": "2026-10-30", "open": 1.0, "high": 1.2, "low": 0.9, "close": 1.1, "volume": None},
            {"time": "2026-10-31", "open": 1.1, "high": 1.3, "low": 1.0, "close": 1.2, "volume": None},
            {"time": "2026-11-02", "open": 1.2, "high": 1.4, "low": 1.1, "close": 1.3, "volume": None},
        ]
        monthly = _aggregate_bars(bars, "1mo")
        self.assertEqual([b["time"] for b in monthly], ["2026-10-31", "2026-11-02"])
        self.assertEqual(monthly[0]["open"], 1.0)
        self.assertEqual(monthly[0]["high"], 1.3)
        self.assertEqual(monthly[0]["low"], 0.9)
        self.assertEqual(monthly[0]["close"], 1.2)

    def test_derive_rate(self):
        rates = {"USD": 1.10, "JPY": 170.0}
        self.assertEqual(_derive_rate(rates, "EUR", "USD"), 1.10)
        self.assertEqual(_derive_rate(rates, "USD", "JPY"), round(170.0 / 1.10, 6))
        self.assertEqual(_derive_rate(rates, "USD", "EUR"), round(1 / 1.10, 6))


class UsAdapterTests(unittest.IsolatedAsyncioTestCase):
    async def test_board_tencent(self):
        async def provider(request):
            codes = request.url.path.split("=", 1)[1].split(",")
            body = "".join(_us_line(c[2:]) for c in codes)
            return httpx.Response(200, content=body.encode("gb18030"))

        async with httpx.AsyncClient(transport=httpx.MockTransport(provider)) as http:
            adapter = UsAdapter(http)
            adapter.directory.get = AsyncMock(return_value=None)
            board = await adapter.board()
            self.assertEqual(len(board["rows"]), len(adapter.universe))
            self.assertEqual(board["source"], "tencent")
            self.assertIsNone(board["warning"])
            first = board["rows"][0]
            self.assertEqual(first["symbol"], "AAPL")
            self.assertEqual(first["exchange"], "NASDAQ")
            self.assertEqual(first["currency"], "USD")
            self.assertEqual(first["unit"], "share")
            self.assertEqual(first["price"], 100.0)
            self.assertEqual(first["previous"], 98.0)
            self.assertEqual(first["change_pct"], round(2.0 / 98.0 * 100, 2))
            self.assertEqual(first["volume"], 1234567)
            self.assertEqual(first["source_time"], "2026-11-30T16:00:01-05:00")
            brk = next(r for r in board["rows"] if r["symbol"] == "BRK.B")
            self.assertEqual(brk["price"], 100.0)
            self.assertTrue(all(r["price"] is not None for r in board["rows"]))

    async def test_board_retains_old_data_on_failure(self):
        state = {"fail": False}

        async def provider(request):
            if request.url.host == "qt.gtimg.cn":
                if state["fail"]:
                    return httpx.Response(500)
                codes = request.url.path.split("=", 1)[1].split(",")
                body = "".join(_us_line(c[2:]) for c in codes)
                return httpx.Response(200, content=body.encode("gb18030"))
            return httpx.Response(403)  # yahoo 不可用

        async with httpx.AsyncClient(transport=httpx.MockTransport(provider)) as http:
            adapter = UsAdapter(http)
            adapter.directory.get = AsyncMock(return_value=None)
            board = await adapter.board()
            self.assertEqual(board["rows"][0]["price"], 100.0)

            state["fail"] = True
            self.assertFalse(await adapter.refresh_quotes())

            board2 = await adapter.board()  # 不触发重拉，读缓存
            self.assertEqual(board2["rows"][0]["price"], 100.0)  # 保留旧数据
            self.assertEqual(board2["rows"][0]["source_time"], "2026-11-30T16:00:01-05:00")
            self.assertEqual(board2["source"], "tencent")

            adapter._quotes_at = monotonic() - 200  # 模拟超时未刷新
            board3 = await adapter.board()
            self.assertIn("旧数据", board3["warning"])

    async def test_history_validation(self):
        async def provider(request):
            return httpx.Response(403)

        async with httpx.AsyncClient(transport=httpx.MockTransport(provider)) as http:
            adapter = UsAdapter(http)
            adapter.directory.get = AsyncMock(return_value=None)
            from fastapi import HTTPException
            with self.assertRaises(HTTPException):
                await adapter.history("ZZZZZZ", "1d")
            with self.assertRaises(HTTPException):
                await adapter.history("AAPL", "2h")


class FxAdapterTests(unittest.IsolatedAsyncioTestCase):
    async def test_board_tencent(self):
        async def provider(request):
            codes = request.url.path.split("=", 1)[1].split(",")
            body = "".join(_fx_line(c[2:]) for c in codes)
            return httpx.Response(200, content=body.encode("gb18030"))

        async with httpx.AsyncClient(transport=httpx.MockTransport(provider)) as http:
            adapter = FxAdapter(http)
            board = await adapter.board()
            self.assertEqual(len(board["rows"]), len(adapter.universe))
            self.assertEqual(board["source"], "tencent")
            eurusd = next(r for r in board["rows"] if r["symbol"] == "EURUSD")
            self.assertEqual(eurusd["name"], "欧元/美元")
            self.assertEqual(eurusd["exchange"], "OTC")
            self.assertEqual(eurusd["currency"], "USD")
            self.assertEqual(eurusd["unit"], "base")
            self.assertEqual(eurusd["price"], 1.0917)
            self.assertEqual(eurusd["previous"], 1.0880)
            self.assertEqual(eurusd["change_pct"], round(0.0037 / 1.0880 * 100, 2))
            self.assertIsNone(eurusd["volume"])
            self.assertEqual(eurusd["source_time"], "2026-12-01T08:38:19+00:00")
            self.assertTrue(all(r["volume"] is None for r in board["rows"]))

    async def test_history_fx_intraday_unavailable(self):
        async def provider(request):
            return httpx.Response(403)

        async with httpx.AsyncClient(transport=httpx.MockTransport(provider)) as http:
            adapter = FxAdapter(http)
            result = await adapter.history("EURUSD", "5m")
            self.assertEqual(result["bars"], [])  # 无数据 => 空 bars + 警告，不是 500
            self.assertIsNone(result["source"])
            self.assertIn("分时", result["warning"])

    async def test_frankfurter_quote_and_history(self):
        rates = {"USD": 1.0894, "JPY": 173.91, "GBP": 0.84, "CHF": 0.95, "AUD": 1.62,
                 "NZD": 1.75, "CAD": 1.44, "CNY": 7.75, "HKD": 8.47, "SGD": 1.45, "KRW": 1475.0}

        async def provider(request):
            if "/latest" in request.url.path:
                return httpx.Response(200, json={"base": "EUR", "date": "2026-11-30", "rates": rates})
            return httpx.Response(200, json={"rates": {
                "2026-10-30": {"USD": 1.05, "JPY": 170.0},
                "2026-11-27": {"USD": 1.09, "JPY": 173.0},
            }})

        async with httpx.AsyncClient(transport=httpx.MockTransport(provider)) as http:
            adapter = FxAdapter(http)
            quotes = await adapter._quote_frankfurter()
            self.assertEqual(quotes["EURUSD"]["price"], 1.0894)
            self.assertEqual(quotes["USDJPY"]["price"], round(173.91 / 1.0894, 6))
            self.assertEqual(quotes["EURUSD"]["source_time"], "2026-11-30")
            self.assertIsNone(quotes["EURUSD"]["previous"])
            self.assertEqual(set(quotes), {u["symbol"] for u in adapter.universe if all(c in rates or c == "EUR" for c in (u["symbol"][:3], u["symbol"][3:]))})

            bars, source = await adapter._history_frankfurter("EURUSD", "1d")
            self.assertEqual(source, "frankfurter")
            self.assertEqual([b["time"] for b in bars], ["2026-10-30", "2026-11-27"])
            self.assertEqual(bars[-1]["close"], 1.09)
            self.assertIsNone(bars[0]["volume"])

            monthly, _ = await adapter._history_frankfurter("USDJPY", "1mo")
            self.assertEqual([b["time"] for b in monthly], ["2026-10-30", "2026-11-27"])
            self.assertEqual(monthly[0]["close"], round(170.0 / 1.05, 6))
            self.assertEqual(monthly[1]["close"], round(173.0 / 1.09, 6))


class RouterTests(unittest.IsolatedAsyncioTestCase):
    async def test_endpoints(self):
        async def provider(request):
            if request.url.host == "qt.gtimg.cn":
                codes = request.url.path.split("=", 1)[1].split(",")
                body = "".join(_us_line(c[2:]) for c in codes)
                return httpx.Response(200, content=body.encode("gb18030"))
            return httpx.Response(403)

        app = FastAPI()
        app.include_router(router)

        async with httpx.AsyncClient(transport=httpx.MockTransport(provider)) as http:
            hub = WorldHub(http)
            hub.us.directory.get = AsyncMock(return_value=None)
            app.state.world = hub
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(transport=transport, base_url="http://test") as ac:
                r = await ac.get("/api/world/us/board")
                self.assertEqual(r.status_code, 200)
                data = r.json()
                self.assertEqual(data["source"], "tencent")
                self.assertEqual(len(data["rows"]), len(hub.us.universe))

                r2 = await ac.get("/api/world/us/history",
                                  params={"symbol": "AAPL", "period": "1d"})
                self.assertEqual(r2.status_code, 200)
                d2 = r2.json()
                self.assertEqual(d2["bars"], [])
                self.assertIsNone(d2["source"])
                self.assertIsNotNone(d2["warning"])

                r3 = await ac.get("/api/world/us/history",
                                  params={"symbol": "AAPL", "period": "2h"})
                self.assertEqual(r3.status_code, 422)

                r4 = await ac.get("/api/world/xx/board")
                self.assertEqual(r4.status_code, 404)
            await hub.aclose()


if __name__ == "__main__":
    unittest.main()
