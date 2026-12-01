"""Broad US screener snapshot. The provider supplies no per-row trade timestamp."""
import asyncio
import json
import math
import re
import time
from datetime import datetime, timezone
from pathlib import Path

import httpx

URL = "https://api.nasdaq.com/api/screener/stocks"
SNAPSHOT = Path(__file__).with_name("us-screener.json")
TICKER = re.compile(r"[A-Z][A-Z0-9.-]{0,12}")


def number(raw):
    try:
        value = float(str(raw).strip().strip("$%").replace(",", ""))
        return value if math.isfinite(value) else None
    except ValueError:
        return None


def parse(payload, observed):
    rows = []
    for item in payload["data"]["rows"]:
        symbol = item["symbol"].strip().upper()
        price = number(item.get("lastsale"))
        delta = number(item.get("netchange"))
        if not TICKER.fullmatch(symbol) or price is None or price <= 0:
            continue
        rows.append(dict(symbol=symbol, name=item["name"], group=item.get("sector") or "未分类",
                         exchange="US", currency="USD", unit="美元", price=price,
                         previous=price-delta if delta is not None else None,
                         change_pct=number(item.get("pctchange")), volume=number(item.get("volume")),
                         market_cap=number(item.get("marketCap")), source_time=None))
    if not rows:
        raise ValueError("Nasdaq screener returned no eligible equities")
    return {"rows": rows, "observed_at": observed, "source": "Nasdaq Stock Screener"}


async def download(client):
    response = await client.get(URL, params={"tableonly": "true", "limit": 0, "download": "true"},
                                headers={"User-Agent": "Mozilla/5.0", "Accept": "application/json",
                                         "Origin": "https://www.nasdaq.com"}, timeout=15)
    response.raise_for_status()
    return parse(response.json(), datetime.now(timezone.utc).isoformat(timespec="seconds"))


class USDirectory:
    def __init__(self):
        self.packet = None
        self.expires = 0.
        self.lock = asyncio.Lock()

    async def get(self, client):
        async with self.lock:
            if self.packet is None and SNAPSHOT.is_file():
                self.packet = json.loads(await asyncio.to_thread(SNAPSHOT.read_text, encoding="utf-8"))
            if time.monotonic() >= self.expires:
                try:
                    self.packet = await download(client)
                    self.expires = time.monotonic() + 300
                except (httpx.HTTPError, ValueError, KeyError, TypeError):
                    self.expires = time.monotonic() + 60
            return self.packet
