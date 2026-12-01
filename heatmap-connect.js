function connectHeatmapFeed(rows,onBatch,onStatus,day){
  const seed=rows.map(({id,stamp})=>({id,stamp}));
  let channel,worker,stream,timeout,retry,heartbeat,mainStop,pageHidden=false;
  const visible=()=>!pageHidden && document.visibilityState!=='hidden';
  function apply(packet){
    if(packet.quotes?.length)onBatch(packet.quotes);
    if(packet.status)onStatus(packet.status);
  }
  function stopWorker(){
    clearInterval(heartbeat);
    if(channel){
      channel.postMessage({type:'close'});channel.close?.();
      channel=null;
    }
    if(worker && typeof Worker!=="undefined" && worker instanceof Worker)worker.terminate();
    worker=null;
    mainStop?.();mainStop=null;
  }
  function direct(){
    stopWorker();mainStop=startHeatmapFeed(rows,onBatch,onStatus,day);
  }
  function startWorker(){
    if(channel || mainStop || !visible())return;
    try{
      const url=new URL('heatmap-worker.js?v=fanout-1',document.baseURI);
      try{worker=new SharedWorker(url,{name:'market-heatmap-v1'});channel=worker.port;}
      catch(_){worker=new Worker(url);channel=worker;}
      const current=channel;
      worker.onerror=()=>{if(current===channel)direct();};
      channel.onmessage=e=>{if(current===channel)apply(e.data);};channel.start?.();
      channel.postMessage({type:'init',rows:seed,day,visible:visible()});
      heartbeat=setInterval(()=>{if(visible())channel?.postMessage({type:'ping'});},20000);
    }catch(_){direct();}
  }
  function close(){
    clearTimeout(timeout);timeout=0;clearTimeout(retry);
    stream?.close();stream=null;stopWorker();
  }
  function openStream(){
    if(!visible())return;
    const source=new EventSource(streamURL);
    stream=source;
    // Keep sampling locally while a sleeping host wakes. Switch back on usable data.
    function armFallback(delay){
      clearTimeout(timeout);
      timeout=setTimeout(()=>{timeout=0;if(source===stream)startWorker();},delay);
    }
    for(const type of ['snapshot','delta'])source.addEventListener(type,e=>{
      if(source!==stream)return;
      try{
        const packet=JSON.parse(e.data);
        if(!(packet.status?.received>0)){startWorker();return;}
        stopWorker();apply(packet);
        armFallback(95000); // Off-hours rounds can be a minute apart.
      }catch(_){startWorker();}
    });
    source.onerror=()=>{
      if(source!==stream)return;
      startWorker();
      if(source.readyState===EventSource.CLOSED){
        clearTimeout(retry);
        retry=setTimeout(()=>{if(source===stream){source.close();openStream();}},60000);
      }
    };
    armFallback(2500);
  }
  function visibility(){
    if(streamURL && typeof EventSource==='function'){close();if(visible())openStream();}
    else if(channel)channel.postMessage({type:'visibility',visible:visible()});
    else if(visible() && !mainStop)startWorker();
  }
  const hide=()=>{pageHidden=true;close();};
  const publicBoard=location.origin==='https://my-85.github.io' &&
    location.pathname.startsWith('/market-quote-demo/');
  const defaultStream=publicBoard?'https://my85-market-quote-relay.onrender.com/api/heatmap/stream':
    location.pathname.startsWith('/markets/')?'/api/heatmap/stream':'';
  const streamURL=document.querySelector('meta[name=heatmap-stream]')?.content || defaultStream;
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
