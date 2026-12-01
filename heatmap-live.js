function startHeatmapFeed(rows, onBatch, onStatus, snapshotDate) {
  "use strict";

  var BEIJING_MS = 8 * 3600000;
  var TRADING_MS = 10000;
  var OFF_MS = 300000;
  var MAX_BACKOFF_MS = 60000;
  var STALE_MS = 180000;

  var baseDate = String(snapshotDate || "");
  baseDate = /^\d{4}-\d{2}-\d{2}/.test(baseDate) ? baseDate.slice(0, 10) : "0000-00-00";
  var total = rows.length;
  const urls=[];
  for(let i=0;i<total;i+=240){
    urls.push("https://qt.gtimg.cn/q="+rows.slice(i,i+240).map(row=>row.id).join(","));
  }
  var whitelist = new Map();
  var lastStamp = new Map();
  var latest = null;
  var backoff = 10000;
  var generation = 0;
  var timer = null;
  var controller = null;
  var hidden = document.visibilityState === "hidden";
  rows.forEach(function (row) {
    whitelist.set(String(row.id).toLowerCase(), row);
    if(row.stamp)lastStamp.set(row.id,row.stamp);
  });

  function pad2(n) { return (n < 10 ? "0" : "") + n; }

  function parts(ms) {
    var d = new Date(ms + BEIJING_MS);
    return {
      y: d.getUTCFullYear(), mo: d.getUTCMonth() + 1, da: d.getUTCDate(),
      dow: d.getUTCDay(), minutes: d.getUTCHours() * 60 + d.getUTCMinutes()
    };
  }

  function today(ms) {
    var p = parts(ms);
    return p.y + "-" + pad2(p.mo) + "-" + pad2(p.da);
  }

  function stampMs(s) {
    var a = s.split(/[- :]/).map(Number);
    return Date.UTC(a[0], a[1] - 1, a[2], a[3], a[4], a[5]) - BEIJING_MS;
  }

  function normalizeTime(v) {
    var m = String(v).trim().match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})/);
    if (!m) throw new Error("bad time");
    return m[1] + " " + m[2];
  }

  function nextSession(nowMs, p) {
    var dayStart = Date.UTC(p.y, p.mo - 1, p.da) - BEIJING_MS;
    for (var off = 0; off < 8; off++) {
      var dow = (p.dow + off) % 7;
      if (dow === 0 || dow === 6) continue;
      var base = dayStart + off * 86400000;
      if (base + 555 * 60000 > nowMs) return base + 555 * 60000;
      if (base + 780 * 60000 > nowMs) return base + 780 * 60000;
    }
    return nowMs + 86400000;
  }

  function nextDelay() {
    var nowMs = Date.now();
    var p = parts(nowMs);
    var m = p.minutes;
    var trading = p.dow >= 1 && p.dow <= 5 &&
      ((m >= 555 && m <= 690) || (m >= 780 && m <= 900));
    if (trading) return TRADING_MS;
    return Math.min(OFF_MS, Math.max(2000, nextSession(nowMs, p) - nowMs + 1200));
  }

  function parseQuotes(text) {
    var quotes = new Map(), fresh = null, m;
    var re = /v_([A-Za-z0-9]+)\s*=\s*"([^"]*)"/g;
    while ((m = re.exec(text)) !== null) {
      var code = m[1].toLowerCase();
      var row = whitelist.get(code);
      if (!row) continue;
      var f = m[2].split("~");
      if (f[2] !== code.slice(-6)) continue;
      var stamp;
      try { stamp = normalizeTime(tencentQuoteTime(f[30])); }
      catch (e) { continue; }
      if (stamp.slice(0, 10) < baseDate) continue;
      var prev = lastStamp.get(row.id);
      if (prev !== undefined && stamp < prev) continue;
      var price = tencentNumber(f[3]), pct = tencentNumber(f[32]);
      var cap = tencentNumber(f[44]), amount = tencentNumber(f[37]);
      if (price === null || pct === null || cap === null || amount === null) continue;
      if (!(price > 0) || !(cap > 0) || amount < 0) continue;
      lastStamp.set(row.id, stamp);
      quotes.set(row.id, {
        id: row.id, name: f[1] || row.name, stamp: stamp,
        price: price, pct: pct, cap: cap, amount: amount / 10000
      });
      if (fresh === null || stamp > fresh) fresh = stamp;
    }
    return { quotes: Array.from(quotes.values()), fresh: fresh };
  }

  function isDelayed() {
    if (!latest) return false;
    var nowMs = Date.now();
    return nowMs - stampMs(latest) > STALE_MS || latest.slice(0, 10) !== today(nowMs);
  }

  function label(error, received) {
    if (error) return "行情请求失败 · 自动重试";
    if (received === 0) return "暂无有效报价 · 自动重试";
    var p = parts(Date.now());
    if (p.dow === 0 || p.dow === 6) return "周末";
    var m = p.minutes;
    if (m < 555) return "早盘前";
    if (m <= 690 || (m >= 780 && m <= 900)) {
      if (received < total) return "响应不完整";
      return isDelayed() ? "交易时段行情延迟" : "盘中 · 每 10 秒刷新";
    }
    return m < 780 ? "午休" : "收盘";
  }

  function schedule(gen, delay) {
    if (gen !== generation) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(function () { timer = null; run(gen); }, delay);
  }

  function stop() {
    if (hidden) return;
    hidden = true;
    generation++;
    if (controller) { try { controller.abort(); } catch (e) {} controller = null; }
    if (timer) { clearTimeout(timer); timer = null; }
  }

  function start() {
    if (!hidden) return;
    hidden = false;
    generation++;
    if (controller) { try { controller.abort(); } catch (e) {} controller = null; }
    if (timer) { clearTimeout(timer); timer = null; }
    run(generation);
  }

  async function run(gen) {
    var ctrl = new AbortController();
    controller = ctrl;
    var error = false, received = 0, quotes = [];
    try {
      let next=0;
      async function worker(){
        while(gen===generation && next<urls.length){
          const url=urls[next++];
          try{
            const response=await tencentText(url,ctrl.signal);
            if(gen!==generation)return;
            const parsed=parseQuotes(response.text);
            quotes.push(...parsed.quotes);
            if(parsed.fresh && (!latest || parsed.fresh>latest))latest=parsed.fresh;
          }catch(e){
            if(ctrl.signal.aborted)return;
            error=true;
          }
        }
      }
      await Promise.all(Array.from({length:Math.min(4,urls.length)},worker));
      if (gen !== generation) return;
      received = quotes.length;
      error=error && !received;
      if (received) backoff = TRADING_MS;
    } catch (e) {
      if (gen !== generation || ctrl.signal.aborted) return;
      error = true;
    }
    if (gen !== generation) return;
    controller = null;
    if (quotes.length) onBatch(quotes);
    onStatus({ label: label(error, received), latest: latest, received: received, total: total });
    if (error || !received) {
      schedule(gen, Math.max(nextDelay(), backoff));
      backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
    } else {
      schedule(gen, nextDelay());
    }
  }

  var onVis = function () {
    if (document.visibilityState === "hidden") stop(); else start();
  };
  var onPageHide = function () { stop(); };
  var onPageShow = function (e) { if (e.persisted) start(); };

  document.addEventListener("visibilitychange", onVis);
  window.addEventListener("pagehide", onPageHide);
  window.addEventListener("pageshow", onPageShow);

  onStatus({ label: "正在获取行情", latest: null, received: 0, total: total });
  if (!hidden && total) { generation++; run(generation); }

  return function () {
    document.removeEventListener("visibilitychange", onVis);
    window.removeEventListener("pagehide", onPageHide);
    window.removeEventListener("pageshow", onPageShow);
    stop();
  };
}
