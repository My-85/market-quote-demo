/* world-signals.js — 全球（美股 / 外汇）RSI14 日线交叉告警与异动收盘时点。仅本页使用。
 *
 * 依赖 signals.js（MarketSignals.rsiSeries / anomaly），本文件只负责「哪根日线已收盘」的世界口径：
 *   - 美股：柱日期的纽约正常收盘 16:00 America/New_York（按当日夏/冬令时自动换算）之前不视为已收盘；
 *   - 外汇：供应商按自然日定日线，当日日线仍在形成，仅纳入严格早于当前 UTC 日期的柱；
 *   - 外汇无成交量：异动与告警均不得伪造 0 成交量（volume 保持 null）。
 * 暴露 window.WorldSignals，并挂接 RSI 告警的可见 UI（徽标 / 历史面板 / 提示条）。
 * 告警触发严格采用前值语义：前值 < 70 且当前 >= 70 记超买上穿；前值 > 30 且当前 <= 30 记超卖下穿。
 * 去重键 localStorage：market:symbol:side:barDate。
 */
(function () {
  "use strict";
  if (typeof window === "undefined" || window.WorldSignals) return;

  var PERIOD = 14, OVERBOUGHT = 70, OVERSOLD = 30;
  var STORE = "world-rsi-alerts-v1";
  var MAX_ALERTS = 200;
  var inflight = {}, toastTimer = null;

  function num(v) {
    if (typeof v === "number") return isFinite(v) ? v : null;
    if (typeof v !== "string") return null;
    var s = v.trim();
    if (!s || !/^[+-]?(\d+(\.\d*)?|\.\d+)(e[+-]?\d+)?$/i.test(s)) return null;
    var n = Number(s);
    return isFinite(n) ? n : null;
  }
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function dateStr(b) {
    if (b == null) return "";
    var t = (b.date == null ? b.time : b.date);
    return String(t == null ? "" : t).slice(0, 10);
  }
  function parseAsOf(v) {
    if (v != null) { var t = Date.parse(String(v)); if (!isNaN(t)) return t; }
    return Date.now();
  }

  /* 纽约收盘时刻：柱日期的 16:00 America/New_York。用 Intl 判定 20:00Z / 21:00Z 哪个落在 16 点。 */
  function nyHour(ms) {
    try {
      var s = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "2-digit", hourCycle: "h23" }).format(new Date(ms));
      return parseInt(s, 10);
    } catch (e) { return NaN; }
  }
  function nyCloseUtcMs(date) {
    var base = Date.parse(date + "T00:00:00Z");
    if (isNaN(base)) return null;
    for (var h = 20; h <= 21; h++) {
      var ms = base + h * 3600000;
      if (nyHour(ms) === 16) return ms;
    }
    return base + 21 * 3600000; // 兜底：EDT 20:00Z / EST 21:00Z
  }

  /* 仅保留「已收盘」的日线柱。market: "us" | "fx"。 */
  function closedDailyBars(bars, market, asOfISO) {
    var asOf = parseAsOf(asOfISO);
    var asOfDate = new Date(asOf).toISOString().slice(0, 10);
    var out = [];
    (Array.isArray(bars) ? bars : []).forEach(function (b) {
      if (!b || typeof b !== "object") return;
      var d = dateStr(b);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return;
      var close = num(b.close);
      if (close == null) return;
      if (market === "us") {
        var closeMs = nyCloseUtcMs(d);
        if (closeMs == null || asOf < closeMs) return;
      } else {
        if (d >= asOfDate) return; // 当日外汇日线仍在形成，跳过
      }
      out.push({ date: d, close: close, volume: num(b.volume) });
    });
    return out;
  }

  /* 在已收盘日线上检测 RSI14 交叉（前值语义）。 */
  function rsiCrosses(closed) {
    var values = window.MarketSignals
      ? window.MarketSignals.rsiSeries(closed.map(function (b) { return b.close; }), PERIOD)
      : [];
    var signals = [];
    for (var i = 1; i < values.length; i++) {
      var cur = values[i], prev = values[i - 1];
      if (cur == null || prev == null) continue;
      if (prev < OVERBOUGHT && cur >= OVERBOUGHT) signals.push({ side: "overbought", date: closed[i].date, value: cur, previous: prev });
      else if (prev > OVERSOLD && cur <= OVERSOLD) signals.push({ side: "oversold", date: closed[i].date, value: cur, previous: prev });
    }
    return signals;
  }

  /* 复刻 signals.js anomaly 算法，但仅评估已收盘柱，并把「北京 15:00」前缀替换为世界口径收盘时点。 */
  function anomalyText(bars, market, asOfISO) {
    var closed = closedDailyBars(bars, market, asOfISO);
    if (!closed.length) return "尚无已收盘日线，暂不评估异动。";
    if (closed.length < 21) return "数据不足：至少需要 21 根已收盘日线（当前 " + closed.length + " 根），暂不评估异动。";
    if (!window.MarketSignals || typeof window.MarketSignals.anomaly !== "function") return "";
    var raw = window.MarketSignals.anomaly(closed);
    var latestDate = closed[closed.length - 1].date;
    var bad = latestDate + "T15:00:00+08:00：";
    if (raw.indexOf(bad) === 0) raw = raw.slice(bad.length);
    var label = market === "us" ? latestDate + " 纽约收盘：" : latestDate + " 日线收盘：";
    return label + raw;
  }

  /* ---------- 本地存储 ---------- */
  function readStore() {
    try {
      var raw = localStorage.getItem(STORE);
      if (!raw) return { alerts: [] };
      var d = JSON.parse(raw);
      return (d && Array.isArray(d.alerts)) ? d : { alerts: [] };
    } catch (e) { return { alerts: [] }; }
  }
  function writeStore(data) {
    try { localStorage.setItem(STORE, JSON.stringify(data)); } catch (e) {}
  }
  function alertKey(market, symbol, side, date) {
    return market + ":" + String(symbol) + ":" + side + ":" + date;
  }
  function recordAlerts(market, symbol, name, signals) {
    if (!signals.length) return [];
    var store = readStore();
    var seen = {};
    store.alerts.forEach(function (a) { if (a && a.key) seen[a.key] = true; });
    var fresh = [];
    signals.forEach(function (s) {
      var key = alertKey(market, symbol, s.side, s.date);
      if (seen[key]) return;
      var rec = { key: key, market: market, symbol: String(symbol), name: String(name || symbol), side: s.side, date: s.date, value: s.value, previous: s.previous, at: Date.now() };
      store.alerts.push(rec);
      seen[key] = true;
      fresh.push(rec);
    });
    if (fresh.length) {
      if (store.alerts.length > MAX_ALERTS) store.alerts = store.alerts.slice(store.alerts.length - MAX_ALERTS);
      writeStore(store);
    }
    return fresh;
  }

  /* ---------- UI ---------- */
  function renderAlerts() {
    var alerts = readStore().alerts.slice().reverse(); // 最新在前
    var btn = document.getElementById("rs-alert");
    var countEl = document.getElementById("rs-count");
    var emptyEl = document.getElementById("rs-empty");
    var list = document.getElementById("rs-list");
    if (btn) btn.hidden = false;
    if (countEl) countEl.textContent = String(alerts.length);
    if (emptyEl) emptyEl.hidden = alerts.length !== 0;
    if (!list) return;
    list.replaceChildren();
    alerts.slice(0, MAX_ALERTS).forEach(function (a) {
      var item = document.createElement("div");
      item.className = "rs-item " + (a.side === "overbought" ? "rs-over" : "rs-under");
      var head = document.createElement("div");
      head.className = "rs-item-head";
      var nm = document.createElement("b");
      nm.textContent = (a.name || a.symbol || "?") + "（" + a.symbol + "）";
      var tag = document.createElement("span");
      tag.textContent = a.side === "overbought" ? "上穿 70（超买）" : "下穿 30（超卖）";
      head.appendChild(nm);
      head.appendChild(tag);
      var body = document.createElement("div");
      body.className = "rs-item-body";
      body.textContent = a.date + " · 值 " + (a.value == null ? "—" : a.value.toFixed(2)) + "（前值 " + (a.previous == null ? "—" : a.previous.toFixed(2)) + "）";
      item.appendChild(head);
      item.appendChild(body);
      list.appendChild(item);
    });
  }
  function toast(html) {
    var t = document.getElementById("rs-toast");
    if (!t) return;
    t.innerHTML = html;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.hidden = true; }, 6000);
  }
  function clearAlerts() {
    writeStore({ alerts: [] });
    renderAlerts();
  }

  /* 拉取某品种日线，评估 RSI14 交叉并落地告警。opts: {symbol,name,market,historyUrl,asOf}。 */
  function evaluateSymbol(opts) {
    opts = opts || {};
    var symbol = String(opts.symbol || "");
    var market = opts.market === "fx" ? "fx" : "us";
    if (!symbol) return Promise.resolve(null);
    var ck = market + ":" + symbol;
    if (inflight[ck]) return inflight[ck];
    var url = String(opts.historyUrl || "") + "?symbol=" + encodeURIComponent(symbol) + "&period=1d";
    var p = fetch(url, { cache: "no-store" })
      .then(function (r) { if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); })
      .then(function (d) {
        var bars = (Array.isArray(d.bars) ? d.bars : []).map(function (b) {
          return { date: dateStr(b), close: num(b.close), volume: num(b.volume) };
        }).filter(function (b) { return b.close != null; });
        var closed = closedDailyBars(bars, market, opts.asOf);
        var signals = rsiCrosses(closed);
        var fresh = recordAlerts(market, symbol, String(opts.name || symbol), signals);
        var values = window.MarketSignals
          ? window.MarketSignals.rsiSeries(closed.map(function (b) { return b.close; }), PERIOD)
          : [];
        var last = null, prev = null;
        for (var i = values.length - 1; i >= 0; i--) {
          if (values[i] == null) continue;
          if (last == null) last = values[i];
          else if (prev == null) { prev = values[i]; break; }
        }
        if (fresh.length) {
          fresh.forEach(function (rec) {
            var side = rec.side === "overbought" ? "上穿 70（超买）" : "下穿 30（超卖）";
            toast(esc(rec.name || rec.symbol) + " " + esc(rec.symbol) + " · RSI14 " + side + "（" + rec.date + "）");
          });
        }
        renderAlerts();
        return { symbol: symbol, market: market, closedCount: closed.length, lastValue: last, prevValue: prev, newAlerts: fresh };
      })
      .catch(function (err) {
        return { symbol: symbol, market: market, error: String((err && err.message) || err) };
      });
    inflight[ck] = p;
    p.then(function () { delete inflight[ck]; }, function () { delete inflight[ck]; });
    return p;
  }

  /* ---------- 初始化 ---------- */
  function wire() {
    var btn = document.getElementById("rs-alert");
    var panel = document.getElementById("rs-panel");
    var close = document.getElementById("rs-close");
    var clear = document.getElementById("rs-clear");
    if (btn) btn.addEventListener("click", function () { if (panel) panel.hidden = !panel.hidden; });
    if (close) close.addEventListener("click", function () { if (panel) panel.hidden = true; });
    if (clear) clear.addEventListener("click", function () { clearAlerts(); });
    renderAlerts();
  }

  window.WorldSignals = {
    closedDailyBars: closedDailyBars,
    anomalyText: anomalyText,
    evaluateSymbol: evaluateSymbol,
    alerts: function () { return readStore().alerts; },
    clear: clearAlerts,
    refreshUI: renderAlerts
  };

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", wire);
  else wire();
})();
