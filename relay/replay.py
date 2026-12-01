"""Fetch dated Eastmoney replay snapshots. All monetary amounts are in 亿元."""
import asyncio
import gzip
import json
import math
from collections import OrderedDict
from datetime import date, datetime, timedelta, timezone
from time import monotonic

import httpx
from fastapi import HTTPException
from fastapi.responses import Response

BEIJING = timezone(timedelta(hours=8))
TIMES = ("0930", "1000", "1030", "1100", "1130", "1330", "1400", "1430", "1500")
BASE = "https://quote.eastmoney.com/stockhotmap/api/"


def number(raw, divisor=1):
    try:
        n = float(raw) / divisor
        return n if math.isfinite(n) else None
    except (ValueError, TypeError):
        return None


def decode(day, slot, archive):
    actual = archive.get("time")
    if archive.get("date") != day.replace("-", "") or not (
        actual == slot or (slot, actual) == ("0930", "0931")
    ):
        raise ValueError("日期或时点不匹配")
    quotes = {}
    for line in archive.get("data", []):
        fields = line.split("|")
        if len(fields) < 17:
            continue
        market, code = fields[:2]
        if len(code) != 6 or not code.isascii() or not code.isdigit() or market not in ("0", "1"):
            continue
        symbol = ("sh" if market == "1" else "bj" if code.startswith(("4","8","92")) else "sz") + code
        price, pct = number(fields[16], 1000), number(fields[2])
        if not price or price <= 0 or pct is None:
            continue
        cap, total, amount = number(fields[3], 100), number(fields[4], 100), number(fields[15], 1e8)
        quotes[symbol] = [price, pct, cap if cap and cap > 0 else None,
                          total if total and total > 0 else None, amount if amount is not None and amount >= 0 else None]
    if not quotes:
        raise ValueError("时点尚无有效快照")
    return {"actual": actual[:2] + ":" + actual[2:], "quotes": quotes}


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
