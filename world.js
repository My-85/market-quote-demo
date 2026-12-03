/* world.js — 全球全景（美股 / 外汇）热力图与 K 线详情。仅本页使用。 */
"use strict";
(function () {
  "use strict";
  const $ = (selector) => document.querySelector(selector);

  /* ---------- 基础工具 ---------- */
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  function num(v) {
    if (typeof v === "number") return Number.isFinite(v) ? v : null;
    if (typeof v !== "string") return null;
    const s = v.trim();
    if (!s || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(s)) return null;
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  }
  const fmt = (v, digits) => (v == null ? "—" : v.toLocaleString("zh-CN", { minimumFractionDigits: digits, maximumFractionDigits: digits }));
  const signed = (v, digits) => (v == null ? "—" : (v > 0 ? "+" : "") + v.toFixed(digits));
  const fmtPct = (v) => (v == null ? "—" : signed(v, 2) + "%");
  const fmtVol = (v) => {
    if (v == null) return "—";
    const a = Math.abs(v);
    if (a >= 1e8) return (v / 1e8).toLocaleString("zh-CN", { maximumFractionDigits: 2 }) + "亿";
    if (a >= 1e4) return (v / 1e4).toLocaleString("zh-CN", { maximumFractionDigits: 2 }) + "万";
    return v.toLocaleString("zh-CN", { maximumFractionDigits: 0 });
  };
  const fmtMacd = (v) => (v == null ? "—" : (v > 0 ? "+" : "") + (Math.abs(v) < 0.01 ? v.toExponential(2) : v.toFixed(2)));
  function priceDec(v, m) {
    const a = Math.abs(v || 0);
    if (m === "fx") return a < 10 ? 5 : 3;
    return a > 0 && a < 1 ? 3 : 2;
  }
  function fmtTime(v) {
    if (v == null || v === "") return "—";
    const d = new Date(typeof v === "number" ? v : String(v));
    if (Number.isNaN(d.getTime())) return String(v);
    return d.toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false });
  }
  const nowBeijing = () => new Date(Date.now() + 8 * 3600000).toISOString().slice(11, 19);
  const text = (node, value) => { if (node && node.textContent !== value) node.textContent = value; };
  function cls(node, value) {
    if (!node) return;
    node.classList.remove("up", "down", "flat");
    node.classList.add(value > 0 ? "up" : value < 0 ? "down" : "flat");
  }
  const signCls = (v) => (v > 0 ? "up" : v < 0 ? "down" : "flat");

  /* ---------- 市场与接口 ---------- */
  const isLocal = () => /^(localhost|127(?:\.\d{1,3}){3}|\[?::1\]?)$/i.test(location.hostname);
  const API = isLocal() ? "/api/world" : "https://my85-market-quote-relay.onrender.com/api/world";
  async function savedPacket(path,signal) {
      const res = await fetch("./world-cache/" + encodeURIComponent(path) + ".json.gz", {signal});
      if (!res.ok) throw Error("无可用归档");
      const bytes = new Uint8Array(await res.arrayBuffer());
      const stream = new Blob([bytes]).stream();
      const body = bytes[0] === 31 && bytes[1] === 139 ? stream.pipeThrough(new DecompressionStream("gzip")) : stream;
      return new Response(body).json();
  }
  async function marketData(url, path, period, signal) {
    const deadline = AbortSignal.timeout(10000);
    try {
      const res = await fetch(url, {cache:"no-store", signal:signal ? AbortSignal.any([signal,deadline]) : deadline});
      if (!res.ok) throw Error("行情服务 HTTP " + res.status);
      const packet = await res.json();
      if (period ? packet.bars?.length : packet.rows?.some(row => row.price != null)) return packet;
      throw Error(packet.warning || "行情源暂无数据");
    } catch (error) {
      if (signal?.aborted) throw error;
      const cached = await savedPacket(path,signal);
      const packet = period ? cached[period] : cached;
      if (!packet) throw error;
      return {...packet, warning:"已保存快照 · 采集时间 " + fmtTime(packet.recorded_at)};
    }
  }
  const params = new URLSearchParams(location.search);
  const markets = {us:"美股", fx:"外汇", globalfutures:"国际期货", crypto:"加密资产"};
  const market = Object.hasOwn(markets, params.get("market")) ? params.get("market") : "us";
  const additionalMarket = market === "globalfutures" || market === "crypto";
  const marketLabel = markets[market] + "全景";
  const detailSymbol = (params.get("symbol") || "").trim().toUpperCase();
  const archiveSlot = detailSymbol && params.get("at");
  const centerName = markets[market] + "行情中心";
  function openDetail(raw) {
    const url = new URL("world.html", location.href);
    url.searchParams.set("market", market);
    url.searchParams.set("symbol", raw.symbol);
    if (replayActive) url.searchParams.set("at", replayLabel);
    location.assign(url);
  }
  let priceUnit = market === "us" ? "美元" : "";
  const volUnit = market === "us" ? "股" : market === "globalfutures" ? "手" : "";
  const PERIODS = { "1m": "1分", "5m": "5分", "15m": "15分", "30m": "30分", "60m": "60分", "1d": "日线", "1wk": "周线", "1mo": "月线" };
  const sectorNames = {
    Finance:"金融", Technology:"科技", Industrials:"工业", "Health Care":"医疗保健", Energy:"能源",
    "Consumer Discretionary":"可选消费", "Consumer Staples":"必需消费", "Real Estate":"房地产",
    Utilities:"公用事业", "Basic Materials":"基础材料", Telecommunications:"电信通信",
    Miscellaneous:"其他行业", "指数ETF":"指数基金"
  };
  const venueNames = {NASDAQ:"纳斯达克", NYSE:"纽约证券交易所", "NYSE Arca":"纽交所群岛交易所",
    AMEX:"纽交所美国交易所", CBOE:"芝加哥期权交易所", IEX:"投资者交易所", US:"交易所未注明"};
  let labels = {};
  const labelsReady = market === "us" ? fetch("./us-labels.json?v=2").then(r => {
    if (!r.ok) throw Error("美股名称表加载失败");
    return r.json();
  }).then(data => { labels = data; }) : Promise.resolve();
  function localizedRows(rows) {
    if (market === "fx") return rows.map(r => ({...r, exchange:r.exchange === "OTC" ? "场外市场" : r.exchange}));
    if (market !== "us") return rows;
    return rows.map(row => {
      const [chinese, venue, sector, kind, finance] = labels[row.symbol] || [];
      const group = sector || row.group;
      return {...row, kind:kind || "类型待核实", finance:finance || "细分待核实", englishName:row.name, chineseName:chinese,
        name: (chinese || "暂无中文译名") + " · " + row.name.trim(),
        exchange: venueNames[venue || row.exchange] || "交易所未注明",
        group: sectorNames[group] || (/^[一-龥]+$/.test(group) ? group : "未分类")};
    });
  }
  async function historyPacket(symbol, period, signal) {
    const query = new URLSearchParams({symbol, period});
    return marketData(API + "/" + market + "/history?" + query, market + "-" + symbol, period, signal);
  }
  function historyBars(packet) {
    return (packet.bars || []).map(b => ({...b, date:String(b.time)}));
  }
  const periodName = (p) => PERIODS[p] || p;

  /* ---------- 细粒度涨跌幅色阶（本页专用，不改共享文件） ---------- */
  const PCT_BINS = [
    ["≤−2%", "#118452"], ["(−2%,−1%]", "#21714e"], ["(−1%,−0.5%]", "#32654f"],
    ["(−0.5%,0)", "#405950"], ["0%", "#545766"],
    ["(0,+0.5%]", "#74515b"], ["(+0.5%,+1%]", "#934752"], ["(+1%,+2%]", "#b23c4c"], [">+2%", "#cf354b"]
  ];
  (function patchColor() {
    if (!window.MarketMetrics) return;
    const orig = window.MarketMetrics.colorFor.bind(window.MarketMetrics);
    window.MarketMetrics.colorFor = function (key, value) {
      if (key !== "pct") return orig(key, value);
      const n = num(value);
      if (n === null) return window.MarketMetrics.noDataColor || "#353c48";
      const b = n <= -2 ? 0 : n <= -1 ? 1 : n <= -0.5 ? 2 : n < 0 ? 3 : n === 0 ? 4 : n <= 0.5 ? 5 : n <= 1 ? 6 : n <= 2 ? 7 : 8;
      return PCT_BINS[b][1];
    };
  })();

  /* ---------- 状态 ---------- */
  let boardGen = 0, boardCtrl = null;
  let histGen = 0, histCtrl = null;
  let rawRows = [];
  let map = null;
  let groupFilter = "all";
  let groupDim = "group";
  let colorKey = "pct", chartCount = 90, priceScale = 1;
  let workspace, chartScope = "", chartEnd = null, chartRange = null, plot = null;
  let areaKey = market === "us" ? "cap" : "equal";
  let selectedRow = null;
  let chartBars = [];
  let chartKind = "none";
  let chartPeriod = "1d";
  let pane = null;
  let replayTimer = null, replayIndex = -1;
  let replayActive = false, replayLabel = "";

  /* ---------- 分组 / 行映射 ---------- */
  const groupOf = (r) => (groupDim === "exchange" ? (r.exchange || "未分类") : (r.group || "未分类"));
  const subOf = (r) => market === "us" && groupDim === "group" && r.group === "金融" ? r.finance : (groupDim === "exchange" ? (r.group || "未分类") : (r.exchange || "未分类"));

  function toMapRow(r, idx) {
    const price = num(r.price), prev = num(r.previous), pct = num(r.change_pct);
    const vol = Math.max(0, num(r.volume) || 0);
    return {
      id: String(r.symbol != null ? r.symbol : "row" + idx),
      name: market === "fx" ? r.symbol.slice(0,3) + "/" + r.symbol.slice(3) : String(r.name || r.symbol || "未命名"),
      sector: groupOf(r), sub: subOf(r),
      weight: areaKey === "equal" ? 1 : areaKey === "cap" ? Math.max(0, num(r.market_cap) || 0) : vol,
      pct, amp: pct == null ? null : Math.abs(pct), current: price != null && price > 0, moved: false,
      _r: r, price, prev, vol
    };
  }

  /* ---------- 分组导航 ---------- */
  let securityKind = "", financeKind = "";
  function kindRows() {
    return securityKind ? rawRows.filter(r => r.kind === securityKind) : rawRows;
  }
  function visibleRows() {
    return kindRows().filter(r => (groupFilter === "all" || groupOf(r) === groupFilter)
      && (!financeKind || r.finance === financeKind));
  }
  function updateSelect(id, label, rows, field, value) {
    const select = $(id), counts = new Map();
    for (const row of rows) counts.set(row[field], (counts.get(row[field]) || 0) + 1);
    select.replaceChildren(new Option(label, ""));
    for (const [item,n] of [...counts].sort((a,b) => b[1]-a[1])) {
      select.add(new Option(item + " (" + n + ")", item));
    }
    select.value = counts.has(value) ? value : "";
    return select.value;
  }
  function redraw() {
    renderGroups(); renderMap(); renderSummary(); renderBreadth();
  }
  function selectGroup(group) {
    groupFilter = group;
    financeKind = "";
    redraw();
  }
  function renderGroups() {
    const counts = new Map();
    if (market === "us") {
      securityKind = updateSelect("#security-kind","全部证券类型",rawRows,"kind",securityKind);
      const showFinance = groupDim === "group" && groupFilter === "金融";
      $("#finance-filter").hidden = !showFinance;
      financeKind = showFinance ? updateSelect("#finance-kind","全部金融子行业",
        kindRows().filter(r => r.group === "金融"),"finance",financeKind) : "";
    }
    for (const r of kindRows()) {
      const g = groupOf(r);
      counts.set(g, (counts.get(g) || 0) + 1);
    }
    const groups = Array.from(counts.entries()).sort((a, b) => b[1] - a[1]);
    const nav = $("#markets");
    nav.replaceChildren();
    const mk = (label, g, count) => {
      const b = document.createElement("button");
      b.type = "button";
      const s = document.createElement("span"); s.textContent = label;
      const c = document.createElement("small"); c.textContent = count;
      b.append(s, c);
      b.setAttribute("aria-pressed", String(groupFilter === g));
      b.addEventListener("click", () => { selectGroup(g); });
      nav.appendChild(b);
    };
    mk("全部", "all", kindRows().length);
    for (const [g, c] of groups) mk(g, g, c);
  }

  /* ---------- 热力图 ---------- */
  function renderMap() {
    if (!map) return;
    const filtered = visibleRows().map(toMapRow);
    map.draw(filtered, groupFilter === "all" ? marketLabel : groupFilter, selectedRow ? String(selectedRow.symbol) : null, colorKey);
    text($("#scope-title"), groupFilter === "all" ? marketLabel : marketLabel + " · " + groupFilter);
  }

  /* ---------- 摘要 / 广度 ---------- */
  function renderSummary() {
    const rows = visibleRows(), box = $("#summary");
    box.replaceChildren();
    if (!rows.length) { box.textContent = "暂无数据"; return; }
    let up = 0, down = 0, flat = 0, sum = 0, cnt = 0;
    const ranked = [];
    for (const r of rows) {
      const p = num(r.change_pct);
      if (p == null) continue;
      sum += p; cnt++;
      p > 0 ? up++ : p < 0 ? down++ : flat++;
      ranked.push(r);
    }
    ranked.sort((a, b) => num(b.change_pct) - num(a.change_pct));
    const cell = (label, value, colorCls) => {
      const w = document.createElement("span");
      const l = document.createElement("b"); l.textContent = label + " "; w.appendChild(l);
      const v = document.createElement("span");
      if (colorCls) v.className = colorCls;
      v.textContent = value;
      w.appendChild(v);
      box.appendChild(w);
    };
    const avg = cnt ? sum / cnt : null;
    cell(market === "us" ? "证券代码" : "品种", rows.length, "");
    cell("上涨", up, "up");
    cell("下跌", down, "down");
    cell("平盘", flat, "flat");
    cell("平均涨跌", avg == null ? "—" : signed(avg, 2) + "%", signCls(avg));
    if (ranked.length) {
      const top = ranked[0], worst = ranked[ranked.length - 1];
      cell("领涨", top.name + " " + fmtPct(num(top.change_pct)), "up");
      cell("领跌", worst.name + " " + fmtPct(num(worst.change_pct)), "down");
    }
  }

  function renderBreadth() {
    const rows = visibleRows(), box = $("#breadth");
    box.replaceChildren();
    let up = 0, down = 0, flat = 0, sum = 0, cnt = 0;
    for (const r of rows) {
      const p = num(r.change_pct);
      if (p == null) continue;
      sum += p; cnt++;
      p > 0 ? up++ : p < 0 ? down++ : flat++;
    }
    const avg = cnt ? sum / cnt : null;
    const span = (html, colorCls) => {
      const s = document.createElement("span");
      if (colorCls) s.className = colorCls;
      s.innerHTML = html;
      box.appendChild(s);
    };
    span("上涨 <b>" + up + "</b>", "up");
    span("下跌 <b>" + down + "</b>", "down");
    span("平盘 <b>" + flat + "</b>", "flat");
    box.appendChild(document.createElement("br"));
    span("平均涨跌 " + (avg == null ? "—" : signed(avg, 2) + "%"), signCls(avg));
    if (down > 0) span("涨跌比 " + up + ":" + down, "");
  }

  function renderLegend() {
    text($("#legend-title"), colorKey === "pct" ? "涨跌幅" : "涨跌幅绝对值");
    const box = $("#bins");
    box.replaceChildren();
    for (const [label, color] of (colorKey === "pct" ? PCT_BINS : MarketMetrics.bins(colorKey).map(b => [b.label,b.color]))) {
      const s = document.createElement("span");
      s.textContent = label;
      s.style.background = color;
      box.appendChild(s);
    }
  }

  function refreshOptions() {
    const dl = $("#stock-options");
    dl.replaceChildren();
    const query = $("#stock-find").value.trim().toLowerCase();
    const options = rawRows.filter(r => !query || (r.symbol+" "+r.name).toLowerCase().includes(query)).slice(0, 120);
    for (const r of options) {
      const o = document.createElement("option");
      o.value = String(r.symbol || "");
      o.label = (r.name || "") + " · " + (r.symbol || "");
      dl.appendChild(o);
    }
  }

  /* ---------- 悬停预览 ---------- */
  let preview;
  function showHover(h, e) {
    preview?.clear();
    const box = $("#hover");
    if (!h || !h.row) { box.hidden = true; return; }
    const r = h.row;
    box.innerHTML = "<strong>" + esc(r._r.name) + (market === "fx" ? " · " + esc(r.name) : "") + "</strong>" +
      "<div>" + esc(h.sector) + " / " + esc(h.sub) + "</div>" +
      "<div>价格 " + fmt(r.price, priceDec(r.price, market)) + (additionalMarket ? esc(r._r.unit) : priceUnit) +
      " · 涨跌 <span class=\"" + signCls(r.pct) + "\">" + fmtPct(r.pct) + "</span></div>";
    const info = document.createElement("div");
    info.textContent = "昨收 " + fmt(r.prev, priceDec(r.prev, market)) + " · " +
      (replayActive ? "历史快照 " + replayLabel : "行情时间 " + fmtTime(r._r.source_time));
    if (r._r.archived) info.textContent += " · 归档报价";
    box.append(info);
    if (!replayActive) {
      const chart = document.createElement("div");
      chart.className = "hover-chart";
      box.append(chart);
      preview = FuturesPreview.attach(chart, {symbol:r.id, secid:market + ":" + r.id},
        async (symbol, signal) => historyBars(await historyPacket(symbol, "1d", signal)));
      preview.load();
    }
    box.hidden = false;
    const rect = $("#map").getBoundingClientRect();
    let x = e.clientX - rect.left + 12, y = e.clientY - rect.top + 12;
    if (x + box.offsetWidth > rect.width) x = e.clientX - rect.left - box.offsetWidth - 12;
    if (y + box.offsetHeight > rect.height) y = e.clientY - rect.top - box.offsetHeight - 12;
    box.style.left = Math.max(0, x) + "px";
    box.style.top = Math.max(0, y) + "px";
  }

  /* ---------- 详情面板 ---------- */
  function refreshHeader() {
    if (!selectedRow) return;
    text($("#tip-path"), groupOf(selectedRow) + " · " + subOf(selectedRow));
    text($("#tip-name"), String(selectedRow.name || selectedRow.symbol));
    const priceEl = $("#tip-price");
    const p = num(selectedRow.price);
    text(priceEl, p == null ? "—" : fmt(p, priceDec(p, market)) + priceUnit);
    cls(priceEl, num(selectedRow.change_pct));
  }

  function openInspector(raw) {
    if (!raw) return;
    selectedRow = raw;
    if (detailSymbol && market === "us") {
      window.MarketResearch?.showNews($("#company-news"), "US." + raw.symbol, raw.name, replayActive);
    }
    if (additionalMarket) priceUnit = raw.unit;
    if (map) map.highlight(String(raw.symbol));
    refreshHeader();
    const p = num(raw.price), prev = num(raw.previous), pct = num(raw.change_pct), vol = num(raw.volume);
    const chg = (p != null && prev != null) ? p - prev : null;
    const grid = $("#quote-grid");
    grid.replaceChildren();
    const cells = [
      ["最新价", p == null ? "—" : fmt(p, priceDec(p, market)) + priceUnit, null],
      ["涨跌额", chg == null ? "—" : signed(chg, priceDec(Math.abs(chg) || p, market)) + priceUnit, chg],
      ["涨跌幅", fmtPct(pct), pct],
      ["前收盘", prev == null ? "—" : fmt(prev, priceDec(prev, market)) + priceUnit, null],
      ...(market === "fx" ? [
        ["基础货币", raw.symbol.slice(0, 3), null],
        ["报价货币", raw.symbol.slice(3, 6), null]
      ] : additionalMarket ? [
        ["品种类别", raw.group, null], ["报价单位", raw.unit, null]
      ] : [
        ["成交量", vol == null ? "—" : fmtVol(vol) + " 股", null],
        ["总市值", num(raw.market_cap) == null ? "—" : fmtVol(num(raw.market_cap)) + "美元", null]
      ]),
      ["交易所", String(raw.exchange || "—"), null],
      ...(market === "us" ? [["证券类型",raw.kind,null],["行业",raw.group === "金融" ? raw.group + " · " + raw.finance : raw.group,null]] : []),
      ["盘口深度", "此数据源未提供五档", null],
      ["行情时间", fmtTime(raw.source_time), null]
    ];
    for (const [k, v, val] of cells) {
      const cell = document.createElement("div");
      cell.className = "cell";
      const b = document.createElement("b"); b.textContent = k;
      const s = document.createElement("span");
      s.textContent = v;
      if (val != null) cls(s, val);
      cell.append(b, s);
      grid.appendChild(cell);
    }
    $("#inspector").hidden = false;
    replayStop();
    if (replayActive) {
      chartBars = [];
      renderChart();
      text($("#chart-note"), "⚠ 历史回放中（" + replayLabel + "）：快照行情与实时 K 线不可混用，已暂停加载实时历史。");
    } else {
      loadHistory(raw);
    }
    if (window.WorldSignals && !replayActive && !additionalMarket) {
      window.WorldSignals.evaluateSymbol({ symbol: raw.symbol, name: raw.name, market: market, historyUrl: API + "/" + market + "/history", asOf: raw.source_time || undefined });
    }
  }

  function closeInspector() {
    $("#inspector").hidden = true;
    replayStop();
  }

  /* ---------- 历史 K 线 ---------- */
  function loadHistory(raw) {
    if (replayActive) return;
    const gen = ++histGen;
    if (histCtrl) histCtrl.abort();
    histCtrl = new AbortController();
    const sym = String(raw.symbol);
    const key = [market, sym, chartPeriod].join("/");
    if (chartScope !== key) {
      chartScope = key;
      chartBars = [];
      chartEnd = chartRange = null;
      chartCount = 90;
      priceScale = 1;
      renderChart();
    }
    text($("#chart-title"), (raw.name || sym) + " · " + periodName(chartPeriod) + " K 线");
    text($("#chart-note"), "载入 " + periodName(chartPeriod) + " 数据…");
    historyPacket(sym, chartPeriod, histCtrl.signal)
      .then((d) => {
        if (gen !== histGen) return;
        const bars = (Array.isArray(d.bars) ? d.bars : [])
          .map((b) => ({
            date: String(b.time == null ? "" : b.time),
            open: num(b.open), high: num(b.high), low: num(b.low), close: num(b.close), volume: num(b.volume)
          }))
          .filter((b) => b.close != null && b.open != null && b.high != null && b.low != null);
        chartBars = bars;
        const warn = d.warning || "";
        const src = d.source || "";
        const note = (warn ? "⚠ " + warn : "") + (src ? " · 源 " + src : "");
        text($("#chart-note"), (bars.length ? "共 " + bars.length + " 根" : "无数据") + (note ? " " + note : ""));
        renderChart();
      })
      .catch((err) => {
        if (err && err.name === "AbortError") return;
        if (gen !== histGen) return;
        chartBars = [];
        text($("#chart-note"), "K 线获取失败：" + err.message);
        renderChart();
      });
  }

  function selectBar(bar) {
    if (!bar) return;
    const i = chartBars.indexOf(bar);
    const prev = i > 0 ? chartBars[i - 1] : null;
    const chg = prev && prev.close > 0 ? bar.close - prev.close : null;
    const chgPct = prev && prev.close > 0 ? (bar.close / prev.close - 1) * 100 : null;
    const dec = priceDec(bar.close, market);
    const box = $("#chart-values");
    box.replaceChildren();
    const cell = (label, value, valCls) => {
      const s = document.createElement("span");
      s.textContent = label + " " + value;
      if (valCls != null) cls(s, valCls);
      box.appendChild(s);
    };
    cell("时间", String(bar.date));
    cell("开盘", fmt(bar.open, dec) + priceUnit);
    cell("最高", fmt(bar.high, dec) + priceUnit);
    cell("最低", fmt(bar.low, dec) + priceUnit);
    cell("收盘", fmt(bar.close, dec) + priceUnit);
    cell("涨跌额", chg == null ? "—" : signed(chg, dec) + priceUnit, chg);
    cell("涨跌幅", fmtPct(chgPct), chgPct);
    if (bar.volume != null && market !== "crypto") cell("成交量", fmtVol(bar.volume) + (volUnit ? " " + volUnit : ""));
    if (pane) pane.select(bar.date);
    updateReplayLabel();
  }

  function renderChart() {
    const svg = $("#daily-chart");
    const host = $("#indicator-pane");
    if (pane) { try { pane.destroy(); } catch (_) { /* 忽略 */ } }
    pane = null;
    host.replaceChildren();
    replayStop();
    $("#chart-values").replaceChildren();
    $("#anomaly").replaceChildren();
    const end = Math.min(chartEnd ?? chartBars.length, chartBars.length);
    const start = Math.max(0, end - chartCount);
    const visible = chartBars.slice(start, end);
    plot = null;
    if (!visible.length) {
      svg.quoteCursorCleanup?.();
      svg.replaceChildren();
      workspace?.setPlot(chartScope, null, [], 0);
      return;
    }
    try {
      plot = window.drawDailyCandles(svg, visible, selectBar, priceUnit, volUnit, priceScale, chartRange);
      workspace.setPlot(chartScope, plot, chartBars, start);
    } catch (err) {
      text($("#chart-note"), "K 线渲染失败：" + err.message);
    }
    if (chartKind !== "none" && window.IndicatorSeries && window.IndicatorPane) {
      try {
        const series = window.IndicatorSeries.compute(chartBars, chartKind);
        const points = chartBars.map((b, i) => ({ date: b.date, values: series[i] }));
        pane = window.IndicatorPane.draw(host, points.slice(start, end), chartKind, (date) => {
          const b = chartBars.find((x) => x.date === date);
          if (b) selectBar(b);
        });
      } catch (err) {
        text($("#chart-note"), "指标计算失败：" + err.message);
      }
    }
    replayIndex = end - 1;
    selectBar(chartBars[replayIndex]);
    renderAnomaly();
  }

  function renderAnomaly() {
    const box = $("#anomaly");
    box.replaceChildren();
    if (!chartBars.length) return;
    const dateLike = chartBars.every((b) => /^\d{4}-\d{2}-\d{2}/.test(String(b.date)));
    if (dateLike && chartPeriod === "1d" && !additionalMarket) {
      try {
        const bars = chartBars.map((b) => ({ date: String(b.date).slice(0, 10), close: b.close, volume: b.volume }));
        const msg = window.WorldSignals && window.WorldSignals.anomalyText
          ? window.WorldSignals.anomalyText(bars, market, selectedRow?.source_time)
          : (window.MarketSignals ? window.MarketSignals.anomaly(bars) : "");
        if (msg && msg.trim()) box.textContent = "异动提示：" + msg;
      } catch (err) { /* 忽略 */ }
    } else {
      box.textContent = intradaySummary();
    }
  }

  function intradaySummary() {
    if (!chartBars.length) return "";
    const first = chartBars[0], last = chartBars[chartBars.length - 1];
    let hi = -Infinity, lo = Infinity, volSum = 0, volCnt = 0;
    for (const b of chartBars) {
      hi = Math.max(hi, b.high); lo = Math.min(lo, b.low);
      if (b.volume != null) { volSum += b.volume; volCnt++; }
    }
    const chgPct = first.close > 0 ? (last.close / first.close - 1) * 100 : null;
    const dec = priceDec(last.close, market);
    return "区间（" + chartBars.length + " 根" + periodName(chartPeriod) + "）：" +
      "开 " + fmt(first.open, dec) + priceUnit + " · 收 " + fmt(last.close, dec) + priceUnit +
      " · 高 " + fmt(hi, dec) + priceUnit + " · 低 " + fmt(lo, dec) + priceUnit +
      " · 区间涨跌 " + fmtPct(chgPct) +
      (volCnt && market !== "crypto" ? " · 均量 " + fmtVol(volSum / volCnt) : "");
  }

  /* ---------- 回放 ---------- */
  function replayStop() {
    if (replayTimer) { clearInterval(replayTimer); replayTimer = null; }
    const btn = $("#replay-play");
    if (btn) btn.textContent = "▶";
  }
  function replayStep(delta) {
    if (!chartBars.length) return;
    replayIndex = Math.max(0, Math.min(chartBars.length - 1, replayIndex + delta));
    selectBar(chartBars[replayIndex]);
  }
  function updateReplayLabel() {
    const lbl = $("#replay-label");
    if (!chartBars.length) { text(lbl, ""); return; }
    text(lbl, String(chartBars[replayIndex] ? chartBars[replayIndex].date : ""));
  }
  function replayToggle() {
    if (replayTimer) { replayStop(); return; }
    if (!chartBars.length) return;
    if (replayIndex >= chartBars.length - 1) { replayIndex = 0; selectBar(chartBars[0]); }
    replayTimer = setInterval(() => {
      if (replayIndex >= chartBars.length - 1) { replayStop(); return; }
      replayStep(1);
    }, 350);
    $("#replay-play").textContent = "⏸";
  }

  /* ---------- 搜索 / 问答 ---------- */
  function findByQuery(q) {
    const s = String(q || "").trim().toLowerCase();
    if (!s) return null;
    const tokens = s.match(/[a-z0-9]+(?:[.-][a-z0-9]+)*/g) || [];
    const aliases = { "苹果": "AAPL", "欧元美元": "EURUSD", "英镑美元": "GBPUSD", "英伟达": "NVDA", "微软": "MSFT", "特斯拉": "TSLA" };
    return rawRows.find((r) => String(r.symbol || "").toLowerCase() === s) ||
      rawRows.find((r) => String(r.name || "").toLowerCase() === s) ||
      rawRows.find((r) => tokens.includes(String(r.symbol).toLowerCase())) ||
      rawRows.find((r) => Object.keys(aliases).some(name => s.includes(name) && aliases[name] === r.symbol)) ||
      rawRows.find((r) => String(r.name || "").toLowerCase().includes(s)) ||
      rawRows.find((r) => String(r.symbol || "").toLowerCase().includes(s)) ||
      null;
  }
  function goSearch() {
    const q = $("#stock-find").value;
    const row = findByQuery(q);
    if (!row) { setStatus("未找到：" + q); return; }
    openDetail(row);
  }

  let assistant;
  function mountAssistant() {
    const host = $("#assistant");
    assistant = QuoteAssistant.mount(host, {
      getSelection: () => selectedRow?.symbol || detailSymbol,
      help: market === "us" ? "可问美股价格、涨跌、成交量或技术指标，如“苹果日线 RSI”。"
        : market === "fx" ? "可问货币对汇率、涨跌或技术指标，如“欧元美元15分钟 RSI”。"
        : "可问品种价格、涨跌或技术指标，如“" + (market === "crypto" ? "比特币" : "黄金期货") + "日线 RSI”。",
      lookup(target) {
        const key = String(target || "").trim().toLowerCase().replace(/[\s/／]/g, "");
        const clean = value => String(value || "").toLowerCase().replace(/[\s/／]/g, "");
        const row = rawRows.find(r => clean(r.symbol) === key)
          || rawRows.find(r => [r.chineseName,r.englishName,r.name].some(n => n && clean(n) === key))
          || (key.length >= 2 && findByQuery(target));
        if (!row) throw Error("未找到该品种，请输入完整代码或名称。");
        return {...row, last_price:row.price,
          stats:{change_pct:row.change_pct, change:row.price != null && row.previous != null ? row.price-row.previous : null},
          price_unit:market === "fx" ? row.symbol.slice(3) + "/" + row.symbol.slice(0,3) : market === "us" ? "美元" : row.unit,
          volume_unit:volUnit || undefined};
      },
      async answer(q, request, signal) {
        const title = q.name + "（" + q.symbol + "）";
        const stamp = replayActive ? "历史快照 " + replayLabel : "行情源时间 " + fmtTime(q.source_time);
        const note = $("#status").textContent;
        if (request.intent === "summary") return [title, stamp, "最新价 " + fmt(q.price,priceDec(q.price,market)) +
          " " + q.price_unit + " · 昨收 " + fmt(q.previous,priceDec(q.previous,market)) + " · 涨跌幅 " + fmtPct(q.change_pct), note].join("\n");
        if (["sma","ema","rsi","cci","macd","anomaly"].includes(request.intent)) {
          if (replayActive) throw Error("历史快照未保存该时点的指标序列。");
          const period = ({daily:"1d",weekly:"1wk",monthly:"1mo"})[request.timeframe] || request.timeframe || "1d";
          if (!PERIODS[period]) throw Error("该市场支持分钟、日、周和月线，请指定页面支持的周期。");
          const data = await historyPacket(q.symbol, period, signal);
          const bars = historyBars(data);
          if (request.intent === "anomaly") return [title, additionalMarket
            ? MarketSignals.anomaly(bars.slice(0,-1)) : WorldSignals.anomalyText(bars, market, q.source_time), data.warning].filter(Boolean).join("\n");
          const kind = request.intent.toUpperCase();
          const value = IndicatorSeries.compute(bars,kind,request.period).at(-1);
          if (!value) throw Error("可用 K 线不足以计算该指标。");
          return [title, periodName(period) + " " + kind + "（" + (kind === "MACD" ? "12/26/9" : request.period) + "）",
            Object.entries(value).map(([key,v]) => key + " " + fmt(v,4)).join(" · "),
            "K 线时间 " + bars.at(-1).date, data.warning].filter(Boolean).join("\n");
        }
        if (["book","ask","bid","top","interest"].includes(request.intent) || (!volUnit && request.intent === "volume"))
          return title + "\n当前行情源未提供该字段。";
        return [QuoteAssistant.formatAnswer(q, request.intent), replayActive ? stamp : note].join("\n");
      }
    });
    mountQuoteDock(host);
  }

  /* ---------- 版面数据 ---------- */
  function setStatus(msg) { text($("#status"), msg); }

  function applyBoard(data) {
    if (!detailSymbol && replayActive) { replayActive = false; replayLabel = ""; notifyReplay(); }
    rawRows = localizedRows(Array.isArray(data.rows) ? data.rows : []);
    const src = data.source || "远端";
    const warn = data.warning || "";
    if (detailSymbol) {
      const row = rawRows.find(r => String(r.symbol).toUpperCase() === detailSymbol);
      text($("#asof"), replayActive ? replayLabel : "更新于 " + nowBeijing());
      setStatus(warn || src);
      if (!row) {
        closeInspector();
        setStatus("当前行情中未找到 " + detailSymbol);
        return;
      }
      if (row.archived) setStatus("归档报价 · 采集时间 " + fmtTime(row.recorded_at));
      document.title = row.name + " (" + row.symbol + ") · " + centerName;
      openInspector(row);
      text($("#tip-path"), row.symbol + " · " + groupOf(row) + " · " + subOf(row));
      return;
    }
    if (!rawRows.length) {
      text($("#asof"), "更新于 " + nowBeijing());
      setStatus("无数据" + (warn ? "：" + warn : ""));
      text($("#src"), "数据源：" + src + (warn ? " · " + warn : "") + " · 接口 " + API);
      refreshOptions(); renderGroups(); renderSummary(); renderBreadth(); renderMap();
      return;
    }
    text($("#asof"), "更新于 " + nowBeijing());
    setStatus((warn ? "⚠ " + warn + " · " : "") + "共 " + rawRows.length + " 品种 · 源 " + src);
    text($("#src"), "数据源：" + src + (warn ? " · " + warn : "") + " · 接口 " + API);
    refreshOptions();
    renderGroups();
    renderSummary();
    renderBreadth();
    renderMap();
  }

  let archiveBoard;
  function getArchiveBoard() {
    return archiveBoard ||= savedPacket(market).catch(() => { archiveBoard = null; return null; });
  }
  async function fullBoard(signal) {
    if (market === "us") return marketData(API + "/us/board", market, null, signal);
    const [saved, latest] = await Promise.all([getArchiveBoard(), marketData(API + "/" + market + "/board", market, null, signal)]);
    if (!saved) return latest;
    const map = new Map(saved.rows.map(r => [r.symbol, {...r, archived:true}]));
    if (!latest.recorded_at) for (const r of latest.rows) {
      if (r.price != null || !map.has(r.symbol)) map.set(r.symbol,r);
    }
    const rows = [...map.values()];
    const count = rows.filter(r => r.archived).length;
    return {...latest,rows,warning:[latest.warning, count ? count + " 个标的使用归档报价" : ""].filter(Boolean).join(" · ")};
  }
  function fetchBoard() {
    const gen = ++boardGen;
    if (boardCtrl) boardCtrl.abort();
    boardCtrl = new AbortController();
    if (market !== "us" && !rawRows.length) {
      getArchiveBoard().then(saved => {
        if (gen === boardGen && saved && !rawRows.length) applyBoard({...saved,
          rows:saved.rows.map(r => ({...r,archived:true})), warning:"已载入归档，正在检查最新报价"});
      });
    }
    fullBoard(boardCtrl.signal)
      .then((d) => { if (gen === boardGen) applyBoard(d); })
      .catch((err) => {
        if (err && err.name === "AbortError") return;
        if (gen !== boardGen) return;
        setStatus((rawRows.length ? "保留归档；" : "") + "行情获取失败：" + err.message);
        text($("#src"), "数据源：获取失败 · " + API);
      });
  }

  /* ---------- 世界热力图回放（world-replay.js 挂接） ---------- */
  function notifyReplay() {
    if (window.worldReplay && typeof window.worldReplay.onChange === "function") {
      window.worldReplay.onChange(replayActive, replayLabel);
    }
  }
  function replayApply(rows, label) {
    ++boardGen;
    ++histGen;
    boardCtrl?.abort();
    histCtrl?.abort();
    rawRows = localizedRows(Array.isArray(rows) ? rows : []);
    replayActive = true;
    replayLabel = String(label || "");
    text($("#asof"), "回放 " + replayLabel);
    setStatus("历史回放 · 共 " + rawRows.length + " 品种");
    text($("#src"), "数据源：世界热力图历史快照（" + replayLabel + "）· 与实时行情不可混用");
    if (selectedRow) closeInspector();
    selectedRow = null;
    assistant?.reset();
    showHover(null);
    refreshOptions();
    renderGroups();
    renderSummary();
    renderBreadth();
    renderMap();
    notifyReplay();
  }
  function replayLive() {
    replayActive = false;
    replayLabel = "";
    if (selectedRow) closeInspector();
    selectedRow = null;
    assistant?.reset();
    showHover(null);
    fetchBoard();
    notifyReplay();
  }
  window.worldReplay = {
    market: () => market,
    isReplay: () => replayActive,
    applyFrame: replayApply,
    live: replayLive,
    onChange: null
  };

  /* ---------- 事件 / 初始化 ---------- */
  function init() {
    const want = "world.html?market=" + market;
    if (market === "us") {
      $("#scope-caption").textContent = "市场范围 · 证券代码数";
      $("#security-filter").hidden = false;
      $("#security-kind").onchange = e => { securityKind = e.target.value; redraw(); };
      $("#finance-kind").onchange = e => { financeKind = e.target.value; redraw(); };
    }
    if (market === "globalfutures" && !detailSymbol) mountWorldContracts(API);
    $("#name-note").hidden = market !== "us";
    $("#asset-markets").hidden = market === "us";
    for (const link of $("#asset-markets").querySelectorAll("a")) {
      if (link.dataset.market === market) link.setAttribute("aria-current", "page");
    }
    if (additionalMarket) $("#wr-open").hidden = true;
    for (const input of document.querySelectorAll('input[name="areametric"]')) {
      input.checked = input.value === areaKey;
      if (market !== "us" && input.value !== "equal") input.parentElement.hidden = true;
    }
    for (const a of document.querySelectorAll(".market-nav a")) {
      const href = (a.getAttribute("href") || "").replace(/^\.\//, "");
      if (href === (additionalMarket ? "world.html?market=fx" : want)) a.setAttribute("aria-current", "page");
      else a.removeAttribute("aria-current");
    }

    if (detailSymbol) {
      document.body.classList.add("world-detail");
      text($(".top h1"), centerName);
      document.title = detailSymbol + " · " + centerName;
      $("#detail-back").href = "./" + want;
      text($("#detail-back"), "返回" + marketLabel);
      $("#detail-back").hidden = false;
      $("#inspector").setAttribute("role", "main");
    } else map = window.createMarketMap($("#map"), {
      onHover: showHover,
      onSelect: (h, e) => { if (h && h.row) { selectedRow = h.row._r; map.highlight(h.row.id); showHover(h, e); assistant.reset(); } },
      onSector: selectGroup,
      onOpen: (row) => { if (row && row._r) openDetail(row._r); }
    });

    for (const input of document.querySelectorAll('input[name="groupdim"]')) {
      input.addEventListener("change", () => {
        if (!input.checked) return;
        groupDim = input.value;
        selectGroup("all");
        if (selectedRow) refreshHeader();
      });
    }
    for (const input of document.querySelectorAll('input[name="areametric"]')) {
      input.addEventListener("change", () => { if (input.checked) { areaKey = input.value; renderMap(); } });
    }
    for (const input of document.querySelectorAll('input[name="colormetric"]')) {
      input.addEventListener("change", () => { if (input.checked) { colorKey=input.value; renderLegend(); renderMap(); } });
    }

    $("#stock-find").addEventListener("input", refreshOptions);
    $("#stock-go").addEventListener("click", goSearch);
    $("#stock-find").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); goSearch(); } });

    $("#tip-close").addEventListener("click", closeInspector);
    $("#period").addEventListener("change", (e) => { chartPeriod = e.target.value; if (selectedRow) loadHistory(selectedRow); });
    $("#indicator").addEventListener("change", (e) => { chartKind = e.target.value; renderChart(); });
    $("#replay-prev").addEventListener("click", () => replayStep(-1));
    $("#replay-next").addEventListener("click", () => replayStep(1));
    $("#replay-play").addEventListener("click", replayToggle);

    $("#full").addEventListener("click", () => {
      if (document.fullscreenElement) { document.exitFullscreen && document.exitFullscreen(); }
      else { document.documentElement.requestFullscreen && document.documentElement.requestFullscreen(); }
    });
    $("#refresh").addEventListener("click", fetchBoard);

    mountAssistant();

    function zoomTime(factor, anchor) {
      if (!plot) return;
      const end = chartEnd ?? chartBars.length;
      const next = CandleWorkspace.zoomWindow(chartBars.length, Math.min(end, chartCount), end, factor, anchor);
      chartCount = next.count;
      chartEnd = next.end === chartBars.length ? null : next.end;
      renderChart();
    }
    workspace = CandleWorkspace.mount($(".candle-workspace"), zoomTime, () => {
      chartCount = 90; priceScale = 1; chartEnd = chartRange = null;
      renderChart();
    }, renderChart);
    ChartAxes.mount($("#chart-axis-wrap"), (axis, factor, reset) => {
      if (axis === "time" && !reset) { zoomTime(factor, 1); return; }
      if (axis === "time") { chartCount = 90; chartEnd = null; }
      else if (reset) { priceScale = 1; chartRange = null; }
      else priceScale = Math.max(0.2, Math.min(8, priceScale * factor));
      renderChart();
    }, () => {
      if (!plot) return null;
      const origin = plot, key = chartScope, end = chartEnd ?? chartBars.length, initialRange = chartRange;
      return (dx, dy) => {
        if (key !== chartScope) return;
        const next = Math.min(chartBars.length, Math.max(Math.min(chartCount, chartBars.length), end - Math.round(dx / origin.step)));
        chartEnd = next === chartBars.length ? null : next;
        chartRange = dy ? {center:origin.center + dy * origin.pricePerPixel, baseSpan:origin.baseSpan} : initialRange;
        renderChart();
      };
    });
    if (archiveSlot) {
      replayActive = true;
      replayLabel = archiveSlot;
      $("#refresh").hidden = true;
      $(".chart-controls").hidden = true;
      window.WorldReplay.loadSlot(market, archiveSlot)
        .then(rows => applyBoard({rows, source: "历史快照"}))
        .catch(err => setStatus("历史快照不可用：" + err.message));
      return;
    }
    if (!detailSymbol) {
      renderLegend();
      renderGroups(); renderSummary(); renderBreadth();
    }
    fetchBoard();
    setInterval(() => { if (!document.hidden && !replayActive) fetchBoard(); }, 60000);
    document.addEventListener("visibilitychange", () => { if (!document.hidden && !replayActive) fetchBoard(); });
  }

  const start = () => labelsReady.then(init).catch(error => setStatus(error.message));
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
})();
