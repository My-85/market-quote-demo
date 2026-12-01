'use strict';
function bindMarketTile(element,pick,open) {
  let previous=null,down=null,touchUntil=0;
  element.style.touchAction='manipulation';
  element.addEventListener('pointerdown',e=>{
    down=e.isPrimary&&e.pointerType==='touch'?{id:e.pointerId,x:e.clientX,y:e.clientY,t:Date.now()}:null;
  });
  element.addEventListener('pointercancel',()=>{down=previous=null;});
  element.addEventListener('pointerup',e=>{
    if(!down||e.pointerId!==down.id)return;
    const now=Date.now(),start=down;down=null;touchUntil=now+800;
    if(!element.contains(document.elementFromPoint(e.clientX,e.clientY))||Math.hypot(e.clientX-start.x,e.clientY-start.y)>12||now-start.t>550){previous=null;return;}
    if(previous&&now-previous.t<380&&Math.hypot(e.clientX-previous.x,e.clientY-previous.y)<20){previous=null;open();}
    else{previous={t:now,x:e.clientX,y:e.clientY};pick();}
  });
  element.addEventListener('click',e=>{if(Date.now()>touchUntil&&e.detail<2)pick();});
  element.addEventListener('dblclick',e=>{if(Date.now()>touchUntil){e.preventDefault();open();}});
  element.addEventListener('keydown',e=>{
    if(e.key==='Enter'||e.key===' '){e.preventDefault();if(!e.repeat)(e.key==='Enter'?open:pick)();}
  });
}
