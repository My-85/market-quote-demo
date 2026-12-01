/* One upstream sampler for all visible heatmaps in the same browser profile. */
'use strict';
importScripts('tencent.js','heatmap-live.js?v=worker-3');
const clients=new Set(), latest=new Map();
const lifecycle={visibilityState:'visible',addEventListener(){},removeEventListener(){}};
let stop=null,status=null,pending=[],universe=[],day='';
const seeds=new Map();
function send(client,quotes){
  client.port.postMessage({quotes,status});
}
function reconcile(){
  const visible=[...clients].some(c=>c.visible);
  if(!visible && stop){stop();stop=null;}
  if(!visible || stop || !universe.length)return;
  stop=startHeatmapFeed(universe,quotes=>{
    pending=[];
    for(const quote of quotes){
      const previous=latest.get(quote.id);
      if(previous && previous.stamp>quote.stamp)continue;
      if(previous && Object.keys(quote).every(k=>previous[k]===quote[k]))continue;
      latest.set(quote.id,quote);pending.push(quote);seeds.get(quote.id).stamp=quote.stamp;
    }
  },round=>{
    status=round;
    for(const c of clients)if(c.visible)send(c,pending);
    pending=[];
  },day,lifecycle);
}
function attach(port){
  const client={port,visible:false,seen:Date.now()};
  clients.add(client);
  port.onmessage=({data})=>{
    client.seen=Date.now();clients.add(client);
    if(data.type==='close'){clients.delete(client);port.close?.();reconcile();return;}
    if(data.type==='ping'){if(!client.visible){client.visible=true;if(status)send(client,[...latest.values()]);reconcile();}return;}
    if(data.type==='init' && !universe.length){universe=data.rows;day=data.day;for(const row of universe)seeds.set(row.id,row);}
    client.visible=!!data.visible;
    if(client.visible && status)send(client,[...latest.values()]);
    reconcile();
  };
  port.start?.();
}
if('onconnect' in self)self.onconnect=event=>attach(event.ports[0]);
else attach(self);
setInterval(()=>{
  for(const c of clients)if(Date.now()-c.seen>120000){c.visible=false;clients.delete(c);}
  reconcile();
},60000);
