'use strict';
// Consumers request the same instrument model irrespective of the upstream protocol.
window.QuoteHub = (() => {
  const providers = [];
  const local = location.pathname.startsWith('/markets/');
  const data = new Map(), names = new Map(Object.entries({
    平安银行:'sz000001',浦发银行:'sh600000',贵州茅台:'sh600519',宁德时代:'sz300750',
    中证500:'sh000905',厦门港务:'sz000905',三峡能源:'sh600905',上证指数:'sh000001'
  }));
  function register(provider){providers.push(provider)}
  function source(id){const p=providers.find(p=>p.matches(id));if(!p)throw Error('没有适用的行情源');return p}
  register({
    matches:id=>/^(sh|sz|bj)\d{6}$/.test(id),
    async load(id,signal){return {quote:await getQuote(id,signal)}},
    async history(id,stamp,kind,signal){
      return json('/api/'+kind+'/'+id+'?asof='+encodeURIComponent(stamp),signal);
    }
  });
  register({
    matches:id=>/^(?:CFFEX\.(?:IF|IH|IC|IM)|SHFE\.AU)\d{4}$/.test(id),
    load:(id,signal)=>CffexFeed.load(id,signal),
    async history(id,stamp,kind){
      const item=data.get(id);
      if(!item||item.quote.source_time!==stamp)throw Error('等待合约历史');
      return kind==='candles'?{bars:item.bars}:{points:item.minutes};
    }
  });
  async function localJSON(path,signal){
    const res=await fetch(path,{signal,cache:'no-store'});if(!res.ok)throw Error('本机行情服务 '+res.status);
    return res.json();
  }
  function normalize(q) {
    const inst=q.instrument||{id:q.symbol,code:q.symbol.slice(2),exchange:{sh:'XSHG',sz:'XSHE',bj:'BSE'}[q.symbol.slice(0,2)],asset_type:q.isIndex?'index':'stock',name:q.name,unit:q.isIndex?'点':'元',currency:'CNY',quantity_unit:q.qty_unit};
    return {...q,last_price:q.last_price==null?null:Number(q.last_price),instrument:inst,schema_version:1,
      source:q.source||'tencent',extensions:q.extensions||{},isIndex:inst.asset_type==='index',
      bids:q.bids.map(numericLevel),asks:q.asks.map(numericLevel)};
  }
  function numericLevel(l){return {price:l.price==null?null:Number(l.price),qty:l.qty==null?null:Number(l.qty)}}
  const goldHistory = new Map();
  async function snapshot(id,signal){
    if(id.startsWith('EM.'))return DomesticFutures.snapshot(id);
    const item=local?{quote:await localJSON('/api/quote/'+encodeURIComponent(id),signal)}:await source(id).load(id,signal);
    if(!item.quote?.source_time)throw Error('行情源暂无带时间的报价');
    item.quote=normalize(item.quote);
    if(id.startsWith('SHFE.')){
      const slot=Math.floor(Date.parse(item.quote.source_time)/60000);
      let saved=goldHistory.get(id);
      if(saved?.slot!==slot){
        try{
          const bars=local?await localJSON('/api/four-hour/'+id,signal):
            goldFourHours(await CffexFeed.quarters(id,signal||new AbortController().signal),item.quote.source_time);
          saved={bars,slot};goldHistory.set(id,saved);
        }catch(e){if(signal?.aborted)throw e;}
      }
      item.quote.fourHours=saved?.bars||[];
    }
    data.set(id,item);names.set(item.quote.name,id);return item.quote;
  }
  async function history(id,stamp,kind,signal){
    if(id.startsWith('EM.'))return DomesticFutures.history(id,kind,signal);
    if(local)return localJSON('/api/'+kind+'/'+encodeURIComponent(id)+'?asof='+encodeURIComponent(stamp),signal);
    if(kind!=='candles'||!/^(sh|sz|bj)\d{6}$/.test(id))return source(id).history(id,stamp,kind,signal);
    try {
      return await source(id).history(id,stamp,kind,signal);
    } catch(error) {
      if(signal?.aborted)throw error;
      try {
        const secid=(id.startsWith('sh')?'1.':'0.')+id.slice(2);
        const result=await DomesticFutures.history(secid,'candles',signal?AbortSignal.any([signal,AbortSignal.timeout(6500)]):AbortSignal.timeout(6500));
        const bars=result.bars.filter(b=>b.date<=stamp.slice(0,10)&&b.low>0&&b.high>=Math.max(b.open,b.close)&&b.low<=Math.min(b.open,b.close));
        if(!bars.length)throw Error('暂无可用日线');
        return {bars};
      }catch(error){
        if(signal?.aborted)throw error;
        return QuoteLookup.archivedDaily(id,stamp,signal);
      }
    }
  }
  function frontContract(){
    const now=new Date(Date.now()+8*3600000);
    let y=now.getUTCFullYear(),m=now.getUTCMonth();
    const firstDow=new Date(Date.UTC(y,m,1)).getUTCDay(),thirdFri=15+(5-firstDow+7)%7;
    if(now.getUTCDate()>=thirdFri){m++;if(m===12){y++;m=0}}
    return 'IF'+String(y).slice(-2)+String(m+1).padStart(2,'0');
  }
  return {register,snapshot,history,frontContract,local,names};
})();