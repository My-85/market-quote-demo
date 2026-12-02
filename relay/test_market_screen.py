"""专项回归：python -m unittest discover -s github-pages/relay -p test_market_screen.py"""
import asyncio
import importlib.util
import json
import os
from contextlib import closing
import sqlite3
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import ValidationError

from relay import market_screen as screen


def query(**changes):
    values = {
        "markets": ["crypto"], "field": "price", "op": "gt",
        "value": 10, "limit": 100, "offset": 0,
    }
    values.update(changes)
    return screen.ScreenQuery(**values)


def row(symbol="BTCUSD", **changes):
    value = {
        "symbol": symbol, "name": symbol, "market": "crypto",
        "price": 20.0, "unit": "USD/coin", "change_pct": -3.0,
        "basis": "prev_close",
        "source_time": datetime.now(timezone.utc).isoformat(), "reason": None,
    }
    value.update(changes)
    return value


def snapshot(rows, expected=None):
    return {
        "rows": rows, "expected": len(rows) if expected is None else expected,
        "scope": "test source", "warning": [],
    }


class QueryTests(unittest.TestCase):
    def test_strict_validation(self):
        invalid = [
            {"markets": "cn"}, {"markets": ("cn",)}, {"markets": []},
            {"markets": ["cn", "cn"]}, {"markets": ["CN"]},
            {"markets": [1]}, {"field": "volume"}, {"op": "eq"},
            {"value": "10"}, {"value": True}, {"value": float("nan")},
            {"value": float("inf")}, {"limit": True}, {"limit": "10"},
            {"limit": 0}, {"limit": 1001}, {"offset": -1},
            {"offset": 1.0}, {"basis": "yesterday"},
            {"unit": 1}, {"unit": ""}, {"unit": " USD"},
            {"unexpected": 1},
        ]
        for changes in invalid:
            with self.subTest(changes=changes), self.assertRaises(ValidationError):
                query(**changes)

    def test_finite_int_and_float(self):
        self.assertEqual(query(value=1).value, 1)
        self.assertEqual(query(value=1.25).value, 1.25)

    def test_explicit_basis(self):
        raw = {"symbol": "X", "price": 110, "pct": 99}
        self.assertIsNone(screen._normalize(raw, "us")["change_pct"])
        normalized = screen._normalize({**raw, "prev_close": 100}, "us")
        self.assertAlmostEqual(normalized["change_pct"], 10)
        self.assertEqual(normalized["basis"], "prev_close")
        futures = screen._normalize(
            {**raw, "prevSettlement": 100, "prev": 80}, "futures"
        )
        self.assertAlmostEqual(futures["change_pct"], 10)
        self.assertEqual(futures["basis"], "prev_settlement")

    def test_time_policy(self):
        utc = timezone.utc
        monday = datetime(2026, 6, 8, 2, 0, tzinfo=utc)  # 上海周一10点
        friday = datetime(2026, 6, 5, 7, 0, tzinfo=utc)
        self.assertIsNotNone(screen._freshness(friday, "cn", monday))
        saturday = datetime(2026, 6, 6, 4, 0, tzinfo=utc)
        self.assertIsNone(screen._freshness(friday, "cn", saturday))
        self.assertIsNotNone(screen._freshness(None, "us", monday))
        self.assertIsNone(screen._timestamp("2026-06-08T10:00:00", "us"))
        self.assertIsNotNone(screen._timestamp("20260608100000", "cn"))
        self.assertIsNotNone(
            screen._freshness(monday + timedelta(hours=1), "crypto", monday)
        )


class ScreenTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.db = str(Path(self.temp.name) / "research.db")
        self.env = patch.dict(os.environ, {"MARKET_RESEARCH_DB": self.db})
        self.env.start()
        self.request = SimpleNamespace(app=SimpleNamespace())
        screen._STATES.clear()

    async def asyncTearDown(self):
        self.env.stop()
        self.temp.cleanup()
        screen._STATES.clear()

    async def run_rows(self, rows, **changes):
        with patch.object(screen, "_load_market", AsyncMock(return_value=snapshot(rows))):
            return await screen.run_screen(self.request, query(**changes))

    async def test_total_before_pagination_and_full_archive(self):
        result = await self.run_rows(
            [row("C"), row("A"), row("B")], limit=1, offset=1
        )
        self.assertEqual(result["total"], 3)
        self.assertEqual(result["rows"][0]["symbol"], "B")
        with closing(sqlite3.connect(self.db)) as db, db:
            payload = json.loads(db.execute(
                "SELECT payload FROM market_screen_snapshots"
            ).fetchone()[0])
        self.assertEqual(len(payload["rows"]), 3)

    async def test_all_comparators(self):
        for op, value, expected in [
            ("gt", 20, 0), ("gte", 20, 1), ("lt", 20, 0), ("lte", 20, 1)
        ]:
            result = await self.run_rows([row()], op=op, value=value)
            self.assertEqual(result["total"], expected)

    async def test_absolute_change_and_basis_filter(self):
        rows = [
            row("A"), row("B", basis="reference", change_pct=-5),
            row("C", basis=None, change_pct=100),
        ]
        result = await self.run_rows(
            rows, field="abs_change_pct", value=2, basis="prev_close"
        )
        self.assertEqual([r["symbol"] for r in result["rows"]], ["A"])
        self.assertEqual(result["coverage"]["crypto"]["missing_basis"], 1)

    async def test_unit_groups_without_conversion(self):
        result = await self.run_rows([
            row("A"), row("B", unit="EUR/coin"), row("C", unit=None)
        ])
        self.assertEqual(result["total"], 2)
        self.assertEqual(len(result["groups"]), 2)
        self.assertEqual(result["coverage"]["crypto"]["missing_unit"], 1)
        filtered = await screen.run_screen(self.request, query(unit="USD/coin"))
        self.assertEqual([r["symbol"] for r in filtered["rows"]], ["A"])

    async def test_stale_missing_and_duplicate_excluded(self):
        old = (datetime.now(timezone.utc) - timedelta(days=7)).isoformat()
        rows = [
            row("A"), row("A"), row("OLD", source_time=old),
            row("NO_TIME", source_time=None), row("NO_PRICE", price=None),
        ]
        result = await self.run_rows(rows)
        self.assertEqual(result["total"], 1)
        coverage = result["coverage"]["crypto"]
        self.assertEqual(coverage["duplicates"], 1)
        self.assertEqual(coverage["stale_or_undated"], 2)
        self.assertEqual(coverage["missing_price"], 1)

    async def test_archive_never_used_on_failure(self):
        await self.run_rows([row()])
        screen._state(self.request)["cache"].clear()
        with patch.object(
            screen, "_load_market", AsyncMock(side_effect=RuntimeError("offline"))
        ):
            result = await screen.run_screen(self.request, query())
        self.assertEqual(result["total"], 0)
        self.assertEqual(result["coverage"]["crypto"]["status"], "failed")
        self.assertTrue(any("归档" in w for w in result["warning"]))
        with closing(sqlite3.connect(self.db)) as db, db:
            self.assertEqual(db.execute(
                "SELECT COUNT(*) FROM market_screen_snapshots"
            ).fetchone()[0], 2)

    async def test_cache_singleflight_and_per_market(self):
        loader = AsyncMock(return_value=snapshot([row()]))
        with patch.object(screen, "_load_market", loader):
            results = await asyncio.gather(*[
                screen.run_screen(self.request, query()) for _ in range(8)
            ])
            await screen.run_screen(self.request, query(markets=["fx"]))
        self.assertEqual(loader.await_count, 2)
        self.assertTrue(all(r["total"] == 1 for r in results))

    async def test_bounded_market_concurrency(self):
        active = maximum = 0

        async def load(request, market):
            nonlocal active, maximum
            active += 1
            maximum = max(maximum, active)
            try:
                await asyncio.sleep(0.01)
                return snapshot([])
            finally:
                active -= 1

        with patch.object(screen, "_load_market", load):
            await screen.run_screen(
                self.request, query(markets=list(screen.MARKETS))
            )
        self.assertLessEqual(maximum, 3)
        self.assertEqual(active, 0)

    async def test_cancellation_not_cached_as_failure(self):
        with patch.object(
            screen, "_load_market", AsyncMock(side_effect=asyncio.CancelledError)
        ):
            with self.assertRaises(asyncio.CancelledError):
                await screen._snapshot(self.request, "crypto")
        self.assertNotIn("crypto", screen._state(self.request)["cache"])

    async def test_source_adapters(self):
        directory = [{"symbol": "sh600000", "name": "浦发银行"}]
        collect = AsyncMock(return_value={
            "sh600000": {
                "id": "sh600000", "name": "source", "price": 10,
                "pct": 1, "stamp": "20260608100000",
            }
        })
        heat = SimpleNamespace(ids=("sh600000",), _collect=collect)
        client = object()
        world = SimpleNamespace(
            _get_world=AsyncMock(return_value=SimpleNamespace(client=client)),
            _adapter_for=lambda hub, market: SimpleNamespace(
                board=AsyncMock(return_value={"rows":[
                    {"symbol": "AAPL", "price": 200, "prev_close": 190,
                     "source_time": "2026-06-08T14:00:00Z"}
                ]})
            ),
        )
        stream = SimpleNamespace(
            market_ids=lambda: ("sh600000",),
            HeatmapHub=lambda ids, http: heat,
        )
        modules = {"stream": stream, "world": world}
        with patch.object(screen, "_module", side_effect=lambda name: modules[name]):
            with patch.object(screen, "_json_directory", return_value=directory):
                cn = await screen._load_cn(self.request)
            self.assertEqual(cn["rows"][0]["name"], "浦发银行")
            self.assertEqual(cn["rows"][0]["basis"], "prev_close")
            collect.assert_awaited_once_with(heat.ids)
            with patch.object(screen, "_json_directory", return_value=[
                {"symbol": "AAPL", "name": "苹果"}
            ]):
                us = await screen._load_world(self.request, "us")
            self.assertEqual(us["rows"][0]["basis"], "prev_close")
            self.assertEqual(us["expected"], 1)

    async def test_futures_month_contracts_and_six_exchanges(self):
        raw = [
            {"f13": exchange, "f12": "AU2608", "f14": "黄金",
             "f2": 110, "f28": 100, "f124": 1780884000,
             "unit": "CNY/gram"}
            for exchange in screen.EXCHANGES
        ]
        raw.extend([
            {"f13": 113, "f12": "AU0", "f2": 100},
            {"f13": 114, "f12": "M8888", "f2": 100},
            {"f13": 115, "f12": "MA2613", "f2": 100},
        ])
        chart = SimpleNamespace(chart_futures_market=AsyncMock(
            return_value=SimpleNamespace(body=json.dumps({"rows": raw}).encode())
        ))
        with patch.object(screen, "_module", return_value=chart):
            result = await screen._load_futures(self.request)
        self.assertEqual(len(result["rows"]), 6)
        self.assertEqual(set(result["exchanges"]), set(screen.EXCHANGES.values()))
        self.assertIsNone(result["expected"])
        self.assertTrue(all(r["basis"] == "prev_settlement" for r in result["rows"]))

    async def test_database_failure_is_visible(self):
        with patch.object(screen, "_archive", side_effect=sqlite3.OperationalError):
            result = await self.run_rows([row()])
        self.assertEqual(result["total"], 1)
        self.assertTrue(any("持久化失败" in w for w in result["warning"]))


class EndpointTests(unittest.TestCase):
    def test_post_and_422(self):
        app = FastAPI()
        app.include_router(screen.router)
        with TestClient(app) as client:
            response = client.post("/api/research/screen", json={
                "markets": ["crypto"], "field": "price", "op": "gt", "value": "1"
            })
            self.assertEqual(response.status_code, 422)
            with patch.object(screen, "run_screen", AsyncMock(return_value={
                "rows": [], "total": 0, "coverage": {}, "warning": []
            })) as run:
                response = client.post("/api/research/screen", json={
                    "markets": ["crypto"], "field": "price", "op": "gt", "value": 1
                })
            self.assertEqual(response.status_code, 200)
            run.assert_awaited_once()


if __name__ == "__main__":
    unittest.main()
