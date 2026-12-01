(() => {
  'use strict';

  function init() {
    const $ = id => document.getElementById(id);
    const canvas = $('map'), panel = $('inspector');
    if (!canvas || !panel || !window.marketSnapshot) return;

    const snapshot = window.marketSnapshot;
    const finite = v => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));
    const number = v => finite(v) ? Number(v) : null;
    const stamp = v => {
      const s = String(v || '');
      if (/^\d{14}$/.test(s))
        return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)} ${s.slice(8, 10)}:${s.slice(10, 12)}:${s.slice(12, 14)}`;
      const m = s.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/);
      return m ? `${m[1]} ${m[2]}` : '';
    };
    const text = (id, value) => { if ($(id)) $(id).textContent = value; };
    const code = row => row.id.slice(2);
    const url = row => `./index.html?symbol=${encodeURIComponent(row.id)}&view=daily`;
    const priceText = row => row.price > 0 ? row.price.toFixed(2) : '缺价';
    const pctText = row => finite(row.pct)
      ? `${row.pct > 0 ? '+' : ''}${row.pct.toFixed(2)}%` : '缺报';
    const color = row => row.pct > 0 ? '#e64b4b' : row.pct < 0 ? '#20a375' : '#888';

    const rows = snapshot.rows.map(a => ({
      id: String(a[0]), name: String(a[1] || a[0]),
      sector: String(a[2] || '未分类'), sub: String(a[3] || ''),
      cap: number(a[4]), weight: Math.max(0, number(a[4]) || 0),
      price: number(a[5]), pct: number(a[6]), amount: number(a[7]),
      stamp: stamp(a[8]), flags: Number(a[9]) || 0,
      turn:number(a[10]),amp:number(a[11]),totalCap:number(a[12]),current: false, moved: false
    }));
    const byId = new Map(rows.map(row => [row.id, row]));
    const markets = [
      ['all', 'A股全图', () => true],
      ['sh', '上证A股', r => r.id.startsWith('sh')],
      ['sz', '深证A股', r => r.id.startsWith('sz')],
      ['bj', '北证A股', r => r.id.startsWith('bj')],
      ['csi300', '沪深300', r => !!(r.flags & 1)],
      ['a500', '中证A500', r => !!(r.flags & 2)],
      ['gem', '创业板', r => /^sz30[01]/.test(r.id)],
      ['star', '科创板', r => /^sh68[89]/.test(r.id)]
    ];
    const marketRows = new Map(markets.map(([key, , test]) => [key, rows.filter(test)]));
    let latestDay = rows.reduce((d, r) => r.stamp.slice(0, 10) > d ? r.stamp.slice(0, 10) : d, '');
    let market = 'all', sector = '', scoped = [], groups = new Map();
    let replayFrame=null, colorKey='pct', areaKey='cap', liveStatus='载入行情';
    const metrics=window.MarketMetrics;
    let active = null, pinned = false, inside = false, pointer = null;
    let closeTimer, miniTimer, aborter, miniToken = 0, miniKey = '';
    let listKey = '', peerNodes = new Map(), frame = 0, optionsBuilt = false;
    const cache = new Map(), moved = new Set(), buttons = new Map();
    const groupKey = (s, sub) => JSON.stringify([s, sub]);
    const compare = (a, b) => (b.cap || 0) - (a.cap || 0) || a.id.localeCompare(b.id);

    function updateCurrent() {
      rows.forEach(r => { r.current = !!r.stamp && r.stamp.slice(0, 10) === latestDay; });
    }
    function redraw() {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        const colorMetric=replayFrame?'pct':colorKey,areaMetric=replayFrame?'equal':areaKey;
        for(const row of scoped)row.weight=metrics.areaValue(areaMetric,row);
        map.draw(scoped.filter(r=>r.weight>0 && (!replayFrame||r.current)),sector,active?.row?.id||null,colorMetric);
        map.highlight(active?.row?.id || null);
        let up = 0, flat = 0, down = 0, missing = 0, asof = '';
        for (const r of scoped) {
          if (r.stamp > asof) asof = r.stamp;
          if (!r.current || !(r.price > 0) || !finite(r.pct)) missing++;
          else if (r.pct > 0) up++;
          else if (r.pct < 0) down++;
          else flat++;
        }
        text('breadth', `涨 ${up} · 平 ${flat} · 跌 ${down} · ${replayFrame?'历史未收录':'缺报'} ${missing} · 共 ${scoped.length} 只`);
        text('asof', replayFrame ? '复盘 '+replayFrame.date+' '+replayFrame.time :
          asof ? `行情截至 ${asof}（北京时间）` : '暂无行情时间');
        if(replayFrame)text('status','历史盘面 · '+(scoped.length-missing)+'/'+scoped.length+' 只');
        if (active && !panel.hidden) renderTip(false);
      });
    }

    function stopMini() {
      clearTimeout(miniTimer);
      aborter?.abort();
      aborter = null;
      miniToken++;
      miniKey = '';
    }
    function hide() {
      clearTimeout(closeTimer);
      stopMini();
      active = null;
      pinned = false;
      inside = false;
      listKey = '';
      peerNodes.clear();
      $('tip-peers')?.replaceChildren();
      panel.hidden = true;
      map.highlight(null);
      redraw();
    }
    function delayedHide() {
      clearTimeout(closeTimer);
      if (!pinned) closeTimer = setTimeout(() => { if (!inside && !pinned) hide(); }, 220);
    }

    function position() {
      if (!pointer || pinned || inside || panel.hidden) return;
      const gap = 16, margin = 8;
      panel.style.maxWidth = `${Math.max(1, innerWidth - margin * 2)}px`;
      panel.style.maxHeight = `${Math.max(1, innerHeight - margin * 2)}px`;
      panel.style.overflowY = 'auto';
      const rect = panel.getBoundingClientRect();
      let x = pointer.x + gap, y = pointer.y + gap;
      if (x + rect.width > innerWidth - margin) x = pointer.x - rect.width - gap;
      if (y + rect.height > innerHeight - margin) y = pointer.y - rect.height - gap;
      panel.style.left = `${Math.max(margin, Math.min(x, innerWidth - rect.width - margin))}px`;
      panel.style.top = `${Math.max(margin, Math.min(y, innerHeight - rect.height - margin))}px`;
    }

    function drawCandles(bars) {
      const c = $('tip-mini');
      if (!c) return;
      c.width = 280;
      c.height = 76;
      const ctx = c.getContext('2d');
      if (!ctx) return;
      ctx.clearRect(0, 0, 280, 76);
      if (!bars.length) return;
      const low = Math.min(...bars.map(b => b.low));
      const high = Math.max(...bars.map(b => b.high));
      const span = high - low || Math.max(Math.abs(high) * 0.02, 0.01);
      const y = v => 69 - (v - low) / span * 62;
      const step = 272 / bars.length, width = Math.max(2, Math.min(6, step * 0.65));
      bars.forEach((b, i) => {
        const x = 4 + step * (i + 0.5);
        ctx.strokeStyle = ctx.fillStyle = b.close >= b.open ? '#e64b4b' : '#20a375';
        ctx.beginPath();
        ctx.moveTo(x, y(b.high));
        ctx.lineTo(x, y(b.low));
        ctx.stroke();
        ctx.fillRect(x - width / 2, Math.min(y(b.open), y(b.close)),
          width, Math.max(1, Math.abs(y(b.open) - y(b.close))));
      });
    }

    function mini(row) {
      if(replayFrame){stopMini();drawCandles([]);text('tip-mini-status','历史快照 · 个股详情链接打开当前行情');return;}
      const key = row?.stamp ? `${row.id}|${row.stamp.slice(0, 10)}` : '';
      if (key && key === miniKey) return;
      stopMini();
      drawCandles([]);
      if (!key) {
        text('tip-mini-status', row ? '缺少行情日期，无法查询日K' : '选择股票查看真实日K');
        return;
      }
      miniKey = key;
      const saved = cache.get(key);
      if (saved && Date.now() - saved.time < 60000) {
        drawCandles(saved.bars);
        text('tip-mini-status', `日K ${saved.bars.length} 根 · 截至 ${saved.bars.at(-1).date}`);
        return;
      }
      text('tip-mini-status', '正在加载日K…');
      const token = miniToken;
      const asof = row.stamp.replace(' ', 'T') + '+08:00';
      miniTimer = setTimeout(async () => {
        const controller = new AbortController();
        aborter = controller;
        try {
          if (typeof window.json !== 'function') throw new Error('接口未就绪');
          const result = await window.json(
            `/api/candles/${encodeURIComponent(row.id)}?asof=${encodeURIComponent(asof)}`,
            controller.signal
          );
          if (token !== miniToken || panel.hidden) return;
          const bars = (Array.isArray(result?.bars) ? result.bars : [])
            .filter(b => b && /^\d{4}-\d{2}-\d{2}/.test(String(b.date)) &&
              ['open', 'high', 'low', 'close'].every(k => finite(b[k]) && Number(b[k]) > 0))
            .map(b => ({ date: String(b.date), open: +b.open, high: +b.high, low: +b.low, close: +b.close }))
            .filter(b => b.low <= Math.min(b.open, b.close) &&
              b.high >= Math.max(b.open, b.close) && b.date.slice(0, 10) <= asof.slice(0, 10))
            .sort((a, b) => a.date.localeCompare(b.date)).slice(-30);
          drawCandles(bars);
          text('tip-mini-status', bars.length
            ? `日K ${bars.length} 根 · 截至 ${bars.at(-1).date}` : '暂无可用日K数据');
          if (bars.length) {
            cache.set(key, { time: Date.now(), bars });
            if (cache.size > 80) cache.delete(cache.keys().next().value);
          }
        } catch (error) {
          if (token === miniToken && !controller.signal.aborted) {
            drawCandles([]);
            text('tip-mini-status', '日K加载失败，可重新悬停重试');
          }
        } finally {
          if (aborter === controller) aborter = null;
        }
      }, 250);
    }

    function peersFor(hit) {
      return groups.get(groupKey(hit.sector, hit.sub || null)) || [];
    }
    function choose(row, pin) {
      active = { row, sector: row.sector, sub: row.sub || null };
      pinned = pin;
      clearTimeout(closeTimer);
      renderTip(true);
      map.highlight(row.id);
      redraw();
    }
    function renderTip(reposition) {
      if (!active) return;
      const row = active.row;
      panel.hidden = false;
      text('tip-path', [markets.find(m => m[0] === market)[1], active.sector, active.sub].filter(Boolean).join(' / '));
      text('tip-name', row ? `${row.name} ${code(row)}` : `${active.sub || active.sector}明细`);
      text('tip-price', row ? `${priceText(row)} 元 · ${pctText(row)}${row.current ? '' : ' · 非最新交易日'}` : '点击股票可固定查看');
      if ($('tip-price')) $('tip-price').style.color = row ? color(row) : '';
      text('tip-time', row ? row.stamp || '缺少行情时间' : '按市值从高到低排列');
      const link = $('tip-open');
      if (link) {
        link.hidden = !row;
        if (row) {
          link.href = url(row);
          link.textContent = '打开股票日线';
        } else link.removeAttribute('href');
      }
      const key = `${market}|${sector}|${groupKey(active.sector, active.sub || null)}`;
      const peers = peersFor(active).slice().sort(compare);
      const container = $('tip-peers');
      if (container && key !== listKey) {
        listKey = key;
        peerNodes.clear();
        const fragment = document.createDocumentFragment();
        peers.forEach(r => {
          const button = document.createElement('button');
          button.type = 'button';
          for (let i=0;i<3;i++)button.append(document.createElement('span'));
          button.addEventListener('mouseenter', () => { if (!pinned) choose(r, false); });
          button.addEventListener('focus', () => { if (!pinned) choose(r, false); });
          button.addEventListener('click', () => choose(r, true));
          button.addEventListener('dblclick', () => { location.href = url(r); });
          peerNodes.set(r.id, button);
          fragment.append(button);
        });
        container.style.maxHeight = '240px';
        container.style.overflowY = 'auto';
        container.replaceChildren(fragment);
      }
      peers.forEach(r => {
        const node = peerNodes.get(r.id);
        if (!node) return;
        const values=[r.name,priceText(r),r.current?pctText(r):'待更新'];
        values.forEach((v,i)=>{if(node.children[i].textContent!==v)node.children[i].textContent=v;});
        node.title=r.name+' '+code(r)+' · '+(r.stamp||'缺报');
        node.children[2].className=!r.current?'flat':r.pct>0?'up':r.pct<0?'down':'flat';
        node.classList.toggle('selected', r.id === row?.id);
        node.setAttribute('aria-pressed', String(r.id === row?.id));
      });
      // 调整现有节点顺序，不重建同一子行业的列表。
      if (container) peers.forEach((r, i) => {
        const node = peerNodes.get(r.id);
        if (node && container.children[i] !== node) container.insertBefore(node, container.children[i] || null);
      });
      mini(row);
      if (reposition) position();
    }

    const map = createMarketMap(canvas, {
      onHover(hit, event) {
        if (pinned || inside) return;
        if (!hit) { delayedHide(); return; }
        clearTimeout(closeTimer);
        if (event && finite(event.clientX)) pointer = { x: event.clientX, y: event.clientY };
        active = {
          row: hit.row,
          sector: hit.sector || hit.row?.sector || '未分类',
          sub: hit.sub || null
        };
        renderTip(true);
        map.highlight(active.row?.id || null);
      },
      onSelect(hit, event) {
        if (!hit?.row) return;
        if (event && finite(event.clientX)) pointer = { x: event.clientX, y: event.clientY };
        pinned = false;
        choose(hit.row, false);
        pinned = true;
      },
      onSector(name) { navigate(market, name || ''); },
      onOpen(row) { if (row && byId.has(row.id)) location.href = url(row); }
    });

    function navigate(nextMarket, nextSector) {
      const params = hashParams();
      params.set('market', nextMarket);
      if (nextSector) params.set('sector', nextSector);
      else params.delete('sector');
      const hash = '#' + params.toString();
      if (location.hash === hash) applyScope();
      else location.hash = hash;
    }
    function hashParams() {
      let value = location.hash.slice(1);
      if (value.includes('?')) value = value.slice(value.indexOf('?') + 1);
      return new URLSearchParams(value);
    }
    function applyScope() {
      hide();
      const params = hashParams();
      market = marketRows.has(params.get('market')) ? params.get('market') : 'all';
      const available = marketRows.get(market);
      const sectors = [...new Set(available.map(r => r.sector))].sort((a, b) => a.localeCompare(b, 'zh-CN'));
      sector = sectors.includes(params.get('sector')) ? params.get('sector') : '';
      const select = $('sector-select');
      if (select) {
        const options = ['', ...sectors].map(value => {
          const option = document.createElement('option');
          option.value = value;
          option.textContent = value || '全部行业';
          return option;
        });
        select.replaceChildren(...options);
        select.value = sector;
      }
      scoped = available.filter(r => !sector || r.sector === sector);
      if(replayFrame)scoped=scoped.map(r=>{
        const q=replayFrame.quotes.get(r.id),valid=q?.price>0&&Number.isFinite(q.pct);
        return {...r,cap:null,totalCap:null,amount:null,turn:null,amp:null,moved:false,
          price:valid?q.price:null,pct:valid?q.pct:null,current:valid,
          stamp:valid?replayFrame.date+' '+replayFrame.time+':00':''};
      });
      groups = new Map();
      for (const r of scoped) {
        const keys = new Set([groupKey(r.sector, null), groupKey(r.sector, r.sub || null)]);
        for (const key of keys) {
          if (!groups.has(key)) groups.set(key, []);
          groups.get(key).push(r);
        }
      }
      buttons.forEach((button, key) => {
        button.classList.toggle('active', key === market);
        button.setAttribute('aria-pressed', String(key === market));
      });
      const title = markets.find(m => m[0] === market)[1];
      text('scope-title',title+(sector?' / '+sector:''));
      optionsBuilt = false;
      $('stock-options')?.replaceChildren();
      if (document.activeElement === $('stock-find')) buildOptions();
      redraw();
    }

    const nav = $('markets');
    if (nav) {
      const fragment = document.createDocumentFragment();
      markets.forEach(([key, label]) => {
        const button = document.createElement('button');
        button.type = 'button';
        const name=document.createElement('span'), count=document.createElement('small');
        name.textContent=label;count.textContent=marketRows.get(key).length;
        button.append(name,count);
        button.addEventListener('click', () => navigate(key, ''));
        buttons.set(key, button);
        fragment.append(button);
      });
      nav.replaceChildren(fragment);
      nav.style.overflowX = 'auto';
    }
    $('sector-select')?.addEventListener('change', event => navigate(market, event.target.value));
    window.addEventListener('hashchange', applyScope);
    panel.addEventListener('mouseenter', () => { inside = true; clearTimeout(closeTimer); });
    panel.addEventListener('mouseleave', () => { inside = false; delayedHide(); });
    $('tip-close')?.addEventListener('click', hide);
    document.addEventListener('keydown', event => { if (event.key === 'Escape') hide(); });
    window.addEventListener('resize', () => { position(); redraw(); });
    if (window.ResizeObserver) new ResizeObserver(redraw).observe(canvas);

    $('full')?.addEventListener('click', async () => {
      try {
        if (document.fullscreenElement) await document.exitFullscreen();
        else if (document.documentElement.requestFullscreen) await document.documentElement.requestFullscreen();
        else text('status', '此浏览器不支持全屏');
      } catch (_) { text('status', '无法进入全屏'); }
    });
    document.addEventListener('fullscreenchange', redraw);

    function buildOptions() {
      if (optionsBuilt || !$('stock-options')) return;
      optionsBuilt = true;
      const fragment = document.createDocumentFragment();
      marketRows.get(market).forEach(row => {
        const option = document.createElement('option');
        option.value = `${row.name} ${row.id}`;
        option.label = code(row);
        fragment.append(option);
      });
      $('stock-options').replaceChildren(fragment);
    }
    function findStock() {
      const query = $('stock-find')?.value.trim().toLowerCase();
      if (!query) return;
      const available = marketRows.get(market);
      const exact = available.filter(r =>
        [r.id, code(r), r.name, `${r.name} ${r.id}`].some(v => v.toLowerCase() === query));
      const matches = exact.length ? exact : available.filter(r =>
        `${r.name} ${r.id}`.toLowerCase().includes(query));
      if (matches.length === 1) location.href = url(matches[0]);
      else text('status', matches.length ? '匹配多只股票，请选择完整名称或证券代号' : '当前市场内未找到该股票');
    }
    if ($('stock-find') && $('stock-options')) $('stock-find').setAttribute('list', 'stock-options');
    $('stock-find')?.addEventListener('focus', buildOptions);
    $('stock-find')?.addEventListener('keydown', event => {
      if (event.key === 'Enter') { event.preventDefault(); findStock(); }
    });
    $('stock-go')?.addEventListener('click', findStock);

    function paintControls(){
      const color=replayFrame?'pct':colorKey,area=replayFrame?'equal':areaKey;
      for(const [id,list,key] of [['color-options',metrics.colors,color],['area-options',metrics.areas,area]]){
        const box=$(id);
        for(const m of list){
          let input=box.querySelector('input[value="'+m.key+'"]');
          if(!input){
            const label=document.createElement('label');
            input=document.createElement('input');input.type='radio';input.name=id;input.value=m.key;
            input.onchange=()=>{if(id==='color-options')colorKey=m.key;else areaKey=m.key;paintControls();redraw();};
            label.append(input,m.label);box.append(label);
          }
          input.checked=m.key===key;input.disabled=!!replayFrame&&m.key!==key;
          input.parentElement.title=input.disabled?'此历史快照仅提供价格与涨跌幅':'';
        }
      }
      const name=(arr,k)=>arr.find(m=>m.key===k).label;
      text('legend-title',name(metrics.colors,color)+'色阶 · '+(area==='equal'?'个股等面积':'面积按'+name(metrics.areas,area)));
      $('bins').replaceChildren(...metrics.bins(color).concat({label:'无数据',color:metrics.noDataColor}).map(b=>{
        const chip=document.createElement('span');chip.textContent=b.label;chip.style.backgroundColor=b.color;return chip;
      }));
    }
    startIndexStrip($('indices'));
    updateCurrent();
    const replay=createReplayControls(frame=>{
      replayFrame=frame;
      text('status',frame?'载入复盘':liveStatus);
      paintControls();applyScope();
    });
    try {
      startHeatmapFeed(rows, batch => {
        moved.forEach(r => { r.moved = false; });
        moved.clear();
        for (const quote of Array.isArray(batch) ? batch : []) {
          const row = byId.get(quote.id), time = stamp(quote.stamp);
          if (!row || !time || (row.stamp && time < row.stamp)) continue;
          const oldPct = row.pct, oldDay=row.stamp.slice(0,10);
          for (const key of ['price', 'pct', 'cap', 'amount','amp','turn','totalCap']) {
            if (Object.prototype.hasOwnProperty.call(quote, key)) row[key] = number(quote[key]);
          }
          if (quote.name) row.name = String(quote.name);
          row.stamp = time;
          if(oldDay!==time.slice(0,10) && row.cap>0)row.weight=row.cap;
          row.moved = oldDay===time.slice(0,10) && finite(oldPct) && finite(row.pct) && oldPct !== row.pct;
          if (row.moved) moved.add(row);
          if (time.slice(0, 10) > latestDay) latestDay = time.slice(0, 10);
        }
        updateCurrent();
        if(!replayFrame)redraw();
      }, status => {
        const latest = stamp(status?.latest);
        const day = latest.slice(0, 10) ||
          String(status?.latest || '').match(/^\d{4}-\d{2}-\d{2}/)?.[0] || '';
        if (day > latestDay) { latestDay = day; updateCurrent(); redraw(); }
        liveStatus=[
          status?.label || '行情更新',
          finite(status?.received) && finite(status?.total) ? `${status.received}/${status.total}` : '',
          latest ? '' : '内置快照'
        ].filter(Boolean).join(' · ');
        if(!replayFrame)text('status',liveStatus);
        $('status').title=replayFrame?'历史数据来自所选时点':
          (status?.missing?.length?'本轮未取得有效报价：'+status.missing.slice(0,20).join('、'):
          '本轮有效响应 '+status.received+' 只；其中保留较新报价 '+(status.retained||0)+' 只');
        if(latest && status.received>0)replay.record(rows,latest);
      }, snapshot.date);
    } catch (_) {
      text('status', '行情订阅失败，当前显示首屏快照');
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();
})();
