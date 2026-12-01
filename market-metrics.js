(function () {
  "use strict";
  const missing = "#353c48", neutral = "#545766";
  const colors = [
    { key: "pct", label: "日涨跌幅" },
    { key: "turn", label: "换手率" },
    { key: "amp", label: "振幅" }
  ];
  const areas = [
    { key: "cap", label: "流通市值" },
    { key: "totalCap", label: "总市值" },
    { key: "amount", label: "成交额" },
    { key: "equal", label: "等面积" }
  ];
  const pctBins = [
    ["≤−4%", "#118452"], ["(−4%, −2%]", "#21714e"],
    ["(−2%, −1%]", "#32654f"], ["(−1%, 0%)", "#405950"],
    ["0%", neutral], ["(0%, +1%]", "#74515b"],
    ["(+1%, +2%]", "#934752"], ["(+2%, +4%]", "#b23c4c"],
    [">+4%", "#cf354b"]
  ].map(([label, color]) => ({ label, color }));
  const scales = {
    turn: ["#515461", "#43576e", "#375b80", "#32669a", "#246eac", "#137aba"],
    amp: ["#515461", "#685745", "#806346", "#916641", "#a2683a", "#b86b32"]
  };
  const labels = ["0%", "(0%, 1%]", "(1%, 3%]", "(3%, 5%]", "(5%, 10%]", ">10%"];
  const tables = { pct: pctBins };
  Object.keys(scales).forEach(k => {
    tables[k] = scales[k].map((color, i) => ({ label: labels[i], color }));
  });
  function number(v) {
    if (typeof v !== "number" && typeof v !== "string") return null;
    if (typeof v === "string" && !v.trim()) return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  function bucket(key, n) {
    if (key !== "pct") {
      if (n < 0) return -1;
      return n === 0 ? 0 : n <= 1 ? 1 : n <= 3 ? 2 : n <= 5 ? 3 : n <= 10 ? 4 : 5;
    }
    return n <= -4 ? 0 : n <= -2 ? 1 : n <= -1 ? 2 : n < 0 ? 3 :
      n === 0 ? 4 : n <= 1 ? 5 : n <= 2 ? 6 : n <= 4 ? 7 : 8;
  }
  window.MarketMetrics = {
    colors, areas, noDataColor: missing,
    bins(key) { return (tables[key] || []).map(b => ({ ...b })); },
    colorFor(key, value) {
      const n = number(value);
      if (n === null || !tables[key]) return missing;
      const b = tables[key][bucket(key, n)];
      return b ? b.color : missing;
    },
    areaValue(key, row) {
      if (key === "equal") return 1;
      if (!["cap", "totalCap", "amount"].includes(key)) return 0;
      return Math.max(0, number(row && row[key]) || 0);
    },
    format(key, value) {
      const n = number(value);
      if (n === null) return "—";
      const unit = tables[key] ? "%" : ["cap", "totalCap", "amount"].includes(key) ? "亿" : "";
      return n.toLocaleString("zh-CN", { maximumFractionDigits: 2 }) + unit;
    }
  };

  function tencentQuoteTime(raw) {
    if (!/^\d{14}$/.test(raw)) return null;
    const text = `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)} ` +
      `${raw.slice(8, 10)}:${raw.slice(10, 12)}:${raw.slice(12, 14)}`;
    const stamp = Date.parse(text.replace(" ", "T") + "+08:00");
    if (!Number.isFinite(stamp)) return null;
    const check = new Date(stamp + 8 * 3600000).toISOString().slice(0, 19).replace("T", " ");
    return check === text ? { stamp, text } : null;
  }
  function beijingNow() {
    return new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 19).replace("T", " ");
  }
  function delay() {
    const d = new Date(Date.now() + 8 * 3600000);
    const m = d.getUTCHours() * 60 + d.getUTCMinutes();
    const weekday = d.getUTCDay() > 0 && d.getUTCDay() < 6;
    return weekday && ((m >= 555 && m <= 690) || (m >= 780 && m <= 900)) ? 10000 : 300000;
  }
  function text(node, value) {
    if (node.textContent !== value) node.textContent = value;
  }
  function signed(n, unit) {
    return (n > 0 ? "+" : "") + n.toFixed(2) + unit;
  }
  window.startIndexStrip = function (container) {
    if (!container || typeof container.appendChild !== "function") {
      throw new TypeError("startIndexStrip 需要 DOM 容器");
    }
    const definitions = [
      ["sh000001", "上证指数"], ["sz399001", "深证成指"],
      ["sz399006", "创业板指"], ["sh000680", "科创综指"], ["bj899050", "北证50"]
    ];
    const root = document.createElement("div"), status = document.createElement("div");
    root.className = "market-index-strip";
    const cards = definitions.map(([code, name]) => {
      const node = document.createElement("div"), label = document.createElement("div");
      const value = document.createElement("div");
      node.className = "market-index-item";
      text(label, name); text(value, "— / —");
      node.title = "暂无行情；更新时间：—";
      node.append(label, value); root.appendChild(node);
      return { code, node, value, quote: null };
    });
    status.className = "market-index-status";
    status.setAttribute("role", "status");
    text(status, "行情时间：—"); root.appendChild(status); container.appendChild(root);
    let stopped = false, timer = null, active = null;
    function cancel() {
      clearTimeout(timer); timer = null;
      if (active) {
        const request = active; active = null;
        clearTimeout(request.timeout); request.controller.abort();
      }
    }
    async function query() {
      if (stopped || document.hidden || active) return;
      clearTimeout(timer); timer = null;
      const request = { controller: new AbortController(), timeout: null };
      active = request;
      request.timeout = setTimeout(() => request.controller.abort(), 8000);
      let valid = 0, failed = false;
      const accepted = new Set();
      try {
        const {text:raw} = await tencentText(
          "https://qt.gtimg.cn/q=" + definitions.map(d => d[0]).join(","),
          request.controller.signal
        );
        if (stopped || active !== request) return;
        if (typeof raw !== "string") throw new TypeError("行情响应不是文本");
        const records = new Map();
        const re = /(?:^|[;\r\n])\s*(?:var\s+)?v_((?:sh|sz|bj)\d{6})\s*=\s*"([^"]*)"\s*;?/g;
        let match;
        while ((match = re.exec(raw))) records.set(match[1], match[2].split("~"));
        cards.forEach(card => {
          const f = records.get(card.code);
          if (!f || f[2] !== card.code.slice(2)) return;
          const price = number(f[3]), change = number(f[31]), pct = number(f[32]);
          const time = tencentQuoteTime(f[30] || "");
          if (price === null || price <= 0 || change === null || pct === null || !time) return;
          valid++;
          if (card.quote && time.stamp < card.quote.time.stamp) return;
          card.quote = { price, change, pct, time }; accepted.add(card);
        });
        failed = valid !== cards.length;
      } catch (_) {
        if (stopped || active !== request) return;
        failed = true;
      } finally {
        clearTimeout(request.timeout);
        if (!stopped && active === request) {
          active = null;
          cards.forEach(card => {
            const q = card.quote;
            if(q && card.code==='sh000001' && accepted.has(card)){
              window.dispatchEvent(new CustomEvent('shanghai-index',{detail:{date:q.time.text.slice(0,10),pct:q.pct}}));
            }
            text(card.value, q ? `${q.price.toFixed(2)} / ${signed(q.pct, "%")}` : "— / —");
            const color = !q ? neutral : q.pct > 0 ? "#ff8c94" : q.pct < 0 ? "#68dda5" : neutral;
            if (card.value.style.color !== color) card.value.style.color = color;
            const title = q ? `涨跌额：${signed(q.change, "点")}；行情时间：${q.time.text}` :
              "涨跌额：—；行情时间：—";
            const detail = title + (accepted.has(card) ? "" : "；本次未更新，保留已有行情");
            if (card.node.title !== detail) card.node.title = detail;
          });
          const latest = cards.reduce((a, c) =>
            c.quote && (!a || c.quote.time.stamp > a.stamp) ? c.quote.time : a, null);
          text(status, `${failed ? (valid ? "部分行情获取失败，保留已有行情" : "查询失败，保留已有行情") : "查询完成"}；` +
            `行情时间：${latest ? latest.text : "—"}；查询时间：${beijingNow()}`);
          if (!document.hidden) timer = setTimeout(query, delay());
        }
      }
    }
    function visibility() {
      if (document.hidden) cancel();
      else query();
    }
    document.addEventListener("visibilitychange", visibility);
    if (!document.hidden) query();
    return function stop() {
      if (stopped) return;
      stopped = true; cancel();
      document.removeEventListener("visibilitychange", visibility);
    };
  };
})();
