"""Fetch dated Eastmoney replay snapshots. All monetary amounts are in 亿元."""
import asyncio
import gzip
import json
from collections import OrderedDict
from datetime import date, datetime, timedelta, timezone
from time import monotonic

import httpx
from fastapi import HTTPException
from fastapi.responses import Response

BEIJING = timezone(timedelta(hours=8))
from .replay_format import BASE, TIMES, decode


class ReplayArchive:
    def __init__(self, client):
        self.client = client
        self.cache = OrderedDict()
        self.pending = {}
        self.limit = asyncio.Semaphore(3)

    async def read(self, key, path, convert, ttl):
        hit = self.cache.get(key)
        if hit and hit[0] > monotonic():
            self.cache.move_to_end(key)
            return hit[1]
        async def fetch():
            async with self.limit:
                try:
                    response = await self.client.get(BASE + path, timeout=12)
                    response.raise_for_status()
                    result = response.json()
                    if not result.get("re"):
                        raise ValueError
                    data = convert(result["result"])
                except httpx.HTTPError as exc:
                    raise HTTPException(502, "归档源暂不可用") from exc
                except (KeyError, ValueError, TypeError, AttributeError) as exc:
                    raise HTTPException(404, "该时点尚未归档") from exc
                payload = gzip.compress(json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode(), compresslevel=3)
                self.cache[key] = (monotonic()+ttl, payload)
                while len(self.cache)>96:
                    self.cache.popitem(last=False)
                return payload
        if key not in self.pending:
            task = asyncio.create_task(fetch())
            self.pending[key] = task
            def finished(done):
                self.pending.pop(key, None)
                if not done.cancelled():
                    done.exception()
            task.add_done_callback(finished)
        return await asyncio.shield(self.pending[key])

    async def days(self):
        today = datetime.now(BEIJING).date().isoformat()
        return await self.read("days", "getworkdate", lambda days: [r["date"] for r in days
            if r.get("istrade") and r["date"] <= today], 300)

    async def frame(self, day: date, slot: str):
        now = datetime.now(BEIJING)
        if (slot not in TIMES or day.weekday()>=5 or not 0 <= (now.date()-day).days <= 14 or
                (day==now.date() and slot>now.strftime("%H%M"))):
            raise HTTPException(404, "该时点不可用")
        d = day.isoformat()
        return await self.read((d,slot), f"getquotedata_history/{d}/{slot}",
                               lambda result: decode(d,slot,result["data"]), 86400)


def compressed_json(payload):
    return Response(payload, media_type="application/json", headers={"Content-Encoding":"gzip"})
