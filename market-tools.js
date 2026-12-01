'use strict';
window.MarketTools = function (host,assistantHost,getCurrent,lookup) {
  const assistant = QuoteAssistant.mount(assistantHost,{getCurrent,lookup});
  let viewed=null, nextCheck=0, generation=0;
  const saved=host.querySelector('[data-saved-alerts]');
  async function showSaved(symbol){
    if(!QuoteHub.local || Date.now()<nextCheck)return;
    const version=generation;
    nextCheck=Date.now()+30000;
    try{
      const response=await fetch('/api/monitor/'+encodeURIComponent(symbol),{cache:'no-store'});
      if(!response.ok)throw Error();
      const {alerts}=await response.json();
      if(viewed!==symbol||version!==generation)return;
      const recent=alerts[0];
      saved.textContent=recent?'后台最近警报：'+recent.time.slice(0,16).replace('T',' ')+' '+(recent.side==='up70'?'超买':'超卖')+'，RSI '+recent.value.toFixed(2):'后台尚无已记录的警报。';
    }catch{if(viewed===symbol&&version===generation)saved.textContent='暂时无法读取后台警报。'}
  }
  function reset(){
    viewed=null;nextCheck=0;generation++;saved.textContent='';
    assistant.reset();host.querySelector('[data-rsi]').textContent='—';
    host.querySelector('[data-zone]').textContent='等待读取已收盘行情';
    host.querySelector('[data-cross]').textContent='';
    host.querySelector('[data-alert]').textContent='';
    if(window.AnomalyPanel)window.AnomalyPanel.reset();
  }
  const transient=new Map();
  function update(q,prev,bars){
    viewed=q.symbol;
    if(window.AnomalyPanel)window.AnomalyPanel.update(q,bars);
    host.hidden=q.source==='eastmoney-futures';
    if(host.hidden){assistant.update(q,prev,bars.filter(b=>b.date+'T15:00:00'<=q.source_time.slice(0,19)));return}
    showSaved(q.symbol);
    const gold=q.instrument.exchange==='SHFE';
    host.querySelector('p.muted').textContent=gold?'Wilder RSI（14）。每 16 根完整的 15 分钟线组成一根 4 小时线，休市时间跳过。进入超买或超卖区间时提醒。':'Wilder RSI（14）。北京时间 15:00 收盘确认，首次进入 70 及以上或 30 及以下时提醒。';
    const result=gold?MarketSignals.evaluateCompleted(q.fourHours||[],14):MarketSignals.evaluate(bars,q.source_time,14);
    const recent=result.signals.at(-1);
    q.rsi=result.value;q.rsi_time=result.barTime;
    const names={overbought:'超买',oversold:'超卖',neutral:'中性',warming:'历史数据不足'};
    host.querySelector('[data-rsi]').textContent=result.value==null?'—':result.value.toFixed(2);
    host.querySelector('[data-zone]').textContent=names[result.zone]+(result.barTime?' · '+result.barTime.slice(0,16).replace('T',' '):'');
    host.querySelector('[data-cross]').textContent=recent?'最近历史触发：'+recent.time.slice(0,16).replace('T',' ')+' 进入'+names[recent.side]+'，RSI '+recent.previous.toFixed(2)+' → '+recent.value.toFixed(2):'当前历史窗口内无跨越记录。';
    if(result.barTime && result.value!=null){
      const key='rsi14-4h-v1/'+q.symbol;
      let seen=transient.get(key);try{seen=localStorage.getItem(key)||seen}catch{}
      if(!seen||seen<result.barTime){
        const fresh=result.signals.filter(e=>seen?e.time>seen:e.time===result.barTime);
        transient.set(key,result.barTime);try{localStorage.setItem(key,result.barTime)}catch{}
        if(fresh.length){
          host.querySelector('[data-alert]').textContent=fresh.map(e=>'警报：'+q.name+' '+e.time.slice(0,16).replace('T',' ')+' 进入'+names[e.side]+'，RSI '+e.value.toFixed(2)).join('；');
          fresh.forEach(e=>window.dispatchEvent(new CustomEvent('market:rsi-alert',{detail:{instrument:q.instrument,...e}})));
        }
      }
    }
    const closed=bars.filter(b=>b.date+'T15:00:00'<=q.source_time.slice(0,19));
    assistant.update(q,prev,closed);
  }
  return {reset,update};
};