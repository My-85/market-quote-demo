"""按源增量采集公告，并为行情页面提供公司资讯和基本面。"""
import asyncio
import hashlib
import json
import math
import os
import re
import sqlite3
import time
import xml.etree.ElementTree as ET
import gzip
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
from pathlib import Path
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

import httpx
from fastapi import APIRouter, Request, Query, HTTPException

router = APIRouter()
_KEY = "company_data"
_ANN = "https://np-anotice-stock.eastmoney.com/api/security/ann"
_DC = "https://datacenter-web.eastmoney.com/api/data/v1/get"
_UTC = timezone.utc
_CN = timezone(timedelta(hours=8))
_MARKET = "@market"
_NEWS_TTL = 300
_FUND_TTL = 3600


def _symbol(value):
    value = str(value or "").strip()
    if not value:
        return ""
    s = value.upper()
    match = re.fullmatch(r"(SH|SZ|BJ)(\d{6})", s)
    suffix = re.fullmatch(r"(\d{6})\.(SH|SS|SZ|BJ)", s)
    if match:
        market, code = match.groups()
    elif suffix:
        code, market = suffix.groups()
        market = "SH" if market == "SS" else market
    elif re.fullmatch(r"\d{6}", s):
        code = s
        market = "SH" if code.startswith("6") else (
            "SZ" if code.startswith(("0", "3")) else "BJ"
        )
    else:
        if value.startswith("us") and len(value) > 2 and value[2].isalpha():
            s = value[2:].upper()
        if s.startswith(("US:", "US.")):
            s = s[3:]
        if s.endswith(".US"):
            s = s[:-3]
        if not re.fullmatch(r"[A-Z][A-Z0-9.-]{0,14}", s):
            raise ValueError("不支持的证券代码")
        return s
    valid = (
        market == "SH" and code.startswith("6")
        or market == "SZ" and code.startswith(("0", "3"))
        or market == "BJ" and code.startswith(("4", "8", "92"))
    )
    if not valid:
        raise ValueError("不支持的A股代码")
    return market.lower() + code


def _is_cn(symbol):
    return bool(re.fullmatch(r"(sh|sz|bj)\d{6}", symbol))


def _date(value, tz=_UTC):
    """Return a real provider date and its sorting timestamp; never substitute now."""
    if value in (None, ""):
        return "", 0
    try:
        text = str(value).strip()
        if re.fullmatch(r"\d{14}", text):
            dt = datetime.strptime(text, "%Y%m%d%H%M%S").replace(tzinfo=tz)
        elif re.fullmatch(r"\d{4}-\d{2}-\d{2}", text):
            dt = datetime.fromisoformat(text).replace(tzinfo=tz)
            return text, dt.timestamp()
        else:
            try:
                dt = datetime.fromisoformat(text.replace("Z", "+00:00"))
            except ValueError:
                dt = parsedate_to_datetime(text)
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=tz)
        return dt.isoformat(), dt.timestamp()
    except (ValueError, TypeError, OverflowError):
        return "", 0


def _url(value):
    try:
        p = urlsplit(str(value or "").strip())
        if p.scheme not in ("http", "https") or not p.netloc:
            return ""
        query = [
            (k, v) for k, v in parse_qsl(p.query, keep_blank_values=True)
            if not k.lower().startswith("utm_")
            and k.lower() not in ("gclid", "fbclid")
        ]
        return urlunsplit((p.scheme, p.netloc.lower(), p.path, urlencode(query), ""))
    except ValueError:
        return ""


def _number(value):
    if isinstance(value, bool):
        return None
    try:
        result = float(value)
        if not math.isfinite(result):
            return None
        return int(result) if result.is_integer() else result
    except (ValueError, TypeError, OverflowError):
        return None


def _warnings(parts):
    return "；".join(dict.fromkeys(str(p) for p in parts if p))


class _UpstreamError(RuntimeError):
    pass


class _Service:
    def __init__(self, db_path=None, fetch=None):
        self.path = str(db_path or os.getenv("MARKET_RESEARCH_DB", "data/research.db"))
        Path(self.path).parent.mkdir(parents=True, exist_ok=True)
        # fetch is an optional async text transport, useful for offline tests.
        self.fetch = fetch
        self.session = None
        self.worker = None
        self.tasks = {}
        self.sem = asyncio.Semaphore(4)
        self.rate_lock = asyncio.Lock()
        self.next_request = 0.0
        self.cooldowns = {}
        self.failures = {}
        self.closed = False
        self.poll_warning = ""
        self.names = None
        self._db(lambda c: c.executescript("""
            CREATE TABLE IF NOT EXISTS cd_news(
                id TEXT PRIMARY KEY, title TEXT NOT NULL, url TEXT NOT NULL,
                source TEXT NOT NULL, published_at TEXT NOT NULL,
                sort_time REAL NOT NULL
            );
            CREATE TABLE IF NOT EXISTS cd_links(
                symbol TEXT NOT NULL, news_id TEXT NOT NULL,
                PRIMARY KEY(symbol, news_id)
            );
            CREATE INDEX IF NOT EXISTS cd_links_news ON cd_links(news_id);
            CREATE TABLE IF NOT EXISTS cd_cache(
                key TEXT PRIMARY KEY, payload TEXT NOT NULL
            );
        """))

    def _db(self, operation):
        connection = sqlite3.connect(self.path, timeout=5)
        try:
            connection.execute("PRAGMA journal_mode=WAL")
            connection.execute("PRAGMA busy_timeout=5000")
            with connection:
                return operation(connection)
        finally:
            connection.close()

    def _get(self, key, default=None):
        row = self._db(lambda c: c.execute(
            "SELECT payload FROM cd_cache WHERE key=?", (key,)
        ).fetchone())
        return json.loads(row[0]) if row else default

    @staticmethod
    def _put_conn(connection, key, value):
        connection.execute(
            "INSERT INTO cd_cache VALUES(?,?) "
            "ON CONFLICT(key) DO UPDATE SET payload=excluded.payload",
            (key, json.dumps(value, ensure_ascii=False)),
        )

    def _put(self, key, value):
        self._db(lambda c: self._put_conn(c, key, value))

    async def _single(self, key, operation):
        if self.closed:
            raise RuntimeError("company_data 已停止")
        task = self.tasks.get(key)
        if task is None:
            task = asyncio.create_task(operation())
            self.tasks[key] = task

            def finished(done):
                if self.tasks.get(key) is done:
                    self.tasks.pop(key, None)
                if not done.cancelled():
                    done.exception()

            task.add_done_callback(finished)
        # Cancelling one HTTP request must not cancel shared upstream work.
        return await asyncio.shield(task)

    async def _text(self, url, params=None):
        host = urlsplit(url).netloc
        for attempt in range(2):
            try:
                async with self.sem:
                    async with self.rate_lock:
                        now = time.monotonic()
                        if self.cooldowns.get(host, 0) > now:
                            raise _UpstreamError(f"{host} 限流退避中")
                        delay = self.next_request - now
                        if delay > 0:
                            await asyncio.sleep(delay)
                        self.next_request = time.monotonic() + 0.3
                    if self.fetch:
                        text = await self.fetch(url, params)
                    else:
                        if self.session is None:
                            self.session = httpx.AsyncClient(follow_redirects=True,
                                timeout=httpx.Timeout(6),
                                headers={
                                    "User-Agent": os.getenv(
                                        "SEC_USER_AGENT", "MarketResearch/1.0"
                                    ),
                                    "Accept": "*/*",
                                },
                            )
                        async with self.session.stream("GET", url, params=params) as response:
                            if response.status_code != 200:
                                retry = response.headers.get("Retry-After", "")
                                if response.status_code == 429 or response.status_code >= 500:
                                    count = self.failures.get(host, 0) + 1
                                    self.failures[host] = count
                                    seconds = min(120, 2 ** min(count, 7))
                                    if retry.isdigit():
                                        seconds = max(seconds, min(120, int(retry)))
                                    self.cooldowns[host] = time.monotonic() + seconds
                                raise _UpstreamError(
                                    f"{host} HTTP {response.status_code}"
                                )
                            raw = bytearray()
                            async for chunk in response.aiter_bytes():
                                raw.extend(chunk)
                                if len(raw) > 20_000_000:
                                    raise _UpstreamError(f"{host} 响应过大")
                            encoding = "gb18030" if host == "qt.gtimg.cn" else response.encoding or "utf-8"
                            text = raw.decode(encoding, errors="replace")
                    self.failures.pop(host, None)
                    return text
            except _UpstreamError:
                raise
            except (httpx.HTTPError, asyncio.TimeoutError, OSError) as exc:
                if attempt:
                    count = self.failures.get(host, 0) + 1
                    self.failures[host] = count
                    self.cooldowns[host] = time.monotonic() + min(120, 2 ** count)
                    raise _UpstreamError(f"{host} 连接失败") from exc
                await asyncio.sleep(0.5)
        raise _UpstreamError(f"{host} 请求失败")

    async def _json(self, url, params=None):
        try:
            return json.loads(await self._text(url, params))
        except (ValueError, TypeError) as exc:
            raise _UpstreamError(f"{urlsplit(url).netloc} 返回非JSON") from exc

    def _name(self, symbol):
        if self.names is None:
            self.names = {}
            base = Path(__file__).resolve().parent
            candidates = [
                base.parent / "market-universe.js",
                base / "market-universe.js",
                base.parent / "data" / "market-universe.js",
                base / "us-screener.json",
                base / "us-labels.json",
            ]
            for path in candidates:
                try:
                    text = path.read_text(encoding="utf-8-sig")
                    if path.suffix == ".js":
                        match = re.search(r"window\.marketSnapshot\s*=\s*", text)
                        if not match:
                            continue
                        data, _ = json.JSONDecoder().raw_decode(text[match.end():])
                    else:
                        data = json.loads(text)
                    rows = data.get("rows", []) if isinstance(data, dict) else data
                    if isinstance(rows, list):
                        for row in rows:
                            if isinstance(row, dict):
                                ticker, name = row.get("symbol"), row.get("name")
                            elif isinstance(row, list) and len(row) >= 2:
                                ticker, name = row[:2]
                            else:
                                continue
                            if ticker and isinstance(name, str):
                                try:
                                    self.names[_symbol(ticker)] = name
                                except ValueError:
                                    pass
                    # Also recognize plain ticker -> Chinese label dictionaries.
                    if isinstance(data, dict):
                        for ticker, name in data.items():
                            if isinstance(name, str):
                                try:
                                    self.names[_symbol(ticker)] = name
                                except ValueError:
                                    pass
                except (OSError, ValueError, TypeError):
                    continue
        return self.names.get(symbol, "")

    async def _announcements(self, symbol="", page=1, end="", *, batch=()):
        requested = set(batch or ([symbol] if symbol else []))
        payload = await self._json(_ANN, {
            "ann_type": "A", "client_source": "web", "f_node": "0",
            "page_index": page, "page_size": 100 if not symbol else 20,
            "stock_list": ",".join(sorted(s[2:] for s in requested)),
            "begin_time": "", "end_time": end,
        })
        data = payload.get("data")
        if payload.get("success") is False or not isinstance(data, dict):
            raise _UpstreamError("东方财富公告响应异常")
        rows = data.get("list")
        if not isinstance(rows, list):
            raise _UpstreamError("东方财富公告列表缺失")
        articles = []
        for row in rows:
            code_id = str(row.get("art_code") or "")
            title = str(row.get("title") or "").strip()
            symbols = []
            for security in row.get("codes") or []:
                try:
                    ticker = _symbol(security.get("stock_code", ""))
                    if _is_cn(ticker) and ticker not in symbols:
                        symbols.append(ticker)
                except (ValueError, AttributeError):
                    continue
            if requested and requested.isdisjoint(symbols):
                continue
            if not title or not symbols or not re.fullmatch(r"[\w-]{1,100}", code_id):
                continue
            published, stamp = _date(
                row.get("display_time") or row.get("notice_date"), _CN
            )
            articles.append({
                "id": "em:" + code_id, "title": title,
                "url": f"https://data.eastmoney.com/notices/detail/{symbols[0][2:]}/{code_id}.html",
                "source": "东方财富公告", "published_at": published,
                "sort_time": stamp, "symbols": symbols,
            })
        # Count raw rows, not parsed rows: malformed entries must not end paging.
        return articles, len(rows)

    async def _rss(self, symbol, name):
        market_query = symbol.startswith("@market:")
        query = (
            name + " 市场 财经新闻" if market_query else
            f'{name} {symbol[2:]} 公司 新闻' if _is_cn(symbol)
            else f'{name} {symbol} stock company news' if symbol
            else "中国股市 美国股市 财经 市场事件"
        ).strip()[:200]
        errors = []
        sources = []
        if symbol and not _is_cn(symbol) and not market_query:
            sources.append((
                "Yahoo Finance",
                "https://feeds.finance.yahoo.com/rss/2.0/headline",
                {"s": symbol, "region": "US", "lang": "en-US"},
            ))
        sources.extend([
            ("Google News", "https://news.google.com/rss/search",
             {"q": query, "hl": "zh-CN", "gl": "CN", "ceid": "CN:zh-Hans"}),
            ("Bing News", "https://www.bing.com/news/search",
             {"q": query, "format": "rss"}),
        ])
        for source, url, params in sources:
            try:
                root = ET.fromstring(await self._text(url, params))
                if root.tag.rsplit("}", 1)[-1] not in ("rss", "RDF", "feed"):
                    raise _UpstreamError(f"{source} 返回非RSS")
                result = []
                for node in root.findall(".//item"):
                    title = (node.findtext("title") or "").strip()
                    link = _url(node.findtext("link"))
                    if not title or not link:
                        continue
                    published, stamp = _date(node.findtext("pubDate"))
                    origin = node.findtext("source") or source
                    result.append({
                        "id": "url:" + hashlib.sha256(link.encode()).hexdigest(),
                        "title": title, "url": link, "source": origin,
                        "published_at": published, "sort_time": stamp,
                        "symbols": [symbol or _MARKET],
                    })
                if result:
                    return result, _warnings(errors)
                errors.append(f"{source} 暂无结果")
            except (ET.ParseError, _UpstreamError) as exc:
                errors.append(str(exc))
        raise _UpstreamError(_warnings(errors))

    def _ingest(self, articles, checkpoint=None):
        def save(connection):
            affected = set()
            for article in articles:
                if not article.get("title") or not _url(article.get("url")):
                    continue
                connection.execute("""
                    INSERT INTO cd_news VALUES(?,?,?,?,?,?)
                    ON CONFLICT(id) DO UPDATE SET
                      title=excluded.title, url=excluded.url, source=excluded.source,
                      published_at=CASE WHEN excluded.published_at<>'' THEN
                        excluded.published_at ELSE cd_news.published_at END,
                      sort_time=CASE WHEN excluded.published_at<>'' THEN
                        excluded.sort_time ELSE cd_news.sort_time END
                """, (
                    article["id"], article["title"], article["url"],
                    article["source"], article["published_at"], article["sort_time"],
                ))
                for symbol in article["symbols"]:
                    affected.add(symbol)
                    connection.execute(
                        "INSERT OR IGNORE INTO cd_links VALUES(?,?)",
                        (symbol, article["id"]),
                    )
            for symbol in affected:
                connection.execute("""
                    DELETE FROM cd_links WHERE symbol=? AND news_id NOT IN(
                        SELECT n.id FROM cd_news n JOIN cd_links l ON l.news_id=n.id
                        WHERE l.symbol=? ORDER BY n.sort_time DESC,n.id DESC LIMIT 10
                    )
                """, (symbol, symbol))
            connection.execute(
                "DELETE FROM cd_news WHERE NOT EXISTS "
                "(SELECT 1 FROM cd_links WHERE news_id=cd_news.id)"
            )
            if checkpoint is not None:
                self._put_conn(connection, "ann_cursor", checkpoint)
        # Records and cursor commit together; a failed page never advances.
        self._db(save)

    def _news_rows(self, symbol):
        rows = self._db(lambda c: c.execute("""
            SELECT n.title,n.url,n.source,n.published_at
            FROM cd_news n JOIN cd_links l ON l.news_id=n.id
            WHERE l.symbol=? ORDER BY n.sort_time DESC,n.id DESC LIMIT 10
        """, (symbol or _MARKET,)).fetchall())
        return [
            dict(zip(("title", "url", "source", "published_at"), row))
            for row in rows
        ]

    async def _refresh_news(self, symbol, name):
        key = "news:" + (symbol or _MARKET)
        state = self._get(key, {})
        now = time.time()
        if now < state.get("retry_at", 0):
            return state.get("warning", "")
        if now - state.get("at", 0) < _NEWS_TTL:
            return state.get("warning", "")
        articles, errors, success = [], [], False
        if _is_cn(symbol):
            try:
                rows, _ = await self._announcements(symbol)
                articles.extend(rows)
                success = True
            except _UpstreamError as exc:
                errors.append(str(exc))
        try:
            rows, warning = await self._rss(symbol, name)
            articles.extend(rows)
            success = True
            errors.append(warning)
        except _UpstreamError as exc:
            errors.append(str(exc))
        if articles:
            await asyncio.to_thread(self._ingest, articles)
        warning = _warnings(errors)
        if not success:
            warning = _warnings([warning, "上游失败，保留已有新闻"])
        self._put(key, {
            "at": now if success else state.get("at", 0),
            "retry_at": now + 60 if warning else 0,
            "warning": warning,
        })
        return warning

    async def news(self, symbol="", name=""):
        if not symbol and name in ("A股", "美股", "外汇", "国内期货", "国际期货", "加密货币"):
            symbol = "@market:" + name
        name = self._name(symbol) or name.strip()[:100]
        if symbol and not symbol.startswith("@market") and not self._name(symbol):
            name = symbol
        cached = await asyncio.to_thread(self._news_rows, symbol)
        key = "news:" + (symbol or _MARKET)
        state = await asyncio.to_thread(self._get, key, {})
        if time.time() - state.get("at", 0) < _NEWS_TTL:
            return {"items": cached, "warning": state.get("warning", "")}
        if key not in self.tasks and len(self.tasks) >= 64:
            return {"items": cached, "warning": "资讯源刷新繁忙，显示已入库的记录，请稍后再查。"}
        update = self._single(key, lambda: self._refresh_news(symbol, name))
        try:
            warning = await asyncio.wait_for(update, timeout=1.5 if cached else 32)
        except asyncio.TimeoutError:
            return {"items": cached, "warning": "正在后台更新，当前显示已保存的资讯。"}
        return {"items": await asyncio.to_thread(self._news_rows, symbol), "warning": warning}

    async def _poll_page(self):
        now = datetime.now(_CN)
        cursor = self._get("ann_cursor", {})
        page = cursor.get("page", 1)
        if page == 1:
            watermark = cursor.get("watermark", "")
            previous, _ = _date(watermark, _CN)
            base = datetime.fromisoformat(previous) if previous else now
            if base.tzinfo is None:
                base = base.replace(tzinfo=_CN)
            # Overlap accommodates additions/reordering; bootstrap covers seven days.
            cutoff = (base - timedelta(days=2 if previous else 7)).date().isoformat()
            cursor = {
                "page": 1, "cutoff": cutoff,
                "end": now.date().isoformat(), "head": watermark,
                "watermark": watermark,
            }
        articles, count = await self._announcements(
            page=page, end=cursor.get("end", "")
        )
        dates = [a["published_at"][:10] for a in articles if a["published_at"]]
        updated = dict(cursor)
        if dates:
            updated["head"] = max([cursor.get("head", "")[:10]] + dates)
        complete = count < 100 or any(d < cursor["cutoff"] for d in dates)
        if complete:
            updated = {"page": 1, "watermark": updated.get("head", "")}
        else:
            updated["page"] = page + 1
        await asyncio.to_thread(self._ingest, articles, updated)
        return complete

    async def backfill(self, limit=12):
        """Walk the listed A-share directory, skipping companies already holding ten items."""
        from .stream import market_ids
        symbols = market_ids()
        start = int(self._get("ann_backfill", 0)) % len(symbols)
        full = set(self._db(lambda db: [r[0] for r in db.execute(
            "SELECT symbol FROM cd_links GROUP BY symbol HAVING count(*)>=10")]))
        pending = []
        for offset in range(len(symbols)):
            symbol = symbols[(start + offset) % len(symbols)]
            if symbol not in full:
                pending.append(symbol)
            if len(pending) == limit:
                break
        async def fetch(group):
            try:
                rows, _ = await self._announcements(batch=group)
                return rows
            except _UpstreamError:
                return []
        # Four issuers share one 100-article page. Later sweeps revisit thin histories.
        groups = [pending[i:i + 4] for i in range(0, len(pending), 4)]
        for i in range(0, len(groups), 4):
            pages = await asyncio.gather(*(fetch(group) for group in groups[i:i + 4]))
            await asyncio.to_thread(self._ingest, [row for rows in pages for row in rows])
        self._put("ann_backfill", (start + offset + 1) % len(symbols))

    async def _run(self):
        interval = max(5, float(os.getenv("COMPANY_DATA_POLL_SECONDS", "60")))
        if os.getenv("RENDER") and not self._get("news_seed_loaded"):
            try:
                async with httpx.AsyncClient(timeout=18, follow_redirects=True) as client:
                    seed = await client.get("https://raw.githubusercontent.com/My-85/market-quote-demo/heatmap-archive/news/latest.json.gz")
                    seed.raise_for_status()
                await asyncio.to_thread(self.import_seed, seed.content)
                self._put("news_seed_loaded", True)
            except (httpx.HTTPError, ValueError, OSError, KeyError):
                pass
        while True:
            try:
                # One shared all-market scan, not 5,000 per-company polling jobs.
                for _ in range(4):
                    if await self._poll_page():
                        break
                self.poll_warning = ""
                await self.backfill()
                await self.news()
            except _UpstreamError as exc:
                self.poll_warning = str(exc)
            except Exception as exc:
                self.poll_warning = f"后台更新失败: {type(exc).__name__}"
            await asyncio.sleep(interval)

    def import_seed(self, blob):
        packet = json.loads(gzip.decompress(blob))
        for offset in range(0, len(packet["articles"]), 500):
            self._ingest(packet["articles"][offset:offset + 500])
        if packet.get("cursor") and not self._get("ann_cursor"):
            self._put("ann_cursor", packet["cursor"])
        if not self._get("ann_backfill"):
            self._put("ann_backfill", packet.get("backfill", 0))

    def export_seed(self):
        rows = self._db(lambda db: db.execute("""
            SELECT n.id,n.title,n.url,n.source,n.published_at,n.sort_time,group_concat(l.symbol)
            FROM cd_news n JOIN cd_links l ON l.news_id=n.id GROUP BY n.id ORDER BY n.id
        """).fetchall())
        articles = [dict(id=i, title=t, url=u, source=s, published_at=d, sort_time=at,
                         symbols=sorted(symbols.split(","))) for i,t,u,s,d,at,symbols in rows]
        return gzip.compress(json.dumps(dict(articles=articles, cursor=self._get("ann_cursor"),
                             backfill=self._get("ann_backfill", 0)), ensure_ascii=False,
                             separators=(",", ":")).encode(), mtime=0)

    async def _cn_fundamentals(self, symbol):
        items, sources, dates, errors = [], [], [], []
        code = symbol[2:]
        try:
            payload = await self._json(_DC, {
                "reportName": "RPT_DMSK_FN_INCOME", "columns": "ALL",
                "filter": f'(SECURITY_CODE="{code}")',
                "pageNumber": 1, "pageSize": 1,
                "sortColumns": "REPORT_DATE", "sortTypes": "-1",
                "source": "WEB", "client": "WEB",
            })
            rows = (payload.get("result") or {}).get("data") or []
            if payload.get("success") is False or not rows:
                raise _UpstreamError("东方财富暂无财报")
            row = rows[0]
            period, _ = _date(row.get("REPORT_DATE"))
            period = period[:10]
            report_url = f"https://data.eastmoney.com/stockdata/{code}.html"
            period_name = {"03-31": "第一季度", "06-30": "上半年", "09-30": "前三季度",
                           "12-31": "全年"}.get(period[5:])
            period_label = f"{period[:4]}年{period_name}" if period_name else period
            revenue = (("营业收入", "OPERATE_INCOME", "元") if _number(row.get("OPERATE_INCOME")) is not None
                       else ("营业总收入", "TOTAL_OPERATE_INCOME", "元"))
            for label, field, unit in (
                revenue,
                ("归母净利润", "PARENT_NETPROFIT", "元"),
                ("基本每股收益", "BASIC_EPS", "元/股"),
            ):
                value = _number(row.get(field))
                if value is not None:
                    items.append(dict(label=label, value=value, unit=unit, period=period,
                                      period_label=period_label, source="东方财富·财务报表", url=report_url))
            if not items:
                raise _UpstreamError("东方财富财报无可用数值")
            sources.append("东方财富")
            dates.append(period)
        except _UpstreamError as exc:
            errors.append(str(exc))
        try:
            text = await self._text(
                "https://qt.gtimg.cn/q=" + symbol
            )
            match = re.search(r'="([^"]*)"', text)
            fields = match.group(1).split("~") if match else []
            if len(fields) <= 46 or fields[2] != code:
                raise _UpstreamError("腾讯证券行情格式异常")
            stamp, _ = _date(fields[30], _CN)
            quote_items = []
            for label, index, unit in (
                ("股价", 3, "元"), ("市盈率（TTM）", 39, "倍"),
                ("流通市值", 44, "亿元"), ("总市值", 45, "亿元"),
                ("市净率", 46, "倍"),
            ):
                value = _number(fields[index])
                if value is not None:
                    quote_items.append(dict(
                        label=label, value=value, unit=unit, period=stamp, source="腾讯证券"
                    ))
            if not quote_items:
                raise _UpstreamError("腾讯证券无可用指标")
            items.extend(quote_items)
            sources.append("腾讯证券")
            dates.append(stamp)
        except _UpstreamError as exc:
            errors.append(str(exc))
        return {
            "items": items, "source": " / ".join(sources),
            "as_of": max(filter(None, dates), default=""),
            "url": f"https://data.eastmoney.com/stockdata/{code}.html",
            "warning": _warnings(errors),
        }

    async def _cik(self, symbol):
        async def load():
            cached = self._get("sec_tickers", {})
            if time.time() - cached.get("at", 0) < 86400:
                return cached["mapping"]
            try:
                payload = await self._json(
                    "https://www.sec.gov/files/company_tickers.json"
                )
                mapping = {
                    str(row["ticker"]).upper(): str(int(row["cik_str"])).zfill(10)
                    for row in payload.values()
                    if isinstance(row, dict) and row.get("ticker") and row.get("cik_str")
                }
                if not mapping:
                    raise _UpstreamError("SEC证券目录为空")
                self._put("sec_tickers", {"at": time.time(), "mapping": mapping})
                return mapping
            except _UpstreamError:
                if cached.get("mapping"):
                    return cached["mapping"]
                raise

        mapping = await self._single("sec_tickers", load)
        cik = mapping.get(symbol) or mapping.get(symbol.replace(".", "-"))
        if not cik:
            raise _UpstreamError("SEC未找到该证券CIK")
        return cik

    async def _sec_fundamentals(self, symbol):
        cik = await self._cik(symbol)
        payload = await self._json(
            f"https://data.sec.gov/api/xbrl/companyfacts/CIK{cik}.json"
        )
        facts = (payload.get("facts") or {}).get("us-gaap") or {}
        items, filed_dates = [], []
        metrics = (
            ("营业收入", (
                "RevenueFromContractWithCustomerExcludingAssessedTax",
                "Revenues", "SalesRevenueNet",
                "RevenueFromContractWithCustomerIncludingAssessedTax",
            ), "USD"),
            ("净利润", ("NetIncomeLoss", "ProfitLoss"), "USD"),
            ("总资产", ("Assets",), "USD"),
            ("总负债", ("Liabilities",), "USD"),
            ("股东权益", (
                "StockholdersEquity",
                "StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest",
            ), "USD"),
            ("经营现金流", ("NetCashProvidedByUsedInOperatingActivities",), "USD"),
            ("稀释每股收益", ("EarningsPerShareDiluted",), "USD/shares"),
        )
        today = datetime.now(_UTC).date().isoformat()
        for label, tags, unit in metrics:
            candidates = []
            for priority, tag in enumerate(tags):
                for row in ((facts.get(tag) or {}).get("units") or {}).get(unit, []):
                    end, _ = _date(row.get("end"))
                    filed, _ = _date(row.get("filed"))
                    value = _number(row.get("val"))
                    if (
                        value is None or not end or end[:10] > today
                        or row.get("form") not in ("10-K", "10-Q", "20-F", "40-F")
                    ):
                        continue
                    start, _ = _date(row.get("start"))
                    candidates.append((
                        end[:10], filed[:10], -priority, start[:10], value
                    ))
            if candidates:
                # Prefer the latest endpoint/filing/concept. Within one filing,
                # the shortest reported duration wins; expose its actual dates.
                end, filed, _, start, value = max(candidates)
                period = f"{start}/{end}" if start else end
                items.append(dict(label=label, value=value, unit=unit, period=period))
                filed_dates.append(filed or end)
        if not items:
            raise _UpstreamError("SEC暂无可用US-GAAP基本面")
        return {
            "items": items, "source": "SEC EDGAR",
            "as_of": max(filed_dates, default=""),
            "url": f"https://www.sec.gov/edgar/browse/?CIK={int(cik)}&owner=exclude",
            "warning": "",
        }

    async def _yahoo_fundamentals(self, symbol):
        payload = await self._json(
            f"https://query2.finance.yahoo.com/v10/finance/quoteSummary/{symbol}",
            {"modules": "price,summaryDetail,defaultKeyStatistics,financialData"},
        )
        wrapper = payload.get("quoteSummary") or {}
        rows = wrapper.get("result") or []
        if wrapper.get("error") or not rows:
            raise _UpstreamError("Yahoo基本面不可用（可能需要授权）")
        row = rows[0]
        items, dates = [], []
        currency = (row.get("financialData") or {}).get("financialCurrency") or (
            row.get("price") or {}
        ).get("currency") or ""
        for module, field in (
            ("price", "regularMarketTime"),
            ("defaultKeyStatistics", "mostRecentQuarter"),
        ):
            raw = (row.get(module) or {}).get(field)
            raw = raw.get("raw") if isinstance(raw, dict) else raw
            if _number(raw) is not None:
                try:
                    dates.append(datetime.fromtimestamp(float(raw), _UTC).isoformat())
                except (ValueError, OverflowError, OSError):
                    pass
        for label, module, field, unit in (
            ("总市值", "price", "marketCap", currency),
            ("市盈率（TTM）", "summaryDetail", "trailingPE", "倍"),
            ("市净率", "defaultKeyStatistics", "priceToBook", "倍"),
            ("每股收益（TTM）", "defaultKeyStatistics", "trailingEps",
             f"{currency}/股" if currency else ""),
            ("营业收入（TTM）", "financialData", "totalRevenue", currency),
            ("净利润（TTM）", "defaultKeyStatistics", "netIncomeToCommon", currency),
            ("总债务", "financialData", "totalDebt", currency),
        ):
            raw = (row.get(module) or {}).get(field)
            value = _number(raw.get("raw") if isinstance(raw, dict) else raw)
            if value is not None:
                items.append(dict(label=label, value=value, unit=unit))
        if not items:
            raise _UpstreamError("Yahoo没有可用基本面数值")
        return {
            "items": items, "source": "Yahoo Finance",
            "as_of": max(dates, default=""),
            "url": f"https://finance.yahoo.com/quote/{symbol}/",
            "warning": "",
        }

    async def _refresh_fundamentals(self, symbol):
        key = "fund:" + symbol
        old = self._get(key, {})
        now = time.time()
        if now < old.get("retry_at", 0) or now - old.get("at", 0) < _FUND_TTL:
            return old["data"]
        errors = []
        if _is_cn(symbol):
            fresh = await self._cn_fundamentals(symbol)
        else:
            try:
                fresh = await self._sec_fundamentals(symbol)
            except _UpstreamError as exc:
                errors.append(str(exc))
                try:
                    fresh = await self._yahoo_fundamentals(symbol)
                except _UpstreamError as fallback:
                    errors.append(str(fallback))
                    fresh = {"items": [], "source": "", "as_of": "", "url": "", "warning": ""}
        warning = _warnings([*errors, fresh.get("warning")])
        previous = old.get("data", {})
        if not fresh["items"]:
            data = dict(previous) if previous else dict(fresh)
            data["warning"] = _warnings([warning, "上游失败，保留已有基本面"])
            state = {"at": old.get("at", 0), "retry_at": now + 60, "data": data}
        else:
            data = dict(fresh)
            if warning and previous.get("items"):
                # Keep cached metrics missing from a partially successful response.
                merged = {item["label"]: item for item in previous["items"]}
                merged.update({item["label"]: item for item in fresh["items"]})
                data["items"] = list(merged.values())
                data["source"] = _warnings([previous.get("source"), fresh["source"]])
                data["warning"] = _warnings([warning, "缺失指标保留缓存值，请核对period"])
            else:
                data["warning"] = warning
            state = {
                # Partial success gets an early retry, not a full-hour cache hit.
                "at": 0 if warning else now,
                "retry_at": now + 60 if warning else 0,
                "data": data,
            }
        self._put(key, state)
        return data

    async def fundamentals(self, symbol):
        return await self._single(
            "fund:" + symbol, lambda: self._refresh_fundamentals(symbol)
        )

    async def close(self):
        self.closed = True
        pending = list(self.tasks.values())
        if self.worker:
            pending.append(self.worker)
        for task in pending:
            task.cancel()
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)
        if self.session:
            await self.session.aclose()


async def start_company_data(app):
    service = _service(app)
    if service.worker is None or service.worker.done():
        service.worker = asyncio.create_task(service._run())


async def stop_company_data(app):
    service = getattr(app.state, _KEY, None)
    if service:
        await service.close()


def _service(app):
    service = getattr(app.state, _KEY, None)
    if service is None or service.closed:
        service = _Service()
        setattr(app.state, _KEY, service)
    return service


@router.get("/api/research/news")
async def get_news(request: Request, symbol: str = "", name: str = ""):
    try:
        symbol = _symbol(symbol)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    if len(name) > 128:
        raise HTTPException(422, "名称过长")
    return await _service(request.app).news(symbol, name)


@router.get("/api/research/fundamentals")
async def get_fundamentals(request: Request, symbol: str):
    try:
        symbol = _symbol(symbol)
        if not symbol:
            raise ValueError("请输入公司代码")
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    return await _service(request.app).fundamentals(symbol)
