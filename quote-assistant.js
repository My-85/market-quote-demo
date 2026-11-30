(function (global) {
  "use strict";

  let nextId = 0;
  const own = (object, key) =>
    object != null && Object.prototype.hasOwnProperty.call(object, key);
  const present = value => value !== null && value !== undefined && value !== "";
  const text = value => present(value) ? String(value) : "未提供";
  const number = value =>
    typeof value === "number" && Number.isFinite(value)
      ? String(value)
      : "缺失";
  const symbolKey = q =>
    q && typeof q.symbol === "string"
      ? q.symbol.trim().toUpperCase()
      : "";
  const validQuote = q =>
    q !== null && typeof q === "object" && !Array.isArray(q) && !!symbolKey(q);

  function isIndex(q) {
    return q.isIndex === true ||
      /^(index|指数)$/i.test(q.asset_type || q.type || q.instrument_type || "") ||
      /^(SH000|SZ399)\d{3}$/.test(symbolKey(q));
  }

  function isFuture(q) {
    return q.isFuture === true || q.isFutures === true ||
      /^(future|futures|期货)$/i.test(q.asset_type || q.type || q.instrument_type || "") ||
      /^(?:[A-Z]+[.:])?[A-Z]{1,3}\d{3,4}$/.test(symbolKey(q));
  }

  function priceUnit(q) {
    if (q.instrument?.unit) return q.instrument.unit;
    if (present(q.price_unit)) return String(q.price_unit);
    if (isIndex(q) || /^(?:[A-Z]+[.:])?(IF|IH|IC|IM)\d{4}$/.test(symbolKey(q))) {
      return "点";
    }
    return isFuture(q) ? "价格单位未提供" : "元";
  }

  function field(q, name) {
    // 原网页将统计字段放在 stats 中；也兼容同名顶层标准字段。
    if (own(q.stats, name)) return q.stats[name];
    return q.extensions?.[name] ?? q[name];
  }

  function quoteHeading(q) {
    return text(q.name) + "（" + text(q.symbol) + "）";
  }

  function formatAnswer(q, intent) {
    const lines = [
      quoteHeading(q),
      "源时间：" + text(q.source_time)
    ];
    const unit = priceUnit(q);

    switch (intent) {
      case "price":
        lines.push("最新价：" + number(q.last_price) + "（" + unit + "）");
        break;
      case "change":
        lines.push("涨跌幅：" + number(field(q, "change_pct")) + "（%）");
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
      case "rsi":
        lines.push("RSI：" + number(q.rsi) + "（4 小时，收盘时间 " + text(q.rsi_time) + "）");
        if (number(q.rsi) === "缺失") {
          lines.push("已收盘的历史数据不足，或指标尚在加载。");
        }
        break;
      default: {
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
          lines.push(isFuture(q)
            ? "行情源未提供该期货盘口，不代表真实盘口为空。"
            : "行情源未提供所查询的盘口数据。");
        } else {
          lines.push("缺失表示源未提供；0 仅表示源明确报零。");
        }
      }
    }

    return lines.join("\n");
  }

  function parse(input) {
    let value = String(input || "").trim();
    if (!value) throw new Error("请输入问题，例如“当前最新价”。");
    if (value.length > 160) throw new Error("问题过长，请简写证券和指标。");

    value = value.replace(/\s+/g, "")
      .replace(/^[，,。.!！?？]+|[，,。.!！?？]+$/g, "")
      .replace(/^(?:请问|麻烦|请|帮我)(?:查询|查看|查一下|查|看看|看一下)?/, "")
      .replace(/^(?:查询|查看|查一下|查|看看|看一下)/, "")
      .replace(/(?:是多少|多少|怎么样|如何|是什么|的数值|数值|呢|吗)$/, "");

    value = value.replace(/(?:现在|目前|当前)?(?:多少钱|什么价|报多少)$/,"最新价").replace(/现在(?=的?最新价)/,"").replace(/有多少手$/,"");
    const pattern = /五档盘口|五档|买一(?:和|及|、)?卖一|买一|卖一|最新价|涨跌幅|成交量|持仓量|RSI/gi;
    const matches = Array.from(value.matchAll(pattern));
    if (matches.length !== 1) {
      throw new Error("每次只问一个指标：最新价、涨跌幅、五档或买一卖一、成交量、持仓量、RSI。");
    }

    const match = matches[0];
    if (match.index + match[0].length !== value.length) {
      throw new Error("请按“证券名称或完整代码 + 指标”提问，不支持预测、计算或交易指令。");
    }

    const target = value.slice(0, match.index).replace(/的$/, "");
    const word = match[0].toUpperCase();
    const intent = word === "最新价" ? "price"
      : word === "涨跌幅" ? "change"
      : word === "成交量" ? "volume"
      : word === "持仓量" ? "interest"
      : word === "RSI" ? "rsi"
      : word === "买一" ? "bid"
      : word === "卖一" ? "ask"
      : word.startsWith("买一") ? "top"
      : "book";

    return { target, intent };
  }

  function refersToCurrent(target, q) {
    if (!target || /^(它|当前|当前品种|当前证券|当前标的)$/.test(target)) {
      return true;
    }
    if (!validQuote(q)) return false;

    const aliases = [
      q.name, q.short_name, q.shortName, q.abbr,
      q.symbol, q.code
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
      // 不猜测 MarketSignals 的返回结构，也不丢弃其结果。
      try {
        return JSON.stringify(value) || emptyMessage;
      } catch (_) {
        return "信号结果无法展示。";
      }
    }
    return String(value);
  }

  global.QuoteAssistant = {
    mount: function (host, options) {
      if (!host || typeof host.appendChild !== "function") {
        throw new TypeError("host 必须是 DOM 容器。");
      }
      if (!options || typeof options.getCurrent !== "function" ||
          typeof options.lookup !== "function") {
        throw new TypeError("必须提供 getCurrent 和 lookup 回调。");
      }

      const getCurrent = options.getCurrent;
      const lookup = options.lookup;
      const doc = host.ownerDocument;
      const root = doc.createElement("section");
      const id = "quote-assistant-" + (++nextId);

      function element(tag, content) {
        const node = doc.createElement(tag);
        if (content !== undefined) node.textContent = content;
        return node;
      }

      const title = element("h3", "行情助手");
      title.id = id + "-title";
      root.setAttribute("aria-labelledby", title.id);

      const help = element("p",
        "规则解析，不使用模型 API。例：平安银行最新价、SH000905涨跌幅、IF2612持仓量、贵州茅台五档盘口、当前品种RSI。");
      help.id = id + "-help";

      const form = element("form");
      const label = element("label", "行情问题");
      const input = element("input");
      input.id = id + "-query";
      input.type = "text";
      input.maxLength = 160;
      input.autocomplete = "off";
      input.setAttribute("aria-describedby", help.id);
      label.htmlFor = input.id;

      const submit = element("button", "查询");
      submit.type = "submit";
      const clear = element("button", "清空");
      clear.type = "button";

      const status = element("p");
      status.setAttribute("role", "status");
      status.setAttribute("aria-live", "polite");
      status.setAttribute("aria-atomic", "true");

      function outputSection(heading) {
        const box = element("section");
        const h = element("h4", heading);
        const output = element("div");
        output.style.whiteSpace = "pre-wrap";
        box.append(h, output);
        return { box, output };
      }

      const answer = outputSection("查询结果");
      const summary = outputSection("当前行情摘要");
      const anomaly = outputSection("已收盘 K 线异常提示");
      const note = element("p", "仅展示行情与规则信号，不构成投资建议。");

      form.append(label, input, submit, clear);
      root.append(title, help, form, status,
        answer.box, summary.box, anomaly.box, note);
      host.appendChild(root);

      let requestVersion = 0;
      let signalVersion = 0;
      let observedKey = "";
      let ready = false;

      function clearAnswer() {
        answer.output.textContent = "";
        status.textContent = "";
        root.removeAttribute("aria-busy");
      }

      function observe(q) {
        const key = symbolKey(q);
        if (ready && key !== observedKey) {
          requestVersion++;
          signalVersion++;
          clearAnswer();
          summary.output.textContent = "";
          anomaly.output.textContent = "";
        }
        observedKey = key;
        ready = true;
      }

      function readCurrent() {
        const q = getCurrent();
        if (q !== null && !validQuote(q)) {
          throw new Error("当前标准行情无效。");
        }
        observe(q);
        return q;
      }

      function reset() {
        requestVersion++;
        signalVersion++;
        ready = false;
        observedKey = "";
        input.value = "";
        clearAnswer();
        summary.output.textContent = "";
        anomaly.output.textContent = "";
      }

      function update(q, previous, closedBars) {
        if (q != null && !validQuote(q)) {
          requestVersion++;
          signalVersion++;
          clearAnswer();
          summary.output.textContent = "当前标准行情无效。";
          anomaly.output.textContent = "";
          return;
        }

        observe(q || null);
        const version = ++signalVersion;
        const heading = q ? quoteHeading(q) + "\n源时间：" + text(q.source_time) + "\n" : "";
        const signals = global.MarketSignals;

        summary.output.textContent = q ? heading + "正在生成摘要…" : "暂无当前行情。";
        anomaly.output.textContent = "";

        if (!signals) {
          if (q) summary.output.textContent = heading + "MarketSignals 未加载，摘要不可用。";
          anomaly.output.textContent = "MarketSignals 未加载，异常提示不可用。";
          return;
        }

        function run(method, args, output, prefix, empty) {
          if (typeof signals[method] !== "function") {
            output.textContent = prefix + "MarketSignals." + method + " 不可用。";
            return;
          }
          Promise.resolve().then(() => {
            if (version !== signalVersion) return undefined;
            return signals[method].apply(signals, args);
          }).then(result => {
            if (version !== signalVersion) return;
            output.textContent = prefix + signalText(result, empty);
          }).catch(() => {
            if (version === signalVersion) {
              output.textContent = prefix + "信号生成失败，不能据此判断行情。";
            }
          });
        }

        if (q) {
          run("describe", [q, previous], summary.output, heading, "摘要未返回可展示结果。");
        }
        if (Array.isArray(closedBars)) {
          run("anomaly", [closedBars], anomaly.output,
            heading + "依据：已收盘的 4H 行情。\n",
            "未返回异常提示；不代表行情无风险。");
        } else {
          anomaly.output.textContent = heading + "未提供已收盘 K 线，无法检查异常。";
        }
      }

      form.addEventListener("submit", async function (event) {
        event.preventDefault();
        let version = ++requestVersion;

        clearAnswer();
        try {
          const parsed = parse(input.value);
          // 六位裸码不推断市场；000905 必须明确写 SH000905 等完整代码。
          if (/^(000905|000001)$/.test(parsed.target)) {
            throw new Error("请指定完整市场代码，例如 SH000905；不根据裸码猜测证券。");
          }

          const current = readCurrent();
          version = ++requestVersion;
          const startKey = symbolKey(current);
          const useCurrent = refersToCurrent(parsed.target, current);

          if (useCurrent && !current) {
            throw new Error("暂无当前证券，请输入证券名称或完整市场代码。");
          }

          status.textContent = "查询中…（规则解析）";
          root.setAttribute("aria-busy", "true");

          const q = useCurrent ? current : await lookup(parsed.target);
          if (version !== requestVersion) return;

          // 即使宿主尚未调用 update，也再次经回调核对当前品种。
          const latest = readCurrent();
          if (version !== requestVersion || symbolKey(latest) !== startKey) return;
          if (!validQuote(q)) throw new Error("查询未返回有效的标准行情。");

          answer.output.textContent = formatAnswer(useCurrent ? latest : q, parsed.intent);
          status.textContent = "查询完成（规则解析）。";
        } catch (error) {
          if (version !== requestVersion) return;
          answer.output.textContent = "";
          status.textContent = error instanceof Error && error.message
            ? error.message
            : "查询失败，请检查证券名称或完整市场代码后重试。";
        } finally {
          if (version === requestVersion) root.removeAttribute("aria-busy");
        }
      });

      // 修改问题后，之前尚未完成的查询不得回填。
      input.addEventListener("input", function () {
        requestVersion++;
        clearAnswer();
      });
      clear.addEventListener("click", function () {
        reset();
        input.focus();
      });

      try {
        const initial = readCurrent();
        summary.output.textContent = initial
          ? quoteHeading(initial) + "\n源时间：" + text(initial.source_time) +
            "\n等待 update 提供摘要上下文。"
          : "暂无当前行情。";
      } catch (error) {
        status.textContent = error instanceof Error
          ? error.message : "当前行情读取失败。";
      }

      return { update, reset };
    }
  };
})(window);
