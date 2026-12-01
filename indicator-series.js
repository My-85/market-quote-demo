// indicator-series.js
(function () {
  "use strict";

  const defaults = { RSI: 14, CCI: 20, SMA: 5, EMA: 12 };

  // 前 n 个有效样本以 SMA 初始化，之后指数平滑。
  function seededEMA(n) {
    const alpha = 2 / (n + 1);
    let count = 0, sum = 0, value = null;
    return function (x) {
      if (count < n) {
        sum += x;
        if (++count === n) value = sum / n;
      } else {
        value += alpha * (x - value);
      }
      return value;
    };
  }

  function compute(bars, kind, period) {
    if (typeof kind !== "string") throw new TypeError("kind 必须是字符串");
    kind = kind.toUpperCase();
    if (kind !== "MACD" && !Object.hasOwn(defaults, kind)) {
      throw new RangeError("不支持的指标");
    }

    // MACD 固定使用 12/26/9，忽略 period。
    const n = kind === "MACD"
      ? 12
      : (period === undefined ? defaults[kind] : period);
    if (!Number.isSafeInteger(n) || n < 1) {
      throw new RangeError("period 必须为正整数");
    }

    const result = new Array(bars.length).fill(null);
    let values, sum, previous, changes, gain, loss;
    let ema, fast, slow, signal;

    function reset() {
      values = [];
      sum = 0;
      previous = null;
      changes = 0;
      gain = 0;
      loss = 0;
      if (kind === "EMA") ema = seededEMA(n);
      if (kind === "MACD") {
        fast = seededEMA(12);
        slow = seededEMA(26);
        signal = seededEMA(9);
      }
    }

    reset();
    for (let i = 0; i < bars.length; i++) {
      const bar = bars[i];
      // 不转换类型：null、undefined、NaN 等均不能冒充 0。
      if (bar == null || !Number.isFinite(bar.close) ||
          (kind === "CCI" &&
           (!Number.isFinite(bar.high) || !Number.isFinite(bar.low)))) {
        reset();
        continue;
      }

      const close = bar.close;

      if (kind === "MACD") {
        const shortEMA = fast(close);
        const longEMA = slow(close);
        if (shortEMA === null || longEMA === null) continue;
        const DIF = shortEMA - longEMA;
        const DEA = signal(DIF);
        // 第 26 个样本出现 DIF，第 34 个样本首次完整输出。
        if (DEA !== null) result[i] = { DIF, DEA, "柱": 2 * (DIF - DEA) };
        continue;
      }

      if (kind === "EMA") {
        const value = ema(close);
        if (value !== null) result[i] = { EMA: value };
        continue;
      }

      if (kind === "RSI") {
        if (previous === null) {
          previous = close;
          continue;
        }
        const delta = close - previous;
        previous = close;
        const up = Math.max(delta, 0);
        const down = Math.max(-delta, 0);

        // n 个价格变化初始化，故需要 n + 1 个连续有效样本。
        if (changes < n) {
          gain += up;
          loss += down;
          if (++changes < n) continue;
          gain /= n;
          loss /= n;
        } else {
          gain = (gain * (n - 1) + up) / n;
          loss = (loss * (n - 1) + down) / n;
        }

        // 全平行情约定为 50；无下跌但有上涨为 100。
        const RSI = loss === 0
          ? (gain === 0 ? 50 : 100)
          : 100 - 100 / (1 + gain / loss);
        result[i] = { RSI };
        continue;
      }

      const value = kind === "CCI"
        ? (bar.high + bar.low + close) / 3
        : close;
      values.push(value);
      sum += value;
      if (values.length > n) sum -= values.shift();
      if (values.length < n) continue;

      const mean = sum / n;
      if (kind === "SMA") {
        result[i] = { SMA: mean };
      } else {
        let deviation = 0;
        for (const x of values) deviation += Math.abs(x - mean);
        deviation /= n;
        // 平均偏差为零时，CCI 无定义。
        if (deviation > 0 && !values.every(x=>x===values[0])) result[i] = {CCI:(value-mean)/(0.015*deviation)};
      }
    }
    return result;
  }

  window.IndicatorSeries = Object.freeze({ compute });
})();
