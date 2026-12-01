(function (root) {
  "use strict";

  var DAY = 86400000;
  var BEIJING_OFFSET = 8 * 3600000;

  function finite(value) {
    return typeof value === "number" && Number.isFinite(value);
  }

  function validPeriod(period) {
    if (!Number.isSafeInteger(period) || period < 1) {
      throw new RangeError("period 必须为正整数");
    }
    return period;
  }

  function pad(value) {
    return String(value).padStart(2, "0");
  }

  function dateStart(date) {
    if (typeof date !== "string" ||
        !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return null;
    }

    var time = Date.parse(date + "T00:00:00.000Z");
    if (!Number.isFinite(time) ||
        new Date(time).toISOString().slice(0, 10) !== date) {
      return null;
    }
    return time;
  }

  // 行情源时间必须明确包含时区，不接受本机时区推断。
  function parseISO(value) {
    if (typeof value !== "string") return null;

    var match = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/.exec(value);
    if (!match || dateStart(match[1]) === null) return null;

    if (+match[2] > 23 || +match[3] > 59 || +match[4] > 59) {
      return null;
    }

    if (match[5] !== "Z") {
      var hours = +match[5].slice(1, 3);
      var minutes = +match[5].slice(4, 6);
      if (hours > 14 || minutes > 59 ||
          (hours === 14 && minutes !== 0)) {
        return null;
      }
    }

    var time = Date.parse(value);
    return Number.isFinite(time) ? time : null;
  }

  function beijingDate(time) {
    return new Date(time + BEIJING_OFFSET).toISOString().slice(0, 10);
  }

  function beijingText(time) {
    var date = new Date(time + BEIJING_OFFSET);
    return date.getUTCFullYear() + "-" +
      pad(date.getUTCMonth() + 1) + "-" + pad(date.getUTCDate()) + " " +
      pad(date.getUTCHours()) + ":" + pad(date.getUTCMinutes()) + ":" +
      pad(date.getUTCSeconds()) + "（北京时间）";
  }

  function closeTime(date) {
    return date + "T15:00:00+08:00";
  }

  // 同日重复采用输入中最后一条；不补交易日、不制造缺失柱。
  function orderedBars(bars) {
    var byDate = new Map();

    if (Array.isArray(bars)) {
      bars.forEach(function (bar) {
        if (bar && typeof bar === "object" &&
            dateStart(bar.date) !== null) {
          byDate.set(bar.date, bar);
        }
      });
    }

    return Array.from(byDate.values()).sort(function (a, b) {
      return a.date < b.date ? -1 : a.date > b.date ? 1 : 0;
    });
  }

  function rsiValue(gain, loss) {
    if (gain === 0 && loss === 0) return 50;
    if (loss === 0) return 100;
    if (gain === 0) return 0;

    // 避免 gain + loss 或 gain / loss 溢出。
    if (gain >= loss) return 100 / (1 + loss / gain);
    var ratio = gain / loss;
    return 100 * ratio / (1 + ratio);
  }

  function rsiSeries(closes, period) {
    period = validPeriod(period === undefined ? 14 : period);
    if (!Array.isArray(closes)) {
      throw new TypeError("closes 必须为数组");
    }

    var result = new Array(closes.length).fill(null);
    var previous = null;
    var changes = 0;
    var averageGain = 0;
    var averageLoss = 0;

    function reset() {
      previous = null;
      changes = 0;
      averageGain = 0;
      averageLoss = 0;
    }

    for (var i = 0; i < closes.length; i++) {
      var close = closes[i];

      if (!finite(close)) {
        reset();
        continue;
      }

      if (previous === null) {
        previous = close;
        continue;
      }

      var delta = close - previous;
      previous = close;

      if (!finite(delta)) {
        reset();
        previous = close;
        continue;
      }

      var gain = Math.max(delta, 0);
      var loss = Math.max(-delta, 0);

      if (changes < period) {
        // 在线算术平均：首个 RSI 使用 period 个实际变化。
        changes++;
        averageGain += (gain - averageGain) / changes;
        averageLoss += (loss - averageLoss) / changes;
        if (changes < period) continue;
      } else {
        // Wilder 平滑，权重为 1 / period。
        averageGain += (gain - averageGain) / period;
        averageLoss += (loss - averageLoss) / period;
      }

      if (!finite(averageGain) || !finite(averageLoss)) {
        reset();
        previous = close;
        continue;
      }

      result[i] = rsiValue(averageGain, averageLoss);
    }

    return result;
  }

  function evaluate(bars, asOfISO, period) {
    period = validPeriod(period === undefined ? 14 : period);
    var asOf = parseISO(asOfISO);

    if (asOf === null) {
      throw new TypeError("asOfISO 必须为真实行情源提供的带时区 ISO 时间");
    }

    // 每条输入必须代表一个真实交易日的完整四交易小时柱。
    // 无交易日历时不猜测假期；未来日和北京时间15:00前的当日不纳入。
    var completed = orderedBars(bars).filter(function (bar) {
      return dateStart(bar.date) + 15 * 3600000 - BEIJING_OFFSET <= asOf;
    });

    return evaluateCompleted(completed,period);
  }

  function evaluateCompleted(completed,period){
    var values = rsiSeries(completed.map(function (bar) {
      return bar.close;
    }), period);

    var signals = [];
    for (var i = 1; i < values.length; i++) {
      var current = values[i];
      var previous = values[i - 1];

      if (current === null || previous === null) continue;

      if (previous < 70 && current >= 70) {
        signals.push({
          side: "overbought",
          time: completed[i].stamp || closeTime(completed[i].date),
          value: current,
          previous: previous
        });
      } else if (previous > 30 && current <= 30) {
        signals.push({
          side: "oversold",
          time: completed[i].stamp || closeTime(completed[i].date),
          value: current,
          previous: previous
        });
      }
    }

    var count = completed.length;
    var value = count ? values[count - 1] : null;
    var previousValue = count > 1 ? values[count - 2] : null;

    return {
      value: value,
      previous: previousValue,
      zone: value === null ? "warming" :
        value >= 70 ? "overbought" :
        value <= 30 ? "oversold" : "neutral",
      barTime: count ? (completed[count - 1].stamp || closeTime(completed[count - 1].date)) : null,
      signals: signals,
      count: count
    };
  }

  function numberText(value) {
    if (!finite(value)) return "不可用";
    if (Object.is(value, -0)) value = 0;
    return String(Number(value.toPrecision(10)));
  }

  function signed(value) {
    return (value > 0 ? "+" : "") + numberText(value);
  }

  function nonnegative(value) {
    return finite(value) && value >= 0;
  }

  function volumeUnit(q) {
    var unit = q && q.qty_unit;
    return typeof unit === "string" && unit.trim() ? unit.trim() : "手";
  }

  function volume(q) {
    var value = q && q.stats && q.stats.volume_lots;
    return nonnegative(value) ? value : null;
  }

  function topLevel(levels) {
    if (!Array.isArray(levels) || !levels.length) return null;
    var level = levels[0];
    if (!level || typeof level !== "object") return null;

    var price = Array.isArray(level) ? level[0] : level.price;
    var size = Array.isArray(level) ? level[1] : undefined;

    if (!Array.isArray(level)) {
      var keys = ["volume_lots", "volume", "size", "qty", "quantity"];
      for (var i = 0; i < keys.length; i++) {
        if (nonnegative(level[keys[i]])) {
          size = level[keys[i]];
          break;
        }
      }
    }

    // 零价格通常表示没有该档，不能当作真实盘口。
    if (!finite(price) || price <= 0) return null;
    return {
      price: price,
      size: nonnegative(size) ? size : null
    };
  }

  function instrumentIdentity(q) {
    var instrument = q && q.instrument;
    if (!instrument || typeof instrument !== "object") return null;

    var keys = ["id", "code", "symbol"];
    var identity = null;

    for (var i = 0; i < keys.length; i++) {
      var value = instrument[keys[i]];
      if ((typeof value === "string" && value.trim()) ||
          finite(value)) {
        identity = [keys[i], String(value)];
        break;
      }
    }

    if (!identity) return null;
    return JSON.stringify([
      identity,
      instrument.exchange == null ? null : String(instrument.exchange),
      instrument.market == null ? null : String(instrument.market),
      instrument.type == null ? null : String(instrument.type)
    ]);
  }

  function describe(q, previous) {
    q = q && typeof q === "object" ? q : {};
    previous = previous && typeof previous === "object" ? previous : null;

    var time = parseISO(q.source_time);
    var oldTime = previous ? parseISO(previous.source_time) : null;
    var identity = instrumentIdentity(q);

    var comparable = previous !== null &&
      identity !== null &&
      identity === instrumentIdentity(previous) &&
      time !== null && oldTime !== null &&
      oldTime < time &&
      beijingDate(time) === beijingDate(oldTime);

    var unit = volumeUnit(q);
    var sameUnit = comparable && unit === volumeUnit(previous);
    var parts = [
      time === null ? "行情时间不可用" : beijingText(time)
    ];

    var last = nonnegative(q.last_price) ? q.last_price : null;
    var priceText = "最新价" + (last === null ? "不可用" : numberText(last) + (q.instrument?.unit || ""));

    if (comparable && last !== null && nonnegative(previous.last_price)) {
      priceText += "（较前次" + signed(last - previous.last_price) + "）";
    }
    parts.push(priceText);

    var currentVolume = volume(q);
    var volumeText = currentVolume === null ?
      "成交量不可用" : "成交量" + numberText(currentVolume) + unit;

    if (sameUnit && currentVolume !== null) {
      var oldVolume = volume(previous);
      if (oldVolume !== null) {
        volumeText += currentVolume >= oldVolume ?
          "（较前次+" + numberText(currentVolume - oldVolume) + unit + "）" :
          "（较前次回退" + numberText(oldVolume - currentVolume) +
            unit + "，可能发生数据修订）";
      }
    }
    parts.push(volumeText);

    function describeLevel(label, key) {
      var current = topLevel(q[key]);
      if (!current) return label + "不可用";

      var text = label + numberText(current.price);
      if (current.size !== null) {
        text += "/" + numberText(current.size) + unit;
      }

      if (comparable) {
        var old = topLevel(previous[key]);
        if (old) {
          var changes = ["价" + signed(current.price - old.price)];
          if (sameUnit && current.size !== null && old.size !== null) {
            changes.push("量" + signed(current.size - old.size) + unit);
          }
          text += "（较前次" + changes.join("、") + "）";
        }
      }
      return text;
    }

    if(q.bids?.length) parts.push(describeLevel("买一", "bids"));
    if(q.asks?.length) parts.push(describeLevel("卖一", "asks"));
    return parts.join("；") + "。";
  }

  function median(values) {
    var sorted = values.slice().sort(function (a, b) { return a - b; });
    var middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[middle] :
      sorted[middle - 1] / 2 + sorted[middle] / 2;
  }

  function mad(values, center) {
    return median(values.map(function (value) {
      return Math.abs(value - center);
    }));
  }

  function changeRate(current, previous) {
    if (!finite(current) || current <= 0 ||
        !finite(previous) || previous <= 0) {
      return null;
    }
    var value = (current - previous) / previous;
    return finite(value) ? value : null;
  }

  function percentage(value) {
    return (value > 0 ? "+" : "") + (value * 100).toFixed(2) + "%";
  }

  function anomaly(bars) {
    // 调用者须预先剔除未来及未收盘柱，本函数不使用系统当前时间。
    var ordered = orderedBars(bars);
    var count = ordered.length;
    var latest = count ? ordered[count - 1] : null;
    var prefix = latest ? closeTime(latest.date) + "：" : "";

    if (count < 21) {
      return prefix + "数据不足：至少需要20个先前已收盘bar。";
    }

    var history = ordered.slice(count - 21, count - 1);
    var latestReturn = changeRate(latest.close, history[19].close);

    // 20个先前bar内部提供19个真实相邻收盘收益率。
    var historicalReturns = [];
    for (var i = 1; i < history.length; i++) {
      var rate = changeRate(history[i].close, history[i - 1].close);
      if (rate !== null) historicalReturns.push(rate);
    }

    var historicalVolumes = history.map(function (bar) {
      return bar.volume;
    }).filter(nonnegative);

    var findings = [];
    var metrics = [];
    var missing = [];

    if (latestReturn !== null && historicalReturns.length === 19) {
      var returnMedian = median(historicalReturns);
      var returnMAD = mad(historicalReturns, returnMedian);
      var deviation = Math.abs(latestReturn - returnMedian);

      // MAD为零时使用0.3个百分点的尺度下限，避免除零和微噪声误报。
      var scale = Math.max(1.4826 * returnMAD, 0.003);
      var score = deviation / scale;

      metrics.push("收盘涨跌" + percentage(latestReturn));

      if (score >= 3.5) {
        findings.push(
          "价格" + (latestReturn >= 0 ? "上涨" : "下跌") +
          percentage(latestReturn) +
          "，较历史中位涨跌" + percentage(returnMedian) +
          "偏离" + (deviation * 100).toFixed(2) + "个百分点" +
          "（稳健偏离" + numberText(score) + "倍）"
        );
      }
    } else {
      missing.push("价格指标数据不足");
    }

    if (nonnegative(latest.volume) && historicalVolumes.length === 20) {
      var volumeMedian = median(historicalVolumes);

      if (volumeMedian > 0) {
        var multiple = latest.volume / volumeMedian;

        if (finite(multiple)) {
          metrics.push("量比" + numberText(multiple) + "倍");
          if (multiple >= 3) {
            findings.push(
              "成交量放大至历史中位数的" + numberText(multiple) +
              "倍（增加" + ((multiple - 1) * 100).toFixed(2) + "%）"
            );
          }
        } else {
          findings.push("成交量显著放大（量比超出数值范围）");
        }
      } else if (latest.volume > 0) {
        findings.push(
          "成交量由历史中位数0增至" + numberText(latest.volume) +
          "（原始volume单位，倍数不适用）"
        );
      } else {
        metrics.push("成交量及历史中位数均为0");
      }
    } else {
      missing.push("成交量指标数据不足");
    }

    if (findings.length) {
      return prefix + findings.concat(missing).join("；") + "。";
    }

    if (!metrics.length) {
      return prefix + "数据不足：价格或成交量缺失、异常或基准无效。";
    }

    return prefix + "未见显著价格涨跌或成交量放大（" +
      metrics.join("，") + "）" +
      (missing.length ? "；" + missing.join("；") : "") + "。";
  }

  root.MarketSignals = {
    rsiSeries: rsiSeries,
    evaluate: evaluate, evaluateCompleted,
    describe: describe,
    anomaly: anomaly
  };
})(typeof window !== "undefined" ? window : (globalThis.window = {}));
