'use strict';

(()=>{

const $ = id => document.getElementById(id);
let selected = '', generation = 0;
const cells = [];
const futuresPage=document.body.classList.contains('futures');
const pollInterval=futuresPage?30000:3000;
let currentQuote=null,previousQuote=null;
const tools=MarketTools($('rsi-panel'),$('assistant'),()=>currentQuote,QuoteLookup.lookup);
mountQuoteDock($('assistant'));
const text=(id,value)=>{$(id).textContent=value===null||value===undefined||value===''?'—':String(value)};
const present=v=>v!==null&&v!==undefined&&v!=='';
const number=(v,digits)=>present(v)&&Number.isFinite(Number(v))?Number(v).toLocaleString('zh-CN',digits===undefined?{maximumFractionDigits:6}:{minimumFractionDigits:digits,maximumFractionDigits:digits}):'—';
const time=v=>{if(!present(v))return '—';const d=new Date(typeof v==='number'?v:String(v));return Number.isNaN(d.getTime())?String(v):d.toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false})+'.'+String(d.getMilliseconds()).padStart(3,'0')};
const recentStorageKey = futuresPage?'cn-futures-recent-v1':'cn-stock-live-recent-v1';
let recentQuotes = [];
let recentStoredJSON = null;

function quoteNumeric(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const s = value.trim();
  if (!s || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function quoteFixed(value, digits = 2) {
  return value === null ? null : number(value, digits);
}

function quoteSigned(value, percent = false) {
  if (value === null) return null;
  const sign = value > 0 ? '+' : value < 0 ? '-' : '';
  return sign + number(Math.abs(value), 2) + (percent ? '%' : '');
}

function quotePercent(value) {
  return value === null ? null : number(value, 2) + '%';
}

function quoteUnits(value, units) {
  if (value === null) return null;
  const magnitude = Math.abs(value);
  for (const [scale, suffix, digits] of units) {
    if (magnitude >= scale || scale === 1) {
      return number(value / scale, digits) + suffix;
    }
  }
  return null;
}

function quoteMoney(value) {
  return quoteUnits(value, [
    [1e8, '亿元', 2],
    [1e4, '万元', 2],
    [1, '元', 2]
  ]);
}

function quoteCap(value) {
  if (value === null) return null;
  const yuan = value * 1e8;
  return Number.isFinite(yuan) ? quoteMoney(yuan) : null;
}

function quoteDirection(element, value) {
  if (!element) return;
  element.classList.remove('up', 'down', 'flat');
  element.classList.add(value > 0 ? 'up' : value < 0 ? 'down' : 'flat');
}

function quoteValidSymbol(symbol) {
  return typeof symbol === 'string' && (futuresPage?/^(?:(?:CFFEX\.(?:IF|IH|IC|IM)|SHFE\.AU)\d{4}|EM\.(?:8|113|114|115|142|225)\.[A-Za-z0-9]+)$/:/^(?:sz|sh|bj)\d{6}$/).test(symbol);
}

function quoteValidEvent(value) {
  return (typeof value === 'string' && value.trim() !== '') ||
    (typeof value === 'number' && Number.isFinite(value));
}

function restoreRecentQuotes() {
  try {
    const raw = localStorage.getItem(recentStorageKey);
    recentStoredJSON = raw;
    recentQuotes = [];
    if (raw === null) return;

    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return;

    const seen = new Set();
    for (const item of parsed) {
      if (!item || typeof item !== 'object' || Array.isArray(item) ||
          !quoteValidSymbol(item.symbol) ||
          typeof item.name !== 'string' || !item.name.trim() ||
          !Object.prototype.hasOwnProperty.call(item, 'last_price') ||
          !Object.prototype.hasOwnProperty.call(item, 'change_pct')) continue;

      const price = quoteNumeric(item.last_price);
      const pct = quoteNumeric(item.change_pct);
      if ((item.last_price !== null && price === null) ||
          (item.change_pct !== null && pct === null) ||
          seen.has(item.symbol)) continue;

      seen.add(item.symbol);
      recentQuotes.push({
        symbol: item.symbol,
        isIndex: item.isIndex === true,
        unit: typeof item.unit === "string" ? item.unit : "",
        name: item.name.trim(),
        last_price: price,
        change_pct: pct
      });
      if (recentQuotes.length === 3) break;
    }
  } catch (_) {
    recentQuotes = [];
    recentStoredJSON = null;
  }
}

function persistRecentQuotes() {
  const json = JSON.stringify(recentQuotes);
  if (json === recentStoredJSON) return;
  try {
    localStorage.setItem(recentStorageKey, json);
    recentStoredJSON = json;
  } catch (_) {
    // 存储不可用时，仍保留本次页面内的最近访问记录。
  }
}

function updateQuoteOverview(q, visit) {
  const ready = q && quoteValidSymbol(q.symbol) && quoteValidEvent(q.event_id);
  const stats = ready && q.stats && typeof q.stats === 'object'
    ? q.stats
    : {};
  const price = ready ? quoteNumeric(q.last_price) : null;
  const value = key => ready ? quoteNumeric(stats[key]) : null;
  const change = value('change');
  const pct = value('change_pct');

  text('last-price', quoteFixed(price));
  text('q-change', quoteSigned(change));
  text('q-pct', quoteSigned(pct, true));

  const direction = change !== null ? change : pct;
  quoteDirection($('last-price'), direction);
  quoteDirection($('q-change'), direction);
  quoteDirection($('q-pct'), direction);

  for (const key of ['upper', 'lower', 'open', 'high', 'low', 'prev']) {
    text('q-' + key, quoteFixed(value(key)));
  }

  text('q-volume', quoteUnits(value('volume_lots'), [
    [1e4, '万手', 2],
    [1, '手', 0]
  ]));
  text('q-turnover-value', quoteMoney(value('amount_yuan')));
  text('q-amplitude', quotePercent(value('amplitude_pct')));
  text('q-turnover-rate', quotePercent(value('turnover_pct')));
  text('q-market-cap', quoteCap(value('market_cap_yi')));
  text('q-float-cap', quoteCap(value('float_cap_yi')));

  const shareUnits = [[1e8, '亿股', 2], [1e4, '万股', 2], [1, '股', 0]];
  text('q-shares', quoteUnits(value('shares'), shareUnits));
  text('q-float-shares', quoteUnits(value('float_shares'), shareUnits));
  text('q-pb', quoteFixed(value('pb')));
  text('q-pe', quoteFixed(value('pe_ttm')));

  // 等待态调用 updateQuoteOverview(null, false)，上方会清空所有旧概览值。
  if (!ready) return;

  const index = recentQuotes.findIndex(item => item.symbol === q.symbol);
  if (visit !== true && index < 0) return;

  const previous = index >= 0 ? recentQuotes[index] : null;
  const entry = {
    symbol: q.symbol,
    isIndex: q.isIndex,
    unit: q.instrument?.unit || "",
    name: typeof q.name === 'string' && q.name.trim()
      ? q.name.trim()
      : previous ? previous.name : q.symbol.slice(2),
    // 当前快照缺值时不继承旧报价，兼容缺价的旧回放。
    last_price: price,
    change_pct: pct
  };

  const before = JSON.stringify(recentQuotes);
  if (visit === true) {
    if (index >= 0) recentQuotes.splice(index, 1);
    recentQuotes.unshift(entry);
    recentQuotes = recentQuotes.slice(0, 3);
  } else {
    recentQuotes[index] = entry;
  }

  if (JSON.stringify(recentQuotes) !== before) {
    persistRecentQuotes();
    renderRecent();
  }
}

function renderRecent() {
  const body = $('recent-body');
  if (!body) return;

  const table = body.closest('table');
  const headings = table ? table.querySelectorAll('thead tr:last-child th') : [];
  if (headings.length >= 3) {
    headings[headings.length - 2].textContent = '上次报价';
    headings[headings.length - 1].textContent = '上次涨跌幅';
  }

  const fragment = document.createDocumentFragment();

  for (const item of recentQuotes) {
    const row = document.createElement('tr');
    const nameCell = document.createElement('td');
    const priceCell = document.createElement('td');
    const pctCell = document.createElement('td');
    const button = document.createElement('button');
    const code = item.symbol.toUpperCase();

    button.type = 'button';
    button.textContent = item.name + ' (' + code + ')';
    button.addEventListener('click', () => subscribe(item.symbol));
    nameCell.appendChild(button);

    priceCell.textContent = item.last_price === null ? '—' : quoteFixed(item.last_price) + (item.unit?' '+item.unit:item.symbol.startsWith('SHFE.')?' 元/克':item.symbol.startsWith('EM.')?'':(item.isIndex||futuresPage)?' 点':' 元');
    priceCell.title = '上次报价：最近一次收到的价格';
    pctCell.textContent = quoteSigned(item.change_pct, true) ?? '—';
    pctCell.title = '上次涨跌幅：最近一次收到的值';

    quoteDirection(priceCell, item.change_pct);
    quoteDirection(pctCell, item.change_pct);

    row.append(nameCell, priceCell, pctCell);
    fragment.appendChild(row);
  }

  body.replaceChildren(fragment);
}

window.addEventListener('storage', event => {
  if (event.key === recentStorageKey || event.key === null) {
    restoreRecentQuotes();
    renderRecent();
  }
});
restoreRecentQuotes();
updateQuoteOverview(null, false);
renderRecent();
let minuteMode=false, minuteQuote=null, minuteKey='', minuteDay='', minutePoints=new Map(), minuteAbort, minuteWarning='';
function resetMinutes(){
 minuteAbort?.abort();minuteKey='';minuteDay='';minuteQuote=null;minutePoints.clear();minuteWarning='';
 if(minuteMode)paintMinutes();
}
function paintMinutes(){
 const q=minuteQuote,day=q?.source_time?.slice(0,10)||'';
 text('minute-title',(q?q.name+' '+(q.instrument?.code||q.symbol.slice(2)):selected)+' · 当日分时');
 if((q?.instrument?.exchange==='SHFE'||q?.source==='eastmoney-futures')){
   const show=p=>text('minute-values',p.stamp.slice(0,16).replace('T',' ')+'　'+number(p.price,3)+' '+(q.instrument.unit||''));
   const points=Array.from(minutePoints.values()).filter(p=>p?.stamp);
   if(points.length)show(points.at(-1));else text('minute-values','等待读取夜盘与日盘分钟线');
   drawGoldMinutes($('minute-chart'),points,show,q.instrument.unit||'报价');
   text('minute-note',minuteWarning||'北京时间 · 包含行情源已返回的夜盘和日盘分钟线');return;
 }
 const points=Array.from(minutePoints,([minute,price])=>({minute,price})).sort((a,b)=>a.minute.localeCompare(b.minute));
 const show=p=>text('minute-values',day+'　'+p.minute+(q?.isIndex?'　指数 ':'　成交价 ')+number(p.price,2)+((q?.isIndex||futuresPage)?' 点':' 元'));
 if(points.length)show(points.at(-1));else text('minute-values',day?day+'　等待有效成交价':'等待行情');
 window.drawIntraday($('minute-chart'),points,show,(q?.isIndex||futuresPage)?'点':'元');
 text('minute-note',[minuteWarning,'按行情源交易日显示 · 同一分钟更新最后价格 · 午间休市断开'].filter(Boolean).join('　'));
}
function addTick(q){
 if(q.instrument?.exchange==='SHFE'||q.source==='eastmoney-futures')return;
 const m=q.source_time.slice(11,16),price=Number(q.last_price);
 if(price>0&&Number.isFinite(price)&&((m>='09:30'&&m<='11:30')||(m>='13:00'&&m<='15:00')))minutePoints.set(m,price);
}
function updateMinutes(q){
 minuteQuote=q;if(!minuteMode||!q.source_time)return;
 const day=q.source_time.slice(0,10),m=q.source_time.slice(11,16),key=q.symbol+'/'+day+'/'+m;
 if(day!==minuteDay||(minuteKey&&key<minuteKey))minutePoints.clear();
 minuteDay=day;
 const old=minutePoints.get(m);addTick(q);
 if(key===minuteKey){if(old!==minutePoints.get(m))paintMinutes();return}
 minuteKey=key;minuteAbort?.abort();const controller=new AbortController();minuteAbort=controller;
 minuteWarning='读取分钟历史中';paintMinutes();
 QuoteHub.history(q.symbol,q.source_time,'intraday',controller.signal).then(result=>{
   if(controller.signal.aborted||key!==minuteKey)return;
   if((q.instrument?.exchange==='SHFE'||q.source==='eastmoney-futures')){minutePoints.clear();for(const p of result.points)minutePoints.set(p.stamp,p)}else for(const p of result.points)minutePoints.set(p.minute,p.price);
   addTick(minuteQuote);minuteWarning=result.warning||'';paintMinutes();
 }).catch(()=>{if(!controller.signal.aborted){minuteWarning='分钟历史暂不可用，显示已收到的行情';minuteKey='';paintMinutes()}});
}
function chooseChart(on){
 minuteMode=on;$('minute-view').hidden=!on;$('daily-view').hidden=on;
 $('show-minute').setAttribute('aria-pressed',String(on));$('show-daily').setAttribute('aria-pressed',String(!on));
 if(on){minuteKey='';minutePoints.clear();if(minuteQuote)updateMinutes(minuteQuote);else paintMinutes()}else{minuteAbort?.abort();renderChart();void fetchFrame()}
}
$('show-minute').onclick=()=>chooseChart(true);$('show-daily').onclick=()=>chooseChart(false);
const chart={key:'',history:[],current:null,chosen:null,controller:null,retry:null,warning:'',loading:false};
const chartView={frame:'daily',bars:[],key:'',request:null,note:'',count:60,scale:1,pane:null,
 endDate:null, priceRange:null, plot:null};
async function fetchFrame(force=false){
 if(minuteMode || !selected || !currentQuote)return;
 const frame=chartView.frame, quote=currentQuote;
 const key=[selected,frame,quote.source_time.slice(0,16)].join('/');
 if(!force && key===chartView.key)return;
 chartView.request?.abort(); const controller=new AbortController();chartView.request=controller;
 chartView.key=key;
 try{
   chartView.bars=await MarketFrames.load(selected,frame,controller.signal).then(bars=>{
     controller.signal.throwIfAborted();return bars;
   });
   chartView.note='';
 }catch(error){
   if(controller.signal.aborted)return;
   chartView.note=frame==='daily'?'当前行情源暂缺日线，采用已有日线记录':'当前行情源暂缺这个周期的K线';
 }finally{if(chartView.request===controller)renderChart();}
}
function resetView(){
 chartView.request?.abort();Object.assign(chartView,{bars:[],key:'',note:'',count:60,scale:1,endDate:null,priceRange:null,plot:null});
 chart.chosen=null;
}
$('bar-frame').onchange=()=>{resetView();chartView.frame=$('bar-frame').value;renderChart();void fetchFrame(true)};
$('bar-indicator').onchange=renderChart;
function resetZoom(){Object.assign(chartView,{count:60,scale:1,endDate:null,priceRange:null});chart.chosen=null;renderChart()}
function zoomTime(factor,anchor){
 const plot=chartView.plot;
 if(!plot)return;
 const next=CandleWorkspace.zoomWindow(plot.bars.length,plot.count,plot.end,factor,anchor);
 chartView.count=next.count;
 chartView.endDate=next.end===plot.bars.length?null:plot.bars[next.end-1].date;
 renderChart();
}
const workspace=CandleWorkspace.mount($('daily-view'),zoomTime,resetZoom,renderChart);
ChartAxes.mount($('chart-axis-wrap'),(axis,factor,reset)=>{
 if(axis==='time' && !reset){zoomTime(factor,1);return}
 if(axis==='time')chartView.count=60;
 else chartView.scale=reset?1:Math.max(.2,Math.min(8,chartView.scale*factor));
 if(reset && axis==='time')chartView.endDate=null;
 if(reset && axis==='price')chartView.priceRange=null;
 renderChart();
},()=>{
 const plot=chartView.plot;
 if(!plot)return null;
 const {bars,end,count,step,pricePerPixel}=plot;
 const initialRange=chartView.priceRange, symbol=selected, frame=chartView.frame;
 return (dx,dy)=>{
   if(minuteMode || symbol!==selected || frame!==chartView.frame)return;
   const nextEnd=Math.max(count,Math.min(bars.length,end-Math.round(dx/step)));
   const endDate=nextEnd===bars.length?null:bars[nextEnd-1].date;
   const range=dy?{center:plot.center+dy*pricePerPixel,baseSpan:plot.baseSpan}:initialRange;
   if(chartView.endDate===endDate && chartView.priceRange?.center===range?.center)return;
   chartView.endDate=endDate;chartView.priceRange=range;chart.chosen=null;renderChart();
 };
});
function renderChart(){
 if(minuteMode)return;
 let bars=chart.history.filter(b=>b.date!==chart.current?.date);
 if(chart.current)bars.push(chart.current);
 const {frame}=chartView;
 if(chartView.bars.length || frame!=='daily')bars=chartView.bars;
 const title=currentQuote?.name||selected;
 text('chart-title',title+' · '+MarketFrames.names[frame]+' K线');
 const count=Math.min(bars.length,Math.round(chartView.count));
 // Anchor a historical window to its last timestamp across quote refreshes.
 const after=chartView.endDate?bars.findIndex(b=>b.date>chartView.endDate):-1;
 const end=after<0?bars.length:Math.max(count,after);
 const start=end-count;
 const visible=bars.slice(start,end), svg=$('daily-chart');
 let pane=null;

 const select=bar=>{
   pane?.select(bar.date);
   chart.chosen=bar.date===visible.at(-1)?.date?null:bar.date;
   const partial=bar===chart.current&&chart.intraday;
   text('chart-values',bar.date+'　开 '+number(bar.open,2)+'　高 '+number(bar.high,2)+'　低 '+number(bar.low,2)+(partial?'　最新 ':'　收 ')+number(bar.close,2));
   svg.querySelector('g[data-active]')?.removeAttribute('data-active');
   svg.querySelector('g[data-date="'+bar.date+'"]')?.setAttribute('data-active','');
 };
 const volumeUnit=futuresPage?'手':/^sh68[89]/.test(selected)?'股':
   /^(sh6|sz[03])/.test(selected) && !currentQuote?.isIndex?'手':'';
 const kind=$('bar-indicator').value,host=$('indicator-pane');
 host.hidden=kind==='none';
 chartView.pane?.destroy();chartView.pane=null;
 if(!host.hidden){
   const series=IndicatorSeries.compute(bars,kind);
   const points=visible.map((b,i)=>({date:b.date,values:series[start+i]}));
   pane=IndicatorPane.draw(host,points,kind,date=>{const b=visible.find(b=>b.date===date);if(b)select(b)});
   chartView.pane=pane;
 }
 const geometry=window.drawDailyCandles(svg,visible,select,chart.unit||'元',volumeUnit,chartView.scale,chartView.priceRange);
 chartView.plot=geometry?{bars,end,count,...geometry}:null;
 workspace.setPlot([futuresPage?'futures':'cn',selected,frame].join('/'),geometry,bars,start);
 if(visible.length)select(visible.find(b=>b.date===chart.chosen)||visible.at(-1));
 else text('chart-values',chart.loading?'正在读取历史日线…':chart.key?'暂无可用日线':'等待行情');
 const insufficient=kind!=='none' && bars.length && !IndicatorSeries.compute(bars,kind).at(-1);
 text('chart-note',[insufficient?'历史样本不足或无波动，暂无该指标值':'',chartView.note,visible.length?'显示 '+visible.length+' 根'+MarketFrames.names[frame]+' K线':''].filter(Boolean).join('　'));
}
function resetChart(code){
 resetView();
 chart.controller?.abort();clearTimeout(chart.retry);
 Object.assign(chart,{key:'',history:[],current:null,chosen:null,warning:'',loading:false,intraday:false});
 text('chart-title',code+' · 日 K 线');renderChart();
}
function updateChart(q){
 if(!q.source_time)return;
 void fetchFrame();
 const day=q.source_time.slice(0,10), intraday=q.source_time.slice(11,13)<'15';
 const key=q.symbol+'/'+day+'/'+intraday;

 const changed=JSON.stringify(chart.current)!==JSON.stringify(q.daily??null);
 chart.current=q.daily??null;chart.intraday=intraday;chart.unit=q.instrument?.unit||(futuresPage?'报价':'元');
 if(key===chart.key){if(changed)renderChart();return}
 chart.controller?.abort();clearTimeout(chart.retry);
 Object.assign(chart,{key,history:[],chosen:null,warning:'',loading:true});
 const controller=new AbortController();chart.controller=controller;renderChart();
 async function load(){
   try{
     const result=await QuoteHub.history(q.symbol,q.source_time,'candles',controller.signal);
     if(controller.signal.aborted||chart.key!==key)return;
     chart.history=result.bars;if(currentQuote?.symbol===q.symbol)tools.update(currentQuote,previousQuote,chart.history);chart.warning=result.warning||'';
   }catch(e){
     if(controller.signal.aborted||chart.key!==key)return;
     chart.warning='历史日线暂时不可用，将自动重试';
   }
   chart.loading=false;renderChart();
   if(chart.warning)chart.retry=setTimeout(load,60000);
 }
 load();
}
function notice(message,error=false){text('notice',message);$('notice').className='notice'+(error?' error':'')}
function marketSymbol(code) {
  if (/^6/.test(code)) return 'sh'+code;
  if (/^[489]/.test(code)) return 'bj'+code;
  return 'sz'+code;
}
function resolveInput(value) {
  const match = /^(?:(sh|sz|bj)[. :_-]?)?(\d{6})(?:\.?(sh|sz|bj))?$/i.exec(value.trim());
  if (!match || (match[1] && match[3])) {
    throw Error('请输入六位代码，可在一端注明市场，例如 SH000905 或 000905.SH。');
  }
  const [, prefix, digits, suffix] = match;
  if (prefix || suffix) return (prefix || suffix).toLowerCase() + digits;
  if (!/^[034689]/.test(digits)) throw Error('请注明证券所属市场。');
  return marketSymbol(digits);
}
const levels = ['一','二','三','四','五'];
for (const side of ['asks', 'bids']) {
  const selling = side === 'asks';
  for (let i = 0; i < 5; i++) {
    const level = selling ? 4 - i : i;
    const row = $('book').insertRow();
    row.className = selling ? 'sell' : 'buy';
    row.insertCell().textContent = (selling ? '卖' : '买') + levels[level];
    cells.push({side, level, price: row.insertCell(), quantity: row.insertCell()});
  }
}
function draw(q,kind){
const isIndex = q.isIndex === true;
document.querySelector('main').classList.toggle('index-quote',isIndex);
text('latest-label',isIndex?'最新点位（点）':'最新价（元）');
text('change-label',isIndex?'涨跌点数（点）':'涨跌额（元）');
text('minute-unit',isIndex?'指数 · 点':'成交价 · 元');
if(futuresPage){
  const u=q.instrument?.unit||'点'; text('latest-label','最新分钟收盘（'+u+'）');text('minute-unit','合约报价 · '+u);text('change-label','较昨收（'+u+'）');text('multiplier-label',q.instrument?.exchange==='SHFE'?'合约单位（克/手）':'合约乘数（元/点）');
  if(q.source==='eastmoney-futures'){text('latest-label','最新报价');text('minute-unit','合约分时');text('change-label','较昨结算');text('multiplier-label','合约乘数');}
  text('q-interest',number(q.extensions?.open_interest));text('q-minute-volume',number(q.extensions?.minute_volume));
  text('q-multiplier',number(q.instrument?.multiplier));
}
text('stock-name',q.name);text('stock-code',q.symbol);text('quote-kind',kind);text('last-price',number(q.last_price,2));
text('source-time',time(q.source_time));text('received-time',typeof q.received_ms==='number'?time(q.received_ms):'—');text('qty-unit','数量单位：'+(present(q.qty_unit)?q.qty_unit:'—'));
renderBook(q);

}
function renderBook(q) {
  const priced = {bids: 0, asks: 0};
  for (const cell of cells) {
    const level = q[cell.side]?.[cell.level];
    if (present(level?.price)) priced[cell.side]++;
    cell.price.textContent = number(level?.price, 2);
    cell.quantity.textContent = number(level?.qty);
  }
  let note = '等待盘口快照。';
  if (q.event_id) {
    note = priced.bids === 5 && priced.asks === 5
      ? '当前快照买卖各五档均有报价。'
      : `当前快照买方 ${priced.bids}/5 档、卖方 ${priced.asks}/5 档有报价。价格「—」表示该档未报价，数量 0 表示行情源报零。`;
  }
  if ($('book-note').textContent !== note) text('book-note', note);
}

const counters = {accepted:0,persisted:0,pending:0,errors:0};
const samples = {parse:[],store:[],e2e:[]};
let dbReady, timer, activeRequest, lastStamp = '', lastContent = '', firstVisit = true;

function database() {
  if (!dbReady) dbReady = new Promise((resolve,reject) => {
    const req = indexedDB.open('cn-stock-live-history',1);
    req.onupgradeneeded = () => req.result.createObjectStore('quotes',{keyPath:'symbol'});
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  }).catch(err=>{dbReady=null;throw err});
  return dbReady;
}
function recordTime(kind,elapsed) {
  const list=samples[kind];
  list.push(elapsed);
  if(list.length>256) list.shift();
  const sorted=[...list].sort((a,b)=>a-b);
  text(kind+'-n',list.length);
  for(const pct of [50,95]) text(kind+'-p'+pct,number(sorted[Math.ceil(sorted.length*pct/100)-1],2));
}
function updateCounters() {
  for(const [k,v] of Object.entries(counters)) text(k,number(v,0));
}
function reportError(message) {
  counters.errors++;updateCounters();text('last-error','最近错误：'+message);
}
async function saveQuote(q) {
  const start=performance.now();
  counters.pending++;updateCounters();
  try {
    const db=await database();
    await new Promise((resolve,reject)=>{
      const tx=db.transaction('quotes','readwrite'),store=tx.objectStore('quotes');
      const get=store.get(q.symbol);
      get.onsuccess=()=>{
        const rows=get.result?.rows || [];
        const item={time:q.source_time,received:q.received_ms,price:q.last_price,name:q.name,payload:q};
        rows.unshift(item);
        store.put({symbol:q.symbol,rows:rows.sort((a,b)=>b.received-a.received).slice(0,8)});
      };
      tx.oncomplete=resolve;
      tx.onabort=()=>reject(tx.error);
    });
    counters.persisted++;recordTime('store',performance.now()-start);
  } catch { reportError('当前浏览器未能保存历史报价'); }
  finally { counters.pending--;updateCounters(); }
}
$('history-button').onclick=async()=>{
  const gen=generation;
  try{
    const db=await database();
    const rows=await new Promise((resolve,reject)=>{
      const request=db.transaction('quotes').objectStore('quotes').get(selected);
      request.onsuccess=()=>resolve(request.result?.rows||[]); request.onerror=()=>reject(request.error);
    });
    if(gen!==generation)return;
    $('history').replaceChildren();
    for(const q of rows){
      const row=$('history').insertRow();
      for(const value of [time(q.time),time(q.received),number(q.price,2),'在线查询',q.payload?.source==='eastmoney-futures'?'东方财富':q.payload?.source==='sina-futures'?'新浪期货':'腾讯行情']) row.insertCell().textContent=value;
    }
    text('history-note',rows.length?'已加载 '+rows.length+' 条本机报价。':'这台设备还没有保存该品种的报价。');
  } catch {if(gen===generation) text('history-note','浏览器暂时无法读取历史报价。')}
};
function cancelPoll() {
  clearTimeout(timer);
  activeRequest?.abort();
}
async function poll(gen) {
  if(gen!==generation || document.hidden)return;
  const controller=new AbortController();
  activeRequest=controller;
  const start=performance.now();
  let retry=true;
  try {
    const q=await QuoteHub.snapshot(selected,controller.signal);
    if(gen!==generation || controller.signal.aborted)return;
    const arrived=performance.now();
    recordTime('parse',arrived-start);
    const fingerprint=JSON.stringify([q.source_time,q.last_price,q.bids,q.asks,q.stats,q.extensions]);
    if(q.source_time>=lastStamp && fingerprint!==lastContent){
      lastStamp=q.source_time;lastContent=fingerprint;
      previousQuote=currentQuote;currentQuote=q;
      if (!futuresPage && q.isIndex) window.MarketResearch?.showNews($('company-news'), '', '');
      draw(q,futuresPage?'分钟报价':q.isIndex?'指数行情':'最新报价');updateQuoteOverview(q,firstVisit);firstVisit=false;
      updateChart(q);updateMinutes(q);tools.update(q,previousQuote,chart.history);
      counters.accepted++;
      void saveQuote(q);
      requestAnimationFrame(()=>requestAnimationFrame(()=>{
        if(gen===generation && !document.hidden)recordTime('e2e',performance.now()-arrived);
      }));
    } else if(minuteMode && !minuteKey) updateMinutes(q);
    text('connection','已连接');text('freshness',Date.now()-Date.parse(q.source_time)>180000?'最近一笔报价':'已获取报价');
    notice(q.source==='eastmoney-futures'?'东方财富 · 国内期货报价，涨跌以昨结算为基准。':futuresPage?(q.instrument.exchange==='SHFE'?'上期所':'中金所')+' · 新浪财经分钟行情 · 每 30 秒查询':'来源：腾讯行情 · 每 3 秒查询一次，价格以行情时间为准。');
    text('status-note','最近查询（北京时间） '+time(q.received_ms));
  } catch(err) {
    if(gen!==generation || controller.signal.aborted)return;
    const missing=err.message==='未找到该证券';
    retry=!missing;
    text('connection',missing?'无此证券':'暂时无法连接');
    text('freshness',missing?'无报价':'查询失败');
    notice(missing?'行情源未找到这个代码，请核对后重新输入。':'暂时无法取得新报价，稍后自动重试。',true);
    reportError(missing?'行情源未找到该证券':err.message);
  } finally {
    if(gen===generation && activeRequest===controller && !controller.signal.aborted && !document.hidden && retry)
      timer=setTimeout(()=>poll(gen),pollInterval);
  }
}
function subscribe(code) {
  if (!futuresPage) {
    const company = /^(?:sh6|sz[03]|bj[489])/i.test(code);
    window.MarketResearch?.showNews($('company-news'), company ? code : '', '');
  }
  if(futuresPage) window.dispatchEvent(new CustomEvent('detail-contract',{detail:code}));
  cancelPoll();generation++;selected=code;currentQuote=null;previousQuote=null;tools.reset();firstVisit=true;lastStamp='';lastContent='';
  $('symbol').value=code.toUpperCase();
  resetMinutes();resetChart(code);
  draw({symbol:code,name:'正在查询'},'等待报价');updateQuoteOverview(null,false);
  $('history').replaceChildren();text('history-note','点击「查询历史」查看已保存的报价。');
  $('history-button').disabled=false;
  text('connection','查询中');text('freshness','等待报价');notice('正在查询 '+code+'…');
  void poll(generation);
}
$('subscribe').addEventListener('submit',async e=>{
  e.preventDefault();
  try{
    const raw=$('symbol').value.trim();
    if(!futuresPage){subscribe(resolveInput(raw));return}
    let id;
    try{id=CffexFeed.instrument(raw).id}catch{id=(await DomesticFutures.resolve(raw))?.symbol}
    if(!id)throw Error('未找到该品种或月份合约');
    subscribe(id);
  }catch(err){notice(err.message,true)}
});
document.addEventListener('visibilitychange',()=>{cancelPoll();if(!document.hidden)void poll(generation)});
window.addEventListener('pagehide',cancelPoll);
window.addEventListener('pageshow',ev=>{if(ev.persisted && !document.hidden){cancelPoll();void poll(generation)}});
chooseChart(new URLSearchParams(location.search).get('view') !== 'daily');updateCounters();
if(QuoteHub.local)text('status-mode','本机 Python 行情服务 · 页面历史另存于本浏览器');
const linkedSymbol = new URLSearchParams(location.search).get('symbol');
window.addEventListener('domestic-contract',e=>{if(futuresPage&&quoteValidSymbol(e.detail))subscribe(e.detail)});
const initialSymbol = quoteValidSymbol(linkedSymbol) ? linkedSymbol : recentQuotes[0]?.symbol;
subscribe(initialSymbol || (futuresPage ? 'CFFEX.' + QuoteHub.frontContract() : 'sz000001'));
})();
