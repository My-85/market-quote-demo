window.dailyCCI = function (bars, period = 20) {
  if (!Array.isArray(bars) || bars.length === 0)
    throw new TypeError("bars 必须是非空的已收盘日K数组");
  if (!Number.isSafeInteger(period) || period < 1)
    throw new RangeError("period 必须是正整数");

  const unique = new Map();
  for (const bar of bars) {
    if (!bar || typeof bar !== "object")
      throw new TypeError("日K不能为空");
    const { date, high, low, close } = bar;
    if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date))
      throw new TypeError("date 必须为 YYYY-MM-DD");
    const parsed = new Date(`${date}T00:00:00.000Z`);
    if (!Number.isFinite(parsed.getTime()) ||
        parsed.toISOString().slice(0, 10) !== date)
      throw new RangeError(`非法日期：${date}`);
    if (![high, low, close].every(
      v => typeof v === "number" && Number.isFinite(v)
    ))
      throw new TypeError(`价格必须为有限数值：${date}`);
    if (high < low || close < low || close > high)
      throw new RangeError(`非法高低价或收盘价：${date}`);
    const tp = high / 3 + low / 3 + close / 3;
    if (!Number.isFinite(tp))
      throw new RangeError(`典型价超出数值范围：${date}`);
    unique.set(date, { date, tp }); // 同日重复记录取输入中最后一条
  }

  const sorted = [...unique.values()].sort(
    (a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0
  );
  if (sorted.length < period)
    throw new RangeError("去重后样本不足");
  const sample = sorted.slice(-period);
  if(sample.every(b=>b.tp===sample[0].tp))throw new RangeError("典型价无波动，CCI 无定义");
  const mean = sample.reduce((s, b) => s + b.tp / period, 0);
  const deviation = sample.reduce(
    (s, b) => s + Math.abs(b.tp - mean) / period, 0
  );
  if (!Number.isFinite(deviation) || deviation <= 0)
    throw new RangeError("平均绝对偏差为零或非法");
  const last = sample[sample.length - 1];
  const value = ((last.tp - mean) / deviation) / 0.015;
  if (!Number.isFinite(value))
    throw new RangeError("CCI 超出数值范围");
  return { date: last.date, value, period };
};
