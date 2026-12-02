"""Shared, demand-driven market heatmap SSE feed. Quote sizes are in 亿元."""
import asyncio
import json
import math
import re
from datetime import datetime, timedelta, timezone
from typing import Any, AsyncIterator, Optional
from pathlib import Path

import httpx

__all__ = ["HeatmapHub"]

_SHANGHAI = timezone(timedelta(hours=8), name="Asia/Shanghai")
_SYMBOL = re.compile(r"(?:sh|sz|bj)[0-9]{6}\Z")
_ASSIGNMENT = re.compile(
    r'\bv_([A-Za-z0-9_]+)\s*=\s*"([^"\r\n]*)"\s*;?'
)
_ENDPOINT = "https://qt.gtimg.cn/q="
_BATCH_SIZE = 240
_CONCURRENCY = 4
_REQUEST_TIMEOUT = 8.0
_TRADING_INTERVAL = 10.0
_IDLE_INTERVAL = 60.0
_HEARTBEAT_INTERVAL = 15.0
_HEARTBEAT = b": heartbeat\n\n"

Quote = dict[str, Any]


def market_ids() -> list[str]:
    seed = (Path(__file__).resolve().parents[1] / "market-universe.js").read_text(encoding="utf-8")
    snapshot, _ = json.JSONDecoder().raw_decode(seed.split("window.marketSnapshot = ", 1)[1])
    return [row[0] for row in snapshot["rows"]]


def _normalize_ids(ids: list[str]) -> tuple[str, ...]:
    result: list[str] = []
    seen: set[str] = set()
    for value in ids:
        if not isinstance(value, str):
            raise TypeError("Every Tencent ID must be a string")
        symbol = value.strip().lower()
        if not _SYMBOL.fullmatch(symbol):
            raise ValueError(f"Invalid Tencent stock ID: {value!r}")
        if symbol not in seen:
            seen.add(symbol)
            result.append(symbol)
    return tuple(result)


def _number(value: str, scale: float = 1.0) -> Optional[float]:
    try:
        result = float(value.strip()) * scale
    except (ValueError, OverflowError):
        return None
    return result if math.isfinite(result) else None


def _stamp(value: str) -> Optional[str]:
    value = value.strip()
    if len(value) != 14 or not value.isascii() or not value.isdigit():
        return None
    try:
        datetime(
            int(value[0:4]),
            int(value[4:6]),
            int(value[6:8]),
            int(value[8:10]),
            int(value[10:12]),
            int(value[12:14]),
        )
    except ValueError:
        return None
    return (
        f"{value[0:4]}-{value[4:6]}-{value[6:8]} "
        f"{value[8:10]}:{value[10:12]}:{value[12:14]}"
    )


def _parse_quotes(body: bytes, requested: set[str]) -> dict[str, Quote]:
    text = body.decode("gb18030", errors="replace")
    quotes: dict[str, Quote] = {}

    for match in _ASSIGNMENT.finditer(text):
        symbol = match.group(1).lower()
        if symbol not in requested:
            continue

        fields = match.group(2).split("~")
        if len(fields) <= 32 or fields[2] != symbol[2:]:
            continue

        fields.extend([""] * max(0, 46 - len(fields)))
        name = fields[1].strip()
        stamp = _stamp(fields[30])
        price = _number(fields[3])
        pct = _number(fields[32])
        if pct is None or stamp is None or price is None or price <= 0:
            continue

        quote: Quote = {
            "id": symbol,
            "name": name,
            "stamp": stamp,
            "price": price,
            "prev_close": _number(fields[4]),
            "pct": pct,
            "open": _number(fields[5]), "high": _number(fields[33]), "low": _number(fields[34]),
            "cap": _number(fields[44]),
            "amount": _number(fields[37], 0.0001),
            "amp": _number(fields[43]),
            "turn": _number(fields[38]),
            "totalCap": _number(fields[45]),
        }

        previous = quotes.get(symbol)
        if previous is None or stamp >= previous["stamp"]:
            quotes[symbol] = quote

    return quotes


def _poll_interval() -> float:
    now = datetime.now(_SHANGHAI)
    minute = now.hour * 60 + now.minute
    # Session endpoint minutes are inclusive; no holiday calendar is assumed.
    trading = now.weekday() < 5 and (
        9 * 60 + 15 <= minute <= 11 * 60 + 30
        or 13 * 60 <= minute <= 15 * 60
    )
    return _TRADING_INTERVAL if trading else _IDLE_INTERVAL


def _encode_event(name: str, packet: dict[str, Any]) -> bytes:
    data = json.dumps(
        packet,
        ensure_ascii=False,
        allow_nan=False,
        separators=(",", ":"),
    )
    return f"event: {name}\ndata: {data}\n\n".encode("utf-8")


class HeatmapHub:
    """Lazily poll one market universe and fan out bounded SSE streams."""

    def __init__(self, ids: list[str], http: httpx.AsyncClient):
        self.ids = _normalize_ids(ids)
        self.http = http

        self._rows: dict[str, Quote] = {}
        self._latest: Optional[str] = None
        self._initialized = False
        self._snapshot_cache: Optional[bytes] = None
        self._status: dict[str, Any] = {}

        self._subscribers: set[asyncio.Queue[Optional[bytes]]] = set()
        self._semaphore = asyncio.Semaphore(_CONCURRENCY)
        self._runner: Optional[asyncio.Task[None]] = None
        self._runners: set[asyncio.Task[None]] = set()
        self._generation = 0
        self._loop: Optional[asyncio.AbstractEventLoop] = None
        self._closed = False

    def _bind_loop(self) -> asyncio.AbstractEventLoop:
        loop = asyncio.get_running_loop()
        if self._loop is None:
            self._loop = loop
        elif self._loop is not loop:
            raise RuntimeError("HeatmapHub must be used on one event loop")
        return loop

    def _make_status(
        self, received: set[str], *, retained: int = 0, refreshing: bool = False
    ) -> dict[str, Any]:
        missing = [symbol for symbol in self.ids if symbol not in received]
        if refreshing:
            label = "正在刷新共享行情"
        elif not received:
            label = "行情请求失败 · 自动重试"
        elif missing:
            label = "部分品种未取得有效报价"
        else:
            label = "共享行情 · 盘中每 10 秒采样"
        return {"latest": self._latest, "received": len(received), "total": len(self.ids),
                "retained": retained, "missing": missing, "label": label}

    def _snapshot(self) -> bytes:
        if self._snapshot_cache is None:
            self._snapshot_cache = _encode_event(
                "snapshot",
                {
                    "quotes": [
                        self._rows[symbol]
                        for symbol in self.ids
                        if symbol in self._rows
                    ],
                    "status": self._status,
                },
            )
        return self._snapshot_cache

    @staticmethod
    def _drain(queue: asyncio.Queue[Optional[bytes]]) -> None:
        while True:
            try:
                queue.get_nowait()
            except asyncio.QueueEmpty:
                return

    def _broadcast(self, event: bytes) -> None:
        # No awaits: replacement and publication are atomic on the owner loop.
        for queue in self._subscribers:
            if queue.full():
                self._drain(queue)
                queue.put_nowait(self._snapshot())
            else:
                queue.put_nowait(event)

    def _publish_round(self, incoming: dict[str, Quote]) -> None:
        changes: list[Quote] = []
        retained = 0
        for symbol, quote in incoming.items():
            previous = self._rows.get(symbol)
            if previous is not None and quote["stamp"] < previous["stamp"]:
                retained += 1
                continue
            if previous != quote:
                self._rows[symbol] = quote
                changes.append(quote)
                if self._latest is None or quote["stamp"] > self._latest:
                    self._latest = quote["stamp"]

        first_round = not self._initialized
        self._initialized = True
        self._status = self._make_status(set(incoming), retained=retained)
        self._snapshot_cache = None

        if first_round:
            event = self._snapshot()
        else:
            event = _encode_event(
                "delta", {"quotes": changes, "status": self._status}
            )
        self._broadcast(event)

    async def _fetch_batch(self, batch: tuple[str, ...]) -> dict[str, Quote]:
        async with self._semaphore:
            try:
                response = await asyncio.wait_for(
                    self.http.get(
                        _ENDPOINT + ",".join(batch),
                        timeout=_REQUEST_TIMEOUT,
                    ),
                    timeout=_REQUEST_TIMEOUT,
                )
                response.raise_for_status()
                return _parse_quotes(response.content, set(batch))
            except asyncio.CancelledError:
                raise
            except Exception:
                # Network, HTTP, decoding, and malformed-response failures
                # produce missing coverage rather than fabricated quote rows.
                return {}

    async def _collect(self, ids: tuple[str, ...]) -> dict[str, Quote]:
        tasks = [
            asyncio.create_task(self._fetch_batch(ids[start:start + _BATCH_SIZE]))
            for start in range(0, len(ids), _BATCH_SIZE)
        ]
        if not tasks:
            return {}

        try:
            batches = await asyncio.gather(*tasks)
        finally:
            # Finish child cancellation before considering the round stopped.
            for task in tasks:
                if not task.done():
                    task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)

        result: dict[str, Quote] = {}
        for batch in batches:
            result.update(batch)
        return result

    async def _round(self) -> dict[str, Quote]:
        received = await self._collect(self.ids)
        if received and len(received) < len(self.ids):
            # One targeted retry wave; never repeat the whole market on outage.
            missing = tuple(
                symbol for symbol in self.ids if symbol not in received
            )
            received.update(await self._collect(missing))
        return received

    def _active(self, generation: int) -> bool:
        return (
            not self._closed
            and bool(self._subscribers)
            and generation == self._generation
        )

    async def _run(self, generation: int) -> None:
        loop = asyncio.get_running_loop()
        while self._active(generation):
            started = loop.time()
            try:
                received = await self._round()
            except asyncio.CancelledError:
                raise
            except Exception:
                received = {}

            if not self._active(generation):
                return
            self._publish_round(received)

            # Normal rounds start every ten seconds in-session. Slow rounds
            # never overlap, and off-session polling uses a slower cadence.
            delay = max(0.1, _poll_interval() - (loop.time() - started))
            await asyncio.sleep(delay)

    def _runner_done(self, task: asyncio.Task[None]) -> None:
        self._runners.discard(task)
        if not task.cancelled():
            # Retrieve any unexpected exception to avoid orphan-task warnings.
            task.exception()

    def _attach(self, queue: asyncio.Queue[Optional[bytes]]) -> None:
        loop = self._bind_loop()
        if self._closed:
            raise RuntimeError("HeatmapHub is closed")

        starting = self._runner is None or self._runner.done()
        if starting and self._initialized:
            self._status = self._make_status(set(), refreshing=True)
            self._snapshot_cache = None

        self._subscribers.add(queue)

        if starting:
            self._generation += 1
            task = loop.create_task(self._run(self._generation))
            self._runner = task
            self._runners.add(task)
            task.add_done_callback(self._runner_done)

        # A cold hub sends no empty seed snapshot. Its first completed round
        # will publish either real quotes or an honest unavailable snapshot.
        if self._initialized:
            queue.put_nowait(self._snapshot())

    def _detach(
        self, queue: asyncio.Queue[Optional[bytes]]
    ) -> Optional[asyncio.Task[None]]:
        self._subscribers.discard(queue)
        if self._subscribers:
            return None

        task = self._runner
        self._runner = None
        self._generation += 1
        if task is not None:
            task.cancel()
        return task

    async def events(self) -> AsyncIterator[bytes]:
        """Yield UTF-8-compatible SSE strings until cancelled or closed.

        Each subscriber holds at most two queued events. Overflow discards
        queued history and replaces it with a full, current snapshot.
        """
        queue: asyncio.Queue[Optional[bytes]] = asyncio.Queue(maxsize=2)
        self._attach(queue)
        try:
            while True:
                try:
                    event = await asyncio.wait_for(
                        queue.get(), timeout=_HEARTBEAT_INTERVAL
                    )
                except asyncio.TimeoutError:
                    yield _HEARTBEAT
                    continue

                if event is None:
                    return
                yield event
        finally:
            # Detach and cancel synchronously before any cleanup await, so
            # consumer cancellation cannot leave a phantom subscriber.
            task = self._detach(queue)
            if task is not None:
                await asyncio.shield(
                    asyncio.gather(task, return_exceptions=True)
                )

    async def aclose(self) -> None:
        """Stop streams and upstream work without closing the borrowed client."""
        self._bind_loop()
        self._closed = True
        self._generation += 1
        self._runner = None

        for queue in tuple(self._subscribers):
            self._drain(queue)
            queue.put_nowait(None)
        self._subscribers.clear()

        tasks = tuple(self._runners)
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.shield(
                asyncio.gather(*tasks, return_exceptions=True)
            )

