/* world-replay.js — 整市场（美股 / 外汇）热力图历史回放。仅本页使用。
 *
 * 依赖 world.js 暴露的 window.worldReplay 挂接（本文件在 world.js 之后加载）。
 * 仅列出归档清单中实际存在的日期/时点，绝不渲染未采集数据；
 * 详情面板的历史/实时混用警告由 world.js 的 openInspector 处理。
 * 归档目录优先取本地 ./world-archive/，缺失时回退到 heatmap-archive 分支的 raw 源。
 */
(function () {
  "use strict";
  if (typeof window === "undefined") return;
  if (window.WorldReplay) return;

  var REMOTE = "https://raw.githubusercontent.com/My-85/market-quote-demo/heatmap-archive/world-archive/";
  var LOCAL = "./world-archive/";

  function fetchJSON(url) {
    return fetch(url, { cache: "no-store", signal: AbortSignal.timeout(12000) }).then(function (r) {
      if (!r.ok) throw new Error("HTTP " + r.status);
      return r.json();
    });
  }

  function resolveRoot() {
    const sources = [LOCAL, REMOTE];
    return Promise.allSettled(sources.map(root => fetchJSON(root + "manifest.json"))).then(results => {
      const locations = {}, days = {};
      results.forEach((result, index) => {
        if (result.status !== "fulfilled") return;
        for (const [date, times] of Object.entries(result.value.days || {})) {
          const slots = days[date] || (days[date] = []);
          for (const slot of times) {
            locations[date + "/" + slot] = sources[index];
            if (!slots.includes(slot)) slots.push(slot);
          }
        }
      });
      if (!Object.keys(days).length) throw Error("暂无已采集时点");
      return {root: locations, manifest: {days}};
    });
  }

  /* 由列式归档重建行情行。time 为 "HH:MM" 槽位。 */
  function frameToRows(market, m, time) {
    if (!m || !m.frames || !Array.isArray(m.symbols)) return null;
    var f = m.frames[time];
    if (!f) return null;
    var isUs = market === "us";
    var n = m.symbols.length;
    var rows = [];
    for (var i = 0; i < n; i++) {
      rows.push({
        symbol: m.symbols[i],
        name: m.names[i],
        group: m.groups[i],
        exchange: m.exchanges[i],
        currency: m.currencies[i],
        unit: isUs ? "美元" : "base",
        price: f.price[i],
        previous: f.prev[i],
        change_pct: f.pct[i],
        volume: isUs ? (f.vol ? f.vol[i] : null) : null,
        market_cap: isUs ? (f.cap ? f.cap[i] : null) : null,
        source_time: null,
        source: m.src || "世界热力图历史快照"
      });
    }
    return rows;
  }

  var state = { root: null, manifest: null, ready: false, active: false, label: "" };

  function hook() { return window.worldReplay; }
  function market() { var h = hook(); return h && typeof h.market === "function" ? h.market() : "us"; }

  function sortedDays(manifest) {
    var days = (manifest && manifest.days) ? manifest.days : {};
    return Object.keys(days).sort();
  }

  function populateDate() {
    var sel = document.getElementById("wr-date");
    if (!sel || !state.manifest) return;
    var days = sortedDays(state.manifest);
    var prev = sel.value;
    sel.replaceChildren();
    days.forEach(function (d) {
      var o = document.createElement("option");
      o.value = d; o.textContent = d;
      sel.appendChild(o);
    });
    if (days.length) sel.value = days.indexOf(prev) >= 0 ? prev : days[days.length - 1];
    populateTime();
  }
  function populateTime() {
    var dateSel = document.getElementById("wr-date");
    var timeSel = document.getElementById("wr-time");
    if (!timeSel || !state.manifest) return;
    var date = dateSel ? dateSel.value : "";
    var times = (state.manifest.days && state.manifest.days[date]) || [];
    var prev = timeSel.value;
    timeSel.replaceChildren();
    times.slice().sort().forEach(function (t) {
      var o = document.createElement("option");
      o.value = t; o.textContent = t;
      timeSel.appendChild(o);
    });
    if (times.length) timeSel.value = times.indexOf(prev) >= 0 ? prev : times[times.length - 1];
  }

  function apply() {
    var h = hook();
    if (!h) return;
    var date = document.getElementById("wr-date").value;
    var time = document.getElementById("wr-time").value;
    var mk = market();
    if (!state.root || !date || !time) return;
    var dialog = document.getElementById("wr-dialog");
    fetchJSON(state.root[date + "/" + time] + date + ".json").then(function (day) {
      var rows = frameToRows(mk, day[mk], time);
      if (!rows || !rows.length) throw new Error("该时点无 " + mk + " 快照");
      state.active = true;
      state.label = date + " " + time;
      h.applyFrame(rows, state.label);
      if (dialog && dialog.close) dialog.close();
      renderBadge();
    }).catch(function (err) {
      window.alert("回放加载失败：" + (err && err.message ? err.message : err));
    });
  }

  function live() {
    state.active = false;
    state.label = "";
    renderBadge();
    var h = hook();
    if (h) h.live();
  }

  function renderBadge() {
    var badge = document.getElementById("wr-badge");
    var liveBtn = document.getElementById("wr-live");
    if (badge) {
      badge.hidden = !state.active;
      if (state.active) badge.textContent = "回放 " + state.label;
    }
    if (liveBtn) liveBtn.hidden = !state.active;
  }

  function wire() {
    var open = document.getElementById("wr-open");
    var dialog = document.getElementById("wr-dialog");
    var close = document.getElementById("wr-close");
    var cancel = document.getElementById("wr-cancel");
    var applyBtn = document.getElementById("wr-apply");
    var liveBtn = document.getElementById("wr-live");
    var dateSel = document.getElementById("wr-date");
    if (open && dialog) open.addEventListener("click", function () {
      if (dialog.showModal) dialog.showModal(); else dialog.setAttribute("open", "");
    });
    if (close && dialog) close.addEventListener("click", function () { if (dialog.close) dialog.close(); });
    if (cancel && dialog) cancel.addEventListener("click", function () { if (dialog.close) dialog.close(); });
    if (applyBtn) applyBtn.addEventListener("click", apply);
    if (liveBtn) liveBtn.addEventListener("click", live);
    if (dateSel) dateSel.addEventListener("change", populateTime);

    // world.js 在回放状态变化时通知（例如“刷新”/“回到最新”退出回放）
    var h = hook();
    if (h) h.onChange = function (active, label) {
      state.active = !!active;
      state.label = String(label || "");
      renderBadge();
    };

    if (new URLSearchParams(location.search).has("symbol") || !["us","fx"].includes(market())) return;
    resolveRoot().then(function (res) {
      state.root = res.root;
      state.manifest = res.manifest;
      state.ready = true;
      populateDate();
    }).catch(function () {
      var openBtn = document.getElementById("wr-open");
      if (openBtn) openBtn.title = "历史回放不可用（归档清单加载失败）";
    });
    renderBadge();
  }

  async function loadSlot(market, label) {
    const [date, time] = label.split(" ");
    const {root} = await resolveRoot();
    const source = root[date + "/" + time];
    if (!source) throw Error("未收录该时点");
    const day = await fetchJSON(source + date + ".json");
    const rows = frameToRows(market, day[market], time);
    if (!rows) throw Error("该时点无行情");
    return rows;
  }

  window.WorldReplay = { loadSlot: loadSlot, apply: apply, live: live, renderBadge: renderBadge };

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", wire);
  else wire();
})();
