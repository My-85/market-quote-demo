"""Normalize a dated Eastmoney replay frame, in yuan and 亿元."""
import math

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
