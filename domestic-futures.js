'use strict';
window.DomesticFutures = (() => {
  const exchanges={8:'中金所',113:'上期所',114:'大商所',115:'郑商所',142:'上期能源',225:'广期所'};
  const securities={IF:'沪深300股指',IH:'上证50股指',IC:'中证500股指',IM:'中证1000股指',T:'十年期国债',TL:'三十年期国债',TF:'五年期国债',TS:'二年期国债'};
  const sectors={
    股指:'IF IH IC IM',国债:'T TL TF TS',贵金属:'AU AG PT PD',有色金属:'CU AL ZN PB NI SN BC AO AD LC LI',
    黑色建材:'RB HC SS WR I J JM SF SM FG',能源:'SC FU LU BU PG ZC',化工橡胶:'RU NR BR MA TA EG EB PP V L BZ PL PR PX PF SA UR SH',
    油脂油料:'A B M Y P OI RM RS PK SO',谷物及制品:'C CS RR RI JR LR WH PM',软商品:'CF CY SR AP CJ',
    畜牧:'LH JD',林纸:'SP OP FB BB LG',新能源材料:'SI PS',航运:'EC'
  };
  const sectorOf=new Map(Object.entries(sectors).flatMap(([s,list])=>list.split(' ').map(p=>[p,s])));
  const num=v=>v==null||v===''||v==='-'||!Number.isFinite(Number(v))?null:Number(v);
  const day=v=>String(v).replace(/^(\d{4})(\d{2})(\d{2})$/,'$1-$2-$3');
  const stamp=v=>new Date((v+28800)*1000).toISOString().slice(0,19)+'+08:00';
  let cache, flight, updated=0;
  const cffexNames = {沪深:'IF',上证:'IH',中证500股指:'IC',中证1000股指:'IM',五债:'TF',十债:'T',二债:'TS',三十债:'TL'};
  function normalize(row) {
    if (row.f13 !== undefined) return row;
    let name = row.name;
    if (row.sc === 8) {
      const match = /^(.*?)(\d{4})$/.exec(name);
      if (match && cffexNames[match[1]]) name = cffexNames[match[1]] + match[2];
    }
    return {f13:row.sc, f12:row.dm, f14:name, f124:row.utime, sessionEnd:row.spsj,
      f2:row.p, f28:row.zjsj, f5:row.vol, f6:row.cje, f108:row.ccl, f15:row.h,
      f16:row.l, f17:row.o, f18:row.qrspj, depthPrices:row.mmpjg, depthLots:row.mmpl};
  }
  function parse(r){
    const code=r.f13===8?r.f14:r.f12;
    const match=/^([a-z]+)(\d{3,4})(F?)$/i.exec(code);
    if(!match||!/^(0[1-9]|1[0-2])$/.test(match[2].slice(-2)))return null;
    const product=match[1].toUpperCase()+match[3].toUpperCase(),contract=code.toUpperCase();
    const source=num(r.f124), date=source>0?stamp(num(r.sessionEnd)>0?num(r.sessionEnd):source).slice(0,10):null,price=num(r.f2),prevSettlement=num(r.f28);
    if(!/^\d{4}-\d{2}-\d{2}$/.test(date))return null;
    const realPrice=price>0?price:null;
    const id=r.f13+'.'+product;
    const symbol=securities[product]&&['IF','IH','IC','IM'].includes(product)?'CFFEX.'+contract:
      product==='AU'?'SHFE.'+contract:'EM.'+r.f13+'.'+r.f12;
    return {id,product,contract,symbol,secid:r.f13+'.'+r.f12,exchange:exchanges[r.f13],sector:sectorOf.get(match[1].toUpperCase())||'其他品种',
      name:securities[product]||r.f14.replace(/\d{3,4}$/,''),date,price:realPrice,prevSettlement,
      pct:realPrice!==null&&prevSettlement>0?(realPrice/prevSettlement-1)*100:null,
      volume:num(r.f5),amount:num(r.f6),interest:num(r.f108),sourceTime:source>0?stamp(source):null,
      depthPrices:r.depthPrices,depthLots:r.depthLots,open:num(r.f17),high:num(r.f15),low:num(r.f16),prev:num(r.f18)};
  }
  async function fetchRows(){
    if(location.pathname.startsWith('/markets/')){
      const response=await fetch('/api/futures-market',{signal:AbortSignal.timeout(25000)});
      if(!response.ok)throw Error('合约行情暂不可用');
      return response.json();
    }
    return ChartRelay.getJSON('/api/chart/futures-market', null, null, 25000);
  }
  async function full(){
    let raw,archived=false;
    try {
      raw=(await fetchRows()).map(normalize);
      try{localStorage.setItem('cn-futures-full-v1',JSON.stringify(raw))}catch{}
    }catch{
      archived=true;
      try{raw=JSON.parse(localStorage.getItem('cn-futures-full-v1'))}catch{}
      if(!Array.isArray(raw)||!raw.length){
        const reply=await fetch('./domestic-futures-latest.json');
        if(!reply.ok)throw Error('无法读取最近完整行情');
        raw=await reply.json();
      }
    }
    const all=raw.map(normalize).map(parse).filter(Boolean),date=all.reduce((a,x)=>a>x.date?a:x.date,'');
    const groups=new Map();
    for(const item of all){if(!groups.has(item.id))groups.set(item.id,[]);groups.get(item.id).push(item);}
    const rows=[];
    for(const contracts of groups.values()){
      const latest=contracts.reduce((d,r)=>r.date>d?r.date:d,'');
      const active=contracts.filter(r=>r.date===latest);
      if(!active.length)continue;
      active.sort((a,b)=>(b.interest??-1)-(a.interest??-1)||(b.amount??-1)-(a.amount??-1)||a.contract.localeCompare(b.contract));
      rows.push(active[0]);
    }
    const asof=all.reduce((a,r)=>a>(r.sourceTime||'')?a:r.sourceTime||'', '');
    return {date,rows,groups,all,archived,asof};
  }
  async function load(force=false){
    if(!force&&cache&&Date.now()-updated<60000)return cache;
    if(!flight)flight=full().then(x=>{cache=x;updated=Date.now();return x}).finally(()=>flight=null);
    return flight;
  }
  async function resolve(target){
    const u=await load(),t=target.trim().toUpperCase();
    return u.rows.find(r=>r.name.toUpperCase()===t||r.product===t)||
      u.all.find(r=>r.contract===t||(r.name+r.contract.match(/\d.*$/)?.[0]).toUpperCase()===t||r.symbol.toUpperCase()===t||r.secid.toUpperCase()===t);
  }
  async function history(id,kind,signal,klt=101){
    const secid=id.replace(/^EM\./,'');
    if(kind==='candles'){
      const d=await ChartRelay.getJSON('/api/chart/eastmoney/kline',{secid,klt,lmt:320,fqt:0,end:'20500101'},signal,15000);
      return {bars:(d.klines||[]).map(x=>{const [date,o,c,h,l,v]=x.split(',');return {date,open:num(o),close:num(c),high:num(h),low:num(l),volume:num(v)}})};
    }
    const d=await ChartRelay.getJSON('/api/chart/eastmoney/trends',{secid,ndays:1},signal,15000);
    return {points:(d.trends||[]).map(x=>{const [t,,c]=x.split(',');return {minute:t.slice(11,16),stamp:t.replace(' ','T')+':00+08:00',price:num(c)}}).filter(p=>p.price>0)};
  }
  async function snapshot(id){
    const r=await resolve(id);if(!r?.sourceTime)throw Error('该合约暂无带时间的行情');
    const change=r.price!==null&&r.prevSettlement>0?r.price-r.prevSettlement:null;
    const unit=r.sector==='股指'?'点':r.sector==='国债'?'元（百元面值）':r.product==='AU'?'元/克':r.product==='AG'?'元/千克':r.product==='EC'?'点':'';
    function levels(indices){
      if(r.depthPrices?.length!==10 || r.depthLots?.length!==10)return [];
      return indices.map(i=>({price:num(r.depthPrices[i])>0?num(r.depthPrices[i]):null,qty:num(r.depthLots[i])}));
    }
    return {symbol:r.symbol,name:r.name+' '+r.contract,instrument:{id:r.symbol,code:r.contract,exchange:r.exchange,asset_type:'future',unit,quantity_unit:'手',currency:'CNY'},
      source:'eastmoney-futures',schema_version:1,source_time:r.sourceTime,received_ms:Date.now(),event_id:r.secid+'/'+r.sourceTime,last_price:r.price,qty_unit:'手',bids:levels([5,6,7,8,9]),asks:levels([4,3,2,1,0]),
      stats:{change,change_pct:r.pct,change_basis:'prev_settlement',prev_close:r.prev,prev_settlement:r.prevSettlement,
        open:r.open,high:r.high,low:r.low,prev:r.prev,amount_yuan:r.amount,volume_lots:r.volume},
      extensions:{open_interest:r.interest,prev_settlement:r.prevSettlement},daily:null};
  }
  return {load,resolve,snapshot,history};
})();
