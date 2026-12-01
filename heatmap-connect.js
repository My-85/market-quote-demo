function connectHeatmapFeed(rows,onBatch,onStatus,day){
  const seed=rows.map(({id,stamp})=>({id,stamp}));
  let channel,worker,stream,timeout,heartbeat,mainStop,transport='',pageHidden=false;
  const visible=()=>!pageHidden && document.visibilityState!=='hidden';
  function apply(packet){
    if(packet.quotes?.length)onBatch(packet.quotes);
    if(packet.status)onStatus(packet.status);
  }
  function close(){
    clearTimeout(timeout);timeout=0;clearInterval(heartbeat);
    stream?.close();stream=null;
    if(channel){
      channel.postMessage({type:'close'});channel.close?.();
      channel=null;
    }
    if(worker && typeof Worker!=="undefined" && worker instanceof Worker)worker.terminate();
    worker=null;
    mainStop?.();mainStop=null;
  }
  function direct(){
    close();transport='direct';mainStop=startHeatmapFeed(rows,onBatch,onStatus,day);
  }
  function startWorker(){
    close();transport='worker';
    try{
      const url=new URL('heatmap-worker.js?v=fanout-1',document.baseURI);
      try{worker=new SharedWorker(url,{name:'market-heatmap-v1'});channel=worker.port;}
      catch(_){worker=new Worker(url);channel=worker;}
      worker.onerror=()=>{if(transport==='worker')direct();};
      channel.onmessage=e=>apply(e.data);channel.start?.();
      channel.postMessage({type:'init',rows:seed,day,visible:visible()});
      heartbeat=setInterval(()=>{if(visible())channel?.postMessage({type:'ping'});},20000);
    }catch(_){direct();}
  }
  function openStream(){
    transport='sse';
    if(!visible())return;
    stream=new EventSource(streamURL);
    const recover=()=>{clearTimeout(timeout);timeout=setTimeout(startWorker,15000);};
    for(const type of ['snapshot','delta'])stream.addEventListener(type,e=>{
      try{apply(JSON.parse(e.data));clearTimeout(timeout);timeout=0;}
      catch(_){startWorker();}
    });
    stream.onerror=()=>{if(!timeout)recover();};
    stream.onopen=recover;
    recover();
  }
  function visibility(){
    if(transport==='sse'){close();openStream();}
    else if(channel)channel.postMessage({type:'visibility',visible:visible()});
  }
  const hide=()=>{pageHidden=true;close();};
  const streamURL=document.querySelector('meta[name=heatmap-stream]')?.content ||
    (location.pathname.startsWith('/markets/')?'/api/heatmap/stream':'');
  function start(){
    if(streamURL && typeof EventSource==='function')openStream();
    else startWorker();
  }
  const show=e=>{if(e.persisted){pageHidden=false;start();}};
  document.addEventListener('visibilitychange',visibility);
  window.addEventListener('pagehide',hide);window.addEventListener('pageshow',show);
  start();
  return ()=>{close();document.removeEventListener('visibilitychange',visibility);
    window.removeEventListener('pagehide',hide);window.removeEventListener('pageshow',show);};
}
