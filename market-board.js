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
    const text = (id, value) => { const el=$(id); if (el && el.textContent!==value) el.textContent=value; };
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
      turn:number(a[10]),amp:number(a[11]),totalCap:number(a[12]),open:number(a[13]),high:number(a[14]),low:number(a[15]),current: false, moved: false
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
    let replayArea='cap',availableAreas=new Set(),replayFrame=null, colorKey='pct', areaKey='cap', liveStatus='载入行情';
    const metrics=window.MarketMetrics;
    let active = null, pinned = false, inside = false, pointer = null;
    let closeTimer, listRows=[], shown=0, lastSelected=null, quoteRevision=0, listRevision=-1;
    let listKey = '', peerNodes = new Map(), frame = 0, optionsBuilt = false;
    const moved = new Set(), buttons = new Map();
    const groupKey = (s, sub) => JSON.stringify([s, sub]);
    const compare = (a, b) => (b.cap || 0) - (a.cap || 0) || a.id.localeCompare(b.id);

    function updateCurrent() {
      rows.forEach(r => { r.current = !!r.stamp && r.stamp.slice(0, 10) === latestDay; });
    }
    let layoutDirty=false;
    function redraw(invalidate=true) {
      layoutDirty ||= invalidate;
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        const colorMetric=replayFrame?'pct':colorKey,areaMetric=replayFrame?replayArea:areaKey;
        if(layoutDirty){
          layoutDirty=false;
          for(const row of scoped)row.weight=metrics.areaValue(areaMetric,row);
          map.draw(scoped.filter(r=>r.weight>0 && (!replayFrame||r.current)),sector,active?.row?.id||null,colorMetric);
          map.highlight(active?.row?.id || null);
        }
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
        if(replayFrame){
          const painted=scoped.filter(r=>r.current && r.weight>0).length;
          text('status','历史盘面 · 有报价 '+(scoped.length-missing)+'/'+scoped.length+' 只 · 入图 '+painted+' 只');
          $('status').title='仅绘制所选时点该面积指标大于零的股票';
        }
        if (active && !panel.hidden) renderTip(false);
      });
    }

    function hide() {
      clearTimeout(closeTimer);
      preview.clear();
      active = null;
      pinned = false;
      inside = false;
      listKey = ''; listRows=[]; shown=0; lastSelected=null;
      peerNodes.clear();
      $('tip-peers')?.replaceChildren();
      panel.hidden = true;
      map.highlight(null);
    }
    function delayedHide() {
      clearTimeout(closeTimer);
      if (!pinned) closeTimer = setTimeout(() => { if (!inside && !pinned) hide(); }, 220);
    }

    let panelSize=null;
    if(window.ResizeObserver)new ResizeObserver(entries=>{
      const size=entries[0].borderBoxSize?.[0];
      panelSize=size?.inlineSize?{width:size.inlineSize,height:size.blockSize}:null;
      position();
    }).observe(panel);
    function position() {
      if (!pointer || pinned || inside || panel.hidden) return;
      const gap=16,margin=8;
      const rect=panelSize || panel.getBoundingClientRect();
      let x = pointer.x + gap, y = pointer.y + gap;
      if (x + rect.width > innerWidth - margin) x = pointer.x - rect.width - gap;
      if (y + rect.height > innerHeight - margin) y = pointer.y - rect.height - gap;
      const left=Math.max(margin,Math.min(x,innerWidth-rect.width-margin));
      const top=Math.max(margin,Math.min(y,innerHeight-rect.height-margin));
      panel.style.transform='translate3d('+left+'px,'+top+'px,0)';
    }

    function drawCandles(bars) {
      const c = $('tip-mini');
      if (!c) return;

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

    let tencentUnavailableUntil=0;
    async function loadPreview(row,signal) {
      const day=row.stamp.slice(0,10), previous=new Date(day+'T12:00:00Z');
      do{previous.setUTCDate(previous.getUTCDate()-1);}while([0,6].includes(previous.getUTCDay()));
      await loadIndustry(row.sector);
      signal.throwIfAborted();
      const history=archivedBars(row),last=history.at(-1)?.date;
      if(history.length>=29 && (last===day ||
        (last===previous.toISOString().slice(0,10) && row.low>0 && row.open>0 && row.high>0)))return history;
      if(Date.now()>=tencentUnavailableUntil){
        try{
          const asof=row.stamp.replace(' ','T')+'+08:00';
          const {bars}=await window.json('/api/candles/'+row.id+'?asof='+encodeURIComponent(asof),signal);
          const valid=bars.filter(b=>b.date<=day && b.low>0 &&
            b.low<=Math.min(b.open,b.close) && b.high>=Math.max(b.open,b.close)).slice(-30);
          if(valid.length)return valid;
        }catch(err){if(signal.aborted)throw err;tencentUnavailableUntil=Date.now()+60000;}
      }
      const id=row.id.slice(2);
      const params=new URLSearchParams({secid:(row.id.startsWith('sh')?'1.':'0.')+id,klt:'101',fqt:'0',
        end:day.replaceAll('-',''),lmt:'30',fields1:'f1,f2,f3',fields2:'f51,f52,f53,f54,f55'});
      const reply=await fetch('https://push2his.eastmoney.com/api/qt/stock/kline/get?'+params,
        {signal:AbortSignal.any([signal,AbortSignal.timeout(7000)])});
      if(!reply.ok)throw Error(reply.status);
      const {data}=await reply.json();
      if(data?.code!==id || !Array.isArray(data.klines))throw Error('缺少日K');
      return data.klines.map(s=>{const [date,o,c,h,l]=s.split(',');
        return {date,open:+o,close:+c,high:+h,low:+l};
      }).filter(b=>b.date<=day && b.low>0 && b.low<=Math.min(b.open,b.close) &&
        b.high>=Math.max(b.open,b.close)).slice(-30);
    }
    // The static industry shards contain completed unadjusted sessions and are shared by the CDN.
    const archive=new Map(), requests=new Map();
    let displayedKey='', displayedBars=[], displayedState='';
    function loadIndustry(name){
      if(archive.has(name))return Promise.resolve(archive.get(name));
      if(requests.has(name))return requests.get(name);
      const request=fetch('./preview/'+encodeURIComponent(name)+'.json',{signal:AbortSignal.timeout(2200)}).then(r=>{
        if(!r.ok)throw Error(r.status);return r.json();
      }).then(data=>{archive.set(name,data);return data;}).catch(()=>null)
        .finally(()=>requests.delete(name));
      requests.set(name,request);
      return request;
    }
    function archivedBars(row){
      const pack=archive.get(row.sector),values=pack?.stocks[row.id],bars=[];
      if(!values)return bars;
      const cutoff=row.stamp.slice(0,10);
      for(let i=0;i<values.length;i+=5){
        const date=pack.dates[values[i]];
        if(date<=cutoff)bars.push({date,open:values[i+1],high:values[i+2],low:values[i+3],close:values[i+4]});
      }
      return bars;
    }
    function paintPreview(row){
      if(!row || row.id!==displayedKey || active?.row?.id!==row.id || panel.hidden || replayFrame)return;
      const {open,high,low,price:close}=row,date=row.stamp.slice(0,10);
      const live=low>0 && low<=Math.min(open,close) && high>=Math.max(open,close);
      let bars=displayedBars;
      if(!bars.length){
        const history=archivedBars(row);
        if(history.length){
          drawCandles(history);
          text('tip-mini-status','历史日K '+history.length+' 根 · 截至 '+history.at(-1).date+
            (displayedState==='loading'?' · 更新中':''));
          return;
        }
      }
      if(live)bars=[...bars.filter(b=>b.date<date),{date,open,high,low,close}].slice(-30);
      drawCandles(bars);
      text('tip-mini-status',displayedBars.length?'日K '+bars.length+' 根 · 截至 '+bars.at(-1).date:
        bars.length?'当日 K · '+date+(displayedState==='loading'?' · 正在补齐历史':' · 历史暂缺'):
        displayedState==='error'?'暂未取得日K':displayedState==='empty'?'暂无日K数据':'正在加载日K…');
    }
    const preview=createMiniBars(loadPreview,(row,bars,state)=>{
      displayedKey=row.id;displayedBars=bars;displayedState=state;
      paintPreview(row);
      if(!bars.length && !archive.has(row.sector))loadIndustry(row.sector).then(pack=>{
        if(pack && !displayedBars.length)paintPreview(row);
      });
    });
    // Prime only the largest industries after first paint. Other shards load on first use.
    const industryWeights=new Map();
    for(const r of rows)industryWeights.set(r.sector,(industryWeights.get(r.sector)||0)+(r.cap||0));
    const warmIndustries=async()=>{
      if(navigator.connection?.saveData || /2g/.test(navigator.connection?.effectiveType||''))return;
      for(const [name] of [...industryWeights].sort((a,b)=>b[1]-a[1]).slice(0,3))await loadIndustry(name);
    };
    if(window.requestIdleCallback)requestIdleCallback(warmIndustries,{timeout:1500});else setTimeout(warmIndustries,500);

    const peerBox=$('tip-peers');
    function updatePeer(r,node){
      const values=[r.name,priceText(r),r.current?pctText(r):'待更新'];
      values.forEach((v,i)=>{if(node.children[i].textContent!==v)node.children[i].textContent=v;});
      node.title=r.name+' '+code(r)+' · '+(r.stamp||'缺报');
      node.children[2].className=!r.current?'flat':r.pct>0?'up':r.pct<0?'down':'flat';
    }
    function appendPeers(){
      const fragment=document.createDocumentFragment();
      const end=Math.min(listRows.length,shown+24);
      while(shown<end){
        const r=listRows[shown++],button=document.createElement('button');
        button.type='button';
        for(let i=0;i<3;i++)button.append(document.createElement('span'));
        button.addEventListener('mouseenter',()=>{if(!pinned)choose(r,false);});
        button.addEventListener('focus',()=>{if(!pinned)choose(r,false);});
        button.addEventListener('click',()=>choose(r,true));
        button.addEventListener('dblclick',()=>{location.href=url(r);});
        button.addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();location.href=url(r);}});
        button.setAttribute('aria-pressed',String(active?.row?.id===r.id));
        peerNodes.set(r.id,button);updatePeer(r,button);fragment.append(button);
      }
      peerBox.append(fragment);
    }
    peerBox.addEventListener('scroll',()=>{
      if(shown<listRows.length && peerBox.scrollHeight-peerBox.scrollTop-peerBox.clientHeight<100)appendPeers();
    });
    peerBox.addEventListener('focusin',e=>{
      if(e.target===peerBox.lastElementChild && shown<listRows.length)appendPeers();
    });
    function peersFor(hit) {
      return groups.get(groupKey(hit.sector, hit.sub || null)) || [];
    }
    function choose(row, pin) {
      if(pin) window.dispatchEvent(new CustomEvent("market-selection",{detail:row.id}));
      active = { row, sector: row.sector, sub: row.sub || null };
      pinned = pin;
      clearTimeout(closeTimer);
      renderTip(true);
      map.highlight(row.id);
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
      if(key!==listKey){
        listKey=key;listRows=peersFor(active);shown=0;
        peerNodes.clear();peerBox.replaceChildren();peerBox.scrollTop=0;
        appendPeers();listRevision=quoteRevision;
      }else if(listRevision!==quoteRevision){
        for(let i=0;i<shown;i++)updatePeer(listRows[i],peerNodes.get(listRows[i].id));
        listRevision=quoteRevision;
      }
      if(lastSelected!==row?.id){
        peerNodes.get(lastSelected)?.setAttribute('aria-pressed','false');
        peerNodes.get(row?.id)?.setAttribute('aria-pressed','true');
        lastSelected=row?.id;
      }
      if(replayFrame || !row?.stamp){
        preview.clear();drawCandles([]);
        text('tip-mini-status',replayFrame?'历史快照 · 个股详情链接打开当前行情':'暂无日K数据');
      }else{
        preview.show(row);
        if(!reposition)paintPreview(row);
        preview.warm(listRows.slice(0,3).filter(r=>r!==row && r.stamp).slice(0,2));
      }
      if (reposition) position();
    }

    const map = createMarketMap(canvas, {
      onHover(hit, event) {
        if (pinned || inside) return;
        if (!hit) { delayedHide(); return; }
        clearTimeout(closeTimer);
        if (event && finite(event.clientX)) pointer = { x: event.clientX, y: event.clientY };
        active = {
          row: hit.row || peersFor(hit)[0],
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
        window.dispatchEvent(new CustomEvent("market-selection",{detail:hit.row.id}));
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
        return {...r,cap:q?.cap??null,totalCap:q?.totalCap??null,amount:q?.amount??null,turn:null,amp:null,moved:false,
          price:valid?q.price:null,pct:valid?q.pct:null,current:valid,
          stamp:valid?replayFrame.date+' '+replayFrame.actual+':00':''};
      });
      groups = new Map();
      for (const r of scoped) {
        const keys = new Set([groupKey(r.sector, null), groupKey(r.sector, r.sub || null)]);
        for (const key of keys) {
          if (!groups.has(key)) groups.set(key, []);
          groups.get(key).push(r);
        }
      }
      groups.forEach(peers=>peers.sort(compare));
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
      const color=replayFrame?'pct':colorKey,area=replayFrame?replayArea:areaKey;
      for(const [id,list,key] of [['color-options',metrics.colors,color],['area-options',metrics.areas,area]]){
        const box=$(id);
        for(const m of list){
          let input=box.querySelector('input[value="'+m.key+'"]');
          if(!input){
            const label=document.createElement('label');
            input=document.createElement('input');input.type='radio';input.name=id;input.value=m.key;
            input.onchange=()=>{if(id==='color-options')colorKey=m.key;else if(replayFrame)replayArea=m.key;else areaKey=m.key;paintControls();redraw();};
            label.append(input,m.label);box.append(label);
          }
          input.checked=m.key===key;input.disabled=!!replayFrame&&(id==='area-options'?!availableAreas.has(m.key):m.key!=='pct');
          input.parentElement.title=input.disabled?'该时点未收录此指标':'';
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
      if(frame){
        const preferred=replayFrame?replayArea:areaKey;
        availableAreas=new Set(['equal']);
        for(const q of frame.quotes.values()){
          for(const key of ['cap','totalCap','amount'])if(Number.isFinite(q[key]) && q[key]>=0)availableAreas.add(key);
          if(availableAreas.size===4)break;
        }
        replayArea=availableAreas.has(preferred)?preferred:availableAreas.has('cap')?'cap':'equal';
      }
      replayFrame=frame;
      text('status',frame?'载入复盘':liveStatus);
      paintControls();applyScope();
    });
    window.summarizeHeatmap = (question, target, hasStockSelection) => {
      const aliases = {'A股':'all','A股全市场':'all','沪市':'sh','深市':'sz','北交所':'bj'};
      const label = target.trim().replace(/板块$|市场$/, '');
      let entry = markets.find(([id,name]) => name === target || name === label || id === aliases[target]);
      if (!entry && (!target || /^(当前|本页|当前市场|这个市场|当前板块)$/.test(target))
          && (!hasStockSelection || /市场|板块|全景|盘面/.test(question))) {
        entry = markets.find(([id]) => id === market);
      }
      if (!entry) return null;
      const [id, name] = entry;
      const contextual = !target || /^(当前|本页|当前市场|这个市场|当前板块)$/.test(target);
      const members = marketRows.get(id).filter(r => !contextual || !sector || r.sector === sector);
      return summarizeMarketSession(question, contextual && sector ? name+' / '+sector : name,
        members, replayFrame, replay.readSlot);
    };
    try {
      connectHeatmapFeed(rows, batch => {
        quoteRevision++;
        let visualChange=moved.size>0;
        const originalDay=latestDay;
        moved.forEach(r => { r.moved = false; });
        moved.clear();
        for (const quote of Array.isArray(batch) ? batch : []) {
          const row = byId.get(quote.id), time = stamp(quote.stamp);
          if (!row || !time || (row.stamp && time < row.stamp)) continue;
          const oldPct=row.pct,oldDay=row.stamp.slice(0,10),oldColor=row[colorKey];
          const oldWeight=metrics.areaValue(areaKey,row),oldName=row.name;
          for (const key of ['price', 'pct', 'cap', 'amount','amp','turn','totalCap','open','high','low']) {
            if (Object.prototype.hasOwnProperty.call(quote, key)) row[key] = number(quote[key]);
          }
          if (quote.name) row.name = String(quote.name);
          row.stamp = time;
          visualChange ||= oldName!==row.name || oldDay!==time.slice(0,10) ||
            row[colorKey]!==oldColor || oldWeight!==metrics.areaValue(areaKey,row) || oldPct!==row.pct;
          if(oldDay!==time.slice(0,10) && row.cap>0)row.weight=row.cap;
          row.moved = oldDay===time.slice(0,10) && finite(oldPct) && finite(row.pct) && oldPct !== row.pct;
          if (row.moved) moved.add(row);
          if (time.slice(0, 10) > latestDay) latestDay = time.slice(0, 10);
        }
        updateCurrent();
        if(!replayFrame)redraw(visualChange || originalDay!==latestDay);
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
