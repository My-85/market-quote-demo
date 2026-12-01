(() => {
  "use strict";
  const NS = "http://www.w3.org/2000/svg";
  const instances = new WeakMap(), cache = new Map();
  const LIMIT = 64, TTL = 60000, DELAY = 160;
  const fmt = n => n.toLocaleString("zh-CN", { maximumSignificantDigits: 10 });
  function node(tag, attrs, text, svg = false) {
    const el = svg ? document.createElementNS(NS, tag) : document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) el.setAttribute(k, String(v));
    if (text !== undefined) el.textContent = String(text);
    return el;
  }
  function status(host, text) {
    host.replaceChildren(node("div", { role: "status", "aria-live": "polite" }, text));
  }
  function normalize(data) {
    return (Array.isArray(data?.bars) ? data.bars : [])
      .filter(b => b && b.date != null)
      .map(b => ({
        date: String(b.date),
        open: b.open == null || b.open === "" ? NaN : Number(b.open),
        high: b.high == null || b.high === "" ? NaN : Number(b.high),
        low: b.low == null || b.low === "" ? NaN : Number(b.low),
        close: b.close == null || b.close === "" ? NaN : Number(b.close)
      }))
      .filter(b => [b.open, b.high, b.low, b.close].every(Number.isFinite) &&
        b.high >= Math.max(b.open, b.close) && b.low <= Math.min(b.open, b.close))
      .sort((a, b) => a.date.localeCompare(b.date, undefined, { numeric: true }))
      .slice(-30);
  }
  function getCached(key) {
    const entry = cache.get(key);
    if (!entry) return null;
    cache.delete(key);
    if (Date.now() - entry.time >= TTL) return null;
    cache.set(key, entry);
    return entry.bars;
  }
  function putCached(key, bars) {
    cache.delete(key);
    cache.set(key, { time: Date.now(), bars });
    while (cache.size > LIMIT) cache.delete(cache.keys().next().value);
  }
  function render(host, bars) {
    if (!bars.length) return status(host, "暂无行情数据");
    const high = Math.max(...bars.map(b => b.high));
    const low = Math.min(...bars.map(b => b.low));
    const last = bars[bars.length - 1];
    const box = node("div");
    box.style.cssText = "font:12px/1.6 system-ui,sans-serif;min-width:260px";
    box.append(node("div", {}, `最近${bars.length}根 · 高 ${fmt(high)} · 低 ${fmt(low)}`));
    const svg = node("svg", {
      viewBox: "0 0 360 172", width: "100%", height: 172,
      role: "img", "aria-label": `行情蜡烛图，最高${fmt(high)}，最低${fmt(low)}`
    }, undefined, true);
    svg.append(node("title", {}, "红色上涨，绿色下跌，灰色平盘", true));
    const span = high - low || Math.max(Math.abs(high) * 0.01, 1);
    const top = high + span * 0.06, bottom = low - span * 0.06;
    const y = value => 12 + (top - value) / (top - bottom) * 142;
    const left = 8, width = 286, step = width / bars.length;
    for (const value of [high, low]) {
      svg.append(node("line", {
        x1: left, x2: left + width, y1: y(value), y2: y(value),
        stroke: "#888", "stroke-opacity": ".25", "stroke-dasharray": "3 3"
      }, undefined, true));
      svg.append(node("text", {
        x: 300, y: y(value), "dominant-baseline": "middle",
        fill: "currentColor", "font-size": 10
      }, fmt(value), true));
    }
    bars.forEach((b, i) => {
      const x = left + (i + 0.5) * step;
      const color = b.close > b.open ? "#e53935" : b.close < b.open ? "#169b62" : "#888";
      const bodyWidth = Math.max(2, step * 0.62);
      const bodyHeight = Math.max(1, Math.abs(y(b.open) - y(b.close)));
      const candle = node("g", {}, undefined, true);
      candle.append(node("title", {},
        `${b.date} 开 ${fmt(b.open)} 高 ${fmt(b.high)} 低 ${fmt(b.low)} 收 ${fmt(b.close)}`, true));
      candle.append(node("line", {
        x1: x, x2: x, y1: y(b.high), y2: y(b.low), stroke: color
      }, undefined, true));
      candle.append(node("rect", {
        x: x - bodyWidth / 2, y: (y(b.open) + y(b.close) - bodyHeight) / 2,
        width: bodyWidth, height: bodyHeight, fill: color
      }, undefined, true));
      svg.append(candle);
    });
    box.append(svg, node("div", {}, `末根日期：${last.date}`), node("div", {},
      `开 ${fmt(last.open)} · 高 ${fmt(last.high)} · 低 ${fmt(last.low)} · 收 ${fmt(last.close)}`));
    host.replaceChildren(box);
  }
  function clear(host) {
    const s = instances.get(host);
    if (!s) return;
    s.live = false;
    if (s.job) {
      clearTimeout(s.job.timer);
      s.job.controller.abort();
      s.job.resolve(null);
      s.job = null;
    }
    instances.delete(host);
    host.replaceChildren();
  }
  function attach(host, row, loadBars) {
    clear(host);
    const secid = row?.secid, key = String(secid);
    const s = { live: true, job: null };
    instances.set(host, s);
    status(host, "待加载");
    const valid = () => s.live && instances.get(host) === s && host.isConnected;
    async function run(job) {
      job.timer = null;
      const current = () => valid() && s.job === job && !job.controller.signal.aborted;
      try {
        if (!current()) return;
        if (secid == null || key === "") throw new Error("缺少合约标识");
        let bars = getCached(key);
        if (!bars) {
          const history = loadBars ? await loadBars(row.symbol, job.controller.signal)
            : await MarketFrames.load(row.symbol, "daily", job.controller.signal);
          const data = {bars: history};
          if (!current()) return;
          bars = normalize(data);
          putCached(key, bars);
        }
        if (!current()) return;
        render(host, bars);
        job.resolve({ bars: bars.map(b => ({ ...b })) });
      } catch (error) {
        if (current()) status(host, "行情加载失败，请重试");
      } finally {
        job.resolve(null);
        if (s.job === job) s.job = null;
      }
    }
    return {
      load() {
        if (!valid()) return Promise.resolve(null);
        if (!s.job) {
          const job = { controller: new AbortController(), timer: null };
          job.promise = new Promise(resolve => { job.resolve = resolve; });
          s.job = job;
          status(host, "正在加载行情…");
          job.timer = setTimeout(() => run(job), DELAY);
        } else if (s.job.timer !== null) {
          clearTimeout(s.job.timer);
          const job = s.job;
          job.timer = setTimeout(() => run(job), DELAY);
        }
        return s.job.promise;
      },
      clear() { if (instances.get(host) === s) clear(host); }
    };
  }
  window.FuturesPreview = { attach, clear };
})();
