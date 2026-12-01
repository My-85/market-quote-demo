import asyncio
import json
import unittest

import httpx

from .stream import HeatmapHub


class FanoutTests(unittest.IsolatedAsyncioTestCase):
    async def test_one_poll_many_subscribers_and_slow_reader_recovery(self):
        symbols = [f"sz{i:06d}" for i in range(500)]
        calls = []

        async def provider(request):
            batch = request.url.path.split("=")[1].split(",")
            calls.append(batch)
            await asyncio.sleep(0)
            lines = []
            for symbol in batch:
                f = [""] * 46
                f[1], f[2], f[3] = "股票", symbol[2:], "50"
                f[30], f[32], f[37], f[44] = "20261201103000", "1", "10000", "100"
                lines.append(f'v_{symbol}="{"~".join(f)}";')
            return httpx.Response(200, content="".join(lines).encode("gb18030"))

        def packet(event):
            return json.loads(event.split(b"data: ", 1)[1])

        async with httpx.AsyncClient(transport=httpx.MockTransport(provider)) as http:
            hub = HeatmapHub(symbols, http)
            streams = [hub.events() for _ in range(100)]
            try:
                initial = await asyncio.gather(*(anext(s) for s in streams))
                self.assertEqual(len(calls), 3)
                self.assertTrue(all(e is initial[0] for e in initial))
                first = packet(initial[0])
                self.assertEqual(first["status"]["received"], len(symbols))
                q = first["quotes"][0]
                self.assertEqual((q["cap"], q["amount"]), (100, 1))
                for second in (1, 2, 3):
                    quote = dict(q, stamp=f"2026-12-01 10:30:0{second}", price=50+second)
                    hub._publish_round({q["id"]: quote})
                    delta = packet(await anext(streams[0]))
                    self.assertEqual(delta["quotes"], [quote])
                skipped = await anext(streams[-1])
                self.assertTrue(skipped.startswith(b"event: snapshot"))
                self.assertEqual(len(packet(skipped)["quotes"]), len(symbols))
                hub._publish_round({q["id"]: q})
                older = packet(await anext(streams[0]))
                self.assertEqual(older["quotes"], [])
                self.assertEqual(older["status"]["retained"], 1)
                self.assertEqual(len(older["status"]["missing"]), len(symbols)-1)
            finally:
                await asyncio.gather(*(s.aclose() for s in streams))
                await hub.aclose()
