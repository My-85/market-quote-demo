(function () {
  'use strict';
  const TIMES = ['09:30', '10:00', '10:30', '11:00', '11:30', '13:30', '14:00', '14:30', '15:00'];
  const bj = ms => new Date(ms + 28800000).toISOString().slice(0, 19).replace('T', ' ');
  const finite = v => typeof v === 'number' && Number.isFinite(v);
  const price = v => finite(v) && v > 0 ? v : null;
  function stamp(s) {
    if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s)) return NaN;
    const ms = Date.parse(s.replace(' ', 'T') + '+08:00');
    return Number.isFinite(ms) && bj(ms) === s ? ms : NaN;
  }
  const validDay = d => Number.isFinite(stamp(d + ' 00:00:00'));
  const request = r => new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  async function json(url) {
    const r = await fetch(url, { mode: 'same-origin', credentials: 'same-origin', redirect: 'error' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
  }

function mergeReplayFrame(symbols, columns, localQuotes) {
  const result = new Map();
  const fields = ["cap", "totalCap", "amount"];
  const validField = (field, value) =>
    Number.isFinite(value) && (field === "amount" ? value >= 0 : value > 0);
  const validQuote = (price, pct) =>
    Number.isFinite(price) && price > 0 && Number.isFinite(pct);

  for (const [symbol, local] of localQuotes) {
    if (!local || !validQuote(local.price, local.pct)) continue;
    const quote = { price: local.price, pct: local.pct };
    for (const field of fields) {
      if (validField(field, local[field])) quote[field] = local[field];
    }
    result.set(symbol, quote);
  }

  symbols.forEach((symbol, i) => {
    const price = columns[0]?.[i];
    const pct = columns[1]?.[i];
    if (!validQuote(price, pct)) {
      // A local sample can exist even if this archive omits the symbol.
      return;
    }

    const quote = { price, pct };
    const local = localQuotes.get(symbol);
    fields.forEach((field, j) => {
      let value = columns[j + 2]?.[i];
      if (value == null && local?.price === price) value = local[field];
      if (validField(field, value)) quote[field] = value;
    });
    result.set(symbol, quote);
  });

  return result;
}

  window.createReplayControls = function (onFrame) {
    const dateEl = document.querySelector('#replay-date');
    const timesEl = document.querySelector('#replay-times');
    const liveEl = document.querySelector('#replay-live');
    const noteEl = document.querySelector('#replay-note');
    const remote=new Set(), fetching=new Set();
    const relay='https://my85-market-quote-relay.onrender.com/api/heatmap/replay/';
    async function cloud(path){
      const response=await fetch(relay+path,{credentials:'omit',signal:AbortSignal.timeout(18000)});
      if(!response.ok)throw Error(response.status);
      return response.json();
    }
    const archive = new Map(), local = new Map(), cache = new Map(), pending = new Set();
    let date = '', time = '', frames = new Map(), version = 0, loading = false, db = null;
    const buttons = TIMES.map(t => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = t;
      b.onclick = () => show(t);
      return b;
    });
    timesEl.replaceChildren(...buttons);
    liveEl.type = 'button';

    function options() {
      const days = [...new Set([...archive.keys(), ...local.keys(), ...remote])].sort().reverse();
      dateEl.replaceChildren(new Option('实时', ''), ...days.map(d => new Option(d, d)));
      dateEl.value = date;
    }
    function paint() {
      dateEl.value = date;
      liveEl.setAttribute('aria-pressed', String(!date));
      buttons.forEach((b, i) => {
        b.disabled = !date || loading || !frames.has(TIMES[i]);
        b.title=!date?'先选择复盘日期':!b.disabled?'查看该时点':loading?'正在读取':
          date+' '+TIMES[i]>bj(Date.now()).slice(0,16)?'尚未到达该时点':'等待该时点的历史快照';
        b.setAttribute('aria-pressed', String(!!date && !loading && time === TIMES[i]));
      });
    }
    function live(message = '实时行情 · 选择日期可查看已记录的盘面') {
      ++version;
      date = time = '';
      loading = false;
      frames = new Map();
      paint();
      noteEl.textContent = message;
      onFrame(null);
    }
    function show(t) {
      if (loading || !date || !frames.has(t)) return;
      time = t;
      const frame = frames.get(t);
      paint();
      noteEl.textContent = `${date} ${t}${frame.actual && frame.actual!==t?' 档（实采 '+frame.actual+'）':''} · ${frame.source}` +
        (frame.source === '本机记录' ? '（按分钟采样，非精确秒级快照）' : '');
      onFrame({ date, time, actual:frame.actual || time, quotes: new Map(frame.quotes), source: frame.source });
    }
    function remember(d, value) {
      cache.delete(d);
      cache.set(d, value);
      while (cache.size > 3) cache.delete(cache.keys().next().value);
      return value;
    }

    const storage = new Promise(resolve => {
      try {
        const r = indexedDB.open('market-replay', 1);
        r.onupgradeneeded = () => {
          const s = r.result.createObjectStore('frames', { keyPath: ['date', 'time'] });
          s.createIndex('date', 'date');
          r.result.createObjectStore('days');
        };
        r.onerror = r.onblocked = () => resolve(null);
        r.onsuccess = async () => {
          const opened = r.result;
          opened.onversionchange = () => { opened.close(); db = null; };
          try {
            const keys = await request(opened.transaction('frames').objectStore('frames').getAllKeys());
            keys.forEach(([d, t]) => {
              if (validDay(d) && TIMES.includes(t)) {
                if (!local.has(d)) local.set(d, new Set());
                local.get(d).add(t);
              }
            });
            db = opened;
            options();
            resolve(opened);
          } catch (_) { opened.close(); resolve(null); }
        };
      } catch (_) { resolve(null); }
    });

    async function load(d) {
      if (cache.has(d)) return remember(d, cache.get(d));
      await storage;
      const result = new Map();
      if (db) {
        try {
          const rows = await request(db.transaction('frames').objectStore('frames')
            .index('date').getAll(IDBKeyRange.only(d)));
          rows.forEach(r => {
            if (TIMES.includes(r.time) && Array.isArray(r.quotes))
              result.set(r.time, { quotes: new Map(r.quotes), source: '本机记录' });
          });
        } catch (_) { /* 本机存储不可用不妨碍归档。 */ }
      }
      if (archive.has(d)) {
        const data = await json('./replay/' + d + '.json?v=area2');
        if (data.date !== d || !Array.isArray(data.symbols) ||
            !data.frames || typeof data.frames !== 'object') throw new Error('归档格式错误');
        TIMES.forEach(t => {
          const f = data.frames[t];
          if (!archive.get(d).has(t) || !Array.isArray(f) || f.length < 2 ||
              !Array.isArray(f[0]) || !Array.isArray(f[1])) return;
          const sameTime=result.get(t)?.quotes || new Map();
          const actual=data.actual?.[t] || t;
          const quotes=mergeReplayFrame(data.symbols,f,actual===t?sameTime:new Map());
          if(quotes.size)result.set(t,{quotes,actual,source:data.source || '52ETF 公开快照'});

        });
      }
      return remember(d, result);
    }
    async function completeDay(d,v){
      if(!remote.has(d) || fetching.has(v))return;
      fetching.add(v);
      try{
        const cutoff=bj(Date.now()).slice(0,16);
        const wanted=TIMES.filter(t=>!frames.has(t) && d+' '+t<=cutoff).reverse();
        for(const t of wanted){
          if(v!==version)return;
          try{
            const data=await cloud(d+'/'+t.replace(':',''));
            if(v!==version)return;
            const quotes=new Map(Object.entries(data.quotes).map(([id,[price,pct,cap,totalCap,amount]])=>
              [id,{price,pct,cap,totalCap,amount}]));
            if(!quotes.size)continue;
            frames.set(t,{quotes,actual:data.actual,source:'东方财富历史快照'});
            remember(d,frames);paint();
            if(!time)show(t);
          }catch(_){/* 尚未发布的档位稍后重试。 */}
        }
      }finally{fetching.delete(v);}
    }
    async function choose(d, preferred) {
      if (!d) return live();
      const v = ++version;
      date = d;
      time = '';
      frames = new Map();
      loading = true;
      paint();
      noteEl.textContent = '正在读取 ' + d + '…';
      onFrame(null);
      try {
        const loaded = await load(d);
        if (v !== version) return;
        frames = loaded;
        loading = false;
        const available = TIMES.filter(t => frames.has(t));
        if(available.length)show(frames.has(preferred) ? preferred : available[available.length-1]);
        else paint();
        await completeDay(d,v);
        if(v===version && !frames.size)live(d+' 暂无可读取的时点，已恢复实时行情');
      } catch (_) {
        if (v === version) live('历史读取失败，已恢复实时；本机记录按分钟采样');
      }
    }
    dateEl.onchange = () => choose(dateEl.value);
    liveEl.onclick = () => live();
    options();
    live();
    json('./replay/manifest.json?v=area2').then(data => {
      if (!data.days || typeof data.days !== 'object' || Array.isArray(data.days))
        throw new Error('清单格式错误');
      Object.entries(data.days).forEach(([d, slots]) => {
        if (validDay(d) && Array.isArray(slots)) {
          const usable = slots.filter(t => TIMES.includes(t));
          if (usable.length) archive.set(d, new Set(usable));
        }
      });
      options();
    }).catch(() => {
      live('归档清单读取失败，已恢复实时；本机记录按分钟采样');
    });

    async function refreshDays(){
      try{
        const days=await cloud('days');
        for(const d of days)if(validDay(d))remote.add(d);
        options();
        if(date && !loading)completeDay(date,version);
      }catch(_){/* 离线时使用已发布的静态归档与本机记录。 */}
    }
    refreshDays();
    setInterval(()=>{if(!document.hidden && date && !loading)completeDay(date,version);},60000);
    window.addEventListener('pageshow',e=>{if(e.persisted)refreshDays();});

    return {
      record(rows, latest) {
        // latest 为真实报价源时间字符串，亦接受 {stamp}；绝不以页面时钟代替源时间。
        const s = typeof latest === 'string' ? latest : latest && latest.stamp;
        const ms = stamp(s), now = Date.now();
        if (!Number.isFinite(ms) || ms > now || now - ms > 90000 || !Array.isArray(rows)) return;
        const d = s.slice(0, 10), t = s.slice(11, 16);
        const weekday = new Date(ms + 28800000).getUTCDay();
        if (d !== bj(now).slice(0, 10) || !weekday || weekday === 6 || !TIMES.includes(t)) return;
        const key = d + '/' + t;
        if (pending.has(key) || local.get(d)?.has(t)) return;
        const quotes = new Map();
        rows.forEach(r => {
          if (!r || (typeof r.id !== 'string' && !finite(r.id))) return;
          const sampled = stamp(r.stamp), p = price(r.price);
          if (!p || !Number.isFinite(sampled) || sampled > ms ||
              r.stamp.slice(0,10) !== d || !finite(r.pct)) return;
          quotes.set(r.id, { price:p, pct:r.pct, cap:r.cap, totalCap:r.totalCap, amount:r.amount });
        });
        if (!quotes.size) return;
        pending.add(key);
        storage.then(() => {
          if (!db) { pending.delete(key); return; }
          try {
            const tx = db.transaction(['frames', 'days'], 'readwrite');
            const store = tx.objectStore('frames'), days = tx.objectStore('days');
            store.add({ date: d, time: t, quotes: [...quotes] });
            days.put(true, d);
            const dropped = [];
            const keys = days.getAllKeys();
            keys.onsuccess = () => keys.result.sort().slice(0, -10).forEach(old => {
              dropped.push(old);
              days.delete(old);
              const cursor = store.index('date').openKeyCursor(IDBKeyRange.only(old));
              cursor.onsuccess = () => {
                const c = cursor.result;
                if (c) { store.delete(c.primaryKey); c.continue(); }
              };
            });
            tx.oncomplete = () => {
              pending.delete(key);
              if (!local.has(d)) local.set(d, new Set());
              local.get(d).add(t);
              cache.delete(d);
              dropped.forEach(old => { local.delete(old); cache.delete(old); });
              options();
              if (date === d || dropped.includes(date)) {
                if (archive.has(date) || local.has(date)) choose(date, time);
                else live();
              }
            };
            tx.onabort = tx.onerror = () => { pending.delete(key); };
          } catch (_) { pending.delete(key); }
        }).catch(() => { pending.delete(key); });
      }
    };
  };
})();
