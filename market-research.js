/* market-research.js */
(function () {
  "use strict";

  var PUBLIC_ORIGIN = "https://my85-market-quote-relay.onrender.com";
  var NEWS_TTL = 5 * 60 * 1000;
  var ERROR_TTL = 30 * 1000;
  var hosts = new WeakMap();

  function apiURL(path) {
    var location = window.location;
    var local = /^(localhost|127(?:\.\d+){3}|\[?::1\]?)$/i.test(location.hostname);
    var github = /(^|\.)github\.io$/i.test(location.hostname);
    var origin = location.origin;

    if (!local && (github || location.protocol === "file:")) {
      origin = PUBLIC_ORIGIN;
      var meta = document.querySelector('meta[name="market-intent-endpoint"]');
      if (meta) {
        try {
          var endpoint = new URL(meta.content);
          if (/^https?:$/.test(endpoint.protocol)) origin = endpoint.origin;
        } catch (_) {
          // 无效配置使用统一公开服务。
        }
      }
    }

    return new URL(path, origin).href;
  }

  function normalizeMarket(value) {
    var text = String(value == null ? "" : value).trim().toLowerCase();
    if (/^(us|usa|us[-_ ]?stock|stocks?[-_ ]?us|美股|美国股市|nasdaq|nyse)$/.test(text)) return "us";
    if (/^(a|cn|china|a[-_ ]?shares?|cn[-_ ]?stock|stocks?[-_ ]?cn|a股|沪深|沪深a股|上证|深证)$/.test(text)) return "cn";
    if (/^(futures?|future[-_ ]?cn|cn[-_ ]?futures?|期货|国内期货|商品期货)$/.test(text)) return "futures";
    if (/^(fx|forex|foreign[-_ ]?exchange|外汇|汇率)$/.test(text)) return "fx";
    return "";
  }

  var MARKET_MARKER = /美股|美国股票|美国股市|US\s*(?:stocks?|equities)|NASDAQ|NYSE|A股|沪深A股|中国A股|期货|futures?|外汇|FX|forex/gi;
  var QUOTE_INTENT = /报价|询价|股价|现价|价格|多少钱|多少(?:美元|美金|人民币|元)|行情|走势|涨跌|涨幅|跌幅|最新价|收盘价|开盘价|实时|现货价|汇率|price|quote|trading\s+at/i;
  var NEWS_INTENT = /新闻|资讯|快讯|公告|研报|舆情|最新消息|重大消息|news|headlines?/i;
  var FUNDAMENTAL_INTENT = /基本面|财报|财务(?:报表|分析|状况|数据)|业绩|营收|营业收入|净利润|毛利率|净利率|现金流|资产负债|负债率|市盈率|市净率|股息|分红|估值|盈利能力|竞争优势|护城河|主营业务|earnings|fundamentals?|financial\s+statements?|valuation|dividend|revenue|profit\s+margin|\b(?:ROE|ROA|EPS|EBITDA|PE|PB)\b/i;

  function isScreening(text) {
    var action = /筛选|筛出|选出|挑选|找出|帮我找|帮我选|有哪些|哪些|推荐|screen(?:ing)?|find|select/i.test(text);
    var explicit = /选股|选基|股票筛选|基金筛选|标的筛选|筛选(?:股票|基金|标的|公司)|stock\s+screener/i.test(text);
    var universe = /股票|个股|公司|标的|基金|ETF|美股|A股|港股|期货|stocks?|companies|equities/i.test(text);
    var condition = /市盈率|市净率|市值|股息|分红|营收|利润|增长|盈利|估值|低估|高估|便宜|低价|高价|低于|高于|大于|小于|超过|不少于|不超过|前\d+|前[一二三四五六七八九十]+|排名|排行|涨幅|跌幅|成交量|成交额|换手率|波动率|动量|突破|均线|超买|超卖|行业|板块|龙头|科技|半导体|银行|医药|新能源|消费|人工智能|AI|\b(?:PE|PB|ROE|EPS|ETF)\b|undervalued|dividend|market\s+cap/i.test(text);
    return explicit || (action && universe && condition);
  }

  function markerMarket(marker) {
    if (/美股|美国|^US|NASDAQ|NYSE/i.test(marker)) return "us";
    if (/A股/i.test(marker)) return "cn";
    if (/期货|future/i.test(marker)) return "futures";
    return "fx";
  }

  function hasNamedTarget(segment, market) {
    if (market === "fx") {
      return /\b(?:USD|EUR|GBP|JPY|CHF|CAD|AUD|NZD|CNY|CNH|HKD|SGD|SEK|NOK|MXN|ZAR)[\/_\s-]?(?:USD|EUR|GBP|JPY|CHF|CAD|AUD|NZD|CNY|CNH|HKD|SGD|SEK|NOK|MXN|ZAR)\b/i.test(segment) ||
        /(?:美元|欧元|英镑|日元|瑞郎|加元|澳元|纽元|人民币|港币|港元)(?:兑|对|\/)(?:美元|欧元|英镑|日元|瑞郎|加元|澳元|纽元|人民币|港币|港元)/.test(segment);
    }

    if (market === "cn" && /(?:^|[^0-9])(?:[036]\d{5})(?:\.(?:SH|SZ|BJ))?(?!\d)/i.test(segment)) return true;
    if (market === "futures") {
      return /\b(?:[a-z]{1,3}\d{3,4}|[a-z]{1,3}(?:主连|连续|主力))\b/i.test(segment) ||
        /(?:黄金|白银|原油|铜|铝|锌|铅|镍|锡|螺纹钢|热卷|铁矿石|焦煤|焦炭|豆粕|豆油|棕榈油|玉米|棉花|白糖|橡胶|玻璃|纯碱|碳酸锂|沪深300|中证500|中证1000|上证50|国债)(?:主连|主力|连续|期货|[0-9]{3,4})?/.test(segment);
    }

    if (market === "us") {
      var tokens = segment.match(/(?:^|[^A-Za-z0-9])\$?([A-Za-z]{1,5}(?:[.-][A-Za-z])?)(?=$|[^A-Za-z0-9])/g) || [];
      var stop = /^(?:a|i|us|usa|stock|stocks|price|quote|today|now|the|what|is|of|how|much|in|at|for|please|show|buy|sell|news|fx|etf)$/i;
      if (tokens.some(function (token) {
        return !stop.test(token.replace(/^[^A-Za-z]+|[^A-Za-z.-]+$/g, ""));
      })) return true;
    }

    // 中文公司名仅接受明确询价结构，排除泛市场与板块问句。
    var candidate = segment
      .replace(/^[\s:：，,。?!！？]*(?:请问|请|帮我|查一下|查询|看看|查|看)?\s*/, "")
      .split(/(?:的)?(?:最新股价|最新价格|最新行情|股价|现价|价格|多少钱|报价|行情|走势|涨跌|涨幅|跌幅|现在|目前|今天|今日|实时)/)[0]
      .replace(/[\s，,。?!！？:：]+$/g, "");

    return /^[\u3400-\u9fff·]{2,16}$/.test(candidate) &&
      !/(市场|大盘|整体|指数|板块|行业|股票|个股|公司|标的|基金|科技股|银行股|中概股|所有|哪些|什么|如何|怎么样|最近|今日|今天|现在)/.test(candidate) &&
      QUOTE_INTENT.test(segment);
  }

  function isCrossMarketQuote(text, currentMarket) {
    var markers = [];
    MARKET_MARKER.lastIndex = 0;
    var match;
    while ((match = MARKET_MARKER.exec(text))) {
      markers.push({ index: match.index, end: MARKET_MARKER.lastIndex, market: markerMarket(match[0]) });
    }

    return markers.some(function (marker, index) {
      if (currentMarket && currentMarket === marker.market) return false;
      var segment = text.slice(marker.end, index + 1 < markers.length ? markers[index + 1].index : text.length);
      if (!hasNamedTarget(segment, marker.market)) return false;
      // 明确市场 + 明确代码也视为询价；不接管交易或操作指令。
      if (/买入|卖出|下单|交易执行|设置提醒|加入自选|删除自选|buy|sell/i.test(text) && !QUOTE_INTENT.test(text)) return false;
      return QUOTE_INTENT.test(text) ||
        /^[\s:：]*[$A-Za-z0-9./_\-\u3400-\u9fff]+[\s?？!！。]*$/.test(segment);
    });
  }

  function shouldHandle(question, market) {
    return isScreening(question) || /(?:涨幅|跌幅|涨跌幅|价格|股价)\s*(?:超过|高于|大于|低于|小于|至少|不超过|[<>≥≤])/.test(question) ||
      /(?:报价|股价|多少钱|现价|最新价|价格)/.test(question) && /[A-Z]{2,5}|[0-9]{6}|苹果|微软|英伟达|特斯拉|寒武纪|贵州茅台/.test(question) ||
      /市场事件/.test(question) ||
      NEWS_INTENT.test(question) ||
      FUNDAMENTAL_INTENT.test(question) ||
      isCrossMarketQuote(question, normalizeMarket(market));
  }

  function failure(message) {
    return { handled: true, answer: message, items: [] };
  }

  function abortError() {
    return new DOMException("请求已取消", "AbortError");
  }

  async function requestJSON(url, options) {
    var response = await fetch(url, options);
    if (options.signal && options.signal.aborted) throw abortError();
    if (!response.ok) {
      var error = new Error(
        response.status === 404
          ? "研究服务尚未部署（404），请更新后端。"
          : "研究服务暂不可用（" + response.status + "），请稍后重试。"
      );
      error.status = response.status;
      throw error;
    }
    var data;
    try {
      data = await response.json();
    } catch (error) {
      if (error.name === "AbortError") throw error;
      throw new Error("研究服务返回格式异常，请稍后重试。");
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new Error("研究服务返回格式异常，请稍后重试。");
    }
    return data;
  }

  async function ask(question, current, market, name, signal, replay) {
    var text = typeof question === "string" ? question.trim() : "";
    if (!text || !shouldHandle(text, market)) return null;

    // 必须在研究请求之前拦截；旧问句仍交给旧助手。
    if (replay) return failure("回放模式不提供实时研究，请退出回放后查询。");
    if (signal && signal.aborted) throw abortError();

    try {
      var data = await requestJSON(apiURL("/api/research/ask"), {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          question: text,
          current: current || "",
          market: market == null ? "" : market,
          name: name == null ? "" : name
        }),
        signal: signal
      });
      if (signal && signal.aborted) throw abortError();
      return Object.assign({}, data, {
        handled: typeof data.handled === "boolean" ? data.handled : true
      });
    } catch (error) {
      if ((signal && signal.aborted) || error.name === "AbortError") throw abortError();
      return failure(error.status ? error.message : (
        /格式异常/.test(error.message || "")
          ? error.message
          : "研究服务连接失败，请稍后重试。"
      ));
    }
  }

  function element(tag, text) {
    var node = document.createElement(tag);
    if (text != null) node.textContent = String(text);
    return node;
  }

  function safeURL(value) {
    if (typeof value !== "string" || !value.trim()) return null;
    try {
      var url = new URL(value.trim());
      return /^https?:$/.test(url.protocol) && !url.username && !url.password ? url : null;
    } catch (_) {
      return null;
    }
  }

  function publishedDate(value) {
    if (value == null || value === "") return null;
    var numeric = typeof value === "number" ||
      (typeof value === "string" && /^\d{10,13}$/.test(value));
    var date = numeric
      ? new Date(Number(value) < 1e12 ? Number(value) * 1000 : Number(value))
      : new Date(value);
    return Number.isFinite(date.getTime()) ? date : null;
  }

  function normalizeNews(data) {
    var raw = Array.isArray(data.items) ? data.items :
      Array.isArray(data.news) ? data.news :
      data.data && Array.isArray(data.data.items) ? data.data.items : [];
    var items = [];
    var seen = new Set();
    var omitted = false;

    raw.forEach(function (item) {
      if (!item || typeof item !== "object") {
        omitted = true;
        return;
      }
      var url = safeURL(item.url || item.link || item.original_url || item.originalUrl);
      var title = typeof item.title === "string" ? item.title.trim() : "";
      var date = publishedDate(
        item.published_at != null ? item.published_at :
        item.publishedAt != null ? item.publishedAt :
        item.pubDate != null ? item.pubDate :
        item.publish_time != null ? item.publish_time :
        item.published != null ? item.published :
        item.datetime != null ? item.datetime : item.time
      );
      if (!url || !title || !date) {
        omitted = true;
        return;
      }
      if (seen.has(url.href)) return;
      seen.add(url.href);
      var source = item.source || item.publisher;
      if (source && typeof source === "object") source = source.name || source.title;
      items.push({
        title: title,
        url: url.href,
        source: typeof source === "string" && source.trim() ? source.trim() : url.hostname,
        date: date
      });
    });

    var warnings = [];
    [data.warning, data.warnings, data.message, data.error].forEach(function (value) {
      if (typeof value === "string" && value.trim()) warnings.push(value.trim());
      else if (Array.isArray(value)) value.forEach(function (entry) {
        if (typeof entry === "string" && entry.trim()) warnings.push(entry.trim());
      });
    });
    if (omitted) warnings.push("已忽略缺少原文链接或发布时间的新闻。");
    return { items: items.slice(0, 10), warning: Array.from(new Set(warnings)).join(" ") };
  }

  let archivedCompanies;
  async function archivedNews(symbol) {
    const code = String(symbol).toLowerCase();
    if (!/^(sh|sz|bj)\d{6}$/.test(code) || typeof DecompressionStream === "undefined") return null;
    if (!archivedCompanies) {
      archivedCompanies = (async () => {
        const response = await fetch("https://raw.githubusercontent.com/My-85/market-quote-demo/heatmap-archive/news/latest.json.gz",
          {signal: AbortSignal.timeout(18000)});
        if (!response.ok || !response.body) throw Error("资讯归档暂不可用");
        const packet = await new Response(response.body.pipeThrough(new DecompressionStream("gzip"))).json();
        const index = new Map();
        for (const article of packet.articles) {
          for (const id of article.symbols) {
            if (!index.has(id)) index.set(id, []);
            index.get(id).push(article);
          }
        }
        return index;
      })().catch(error => { archivedCompanies = null; throw error; });
    }
    const rows = (await archivedCompanies).get(code);
    return rows?.length ? {items: rows.sort((a,b) => b.sort_time-a.sort_time).slice(0,10),
      warning:"实时资讯服务暂不可用，以下为已归档的最近公告。发布时间见各条记录。"} : null;
  }

  function render(host, state, result, message) {
    host.replaceChildren();
    var section = element("section");
    section.className = "market-research-news";
    section.setAttribute("aria-label", "公司新闻");
    section.appendChild(element("h3", "公司资讯"));

    if (message) {
      var status = element("p", message);
      status.setAttribute("role", "status");
      section.appendChild(status);
    } else {
      if (result.update) section.appendChild(element("p", result.update));
      if (result.warning) {
        var warning = element("p", result.warning);
        warning.className = "market-research-warning";
        warning.setAttribute("role", "status");
        section.appendChild(warning);
      }
      if (!result.items.length) section.appendChild(element("p", "暂无可用新闻。"));
      else {
        var list = element("ol");
        result.items.forEach(function (item) {
          var li = element("li");
          var link = element("a", item.title);
          link.href = item.url;
          link.target = "_blank";
          link.rel = "noopener noreferrer";
          link.referrerPolicy = "no-referrer";
          li.appendChild(link);
          var metadata = element("div");
          metadata.appendChild(element("span", item.source + " · "));
          var time = element("time", item.date.toLocaleString("zh-CN", { hour12: false }));
          time.dateTime = item.date.toISOString();
          metadata.appendChild(time);
          li.appendChild(metadata);
          list.appendChild(li);
        });
        section.appendChild(list);
      }
    }
    host.appendChild(section);
  }

  function cancel(state) {
    state.version++;
    if (state.controller) state.controller.abort();
    if (state.timer != null) window.clearTimeout(state.timer);
    state.controller = null;
    state.timer = null;
    state.pending = null;
  }

  function schedule(host, state, entry) {
    if (state.timer != null) window.clearTimeout(state.timer);
    var key = state.key;
    var version = state.version;
    state.timer = window.setTimeout(function refresh() {
      state.timer = null;
      if (state.key !== key || state.version !== version || state.replay) return;
      if (!host.isConnected) return; // 再次显示时惰性刷新。
      if (document.visibilityState === "hidden") {
        state.timer = window.setTimeout(refresh, 60 * 1000);
        return;
      }
      showNews(host, state.symbol, state.name, false);
    }, Math.max(1000, entry.expires - Date.now()));
  }

  function showNews(host, symbol, name, replay) {
    if (!host || host.nodeType !== 1 || typeof host.replaceChildren !== "function") {
      return Promise.resolve(null);
    }

    var state = hosts.get(host);
    if (!state) {
      state = {
        key: "", symbol: "", name: "", replay: false,
        version: 0, controller: null, timer: null, pending: null,
        cache: new Map()
      };
      hosts.set(host, state);
    }

    var selected = symbol == null ? "" : String(symbol).trim();
    host.hidden = !selected;
    var key = selected.toUpperCase();
    var label = name == null ? "" : String(name).trim();
    var changed = state.key !== key || state.replay !== Boolean(replay);
    if (changed || !selected) cancel(state);
    state.key = key;
    state.symbol = selected;
    state.name = label;
    state.replay = Boolean(replay);

    if (!selected) {
      host.replaceChildren();
      return Promise.resolve(null);
    }
    if (replay) {
      render(host, state, null, "回放模式不展示实时新闻。");
      return Promise.resolve(null);
    }

    // 同一宿主、同一品种共享正在进行的请求。
    if (state.pending) return state.pending;

    var cached = state.cache.get(key);
    if (cached && cached.expires > Date.now()) {
      render(host, state, cached.result);
      schedule(host, state, cached);
      return Promise.resolve(cached.result);
    }

    if (state.timer != null) window.clearTimeout(state.timer);
    state.timer = null;
    var version = ++state.version;
    var controller = new AbortController();
    state.controller = controller;
    if (cached) render(host, state, cached.result);
    else render(host, state, null, "正在加载新闻…");

    var url = new URL(apiURL("/api/research/news"));
    url.searchParams.set("symbol", selected);
    url.searchParams.set("name", label);

    var pending = (async function () {
      var result;
      var ttl = NEWS_TTL;
      try {
        var data = await requestJSON(url.href, {
          method: "GET",
          headers: { Accept: "application/json" },
          signal: controller.signal
        });
        result = normalizeNews(data);
      } catch (error) {
        if (controller.signal.aborted || error.name === "AbortError") return null;
        ttl = ERROR_TTL;
        const saved = await archivedNews(selected).catch(() => null);
        result = saved ? normalizeNews(saved) : {
          items: [],
          warning: error.status || /格式异常/.test(error.message || "")
            ? error.message
            : "新闻服务连接失败，请稍后重试。"
        };
      }

      if (controller.signal.aborted || state.version !== version || state.key !== key || state.replay) {
        return null;
      }

      if (cached && result.items.length) {
        const previous = new Set(cached.result.items.map(item => item.url));
        const added = result.items.filter(item => !previous.has(item.url)).length;
        if (added) result.update = "本次更新新增 " + added + " 条资讯";
      } else if (cached && result.warning) result.items = cached.result.items;
      var entry = { result: result, expires: Date.now() + ttl };
      state.cache.delete(key);
      state.cache.set(key, entry);
      while (state.cache.size > 5) state.cache.delete(state.cache.keys().next().value);
      render(host, state, result);
      schedule(host, state, entry);
      return result;
    })();

    state.pending = pending;
    pending.finally(function () {
      if (state.version === version && state.pending === pending) {
        state.pending = null;
        state.controller = null;
      }
    });
    return pending;
  }

  function details(host, result) {
    const labels = {cn:"A股", us:"美股", futures:"国内期货", fx:"外汇", crypto:"加密资产", globalfutures:"国际期货",
      prev_close:"昨收", prev_settlement:"昨结算", reference:"供应商参考价"};
    for (const [market, c] of Object.entries(result.coverage || {})) {
      if (c && typeof c.comparable === "number") {
        host.append(element("p", (labels[market] || market) + " · 目录 " + (c.expected ?? "未知") +
          "，可比较 " + c.comparable + "，入选 " + c.matched + "，过期或无时间 " + c.stale_or_undated));
      }
    }
    const list = element("ol");
    for (const row of result.rows || []) {
      const line = element("li");
      line.append(element("strong", row.name + "（" + row.symbol + "）"));
      line.append(element("div", "报价 " + (row.price ?? "—") + " " + (row.unit || "") +
        " · 涨跌 " + (row.change_pct == null ? "—" : Number(row.change_pct).toFixed(2) + "%") +
        (row.basis ? " · 基准 " + (labels[row.basis] || row.basis) : "")));
      if (row.reason) line.append(element("div", row.reason));
      line.append(element("small", [row.source, row.source_time].filter(Boolean).join(" · ")));
      list.append(line);
    }
    for (const item of result.items || []) {
      const line = element(result.metric_detail ? "p" : "li"), url = safeURL(item.url || result.url);
      const title = item.title || (item.label + " " + (item.display_value || ((item.value ?? "—") + " " + (item.unit || ""))));
      if (url) {
        const link = element("a", result.metric_detail ? (item.source || result.source || "查看来源") : title);
        link.href = url.href;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        line.append(link);
      } else line.append(document.createTextNode(title));
      if (result.metric_detail) {
        if (item.period) line.append(element("small", (item.period_label ? " · 报告期截至 " : " · ") + item.period));
        host.append(line);
      } else {
        line.append(element("small", " " + [item.source || result.source, item.published_at || item.period_label || item.period || result.as_of].filter(Boolean).join(" · ")));
        list.append(line);
      }
    }
    if (list.children.length) host.append(list);
    const warnings = [result.warning].flat(Infinity).filter(Boolean);
    if (warnings.length && !result.answer.includes(warnings[0])) {
      const note = element("details");
      note.append(element("summary", "数据范围与说明"), element("p", warnings.join("\n")));
      host.append(note);
    }
  }
  window.MarketResearch = { ask, showNews, details };
})();
