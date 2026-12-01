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
    const changes=new Map();
    const timesEl = document.querySelector('#replay-times');
    const liveEl = document.querySelector('#replay-live');
    const noteEl = document.querySelector('#replay-note');
    const remote=new Set(), fetching=new Set(), published=new Map();
    const dataRoot='https://raw.githubusercontent.com/My-85/market-quote-demo/heatmap-archive/replay/';
    async function shared(file){
      const r=await fetch(dataRoot+file,{credentials:'omit',signal:AbortSignal.timeout(12000)});
      if(!r.ok)throw Error(r.status);
      return r.json();
    }
    const relay='https://my85-market-quote-relay.onrender.com/api/heatmap/replay/';
    let relayAvailable=true;
    async function cloud(path){
      if(!relayAvailable)throw Error('归档接口不可用');
      const response=await fetch(relay+path,{credentials:'omit',signal:AbortSignal.timeout(18000)});
      if(!response.ok){
        if(path==='days' && response.status===404)relayAvailable=false;
        throw Error(response.status);
      }
      return response.json();
    }
    const archive = new Map(), local = new Map(), cache = new Map(), pending = new Set();
    let pickSerial=0;
    let date = '', time = '', frames = new Map(), version = 0, loading = false, db = null;
    const buttons = TIMES.map(t => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = t;
      b.onclick = () => {pickSerial++;show(t);};
      return b;
    });
    timesEl.replaceChildren(...buttons);
    liveEl.type = 'button';

    const calendar=createReplayCalendar({openButton:document.querySelector('#history-open'),
      dialog:document.querySelector('#history-calendar'),onChoose:choose,onLive:()=>live()});
    window.addEventListener('shanghai-index',({detail})=>{
      if(changes.get(detail.date)!==detail.pct){changes.set(detail.date,detail.pct);options();}
    });
    function options() {
      const days = [...new Set([...archive.keys(), ...local.keys(), ...published.keys(), ...remote])].sort().reverse();
      calendar.update(days,changes,date);
    }
    function paint() {
      options();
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
      if(![...frame.quotes.values()].some(q=>finite(q.cap)||finite(q.totalCap)||finite(q.amount)) &&
          !noteEl.textContent.includes('仅含价格'))noteEl.textContent+=' · 此档仅含价格和涨跌幅';
      if(t==='09:30' && ![...frame.quotes.values()].some(q=>finite(q.amount)) &&
          [...frame.quotes.values()].some(q=>finite(q.cap))){
        noteEl.textContent+=' · 未收录集合竞价成交额';
      }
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
        const data = await json('./replay/' + d + '.json?v=dated-weights-1');
        if (data.date !== d || !Array.isArray(data.symbols) ||
            !data.frames || typeof data.frames !== 'object') throw new Error('归档格式错误');
        TIMES.forEach(t => {
          const f = data.frames[t];
          if (!archive.get(d).has(t) || !Array.isArray(f) || f.length < 2 ||
              !Array.isArray(f[0]) || !Array.isArray(f[1])) return;
          const sameTime=result.get(t)?.quotes || new Map();
          const actual=data.actual?.[t] || t;
          const quotes=mergeReplayFrame(data.symbols,f,actual===t?sameTime:new Map());
          if(quotes.size)result.set(t,{quotes,actual,source:data.source || '52ETF 公开快照 · 此档仅含价格和涨跌幅'});

        });
      }
      return remember(d, result);
    }
    async function publishedFrames(d,v){
      const slots=published.get(d);
      if(!slots || !slots.some(t=>!frames.has(t)))return;
      const day=await shared(d+'.json?v='+encodeURIComponent(slots.at(-1)));
      if(v!==version || day.date!==d)return;
      for(const t of slots){
        if(frames.has(t) || !Array.isArray(day.frames[t]))continue;
        const quotes=mergeReplayFrame(day.symbols,day.frames[t],new Map());
        if(quotes.size)frames.set(t,{quotes,actual:day.actual?.[t]||t,source:day.source});
      }
      remember(d,frames);paint();
      if(!time && frames.size)show(TIMES.filter(t=>frames.has(t)).at(-1));
    }
    async function completeDay(d,v){
      if(fetching.has(v))return;
      fetching.add(v);
      try{
        try{await publishedFrames(d,v);}catch(_){/* 已嵌入的档位仍能使用。 */}
        if(v!==version || !remote.has(d))return;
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
        const initialPick=pickSerial;
        await completeDay(d,v);
        if(v===version && !preferred && initialPick===pickSerial && frames.size){
          const latest=TIMES.filter(t=>frames.has(t)).at(-1);
          if(latest!==time)show(latest);
        }
        if(v===version && !frames.size)live(d+' 暂无可读取的时点，已恢复实时行情');
      } catch (_) {
        if (v === version) live('历史读取失败，已恢复实时；本机记录按分钟采样');
      }
    }

    liveEl.onclick = () => live();
    options();
    live();
    json('./replay/manifest.json?v=calendar2').then(data => {
      if (!data.days || typeof data.days !== 'object' || Array.isArray(data.days))
        throw new Error('清单格式错误');
      for(const [d,n] of Object.entries(data.indexChanges || {}))if(finite(n) && !changes.has(d))changes.set(d,n);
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

    let lastCatalog=0;
    async function refreshDays(){
      if(Date.now()-lastCatalog<60000)return;
      lastCatalog=Date.now();
      const feeds=await Promise.allSettled([shared('manifest.json'),cloud('days')]);
      if(feeds[0].status==='fulfilled'){
        const data=feeds[0].value;
        for(const [d,slots] of Object.entries(data.days||{}))if(validDay(d) && Array.isArray(slots))
          published.set(d,TIMES.filter(t=>slots.includes(t)));
        for(const [d,value] of Object.entries(data.indexChanges||{}))if(finite(value) &&
          (d!==bj(Date.now()).slice(0,10) || !changes.has(d)))changes.set(d,value);
      }
      if(feeds[1].status==='fulfilled')for(const d of feeds[1].value)if(validDay(d))remote.add(d);
      options();if(date && !loading)completeDay(date,version);
    }
    refreshDays();
    document.querySelector('#history-open').addEventListener('click',refreshDays);
    setInterval(()=>{if(!document.hidden && (date || document.querySelector('#history-calendar').open))refreshDays();},90000);
    window.addEventListener('pageshow',e=>{if(e.persisted)refreshDays();});

    return {
      async readSlot(day, slot) {
        // Read a snapshot for a query without switching the user's replay date.
        const stored = await load(day).catch(() => null);
        const saved = stored?.get(slot);
        if (saved?.quotes.size && (!saved.actual || saved.actual === slot)) return saved.quotes;
        try {
          const data = await cloud(day + '/' + slot.replace(':', ''));
          if (data.actual === slot && data.quotes) {
            return new Map(Object.entries(data.quotes).map(([id, [price, pct]]) => [id, {price, pct}]));
          }
        } catch (_) { /* The relay may not have this slot yet. */ }
        return new Map();
      },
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
