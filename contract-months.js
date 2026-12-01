'use strict';
(() => {
  const select=document.getElementById('months');
  let generation=0;
  window.addEventListener('detail-contract',async({detail:id})=>{
    const token=++generation;select.parentElement.hidden=true;
    try{
      const data=await DomesticFutures.load();
      const active=data.all.find(r=>r.symbol===id);
      if(!active||token!==generation)return;
      const months=data.groups.get(active.id).slice().sort((a,b)=>a.contract.localeCompare(b.contract));
      select.replaceChildren(...months.map(m=>new Option(m.contract,m.symbol)));
      select.value=id;select.parentElement.hidden=false;
    }catch{}
  });
  select.onchange=()=>location.assign('./futures.html?symbol='+encodeURIComponent(select.value)+'&view=daily');
})();
