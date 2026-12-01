'use strict';
window.MarketFrames = (() => {
  const names={'5m':'5分钟','15m':'15分钟','30m':'30分钟','60m':'60分钟',daily:'日线',weekly:'周线',monthly:'月线'};
  const codes={'5m':5,'15m':15,'30m':30,'60m':60,daily:101,weekly:102,monthly:103};
  let serial=0;
  const cache=new Map();
  function scriptData(urlFor,signal){
    const key='__marketBars'+(++serial);
    return new Promise((resolve,reject)=>{
      const tag=document.createElement('script');
      const abort=()=>finish(signal.reason || Error('已取消'));
      const timer=setTimeout(()=>finish(Error('K线源超时')),9000);
      function finish(error){
        const value=window[key];delete window[key];clearTimeout(timer);tag.remove();
        tag.onload=tag.onerror=null;signal?.removeEventListener('abort',abort);
        if(error)reject(error);else resolve(value);
      }
      if(signal?.aborted){abort();return;}
      Object.defineProperty(window,key,{value:undefined,writable:true,configurable:true});
      signal?.addEventListener('abort',abort,{once:true});
      tag.onload=()=>finish();tag.onerror=()=>finish(Error('K线源暂不可用'));tag.src=urlFor(key);document.head.append(tag);
    });
  }
  function combine(rows,frame){
    const periods=new Map();
    for(const b of rows){
      const date=new Date(b.date+'T12:00:00Z');
      date.setUTCDate(date.getUTCDate()-(date.getUTCDay()+6)%7);
      const key=frame==='weekly'?date.toISOString().slice(0,10):b.date.slice(0,7);
      const prior=periods.get(key);
      if(!prior)periods.set(key,{...b});
      else{prior.high=Math.max(prior.high,b.high);prior.low=Math.min(prior.low,b.low);prior.close=b.close;prior.date=b.date;prior.volume=prior.volume==null||b.volume==null?null:prior.volume+b.volume;}
    }
    return [...periods.values()];
  }
  async function primary(id,frame,row,signal){
    const equity=!row, intraday=frame.endsWith('m');
    if(equity&&!intraday){
      const type={daily:'day',weekly:'week',monthly:'month'}[frame];
      const raw=await scriptData(k=>'https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param='+id+','+type+',,,320,&_var='+k,signal);
      return raw.data[id][type].map(([date,o,c,h,l,v])=>({date,open:Number(o),close:Number(c),high:Number(h),low:Number(l),volume:tencentQuantity(v)}));
    }
    let code=row?.contract;
    if(row?.exchange==='郑商所')code=code.replace(/^(\D+)(\d)(\d\d)$/,(all,p,y,m)=>{
      const base=Number(row.date.slice(0,4)), year=base+((Number(y)-base%10+10)%10);
      return p+String(year).slice(2)+m;
    });
    const raw=await scriptData(k=>equity?'https://quotes.sina.cn/cn/api/jsonp_v2.php/var%20'+k+'=/CN_MarketDataService.getKLineData?symbol='+id+'&scale='+codes[frame]+'&ma=no&datalen=320':
      'https://stock2.finance.sina.com.cn/futures/api/jsonp.php/var%20'+k+'=/InnerFuturesNewService.'+(intraday?'getFewMinLine':'getDailyKLine')+'?symbol='+encodeURIComponent(code)+(intraday?'&type='+codes[frame]:''),signal);
    const rows=raw.map(b=>({date:String(b.d??b.day).slice(0,intraday?16:10),open:tencentPrice(b.o??b.open),close:tencentPrice(b.c??b.close),high:tencentPrice(b.h??b.high),low:tencentPrice(b.l??b.low),volume:tencentQuantity(b.v??b.volume)}))
      .filter(b=>b.open>0&&b.close>0&&b.low>0&&b.high>=Math.max(b.open,b.close)&&b.low<=Math.min(b.open,b.close)).sort((a,b)=>a.date.localeCompare(b.date));
    if(row && !intraday && row.date>= (rows.at(-1)?.date||'') && row.low>0 && row.high>=Math.max(row.price,row.open) && row.low<=Math.min(row.price,row.open)){
      if(rows.at(-1)?.date===row.date)rows.pop();
      rows.push({date:row.date,open:row.open,close:row.price,high:row.high,low:row.low,volume:row.volume});
    }
    return frame==='weekly'||frame==='monthly'?combine(rows,frame):rows;
  }
  async function load(id,frame,signal){
    if(!codes[frame])throw Error('暂不支持该K线周期');
    const key=id+'/'+frame,saved=cache.get(key);
    if(saved&&Date.now()-saved.time<20000)return saved.bars;
    const equity=/^(sh|sz|bj)\d{6}$/.test(id);
    const row=equity?null:await DomesticFutures.resolve(id);
    const secid=equity?(id.startsWith('sh')?'1.':'0.')+id.slice(2):row?.secid;
    if(!secid)throw Error('找不到合约');
    let bars;
    try{bars=await primary(id,frame,row,signal);if(!bars.length)throw Error('无K线');}
    catch(e){if(signal?.aborted)throw e;bars=(await DomesticFutures.history(secid,'candles',signal,codes[frame])).bars;}
    const unique=new Map();
    for(const b of bars){
      if(!/^\d{4}-\d{2}-\d{2}(?: \d{2}:\d{2})?$/.test(b.date)||![b.open,b.close,b.high,b.low].every(Number.isFinite)||
        b.low<=0||b.low>Math.min(b.open,b.close)||b.high<Math.max(b.open,b.close))continue;
      unique.set(b.date,b);
    }
    bars=[...unique.values()].sort((a,b)=>a.date.localeCompare(b.date));
    if(!bars.length)throw Error('行情源暂缺这个周期的K线');
    cache.set(key,{time:Date.now(),bars});if(cache.size>96)cache.delete(cache.keys().next().value);
    return bars;
  }
  function describe(q,request,bars,askedLong,allClosed=false){
    const {intent,timeframe='daily'}=request, kind=intent.toUpperCase(), n=request.period??({RSI:14,CCI:20,SMA:5,EMA:12,MACD:12})[kind];
    const series=IndicatorSeries.compute(bars,kind,n),last=bars.length-1;
    const name=names[timeframe]||'4小时',parameters=kind==='MACD'?'12,26,9':String(n);
    const label=name+' '+kind+'（'+parameters+'）';
    if(!series[last])throw Error(label+' 数据不足或无波动，无法计算。当前有 '+bars.length+' 根K线。');
    const format=v=>Object.entries(v).map(([k,x])=>(kind==='MACD'?k+' ':'')+x.toFixed(2)).join('，');
    const source=q.source_time.replace('T',' ').slice(0,16), end=bars[last].date;
    const closeTime=/^EM\.8\./.test(q.symbol)?'15:15':'15:00';
    const closed=allClosed || (timeframe==='daily' && (end<source.slice(0,10)||end===source.slice(0,10)&&source.slice(11)>=closeTime))
      || (timeframe.endsWith('m') && end<source);
    const completed=closed?last:last-1;
    const lines=[q.name+'（'+q.symbol+'）'];
    if(!closed)lines.push('最新周期 '+label+' '+format(series[last])+' · K线标记 '+end+'（可能更新）');
    if(series[completed])lines.push('已收盘'+label+' '+format(series[completed])+' · '+bars[completed].date);
    if(askedLong){
      const previous=series[completed-1],current=series[completed];
      if(!current||!previous){lines.push('尚无两根带有效指标的已收盘K线，无法判断做多条件。');return lines.join('\n');}
      const rules={MACD:'DIF 向上穿过 DEA',RSI:'RSI 向上穿过 30',CCI:'CCI 向上穿过 −100',SMA:'收盘价向上穿过简单均线',EMA:'收盘价向上穿过指数均线'};
      const diff=(v,i)=>kind==='MACD'?v.DIF-v.DEA:kind==='RSI'?v.RSI-30:kind==='CCI'?v.CCI+100:bars[i].close-v[kind];
      const a=diff(previous,completed-1),b=diff(current,completed);
      lines.push('做多观察条件：'+rules[kind]+'。'+bars[completed].date+' 这根收盘K线'+(a<=0&&b>0?'触发了该信号。':b>0?'已在阈值上方，本根没有新上穿。':'没有触发该信号。')+' 单项信号不足以决定实盘入场。');
    }
    return lines.join('\n');
  }
  return {load,names,describe};
})();
