'use strict';
window.QuoteLookup = (() => {
  let catalog;
  async function stocks() {
    if (!window.marketSnapshot && !catalog) {
      catalog = new Promise((resolve,reject)=>{
        const script=document.createElement('script');
        script.src='./market-universe.js';
        script.onload=resolve;
        script.onerror=()=>{catalog=null;reject(Error('股票名称表暂不可用，请输入代码'));};
        document.head.append(script);
      });
    }
    await catalog;
    return window.marketSnapshot?.rows || [];
  }
  async function identify(target) {
    const name=target.trim();
    if (name === '创业板指' || name === '创业板指数') return 'sz399006';
    const known=QuoteHub.names.get(name);
    if(known)return known;
    const digits=/^(?:(SH|SZ|BJ)\.?)?(\d{6})(?:\.?(SH|SZ|BJ))?$/i.exec(name);
    if(digits && !(digits[1] && digits[3])){
      const market=digits[1] || digits[3] || (/^6/.test(digits[2])?'sh':/^[489]/.test(digits[2])?'bj':'sz');
      return market.toLowerCase()+digits[2];
    }
    if(/^(?:CFFEX\.|SHFE\.)?(?:IF|IH|IC|IM|AU)\d{4}$/i.test(name))return CffexFeed.instrument(name).id;
    if(window.DomesticFutures && (document.getElementById('futures-board') || document.body.classList.contains('futures'))){
      const future=await DomesticFutures.resolve(name);
      if(future)return future.symbol;
    }
    const equity=(await stocks()).find(row=>row[1]===name);
    if(equity)return equity[0];
    const contract=await DomesticFutures.resolve(name);
    if(contract)return contract.symbol;
    throw Error('找不到「'+name+'」，请核对名称或输入完整代码。');
  }
  async function lookup(target, request, signal) {
    const id=await identify(target);
    const timeout=AbortSignal.timeout(22000);
    signal=signal?AbortSignal.any([signal,timeout]):timeout;
    const overview=document.getElementById('futures-board') || document.getElementById('map');
    const fields=overview ? ['price','change','amount_change','volume','interest','bid','ask','book','top'] : ['bid','ask','book','top'];
    if(fields.includes(request.intent) && !/^(sh|sz|bj)\d{6}$/.test(id))
      return DomesticFutures.snapshot(id);
    const q=await QuoteHub.snapshot(id,signal);
    if(request.intent!=='anomaly' && request.timeframe!=='4h' && !(request.intent==='rsi'&&!request.timeframe))return q;
    const {bars,warning}=await QuoteHub.history(id,q.source_time,'candles',signal);
    return {...q,archivedDaily:Boolean(warning),analysisBars:bars.filter(b=>b.date+'T15:00:00'<=q.source_time.slice(0,19))};
  }
  async function archivedDaily(id,stamp,signal){
    const stock=(await stocks()).find(row=>row[0]===id);
    if(!stock)throw Error('缺少该证券的历史日线。');
    const res=await fetch('./preview/'+encodeURIComponent(stock[2])+'.json',{signal});
    if(!res.ok)throw Error('暂时无法读取历史日线。');
    const pack=await res.json(),values=pack.stocks[id]||[],bars=[];
    for(let i=0;i<values.length;i+=5){
      const date=pack.dates[values[i]];
      if(date<=stamp.slice(0,10))bars.push({date,open:values[i+1],high:values[i+2],low:values[i+3],close:values[i+4]});
    }
    if(!bars.length)throw Error('该证券缺少可用日线。');
    return {bars,warning:'采用已存日线，截至 '+bars.at(-1).date};
  }
  return {lookup,archivedDaily};
})();
