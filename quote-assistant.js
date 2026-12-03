(function (global) {
  "use strict";

  let nextId = 0;
  const own = (object, key) =>
    object != null && Object.prototype.hasOwnProperty.call(object, key);
  const present = value => value !== null && value !== undefined && value !== "";
  const text = value => present(value) ? String(value) : "未提供";
  const number = value =>
    typeof value === "number" && Number.isFinite(value) ? String(Number(value.toFixed(6))) : "缺失";
  const symbolKey = q =>
    q && typeof q.symbol === "string" ? q.symbol.trim().toUpperCase() : "";
  const validQuote = q =>
    q !== null && typeof q === "object" && !Array.isArray(q) && !!symbolKey(q);
  const quoteKey = q =>
    validQuote(q) ? String(q.instrument?.exchange || q.exchange || "") +
      ":" + symbolKey(q) : "";
  const DEFAULT_PERIOD = { sma: 5, ema: 12, rsi: 14, cci:20, macd:12 };
  const INTENTS = new Set([
    "price", "change", "amount_change", "volume", "interest",
    "bid", "ask", "top", "book", "summary", "anomaly", "sma", "ema", "rsi","cci","macd"
  ]);

  function isIndex(q) {
    return q.instrument?.asset_type === "index" || q.isIndex === true ||
      /^(index|指数)$/i.test(q.asset_type || q.type || q.instrument_type || "") ||
      /^(SH000|SZ399)\d{3}$/.test(symbolKey(q));
  }

  function isFuture(q) {
    return q.instrument?.asset_type === "future" || q.isFuture === true || q.isFutures === true ||
      /^(future|futures|期货)$/i.test(q.asset_type || q.type || q.instrument_type || "") ||
      /^(?:[A-Z]+[.:])?[A-Z]{1,3}\d{3,4}$/.test(symbolKey(q));
  }

  function priceUnit(q) {
    if (q.instrument?.unit) return String(q.instrument.unit);
    if (present(q.price_unit)) return String(q.price_unit);
    if (isIndex(q) || /^(?:[A-Z]+[.:])?(IF|IH|IC|IM)\d{4}$/.test(symbolKey(q))) {
      return "点";
    }
    return isFuture(q) ? "价格单位未提供" : "元";
  }

  function field(q, name) {
    if (own(q.stats, name)) return q.stats[name];
    return q.extensions?.[name] ?? q[name];
  }

  function quoteHeading(q) {
    return text(q.name) + "（" + text(q.symbol) + "）";
  }

  function formatAnswer(q, intent) {
    if (own(DEFAULT_PERIOD, intent)) {
      return indicatorAnswer(q, { intent }, q.analysisBars);
    }

    const lines = [quoteHeading(q), "源时间：" + text(q.source_time)];
    const unit = priceUnit(q);

    switch (intent) {
      case "price":
        lines.push("最新价：" + number(q.last_price) + "（" + unit + "）");
        break;
      case "change":
        lines.push("比较基准："+(q.source==="eastmoney-futures"?"昨结算价":"昨收价"));
        lines.push("涨跌幅：" + number(field(q, "change_pct")) + "（%）");
        break;
      case "amount_change":
        lines.push("比较基准："+(q.source==="eastmoney-futures"?"昨结算价":"昨收价"));
        lines.push("涨跌额：" + number(field(q, "change")) + "（" + unit + "）");
        break;
      case "volume": {
        const lots = own(q.stats, "volume_lots") || own(q, "volume_lots");
        const value = lots ? field(q, "volume_lots") : field(q, "volume");
        lines.push("成交量：" + number(value) +
          "（" + (lots ? "手" : text(q.volume_unit || q.qty_unit)) + "）");
        break;
      }
      case "interest":
        if (!isFuture(q)) {
          lines.push("持仓量：不适用于股票或指数。");
        } else {
          lines.push("持仓量：" + number(field(q, "open_interest")) +
            "（" + text(q.open_interest_unit || q.qty_unit || "手") + "）");
        }
        break;
      case "bid":
      case "ask":
      case "top":
      case "book": {
        if (isIndex(q)) {
          lines.push("指数没有可交易的买卖盘口。");
          break;
        }
        const depth = intent === "book" ? 5 : 1;
        const sides = intent === "bid" ? ["bids"]
          : intent === "ask" ? ["asks"] : ["bids", "asks"];
        const labels = ["一", "二", "三", "四", "五"];
        let supplied = false;

        sides.forEach(side => {
          for (let i = 0; i < depth; i++) {
            const level = Array.isArray(q[side]) ? q[side][i] : null;
            if (level && (
              number(level.price) !== "缺失" || number(level.qty) !== "缺失"
            )) supplied = true;
            lines.push(
              (side === "bids" ? "买" : "卖") + labels[i] +
              "：价格 " + number(level && level.price) + "（" + unit + "），" +
              "数量 " + number(level && level.qty) + "（" + text(q.qty_unit) + "）"
            );
          }
        });

        if (!supplied) {
          lines.splice(2);
          lines.push(isFuture(q)
            ? "行情源未提供该期货盘口，不代表真实盘口为空。"
            : "行情源未提供所查询的盘口数据。");
        } else {
          lines.push("缺失表示源未提供；0 仅表示源明确报零。");
        }
        break;
      }
      default:
        throw new Error("不支持该查询，请询问价格、涨跌、盘口、持仓量或指标信息。");
    }

    return lines.join("\n");
  }

  function questionText(input) {
    const value = String(input || "").trim();
    if (!value) throw new Error("请输入问题，例如“当前最新价”。");
    if (value.length > 160) throw new Error("问题过长，请简写证券和指标。");
    return value;
  }

  // Normalize only time expressions so instrument names and indicator parameters stay intact.
  function timeText(input) {
    const durations = {五:5, 十五:15, 三十:30, 六十:60, 一:1, 四:4};
    return input.replace(/\s+/g, "").replace(/[零〇一二两兩三四五六七八九十百千]+(?=分钟|分鐘|小时|小時)/g,
      word => durations[word] ?? word);
  }

  function questionPeriod(input) {
    const value = timeText(input).replace(/\d+(?:分钟|分鐘|小时|小時|min\b|[mh]\b)/gi, "");
    const patterns = [
      /(?:CCI|SMA|EMA|RSI|均线|移动平均线|相对强弱指标)[（(]([^()（）]+)[）)]/i,
      /(?:CCI|SMA|EMA|RSI)(\d+(?:\.\d+)?)/i,
      /(?:CCI|SMA|EMA|RSI|均线|移动平均线|相对强弱指标)(?:周期为?|为)?(\d+(?:\.\d+)?)(?:日|天|期)?/i,
      /(\d+(?:\.\d+)?)(?:日|天|期)(?:的)?(?:CCI|SMA|EMA|RSI|均线|移动平均线|相对强弱指标)/i,
      /(?:周期|参数)(?:为|是|=|：|:)?(\d+(?:\.\d+)?)/i
    ];
    const values = patterns.map(pattern => value.match(pattern))
      .filter(Boolean).map(match => Number(match[1]));
    if (!values.length) return undefined;
    if (values.some(period => period !== values[0])) {
      throw new Error("请只指定一个指标周期。");
    }
    return validatePeriod(values[0]);
  }

  function validatePeriod(value, intent) {
    if (value === undefined || value === null || value === "") {
      return DEFAULT_PERIOD[intent];
    }
    if ((typeof value !== "number" && typeof value !== "string") ||
        (typeof value === "string" && !/^\d+$/.test(value.trim()))) {
      throw new Error("日周期须为 2～60 的整数。");
    }
    const period = Number(value);
    if (!Number.isInteger(period) || period < 2 || period > 60) {
      throw new Error("日周期须为 2～60 的整数。");
    }
    return period;
  }

  function questionTimeframe(input) {
    const compact = timeText(input);
    const minutes=compact.match(/(\d+)(?:分钟|分鐘|min|m\b)/i);
    if(minutes)return ["5","15","30","60"].includes(minutes[1])?minutes[1]+"m":"unsupported";
    if(/(?:[零〇一二两兩三四五六七八九十百千]+)(?:分钟|分鐘|小时|小時)/.test(compact))return "unsupported";
    if(/(?:^|\D)1(?:小时|小時|h\b)/i.test(compact))return "60m";
    if(/周线|周K|周周期/i.test(compact))return "weekly";
    if(/月线|月K|月周期/i.test(compact))return "monthly";
    if (/4(?:小时|小時)|4h|四小时|四小時/i.test(compact)) return "4h";
    if (/\d+(?:分钟|分鐘|小时|小時)|\d+(?:m|h)\b|周线|月线/i.test(compact)) {
      return "unsupported";
    }
    if (/日线|日级|日周期|每天|每日|\d+(?:日|天)|daily|1d/i.test(compact)) {
      return "daily";
    }
    return undefined;
  }

  function indicatorQuestion(input) {
    const params=input.match(/MACD\s*[(（]([^()（）]+)[)）]/i);
    if(params && params[1].replace(/\s+/g,"").replace(/[，、]/g,",")!=="12,26,9")throw Error("MACD 当前支持参数（12,26,9）。");
    const main=questionText(input).split(/(?:[，,。？?\s]*(?:以及|并且|另外|并|和)?\s*(?:现在|当前)?(?:是否(?:可以|适合|能)?|能否|能不能|可不可以|可以)(?:考虑)?(?:入场|进场|开仓|触发)?(?:做多|买入|开多))/)[0];
    return main.trim() || questionText(input);
  }

  function parse(input) {
    const original = timeText(indicatorQuestion(input)).replace(/(?:帮我)?计算(?:一下)?|目前多少/g,"").replace(/(日线|4小时)级别的/gi,"$1");
    let value = original.replace(/\s+/g, "").replace(/(五档盘口|买一|卖一)(?:的)?(?:报价|价格)/g,"$1").replace(/未平仓量/g,"持仓量");
    const pattern = /指数移动平均线|指数移动平均|指数均线|简单移动平均线|简单移动平均|移动平均线|相对强弱指标|买一(?:和|及|、|\/)?卖一|五档盘口|五档|买卖盘口|盘口|买一|卖一|最新价格|最新价|价格|股价|多少钱|什么价|涨跌幅|涨幅|跌幅|涨跌额|涨跌|成交量|持仓量|行情异常|异常|异动|行情摘要|摘要|概况|总结|行情概览|MACD|CCI|SMA|EMA|RSI|均线/gi;
    const matches = Array.from(value.matchAll(pattern));
    if (matches.length !== 1) {
      throw new Error("请写明品种、周期和指标，例如「沪金日线 MACD 是否触发做多信号」。");
    }

    const match = matches[0];
    const word = match[0].toUpperCase();
    const intent = /^(最新价格|最新价|价格|股价|多少钱|什么价)$/.test(word) ? "price"
      : /^(涨跌幅|涨幅|跌幅)$/.test(word) ? "change"
      : /^(涨跌额|涨跌)$/.test(word) ? "amount_change"
      : word === "成交量" ? "volume"
      : word === "持仓量" ? "interest"
      : word === "买一" ? "bid"
      : word === "卖一" ? "ask"
      : /^买一/.test(word) ? "top"
      : /^(五档盘口|五档|买卖盘口|盘口)$/.test(word) ? "book"
      : /^(行情异常|异常|异动)$/.test(word) ? "anomaly"
      : /^(行情摘要|摘要|概况|总结|行情概览)$/.test(word) ? "summary"
      : /^(EMA|指数移动平均线|指数移动平均|指数均线)$/.test(word) ? "ema"
      : /^(RSI|相对强弱指标)$/.test(word) ? "rsi"
      : word==="MACD"?"macd":word==="CCI"?"cci":"sma";

    const indicator = own(DEFAULT_PERIOD, intent);
    const period = indicator ? questionPeriod(original) : undefined;
    const timeframe = indicator ? questionTimeframe(original) : undefined;

    let prefix = value.slice(0, match.index);
    let suffix = value.slice(match.index + match[0].length);

    if (indicator) {
      const stripParameters = part => part
        .replace(/[（(][^()（）]*[）)]/g, "")
        .replace(/\d+(?:分钟|分鐘|小时|小時|min\b|[mh]\b)/gi, "")
        .replace(/(?:周期|参数)(?:为|是|=|：|:)?\d+(?:\.\d+)?/g, "")
        .replace(/(?:最近|近)?\d+(?:\.\d+)?(?:日|天|期|小时|小時|h|m)(?![A-Za-z])/gi, "")
        .replace(/(?:5|15|30|60)(?:分钟|分鐘|min|m)|四小时|四小時|日线|周线|月线|日级|日周期|每日|每天|daily|级别|周期/gi, "");
      prefix = stripParameters(prefix);
      suffix = stripParameters(suffix).replace(/^(?:指标)?(?:的)?(?:最新值|当前值)$/, "");
    }

    const clean = part => part
      .replace(/[，,。.!！?？：:]/g, "")
      .replace(/^(?:请问|麻烦|请|帮我)(?:查询|查看|查一下|查|看看|看一下)?/, "")
      .replace(/^(?:查询|查看|查一下|查|看看|看一下)/, "")
      .replace(/(?:是多少|多少|怎么样|如何|是什么|的数值|数值|是多少手|有多少手|呢|吗)$/g, "")
      .replace(/^(?:现在|目前)(?:的)?/, "")
      .replace(/^的|的$/g, "")
      .trim();

    prefix = clean(prefix).replace(/^(?:当前|现在)(?=.+)/,"").replace(/(?:品种|合约)?(?:的)*$/,"").replace(/(?:今天|今日|目前|现在)(?:的)?$/, "").replace(/的$/, "");
    suffix = clean(suffix).replace(/^(?:(?:的)?(?:指标|数值|值|情况)|现在|目前|当前|为多少|为|是|多少|以及|并且|和|的)+$/,"");
    if(indicator && /^[0-9]+$/.test(suffix))suffix="";
    if (prefix && suffix) {
      throw new Error("请按“证券名称或完整代码 + 查询项目”提问。");
    }

    return { target: prefix || suffix, intent, period, timeframe };
  }

  function refersToCurrent(target, q) {
    if (!target || /^(它|当前|当前品种|当前证券|当前标的|该股票|该合约|这只股票|这个品种|这只股票的)$/.test(target)) {
      return true;
    }
    if (!validQuote(q)) return false;

    const aliases = [
      q.name, q.short_name, q.shortName, q.abbr, q.symbol, q.code
    ];
    if (Array.isArray(q.aliases)) aliases.push.apply(aliases, q.aliases);

    const key = target.toUpperCase();
    return aliases.some(alias =>
      typeof alias === "string" && alias.trim().toUpperCase() === key
    );
  }

  function signalText(value, emptyMessage) {
    if (!present(value)) return emptyMessage;
    if (typeof value === "string") return value.trim() || emptyMessage;
    if (Array.isArray(value)) {
      return value.length
        ? value.map(item => signalText(item, emptyMessage)).join("\n")
        : emptyMessage;
    }
    if (typeof value === "object") {
      for (const key of ["text", "message", "summary", "description"]) {
        if (present(value[key])) return signalText(value[key], emptyMessage);
      }
      try {
        return JSON.stringify(value) || emptyMessage;
      } catch (_) {
        return "信号结果无法展示。";
      }
    }
    return String(value);
  }

  function barDate(value) {
    if (!present(value)) throw new Error("已收盘日线缺少行情日期。");
    let date;
    if (typeof value === "number") {
      const digits = String(value);
      if (/^\d{8}$/.test(digits)) {
        date = digits.slice(0, 4) + "-" + digits.slice(4, 6) + "-" + digits.slice(6);
      } else {
        const stamp = new Date(value < 1e12 ? value * 1000 : value);
        if (!Number.isFinite(stamp.getTime())) throw new Error("日线行情日期无效。");
        date = stamp.toISOString().slice(0, 10);
      }
    } else {
      const raw = String(value).trim();
      const match = raw.match(/^(\d{4})[-/]?(\d{2})[-/]?(\d{2})(?:$|[T\s])/);
      if (!match) throw new Error("日线行情日期格式无效。");
      date = match[1] + "-" + match[2] + "-" + match[3];
    }
    const stamp = new Date(date + "T00:00:00Z");
    if (!Number.isFinite(stamp.getTime()) || stamp.toISOString().slice(0, 10) !== date) {
      throw new Error("日线行情日期无效。");
    }
    return date;
  }

  function dailySeries(bars) {
    if (!Array.isArray(bars) || !bars.length) {
      throw new Error("暂无已收盘日线，无法计算该指标。");
    }

    const byDate = new Map();
    for (const bar of bars) {
      if (!bar || typeof bar !== "object") throw new Error("已收盘日线数据格式无效。");
      if (bar.closed === false || bar.isClosed === false ||
          bar.confirmed === false || bar.complete === false ||
          bar.is_closed === false || bar.isFinal === false) continue;

      const frame = bar.timeframe ?? bar.interval ?? bar.period;
      if (present(frame) && !/^(1d|d|day|daily|日|日线|日周期)$/i.test(String(frame))) {
        throw new Error("仅支持已收盘日线，不能使用其他周期冒充日线。");
      }

      // 同时支持对象柱和 [时间, 开, 高, 低, 收, ...] 柱。
      const date = barDate(Array.isArray(bar) ? bar[0]
        : bar.trading_date ?? bar.trade_date ?? bar.date ??
          bar.close_time ?? bar.time ?? bar.timestamp);
      const raw = Array.isArray(bar) ? bar[4] : bar.close ?? bar.close_price;
      const close = typeof raw === "number" ? raw
        : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN;

      if (!Number.isFinite(close)) {
        throw new Error(date + " 的日线收盘价缺失或无效，无法计算。");
      }
      if (byDate.has(date)) throw new Error(date + " 存在重复日线，无法确定真实收盘价。");
      byDate.set(date, { date, close });
    }

    const series = Array.from(byDate.values()).sort((a, b) =>
      a.date.localeCompare(b.date));
    if (!series.length) throw new Error("暂无已收盘日线，无法计算该指标。");
    return series;
  }

  function mean(values) {
    return values.reduce((sum, value) => sum + value / values.length, 0);
  }

  function calculate(series, intent, period) {
    const values = series.map(bar => bar.close);
    const required = intent === "rsi" ? period + 1 : period;
    if (values.length < required) {
      throw new Error(
        intent.toUpperCase() + "（日线，" + period + "期）需要至少 " +
        required + " 根已收盘日线，目前仅有 " + values.length + " 根。"
      );
    }
    if (intent === "sma") return mean(values.slice(-period));

    if (intent === "ema") {
      let result = mean(values.slice(0, period));
      const alpha = 2 / (period + 1);
      for (let i = period; i < values.length; i++) {
        result = alpha * values[i] + (1 - alpha) * result;
      }
      return result;
    }

    let gain = 0;
    let loss = 0;
    for (let i = 1; i <= period; i++) {
      const delta = values[i] - values[i - 1];
      gain += Math.max(delta, 0) / period;
      loss += Math.max(-delta, 0) / period;
    }
    for (let i = period + 1; i < values.length; i++) {
      const delta = values[i] - values[i - 1];
      gain = gain * (period - 1) / period + Math.max(delta, 0) / period;
      loss = loss * (period - 1) / period + Math.max(-delta, 0) / period;
    }
    // 完全无涨跌时约定为 50；仅上涨为 100，仅下跌为 0。
    return gain === 0 && loss === 0 ? 50
      : loss === 0 ? 100
      : 100 - 100 / (1 + gain / loss);
  }

  function indicatorAnswer(q, request, bars) {
    const { intent, timeframe } = request;
    const period = validatePeriod(request.period, intent);
    if(q.source==="eastmoney-futures" && intent==="rsi" && timeframe!=="daily")return quoteHeading(q)+"\n该合约支持日线 RSI，请指定日线。";
    if (intent === "rsi" && (!timeframe || timeframe === "4h")){
      const points = q.instrument?.exchange === "SHFE" ? q.fourHours || [] :
        dailySeries(bars).map(b=>({stamp:b.date+'T15:00:00+08:00',close:b.close}));
      const r=global.MarketSignals.evaluateCompleted(points,period);
      if(r.value===null)throw Error("完整的 4 小时线不足，暂时无法计算。");
      return quoteHeading(q)+"\n4 小时 RSI（"+period+"） "+r.value.toFixed(2)+"\n收盘时间 "+r.barTime;
    }
    if(timeframe && timeframe !== "daily")throw Error("均线支持已收盘日线；RSI 支持日线或 4 小时线。");
    if(intent==="cci"){
      const result=global.dailyCCI(bars,period);
      const details=[quoteHeading(q),"已收盘日线 CCI（"+period+"） "+result.value.toFixed(2)+" · "+result.date];
      const day=q.source_time?.slice(0,10),clock=q.source_time?.slice(11,16);
      const previous=new Date(day+"T12:00:00Z");
      do{previous.setUTCDate(previous.getUTCDate()-1);}while([0,6].includes(previous.getUTCDay()));
      if((!q.archivedDaily || result.date===previous.toISOString().slice(0,10)) && day>result.date && clock>="09:00" && clock<"15:00" &&
         [q.stats?.high,q.stats?.low,q.last_price].every(n=>typeof n==="number"&&n>0)){
        const partial=global.dailyCCI([...bars,{date:day,high:q.stats.high,low:q.stats.low,close:q.last_price}],period);
        details.splice(1,0,"盘中日线 CCI（"+period+"） "+partial.value.toFixed(2)+" · "+q.source_time.slice(0,19).replace("T"," ")+" 北京时间，尚未收盘");
      }
      return details.join("\n");
    }
    const series = dailySeries(bars);
    const value = calculate(series, intent, period);
    if (!Number.isFinite(value)) throw new Error("指标计算结果无效，请检查日线数据。");

    const last = series[series.length - 1];
    const method = intent === "sma" ? "最近" + period + "根日线收盘价均值"
      : intent === "ema" ? "前" + period + "根收盘价的SMA作种子，再指数平滑"
      : "Wilder平滑；连续无涨跌时记为50";
    return [
      quoteHeading(q),
      "行情日期：" + last.date + "（最后一根已收盘日线）",
      intent.toUpperCase() + "：" + String(Number(value.toFixed(6))) +
        "（日线，" + period + "期，单位：" +
        (intent === "rsi" ? "无量纲，范围0～100" : priceUnit(q)) + "）",
      "计算：" + method + "。",
      "数据范围：" + series[0].date + "～" + last.date +
        "，共" + series.length + "根已收盘日线。"
    ].join("\n");
  }

  function normalizeIntent(data, input) {
    if (!data || typeof data !== "object" || Array.isArray(data) ||
        typeof data.intent !== "string" || !INTENTS.has(data.intent.toLowerCase())) {
      throw new Error("AI未返回有效查询意图，请改用明确的证券名称和查询项目。");
    }
    if (present(data.target) && typeof data.target !== "string") {
      throw new Error("AI返回的查询标的格式无效。");
    }

    const intent = data.intent.toLowerCase();
    const target = (data.target || "").trim();
    if (target.length > 160) throw new Error("AI返回的查询标的过长。");
    const request = { intent, target };
    if (own(DEFAULT_PERIOD, intent)) {
      const explicitPeriod = questionPeriod(input);
      // 周期类型以用户原文为准，不能由AI将4小时改成日线。
      request.timeframe = questionTimeframe(input);
      const minuteFrame = request.timeframe?.match(/^(\d+)m$/);
      const inferredPeriod = minuteFrame && Number(data.period) === Number(minuteFrame[1])
        ? DEFAULT_PERIOD[intent] : data.period;
      request.period = validatePeriod(explicitPeriod ?? inferredPeriod, intent);
    }
    return request;
  }

  function isLocal() {
    const hostname = global.location?.hostname || "";
    return /^(localhost|127(?:\.\d{1,3}){3}|\[?::1\]?)$/i.test(hostname);
  }

  async function resolveIntent(input, symbol, signal, previousTurn) {
    const endpoint = isLocal() ? "/api/ai/intent" :
      document.querySelector('meta[name="market-intent-endpoint"]')?.content;
    if (!endpoint) return parse(input);

    const params={method:"POST",headers:{"Content-Type":"application/json"},
      signal,body:JSON.stringify({question:input,current:symbol || "",
        page:[document.title,document.querySelector('#scope-title')?.textContent].filter(Boolean).join(' · ').slice(0,64),
        previous:previousTurn})};
    let response=await fetch(endpoint,params);
    if(response.status===422){
      const info=await response.clone().json().catch(()=>null);
      if(Array.isArray(info?.detail) && info.detail.some(e=>e.type==="extra_forbidden" && ["page","previous"].includes(e.loc?.at(-1)))){
        response=await fetch(endpoint,{...params,body:JSON.stringify({question:input,current:symbol || ""})});
      }
    }
    if(isLocal() && response.status===502 && !signal.aborted)response=await fetch(endpoint,params);
    if(!response.ok){
      const error=await response.json().catch(()=>null);
      throw Error(typeof error?.detail==="string"?error.detail:"易方达 AI 暂时无法处理这个问题，请稍后重试。");
    }
    const data=await response.json();
    if(data.intent==="conversation" && typeof data.answer==="string" && data.answer.trim())return data;
    if(data.intent==="unsupported"){
      const candidate=parse(input);
      if(own(DEFAULT_PERIOD,candidate.intent))return candidate;
      throw Error("请在问题里写出品种名称和要查询的行情或指标。");
    }
    return {...normalizeIntent(data,input),model:data.model};
  }

  function snapshotQuote(q) {
    if (!validQuote(q)) return null;
    return {
      ...q,
      instrument: q.instrument ? { ...q.instrument } : undefined,
      stats: q.stats ? { ...q.stats } : undefined,
      extensions: q.extensions ? { ...q.extensions } : undefined,
      bids: Array.isArray(q.bids) ? q.bids.map(level => level && { ...level }) : q.bids,
      asks: Array.isArray(q.asks) ? q.asks.map(level => level && { ...level }) : q.asks,
      analysisBars: copyBars(q.analysisBars)
    };
  }

  function copyBars(bars) {
    return Array.isArray(bars)
      ? bars.map(bar => Array.isArray(bar) ? bar.slice()
        : bar && typeof bar === "object" ? { ...bar } : bar)
      : undefined;
  }

  function mount(host, options = {}) {
    if (!host || typeof host.replaceChildren !== "function") {
      throw new TypeError("QuoteAssistant.mount需要有效的DOM容器。");
    }
    const doc = host.ownerDocument;
    const id = "quote-assistant-" + (++nextId);
    const section = doc.createElement("section");
    const help = doc.createElement("p");
    const form = doc.createElement("form");
    const input = doc.createElement("input");
    const button = doc.createElement("button");
    const answer = doc.createElement("div");

    section.className = "quote-assistant";
    help.id = id + "-help";
    help.textContent = options.help || "可询问价格、涨跌、盘口、持仓量或指标信息。";
    input.type = "text";
    input.name = "question";
    input.maxLength = 160;
    input.autocomplete = "off";
    input.placeholder = "请输入问题";
    input.setAttribute("aria-label", "行情问题");
    input.setAttribute("aria-describedby", help.id);
    button.type = "submit";
    button.textContent = "提问";
    answer.className = "quote-assistant-answer";
    answer.style.whiteSpace = "pre-wrap";
    answer.setAttribute("aria-live", "polite");
    answer.hidden = true;

    const clear=doc.createElement("button");
    clear.type="button";clear.textContent="清空";
    clear.onclick=()=>{cancel();lastTurn="";clearAnswer();input.value="";input.focus();};
    input.oninput=()=>{cancel();clearAnswer();};
    form.append(input, button, clear);
    section.append(help, form, answer);
    host.replaceChildren(section);

    let current = null;
    let lastTurn = "";
    let previous = null;
    let closedBars;
    let revision = 0;
    let controller = null;

    function getCurrent() {
      const value = typeof options.getCurrent === "function"
        ? options.getCurrent() : current;
      return validQuote(value) ? value : null;
    }

    function cancel() {
      revision++;
      if (controller) controller.abort();
      controller = null;
      form.removeAttribute("aria-busy");
    }

    function clearAnswer() {
      answer.textContent = "";
      answer.hidden = true;
    }

    function display(value) {
      answer.textContent = value;
      answer.hidden = false;
    }

    form.addEventListener("submit", async event => {
      event.preventDefault();
      cancel();
      const token = revision;
      controller = new AbortController();
      const activeController = controller;
      let selectionKey;

      function stillCurrent() {
        return token === revision && !activeController.signal.aborted &&
          (!selectionKey || quoteKey(getCurrent()) === selectionKey);
      }

      try {
        const question = questionText(input.value);
        function reply(value) {
          display(value);
          lastTurn = (question + "\n" + value).slice(0,560);
        }
        const selected = snapshotQuote(getCurrent());
        selectionKey = quoteKey(selected);
        const selectedIsUpdated = selectionKey === quoteKey(current);
        const bars = selectedIsUpdated ? copyBars(closedBars) : undefined;
        const prev = selectedIsUpdated ? snapshotQuote(previous) : null;

        display("正在查询…");
        form.setAttribute("aria-busy", "true");
        const explanation = /你(?:能|可以|会)(?:做什么|干什么|帮我什么)|你(?:有|支持)(?:哪些|什么)功能|什么意思|是什[么麼]意思|^(?:请问|请解释一下)?什么是/.test(question);
        if (global.MarketResearch && !explanation) {
          const url = new URL(global.location.href);
          const market = url.searchParams.get("market") ||
            (url.pathname.includes("futures") ? "futures" : "cn");
          const replay = !!(global.worldReplay?.isReplay() || document.body.dataset.replay === "true" || url.searchParams.has("at"));
          const response = await global.MarketResearch.ask(question, selected?.symbol || options.getSelection?.() || "",
            market, selected?.name || "", activeController.signal, replay);
          if (!stillCurrent()) return;
          if (response?.handled) {
            reply(response.answer);
            global.MarketResearch.details(answer, response);
            return;
          }
        }
        const request = await resolveIntent(question, selected?.symbol || options.getSelection?.(), activeController.signal, lastTurn);
        if (!stillCurrent()) return;
        if (request.intent === "conversation") { reply(request.answer); return; }
        if (request.intent === "summary" && global.summarizeHeatmap) {
          const summary = global.summarizeHeatmap(question, request.target, Boolean(options.getSelection?.()));
          if (summary) {
            const result = await summary;
            if (stillCurrent()) reply(result);
            return;
          }
        }

        const useCurrent = refersToCurrent(request.target, selected);
        let q = selected;
        const contextual = options.getSelection?.();
        const needsBars = own(DEFAULT_PERIOD, request.intent) || request.intent === "anomaly";
        const needsBook = ["book","bid","ask","top"].includes(request.intent) && isFuture(selected || {});
        const reload = !useCurrent || (!selected && contextual) || (selected && (needsBook || (needsBars && !bars?.length)));
        if (reload) {
          if (typeof options.lookup !== "function") {
            throw new Error("当前页面未提供其他品种查询能力。");
          }
          q = snapshotQuote(await options.lookup(useCurrent ? (selected?.symbol || contextual) : request.target, request, activeController.signal));
          if (!stillCurrent()) return;
          if (!validQuote(q)) throw new Error("未找到该品种，请使用证券名称或完整代码。");
        }
        if (!validQuote(q)) throw new Error("请点选品种，或在问题里写出名称或代码。");

        let result;
        const analysisBars = reload ? q.analysisBars : bars;
        if (options.answer) {
          result = await options.answer(q, request, activeController.signal);
        } else if (own(DEFAULT_PERIOD, request.intent)) {
          const askedLong=/做多|开多|买入/.test(question);
          if(request.timeframe==="4h" || (request.intent==="rsi"&&!request.timeframe)){
            if(request.intent==="rsi"&&!askedLong)result=indicatorAnswer(q,request,analysisBars);
            else{
              let four=q.fourHours;
              if(!four?.length && (q.instrument?.asset_type!=="future" || /^CFFEX\.(?:IH|IF|IC|IM)/.test(q.symbol)))four=analysisBars;
              if(!four?.length || (request.intent==="cci" && four.some(b=>!Number.isFinite(b.high))))throw Error("该合约暂无足够的已收盘4小时K线计算此指标。");
              result=MarketFrames.describe(q,{...request,timeframe:"4h"},four.map(b=>({...b,date:b.stamp||b.date})),askedLong,true);
            }
          }else{
            const frame=request.timeframe||"daily";
            if(!MarketFrames.names[frame])throw Error("可查询5、15、30、60分钟以及日线、周线、月线指标。");
            const data=await MarketFrames.load(q.symbol,frame,activeController.signal);
            result=MarketFrames.describe(q,{...request,timeframe:frame},data,askedLong);
          }
        } else if (request.intent === "summary" || request.intent === "anomaly") {
          const method = request.intent === "summary" ? "describe" : "anomaly";
          const signals = global.MarketSignals;
          if (!signals || typeof signals[method] !== "function") {
            throw new Error(request.intent === "summary"
              ? "当前页面未提供行情摘要能力。" : "当前页面未提供异常分析能力。");
          }
          const value = method==="describe" ? signals.describe(q,useCurrent ? prev : null) : signals.anomaly(analysisBars);
          if (!stillCurrent()) return;
          result = [
            quoteHeading(q),
            "源时间：" + text(q.source_time),
            signalText(value, request.intent === "summary"
              ? "暂无可用摘要。" : "未发现可报告的异常。")
          ].join("\n");
        } else {
          result = formatAnswer(q, request.intent);
        }

        if (stillCurrent()) reply(result);
      } catch (error) {
        if (token === revision && !activeController.signal.aborted &&
            (!selectionKey || quoteKey(getCurrent()) === selectionKey)) {
          display(error instanceof Error ? error.message : "查询失败，请重试。");
        }
      } finally {
        if (token === revision) {
          form.removeAttribute("aria-busy");
          controller = null;
        }
      }
    });

    current = snapshotQuote(getCurrent());

    return {
      update(q, prev, bars) {
        const next = snapshotQuote(q);
        if (current && quoteKey(next) !== quoteKey(current)) {
          lastTurn = "";
          cancel();
          clearAnswer();
        }
        current = next;
        previous = snapshotQuote(prev);
        // 当前品种只使用update明确传入的已收盘日线。
        closedBars = copyBars(bars);
      },
      reset() {
        lastTurn = "";
        cancel();
        current = null;
        previous = null;
        closedBars = undefined;
        input.value = "";
        clearAnswer();
      }
    };
  }

  // parse 可独立使用，指标值由行情数据计算。
  global.QuoteAssistant = {
    mount,
    parse,
    formatAnswer,
    indicatorAnswer
  };
})(typeof window !== "undefined" ? window : globalThis);
