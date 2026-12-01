'use strict';
(() => {
  const host=document.getElementById('assistant');
  let selection='';
  const assistant=QuoteAssistant.mount(host,{getSelection:()=>selection,lookup:QuoteLookup.lookup});
  window.addEventListener('market-selection',event=>{
    if(event.detail!==selection){selection=event.detail;assistant.reset();}
    host.querySelector('input').placeholder='询问 '+selection+'，或输入其他品种名称';
  });
  mountQuoteDock(host);
})();
