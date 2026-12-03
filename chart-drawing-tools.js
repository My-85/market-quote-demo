window.CandleDrawingTools = (() => {
  const groups = {
    "线与通道": [
      ["trend","趋势线",2], ["horizontal","水平线",1], ["vertical","垂直线",1], ["ray","射线",2],
      ["extended","延长线",2], ["horizontalRay","水平射线",1], ["cross","十字线",1], ["channel","平行通道",3]
    ],
    "斐波那契": [["fib","斐波那契回撤",2], ["fibExtension","趋势扩展",3], ["fibTime","斐波那契时区",2]],
    "形态与波浪": [["abcd","ABCD 形态",4], ["xabcd","XABCD 形态",5], ["impulse","艾略特推动浪",6], ["correction","艾略特修正浪",4]],
    "区间测量": [["priceRange","价格范围",2], ["dateRange","日期范围",2], ["range","日期和价格范围",2]],
    "形状与画笔": [["box","矩形",2], ["ellipse","椭圆",2], ["triangle","三角形",3], ["arrow","箭头",2],
      ["brush","画笔",0], ["highlight","荧光笔",0]],
    "文字与标记": [["text","文字笔记",1], ["priceTag","价格标签",1], ["up","向上箭头",1], ["down","向下箭头",1]]
  };
  const tools = Object.fromEntries(Object.values(groups).flat().map(([id,label,count]) => [id,{label,count}]));
  const freehand = type => type === "brush" || type === "highlight";
  const svgNS = "http://www.w3.org/2000/svg";
  const measure = document.createElement("canvas").getContext("2d");
  measure.font = "600 12px system-ui, sans-serif";
  function node(parent, name, attrs, content) {
    const el = document.createElementNS(svgNS,name);
    for (const [key,value] of Object.entries(attrs)) el.setAttribute(key,value);
    if (content !== undefined) el.textContent = content;
    parent.append(el);
    return el;
  }

  function extended(a,b,bounds,ray) {
    let lo = ray ? 0 : -Infinity, hi = Infinity;
    const dx = b.x-a.x, dy = b.y-a.y;
    if (!dx && !dy) return null;
    function clip(origin, delta, min, max) {
      if (!delta) return min <= origin && origin <= max;
      const t1 = (min-origin)/delta, t2 = (max-origin)/delta;
      lo = Math.max(lo, Math.min(t1,t2));
      hi = Math.min(hi, Math.max(t1,t2));
      return lo <= hi;
    }
    if (!clip(a.x,dx,bounds.left,bounds.right) || !clip(a.y,dy,bounds.top,bounds.bottom)) return null;
    return [lo,hi].map(t=>({x:a.x+t*dx, y:a.y+t*dy}));
  }

  function draw(group, mark, points, bounds, interactive) {
    const {type} = mark, [a,b,c] = points;
    const ink = "#265da9", tint = "rgba(55,114,198,.09)";
    function shape(tag, attrs, fill="none") {
      const el = node(group,tag,{stroke:ink,"stroke-width":1.8,fill,...attrs});
      if (interactive) {
        const hit = el.cloneNode(false);
        hit.setAttribute("stroke","transparent");
        hit.setAttribute("stroke-width",type==="highlight"?18:13);
        hit.setAttribute("fill",fill==="none"?"none":"transparent");
        hit.setAttribute("pointer-events","painted");
        group.insertBefore(hit,el);
      }
      return el;
    }
    const line = (p,q) => shape("line",{x1:p.x,y1:p.y,x2:q.x,y2:q.y});
    function label(x,y,value) {
      const el = node(group,"text",{x,y,class:"drawing-caption","pointer-events":interactive?"bounding-box":"none"},value);
      return el;
    }
    function note(x,y,lines) {
      if (x<bounds.left || x>bounds.right || y<bounds.top || y>bounds.bottom) return;
      const width=bounds.right-bounds.left-8, rows=[];
      for (const line of lines) {
        let row="";
        for (const char of line) {
          if (row && measure.measureText(row+char).width>width) { rows.push(row); row=""; }
          row+=char;
        }
        rows.push(row);
      }
      const widest=Math.max(...rows.map(row=>measure.measureText(row).width));
      const px=Math.max(bounds.left+3,Math.min(x+5,bounds.right-widest-3));
      const py=Math.max(bounds.top+14,Math.min(y-5,bounds.bottom-3-15*(rows.length-1)));
      rows.forEach((row,i)=>label(px,py+15*i,row));
    }
    const path = (pts, closed=false, attrs={}) => shape(closed?"polygon":"polyline",{
      points:pts.map(p=>p.x+","+p.y).join(" "),"stroke-linejoin":"round","stroke-linecap":"round",...attrs
    },closed?tint:"none");
    const horizontal = (x1,x2,y) => line({x:x1,y},{x:x2,y});
    const vertical = (x,y1,y2) => line({x,y:y1},{x,y:y2});
    const price = n => Number(n.toPrecision(7)).toLocaleString("zh-CN",{maximumFractionDigits:8});
    if (!a || !Number.isFinite(a.y)) return;
    if (type === "horizontal") { horizontal(bounds.left,bounds.right,a.y); return; }
    if (!points.every(p=>Number.isFinite(p.x)&&Number.isFinite(p.y))) return;
    if (type === "vertical") { vertical(a.x,bounds.top,bounds.bottom); return; }
    if (type === "cross" || type === "horizontalRay") {
      horizontal(type==="cross"?bounds.left:a.x,bounds.right,a.y);
      if (type==="cross") vertical(a.x,bounds.top,bounds.bottom);
      return;
    }
    if (["text","priceTag","up","down"].includes(type)) {
      shape("circle",{cx:a.x,cy:a.y,r:2.6},ink);
      if (type==="text" || type==="priceTag") note(a.x,a.y,[type==="text"?(mark.text || ""):price(mark.points[0].price)]);
      else {
        const dir=type==="up"?1:-1;
        path([{x:a.x-5,y:a.y+dir*8},a,{x:a.x+5,y:a.y+dir*8}]);
        vertical(a.x,a.y,a.y+dir*17);
      }
      return;
    }
    if (!b) { shape("circle",{cx:a.x,cy:a.y,r:3},ink); return; }
    const left=Math.min(a.x,b.x), top=Math.min(a.y,b.y), width=Math.abs(a.x-b.x), height=Math.abs(a.y-b.y);
    const rect = () => shape("rect",{x:left,y:top,width,height},tint);
    if (type==="box") { rect(); return; }
    if (type==="ellipse") { shape("ellipse",{cx:left+width/2,cy:top+height/2,rx:width/2,ry:height/2},tint); return; }
    if (type==="ray" || type==="extended") {
      const ends=extended(a,b,bounds,type==="ray");
      if (ends) line(...ends);
      return;
    }
    if (type==="channel") {
      line(a,b);
      if (c) {
        const shift = {x:c.x-a.x,y:c.y-a.y};
        const end = {x:b.x+shift.x,y:b.y+shift.y};
        path([a,b,end,c],true);
        line({x:(a.x+c.x)/2,y:(a.y+c.y)/2},{x:(b.x+end.x)/2,y:(b.y+end.y)/2}).setAttribute("stroke-dasharray","4 4");
      }
      return;
    }
    if (type==="arrow") {
      line(a,b);
      const angle=Math.atan2(b.y-a.y,b.x-a.x);
      const wing=offset=>({x:b.x-10*Math.cos(angle+offset),y:b.y-10*Math.sin(angle+offset)});
      path([wing(.5),b,wing(-.5)]);
      return;
    }
    if (type==="triangle") { path(points,!!c); return; }
    if (freehand(type)) {
      path(points,false,type==="highlight"?{stroke:"#e0a208","stroke-width":12,"stroke-opacity":.4}:{"stroke-width":2.6});
      return;
    }
    const pattern={abcd:"ABCD",xabcd:"XABCD",impulse:"012345",correction:"0ABC"}[type];
    if (pattern) {
      path(points);
      points.forEach((p,i)=>label(p.x+5,p.y-5,pattern[i]));
      return;
    }
    if (type==="fibTime") {
      for (const level of [0,1,2,3,5,8,13,21,34,55,89]) {
        const x=a.x+level*(b.x-a.x);
        vertical(x,bounds.top,bounds.bottom); label(x+3,bounds.top+14,String(level));
      }
      return;
    }
    if (type==="fib" || type==="fibExtension") {
      path(points);
      if (type==="fibExtension" && !c) return;
      const ratios=type==="fib"?[0,.236,.382,.5,.618,.786,1]:[0,.618,1,1.618,2.618];
      for (const r of ratios) {
        const y=c ? c.y+(b.y-a.y)*r : b.y+(a.y-b.y)*r;
        const x=c?c.x:left, end=c?bounds.right:left+width;
        horizontal(x,end,y);
        label(x+3,y-3,+(100*r).toFixed(1)+"%");
      }
      return;
    }
    if (["priceRange","dateRange","range"].includes(type)) {
      rect();
      const [from,to]=mark.points, delta=to.price-from.price;
      const value=[];
      if (type!=="dateRange") {
        const pct=from.price===0?"": " ("+(100*delta/Math.abs(from.price)).toFixed(2)+"%)";
        value.push((delta>0?"+":"")+price(delta)+pct);
      }
      if (type!=="priceRange") value.push(from.date+" → "+to.date+" · 相隔 "+Math.abs(b.index-a.index)+" 根");
      note(Math.max(bounds.left,left),Math.max(bounds.top,top),value);
      return;
    }
    line(a,b);
  }
  return {tools,groups,freehand,draw,node};
})();
