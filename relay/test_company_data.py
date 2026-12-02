"""Offline targeted tests: python -m unittest discover -s github-pages/relay \
-p test_company_data.py -v

These tests never contact upstream services. They do not establish live
upstream availability.
"""
import asyncio
import json
from contextlib import closing
import sqlite3
import tempfile
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from relay import company_data as cd


def article(identifier, symbols, day="2025-01-02", title=None):
    published, stamp = cd._date(day)
    return {
        "id": identifier, "title": title or identifier,
        "url": f"https://example.org/{identifier}",
        "source": "fixture", "published_at": published,
        "sort_time": stamp, "symbols": symbols,
    }


class CompanyDataTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.path = Path(self.temp.name) / "research.db"

        async def deny_network(url, params):
            raise AssertionError(f"Unexpected upstream request: {url}")

        self.service = cd._Service(self.path, fetch=deny_network)
        self.app = SimpleNamespace(state=SimpleNamespace(company_data=self.service))

    async def asyncTearDown(self):
        await self.service.close()
        self.temp.cleanup()

    def request(self, **query):
        return SimpleNamespace(app=self.app, query=query)

    def test_symbol_normalization_and_validation(self):
        for incoming, expected in (
            ("600519", "sh600519"), ("600519.SH", "sh600519"),
            ("600519.SS", "sh600519"), ("SZ000001", "sz000001"),
            ("430047.BJ", "bj430047"), ("920002", "bj920002"),
            ("usAAPL", "AAPL"), ("US:AAPL", "AAPL"),
            ("BRK.B", "BRK.B"), ("USNA", "USNA"),
        ):
            self.assertEqual(cd._symbol(incoming), expected)
        for invalid in ("../../secret", "sz600519", "900901", "123456", "IF主连"):
            with self.assertRaises(ValueError):
                cd._symbol(invalid)

    def test_dates_never_use_current_time(self):
        self.assertEqual(cd._date(None), ("", 0))
        self.assertEqual(cd._date("not-a-date"), ("", 0))
        self.assertEqual(cd._date("2025-01-02")[0], "2025-01-02")
        self.assertTrue(cd._date("Thu, 02 Jan 2025 10:00:00 GMT")[0].startswith(
            "2025-01-02T10:00:00"
        ))

    def test_many_to_many_dedup_and_ten_item_retention(self):
        symbols = ["sh600519", "sz000001"]
        rows = [
            article(f"em:{i}", symbols, f"2025-01-{i + 1:02}")
            for i in range(15)
        ]
        self.service._ingest(rows)
        self.service._ingest(rows)
        for symbol in symbols:
            self.assertEqual(len(self.service._news_rows(symbol)), 10)
        count = self.service._db(
            lambda c: c.execute("SELECT count(*) FROM cd_news").fetchone()[0]
        )
        links = self.service._db(
            lambda c: c.execute("SELECT count(*) FROM cd_links").fetchone()[0]
        )
        self.assertEqual(count, 10)
        self.assertEqual(links, 20)
        self.assertEqual(self.service._news_rows(symbols[0])[0]["title"], "em:14")

    def test_short_connections_wal_and_namespace(self):
        self.service._put("example", {"ok": True})
        self.assertEqual(self.service._get("example"), {"ok": True})
        with closing(sqlite3.connect(self.path)) as connection, connection:
            self.assertEqual(
                connection.execute("PRAGMA journal_mode").fetchone()[0], "wal"
            )
            connection.execute("CREATE TABLE host_owned(value TEXT)")
        self.service._ingest([article("one", ["AAPL"])])
        self.assertTrue(self.service._db(lambda c: c.execute(
            "SELECT name FROM sqlite_master WHERE name='host_owned'"
        ).fetchone()))

    async def test_real_announcement_shape_and_cross_company_linking(self):
        payload = {"success": True, "data": {"list": [{
            "art_code": "AN202501020001",
            "title": "董事会决议公告",
            "notice_date": "2025-01-02",
            "codes": [
                {"stock_code": "600519"}, {"stock_code": "000001"},
                {"stock_code": "600519"},
            ],
        }]}}
        self.service._json = AsyncMock(return_value=payload)
        rows, count = await self.service._announcements()
        self.assertEqual(count, 1)
        self.assertEqual(rows[0]["symbols"], ["sh600519", "sz000001"])
        self.assertEqual(rows[0]["published_at"], "2025-01-02")
        self.assertIn("AN202501020001.html", rows[0]["url"])

    async def test_rss_missing_date_and_url_dedup(self):
        xml = """<rss><channel>
          <item><title>真实标题</title>
            <link>https://example.org/news?utm_source=x</link>
            <source>实际媒体</source></item>
          <item><title>真实标题</title>
            <link>https://example.org/news</link></item>
        </channel></rss>"""
        self.service._text = AsyncMock(return_value=xml)
        rows, warning = await self.service._rss("AAPL", "Apple")
        self.assertFalse(warning)
        self.assertEqual(rows[0]["published_at"], "")
        self.assertEqual(rows[0]["id"], rows[1]["id"])
        self.service._ingest(rows)
        self.assertEqual(len(self.service._news_rows("AAPL")), 1)

    async def test_request_merging_and_cancellation_isolation(self):
        gate = asyncio.Event()
        entered = asyncio.Event()
        calls = 0

        async def rss(symbol, name):
            nonlocal calls
            calls += 1
            entered.set()
            await gate.wait()
            return [article("shared", [symbol])], ""

        self.service._rss = rss
        tasks = [
            asyncio.create_task(self.service.news("AAPL", "Apple"))
            for _ in range(30)
        ]
        await entered.wait()
        tasks[0].cancel()
        gate.set()
        results = await asyncio.gather(*tasks, return_exceptions=True)
        self.assertIsInstance(results[0], asyncio.CancelledError)
        self.assertEqual(calls, 1)
        self.assertTrue(all(r["items"] for r in results[1:]))

    async def test_news_failure_preserves_cache_and_backs_off(self):
        self.service._ingest([article("old", ["AAPL"])])
        self.service._rss = AsyncMock(side_effect=cd._UpstreamError("offline"))
        first = await self.service.news("AAPL")
        second = await self.service.news("AAPL")
        self.assertEqual(first["items"], second["items"])
        self.assertEqual(first["items"][0]["title"], "old")
        self.assertIn("保留", first["warning"])
        self.assertEqual(self.service._rss.await_count, 1)

    async def test_market_endpoint_has_no_company_association(self):
        self.service._rss = AsyncMock(return_value=(
            [article("market", [cd._MARKET])], ""
        ))
        body = await cd.get_news(self.request())
        self.assertIn("items", body)
        with self.assertRaises(cd.HTTPException):
            await cd.get_fundamentals(self.request(), "")
        with self.assertRaises(cd.HTTPException):
            await cd.get_news(self.request(), "../../x")

        entered = asyncio.Event()

        async def background():
            entered.set()
            await asyncio.Event().wait()

        self.service._run = background
        await cd.start_company_data(self.app)
        worker = self.service.worker
        await entered.wait()
        await cd.start_company_data(self.app)
        self.assertIs(self.service.worker, worker)
        await cd.stop_company_data(self.app)
        self.assertTrue(worker.cancelled())
        self.assertTrue(self.service.closed)


if __name__ == "__main__":
    unittest.main()
