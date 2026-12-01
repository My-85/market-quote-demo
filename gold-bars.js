window.goldFourHours = function goldFourHours(rows, asof) {
  "use strict";

  const DAY = 86400;
  const RECORD_RE =
    /^([0-9]{4})-([0-9]{2})-([0-9]{2}) ([0-9]{2}):([0-9]{2}):([0-9]{2})$/;
  const ASOF_RE =
    /^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2})(?::([0-9]{2})(?:\.[0-9]+)?)?(Z|[+-][0-9]{2}:[0-9]{2})?$/;

  // 使用“北京时间墙上时刻”的整数秒，不依赖运行环境的本地时区。
  function parseRecordDate(s) {
    if (typeof s !== "string") return null;
    const a = RECORD_RE.exec(s);
    if (!a) return null;

    const y = Number(a[1]), mo = Number(a[2]), d = Number(a[3]);
    const h = Number(a[4]), mi = Number(a[5]), se = Number(a[6]);
    if (y < 1 || y > 9999) return null;

    const t = new Date(0);
    t.setUTCFullYear(y, mo - 1, d);
    t.setUTCHours(h, mi, se, 0);
    if (
      t.getUTCFullYear() !== y ||
      t.getUTCMonth() !== mo - 1 ||
      t.getUTCDate() !== d ||
      t.getUTCHours() !== h ||
      t.getUTCMinutes() !== mi ||
      t.getUTCSeconds() !== se
    ) return null;

    return {
      wall: t.getTime() / 1000,
      minute: h * 60 + mi,
      second: se
    };
  }

  function parseAsOf(s) {
    const a = typeof s === "string" ? ASOF_RE.exec(s) : null;
    if (!a) throw new RangeError("asof 必须是 ISO 时间");

    const p = parseRecordDate(
      `${a[1]}-${a[2]}-${a[3]} ${a[4]}:${a[5]}:${a[6] || "00"}`
    );
    if (!p) throw new RangeError("asof 日期或时间无效");

    // 无偏移量时按北京时间解释；有偏移量时转换为北京时间。
    const zone = a[7];
    let offset = 8 * 3600;
    if (zone === "Z") {
      offset = 0;
    } else if (zone) {
      const h = Number(zone.slice(1, 3));
      const m = Number(zone.slice(4, 6));
      if (h > 23 || m > 59) throw new RangeError("asof 时区无效");
      offset = (zone[0] === "+" ? 1 : -1) * (h * 3600 + m * 60);
    }
    // records 都是整数秒，舍去 asof 的小数秒不影响比较。
    return p.wall - offset + 8 * 3600;
  }

  if (!Array.isArray(rows)) throw new TypeError("rows 必须是数组");
  const cutoff = parseAsOf(asof);

  // 相同时间保留输入中最后一条有效记录。
  const unique = new Map();
  for (const r of rows) {
    if (!r || typeof r.c !== "number" || !Number.isFinite(r.c)) continue;
    const p = parseRecordDate(r.d);
    if (!p || p.wall > cutoff || p.second !== 0 || p.minute % 15 !== 0)
      continue;
    unique.set(p.wall, {
      wall: p.wall,
      minute: p.minute,
      d: r.d,
      c: r.c
    });
  }

  const dayHead = [555, 570, 585, 600, 615, 645, 660, 675, 690, 825];
  const dayMinutes = new Set([...dayHead, 840, 855, 870, 885, 900]);
  const nights = new Map();
  const days = new Map();

  function bucket(map, key) {
    if (!map.has(key)) map.set(key, new Map());
    return map.get(key);
  }

  // 有晚间记录才建立夜盘；凌晨记录不能自行建立夜盘。
  for (const r of unique.values()) {
    const day = Math.floor(r.wall / DAY);
    if (r.minute >= 1275 && r.minute <= 1425) {
      bucket(nights, day).set((r.minute - 1275) / 15, r);
    } else if (dayMinutes.has(r.minute)) {
      bucket(days, day).set(r.minute, r);
    }
  }

  // 凌晨只属于前一自然日已建立的夜盘，不跨日期寻找夜盘。
  // 因此没有前一天晚间证据的周一 00:00 等孤立记录被忽略。
  for (const r of unique.values()) {
    if (r.minute > 150) continue;
    const nightDay = Math.floor(r.wall / DAY) - 1;
    const night = nights.get(nightDay);
    if (night) night.set((r.minute + 1440 - 1275) / 15, r);
  }

  const events = [];
  for (const [day, bars] of nights)
    events.push({ time: day * DAY + 1275 * 60, kind: "night", bars });
  for (const [day, bars] of days)
    events.push({ time: day * DAY + 555 * 60, kind: "day", bars });
  events.sort((a, b) => a.time - b.time);

  const firstSlots = Array.from({ length: 16 }, (_, i) => i);
  const secondNightSlots = [16, 17, 18, 19, 20, 21];
  const complete = (bars, slots) => slots.every(i => bars.has(i));
  const result = [];
  let pendingNight = null;

  function emit(r) {
    result.push({
      stamp: r.d.replace(" ", "T") + "+08:00",
      close: r.c
    });
  }

  for (const event of events) {
    if (event.kind === "night") {
      // 新夜盘无论是否完整，都阻断更早夜盘的衔接。
      pendingNight = event.bars;
      if (complete(event.bars, firstSlots)) emit(event.bars.get(15));
    } else {
      // 只尝试衔接遇到的第一个实际日盘；缺根也不得延至下个日盘。
      if (
        pendingNight &&
        complete(pendingNight, secondNightSlots) &&
        complete(event.bars, dayHead)
      ) emit(event.bars.get(825));
      pendingNight = null;
    }
  }

  // 不推算工作日、周末或假期；跨假期只依据已观测的交易段。
  result.sort((a, b) => a.stamp.localeCompare(b.stamp));
  return result;
};
