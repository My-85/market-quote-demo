#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""world_archive.py — 世界（美股/外汇）整市场热力图快照归档，追加到 heatmap-archive 分支。

每日归档为 world-archive/{date}.json，采用「列式 + 当日固定代码表」以压缩体积：
  {
    "date": "2026-12-01",
    "us": {"src": "...", "symbols": [...], "names": [...], "groups": [...],
           "exchanges": [...], "currencies": [...],
           "frames": {"17:12": {"t": "...", "price": [...], "prev": [...],
                                 "pct": [...], "vol": [...], "cap": [...]}}},
    "fx": {"src": "...", "symbols": [...], ..., "frames": {"17:12": {"t", "price", "prev", "pct"}}}
  }
manifest.json = {"days": {"2026-12-01": ["17:12", ...]}}  （只收录实际采集的时点）

特性：追加不覆盖；保留最近 RETAIN_DAYS 天；当日首帧锁定代码表，盘中新增代码会扩展代码表并为既有帧补 null；
外汇无成交量（vol/cap 不写，消费端保持 volume=null）。本地运行绝不做 git push。
"""
import argparse
import json
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.request import Request, urlopen

BEIJING = timezone(timedelta(hours=8))
RETAIN_DAYS = 14
DEFAULT_BASE = "https://my85-market-quote-relay.onrender.com"


def http_json(url, timeout=60):
    req = Request(url, headers={"User-Agent": "world-archive/1.0"})
    with urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def save(path, data):
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    tmp.replace(path)


def load(path):
    if path.exists():
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except Exception:
            return None
    return None


def snapshot(market, base):
    """拉取市场板块，返回 (src, ordered_symbols, row_by_symbol)。"""
    data = http_json(f"{base}/api/world/{market}/board")
    order, by = [], {}
    for r in (data.get("rows") or []):
        s = r.get("symbol")
        if s is None:
            continue
        if s not in by:
            by[s] = r
            order.append(s)
    return (data.get("source") or ""), order, by


def build_frame(market, order, by):
    """按 order 顺序输出数值列。外汇无 vol/cap。"""
    is_us = market == "us"
    price, prev, pct, vol, cap = [], [], [], [], []
    for s in order:
        r = by.get(s, {})
        price.append(r.get("price"))
        prev.append(r.get("previous"))
        pct.append(r.get("change_pct"))
        if is_us:
            vol.append(r.get("volume"))
            cap.append(r.get("market_cap"))
    frame = {"t": None, "price": price, "prev": prev, "pct": pct}
    if is_us:
        frame["vol"] = vol
        frame["cap"] = cap
    return frame


def ensure_market(mdata, market, src, order, by, static_keys):
    """初始化/扩展某市场当日的代码表与静态列；返回该市场 dict。"""
    if market not in mdata:
        mdata[market] = {"src": src, "symbols": [], "names": [], "groups": [],
                         "exchanges": [], "currencies": [], "frames": {}}
    m = mdata[market]
    if not m.get("src"):
        m["src"] = src
    existing = set(m["symbols"])
    new_symbols = [s for s in order if s not in existing]
    if new_symbols:
        # 扩展代码表 + 静态列
        for s in new_symbols:
            r = by[s]
            m["symbols"].append(s)
            m["names"].append(r.get("name"))
            m["groups"].append(r.get("group"))
            m["exchanges"].append(r.get("exchange"))
            m["currencies"].append(r.get("currency"))
        # 为既有帧的数值列补 null，保持列对齐
        for f in m["frames"].values():
            pad = [None] * len(new_symbols)
            f["price"].extend(pad)
            f["prev"].extend(pad)
            f["pct"].extend(pad)
            if "vol" in f:
                f["vol"].extend(pad)
                f["cap"].extend(pad)
    return m


def write_frame(mdata, market, slot, t, src, order, by):
    m = ensure_market(mdata, market, src, order, by, None)
    if not any(by[s].get("price") is not None for s in order):
        raise ValueError(f"{market} has no available prices")
    frame = build_frame(market, m["symbols"], by)
    frame["t"] = t
    m["frames"][slot] = frame


def prune(output_dir, manifest, retain_days):
    """删除超过保留天数的日期文件与清单条目。"""
    cutoff = (datetime.now(BEIJING) - timedelta(days=retain_days)).strftime("%Y-%m-%d")
    keep = [d for d in manifest.get("days", {}) if d >= cutoff]
    manifest["days"] = {d: manifest["days"][d] for d in sorted(keep)}
    for path in output_dir.glob("????-??-??.json"):
        if path.stem < cutoff:
            path.unlink(missing_ok=True)


def update(output_dir, base):
    output = Path(output_dir)
    output.mkdir(parents=True, exist_ok=True)

    now = datetime.now(BEIJING)
    date = now.strftime("%Y-%m-%d")
    slot = now.strftime("%H:%M")
    t = now.isoformat(timespec="seconds")

    day_path = output / f"{date}.json"
    manifest_path = output / "manifest.json"

    day = load(day_path) or {"date": date}

    for market in ("us", "fx"):
        src, order, by = snapshot(market, base)
        write_frame(day, market, slot, t, src, order, by)

    manifest = load(manifest_path) or {"days": {}}
    manifest.setdefault("days", {}).setdefault(date, [])
    if slot not in manifest["days"][date]:
        manifest["days"][date].append(slot)
        manifest["days"][date].sort()

    prune(output, manifest, RETAIN_DAYS)
    save(day_path, day)
    save(manifest_path, manifest)
    print(f"archived {date} {slot}: us={len(day['us']['symbols'])} fx={len(day['fx']['symbols'])} -> {day_path}")


def main():
    ap = argparse.ArgumentParser(description="世界热力图快照归档（追加到 heatmap-archive 分支）")
    ap.add_argument("output", help="world-archive 输出目录，例如 data-branch/world-archive")
    ap.add_argument("--base", default=DEFAULT_BASE, help="relay 基址（本地联调用 http://127.0.0.1:18940）")
    args = ap.parse_args()
    update(args.output, args.base)


if __name__ == "__main__":
    try:
        main()
    except Exception as e:  # noqa: BLE001
        print(f"world_archive error: {e}", file=sys.stderr)
        sys.exit(1)
