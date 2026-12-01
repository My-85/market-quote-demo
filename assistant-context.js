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
    if(!['sma','ema','rsi','cci','anomaly'].includes(request.intent))return q;
    const {bars}=await QuoteHub.history(id,q.source_time,'candles',signal);
    return {...q,analysisBars:bars.filter(b=>b.date+'T15:00:00'<=q.source_time.slice(0,19))};
  }
  return {lookup};
})();
