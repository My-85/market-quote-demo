'use strict';
(() => {
  const root=document.getElementById('futures-board');
  const status=document.createElement('p'),refresh=document.createElement('button'),
    view=document.createElement('div');
  refresh.textContent='刷新市场';status.setAttribute('role','status');
  root.replaceChildren(status,refresh,view);
  let ui,data,busy=false;
  function openContract(row){
    location.assign('./futures.html?symbol='+encodeURIComponent(row.symbol)+'&view=daily');
  }
  async function update(force){
    if(busy)return;
    busy=true;refresh.disabled=true;
    try{
      status.textContent=data?'正在更新行情…':'正在读取国内期货合约…';
      data=await DomesticFutures.load(force);
      if(!ui)ui=mountFuturesUniverse(view,data,openContract);else ui.setData(data);
      const exchanges=new Set(data.rows.map(r=>r.exchange)),sectors=new Set(data.rows.map(r=>r.sector));
      status.textContent=(data.archived?'上游暂不可用 · 最近完整快照 · ':'东方财富 · ')+exchanges.size+' 个交易场所 · '+sectors.size+' 个板块 · '+data.all.length+' 份月份合约 · 最近报价 '+data.asof.slice(0,19).replace('T',' ');
    }catch(e){status.textContent=(data?'暂保留上次行情。':'')+'行情暂不可用，正在等待重试。';}
    finally{refresh.disabled=false;busy=false;}
  }
  refresh.onclick=()=>update(true);update(false);
  setInterval(()=>{if(!document.hidden)update(false)},60000);
})();
