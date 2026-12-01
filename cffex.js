(function (window) {
  'use strict';

  const ROOT = 'https://stock2.finance.sina.com.cn/futures/api/jsonp.php/';
  const SOURCES = Object.freeze({
    minutes: 'InnerFuturesNewService.getFewMinLine',
    quarter: 'InnerFuturesNewService.getFewMinLine',
    bars: 'InnerFuturesNewService.getDailyKLine'
  });
  const PRODUCTS = Object.freeze({
    AU: ['沪金', 1000],
    IF: ['沪深300股指期货', 300],
    IH: ['上证50股指期货', 300],
    IC: ['中证500股指期货', 200],
    IM: ['中证1000股指期货', 200]
  });
  let serial = 0;

  function normalize(input) {
    if (typeof input !== 'string') throw new TypeError('合约代码必须是字符串');
    const raw = input.trim().toUpperCase();
    const code = raw.replace(/^(CFFEX|SHFE)\./, '');
    if(raw.includes('.') && raw.split('.')[0] !== (code.startsWith('AU')?'SHFE':'CFFEX')) throw Error('交易所与合约不匹配');
    if (!/^(IF|IH|IC|IM|AU)\d{2}(0[1-9]|1[0-2])$/.test(code)) {
      throw new RangeError('需要真实月份代码，例如 IF2612；不支持连续合约');
    }
    // YYMM 不按当前日期判过期：历史合约仍可查询。
    return code;
  }

  function instrument(input) {
    const code = normalize(input);
    const [name, multiplier] = PRODUCTS[code.slice(0, 2)];
    return {
      id: (code.startsWith('AU')?'SHFE.':'CFFEX.') + code,
      exchange: code.startsWith('AU')?'SHFE':'CFFEX',
      code,
      name: name + ' ' + code.slice(2),
      asset_type: 'future',
      unit: code.startsWith('AU')?'元/克':'点',
      currency: 'CNY',
      quantity_unit: '手',
      multiplier
    };
  }

  function number(value) {
    if (typeof value !== 'number' && typeof value !== 'string') return null;
    if (typeof value === 'string' && !value.trim()) return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }

  function date(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      return null;
    }
    const ms = Date.parse(value + 'T00:00:00Z');
    return Number.isFinite(ms) &&
      new Date(ms).toISOString().slice(0, 10) === value ? value : null;
  }

  function minuteTime(value) {
    if (typeof value !== 'string') return null;
    const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value);
    if (!m || !date(m[1]) || +m[2] > 23 || +m[3] > 59 || +(m[4] || 0) > 59) {
      return null;
    }
    return {
      date: m[1],
      minute: m[2] + ':' + m[3],
      iso: m[1] + 'T' + m[2] + ':' + m[3] + ':' + (m[4] || '00') + '+08:00'
    };
  }

  function abortError() {
    return new DOMException('请求已取消', 'AbortError');
  }

  function jsonp(kind, code, signal) {
    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(abortError());
      if (!Object.prototype.hasOwnProperty.call(SOURCES, kind)) {
        return reject(new Error('非白名单行情源'));
      }

      let key;
      do {
        key = '__cffex_' + Date.now().toString(36) + '_' + (++serial).toString(36);
      } while (key in window);

      const script = document.createElement('script');
      let timer, settled = false;

      function cleanup() {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        script.onload = script.onerror = null;
        script.remove();
        delete window[key];
      }

      function finish(error, data) {
        if (settled) return;
        settled = true;
        cleanup();
        if (error) reject(error);
        else resolve(data);
      }

      function onAbort() {
        finish(abortError());
      }

      try {
        // 预建可删除属性，避免原生 var 赋值留下不可配置的全局属性。
        Object.defineProperty(window, key, {
          configurable: true,
          writable: true,
          value: undefined
        });
        script.async = true;
        script.src = ROOT + 'var%20' + key + '=/' + SOURCES[kind] +
          '?symbol=' + encodeURIComponent(code) +
          (kind === 'minutes' ? '&type=1' : kind==='quarter'?'&type=15':'');

        script.onload = function () {
          const data = window[key];
          finish(Array.isArray(data) ? null : new Error('新浪返回了无效行情报文'), data);
        };
        script.onerror = function () {
          finish(new Error('新浪行情脚本加载失败'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        timer = setTimeout(() => finish(new Error('新浪行情请求超时')), 15000);
        if (signal.aborted) onAbort();
        else (document.head || document.documentElement).appendChild(script);
      } catch (error) {
        finish(error);
      }
    });
  }

  function parseBars(rows) {
    const map = new Map();
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const day = date(row.d);
      if (!day) continue;
      map.set(day, {
        date: day,
        open: number(row.o),
        close: number(row.c),
        high: number(row.h),
        low: number(row.l),
        volume: number(row.v)
      });
    }
    return Array.from(map.values()).sort((a, b) => a.date.localeCompare(b.date));
  }

  function parseMinutes(rows,gold) {
    const map = new Map();
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const time = minuteTime(row.d);
      if (!time) continue;
      map.set(time.iso, {
        ...time,
        open:number(row.o),high:number(row.h),low:number(row.l),price: number(row.c),
        volume: number(row.v),
        openInterest: number(row.p)
      });
    }
    const sorted = Array.from(map.values()).sort((a, b) => a.iso.localeCompare(b.iso));
    const day = sorted.length ? sorted[sorted.length - 1].date : null;
    if(gold){
      const start=sorted.findLastIndex(r=>r.minute==='21:01');
      const session=start<0?[]:sorted.slice(start);
      if(session.length&&!session.some(r=>r.minute==='15:00'&&r.date<day))return session;
    }
    return sorted.filter(row => row.date === day);
  }

  function fingerprint(value) {
    const text = JSON.stringify(value);
    let hash = 2166136261;
    for (let i = 0; i < text.length; i++) {
      hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
    }
    return (hash >>> 0).toString(16);
  }

  async function load(input, signal) {
    const inst = instrument(input);
    const controller = new AbortController();
    const relayAbort = () => controller.abort();
    if (signal) {
      signal.addEventListener('abort', relayAbort, { once: true });
      if (signal.aborted) controller.abort();
    }

    try {
      const [minuteRows, dailyRows] = await Promise.all([
        jsonp('minutes', inst.code, controller.signal),
        jsonp('bars', inst.code, controller.signal)
      ]);
      const receivedMs = Date.now();
      const gold=inst.exchange==='SHFE';
      const recent = parseMinutes(minuteRows,gold);
      const bars = parseBars(dailyRows);
      const latest = recent.length ? recent[recent.length - 1] : null;
      if (!latest && !bars.length) throw new Error('该合约没有可用的源行情');

      const day = latest ? latest.date : bars[bars.length - 1].date;
      const evening=gold && latest?.minute >= "21:00";
      const daily = !evening && bars.find(bar => bar.date === day) || null;
      let previous = null;
      for (const bar of bars) {
        if (bar.date < day || (evening && bar.date===day)) previous = bar;
        else break;
      }

      // 日线收盘不替代分钟成交价；昨收只来自严格更早的源交易日。
      const last = latest ? latest.price : null;
      const prev = previous ? previous.close : null;
      const change = last !== null && prev !== null ? last - prev : null;
      const sourceTime = latest ? latest.iso : null;
      const quote = {
        symbol: inst.id,
        name: inst.name,
        mode: 'live',
        instrument: inst,
        source: 'sina-futures',
        source_time: sourceTime,
        received_ms: receivedMs,
        event_id: inst.id + ':' + (sourceTime || 'daily:' + day) + ':' +
          fingerprint([latest, daily, previous]),
        last_price: last,
        qty_unit: '手',
        daily: daily ? { ...daily } : null,
        bids: [],
        asks: [],
        stats: {
          change,
          change_pct: change !== null && prev !== 0 ? change / prev * 100 : null,
          prev,
          open: daily ? daily.open : null,
          high: daily ? daily.high : null,
          low: daily ? daily.low : null,
          volume_lots: daily ? daily.volume : null
        },
        extensions: {
          open_interest: latest ? latest.openInterest : null,
          minute_volume: latest ? latest.volume : null
        }
      };

      if(gold && recent[0]?.minute==='21:01'){
        quote.stats.open=recent[0].open;
        quote.stats.high=Math.max(...recent.map(r=>r.high));
        quote.stats.low=Math.min(...recent.map(r=>r.low));
        if(recent.every(r=>r.volume!==null))quote.stats.volume_lots=recent.reduce((n,r)=>n+r.volume,0);
      }
      return {
        quote,
        minutes: recent.map(row => ({
          stamp:row.iso,minute: row.minute,
          price: row.price,
          volume: row.volume
        })),
        bars
      };
    } finally {
      controller.abort();
      if (signal) signal.removeEventListener('abort', relayAbort);
    }
  }

  window.CffexFeed = Object.freeze({ normalize, instrument, load, quarters:async(code,signal)=>(await jsonp("quarter",normalize(code),signal)).map(r=>({d:r.d,c:number(r.c)})) });
})(window);
