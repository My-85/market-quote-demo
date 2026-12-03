window.CandleWorkspace = (() => {
  // Keep the candle under the pointer at the same fraction of the visible window.
  function zoomWindow(total, count, end, factor, anchor = 1) {
    let target = Math.round(count * factor);
    if (target === count && factor !== 1) target += Math.sign(factor - 1);
    const size = Math.min(total, Math.max(3, target));
    return { count: size, end: Math.max(size, Math.min(total, Math.round(end + (size - count) * (1 - anchor)))) };
  }

  function mount(root, zoom, reset, redraw) {
    const svg = root.querySelector("#daily-chart"), wrapper = svg.parentElement;
    const bar = document.createElement("div"), help = document.createElement("div");
    bar.className = "drawing-bar";
    help.id = "chart-help";
    help.setAttribute("aria-live", "polite");
    wrapper.before(bar, help);
    function group(label) {
      const el = document.createElement("div");
      el.className = "drawing-group";
      el.setAttribute("role", "group");
      el.setAttribute("aria-label", label);
      bar.append(el);
      return el;
    }
    function button(parent, icon, label, action) {
      const el = document.createElement("button");
      el.type = "button";
      const glyph = document.createElement("span");
      glyph.className = "tool-icon";
      glyph.setAttribute("aria-hidden", "true");
      glyph.textContent = icon;
      el.append(glyph, document.createTextNode(label));
      el.addEventListener("click", action);
      // Browsers can suppress the compatibility click immediately after dragging the chart.
      let touchStart;
      el.addEventListener("touchstart", e => {
        touchStart=e.touches.length===1?e.touches[0]:null;
      },{passive:true});
      el.addEventListener("touchcancel",()=>{touchStart=null;});
      el.addEventListener("touchend", e => {
        const end=e.changedTouches[0], from=touchStart;
        touchStart=null;
        if (!from || !end || from.identifier!==end.identifier || e.touches.length ||
            Math.hypot(end.clientX-from.clientX,end.clientY-from.clientY)>8 ||
            !el.contains(document.elementFromPoint(end.clientX,end.clientY))) return;
        e.preventDefault();
        el.click();
      },{passive:false});
      parent.append(el);
      return el;
    }
    const nav = group("图表视图");
    const plus = button(nav, "＋", "放大", () => zoom(0.75, 0.5));
    const minus = button(nav, "−", "缩小", () => zoom(1.4, 0.5));
    button(nav, "↺", "还原", reset);
    const full = button(nav, "⛶", "全屏", toggleFull);
    const drawing = group("图表标注");
    const {tools, groups, draw, node, freehand} = CandleDrawingTools;
    let mode = "pan", pending = [], hover = null, editing = null;
    let plot, bars = [], start = 0, indexes = new Map(), scope, layer;
    let items = [], selected = -1, drag = null, history = [];
    wrapper.tabIndex = -1;
    const pick = button(drawing, "↖", "选择", () => choose("pan"));
    const menu = document.createElement("select");
    menu.className = "drawing-menu";
    menu.setAttribute("aria-label","绘图工具");
    menu.add(new Option("绘图工具…","pan"));
    for (const [name, entries] of Object.entries(groups)) {
      const section = document.createElement("optgroup");
      section.label = name;
      for (const [key,label] of entries) section.append(new Option(label,key));
      menu.append(section);
    }
    drawing.append(menu);
    menu.onchange = () => { choose(menu.value); wrapper.focus({preventScroll:true}); };
    const remove = button(drawing,"×","删除选中",deleteSelected);
    const undo = button(drawing,"↶","撤销",undoAction);
    const edit = button(drawing,"✎","编辑文字",()=>openEditor(selected,items[selected]));
    const form = document.createElement("form");
    form.className = "drawing-editor";
    form.hidden = true;
    const input = document.createElement("input");
    input.type = "text"; input.maxLength = 120; input.placeholder = "输入笔记"; input.setAttribute("aria-label","笔记内容");
    form.append(input);
    const submit = button(form,"✓","保存",()=>form.requestSubmit());
    button(form,"×","取消",()=>{ choose("pan"); wrapper.focus({preventScroll:true}); });
    input.oninput = () => { submit.disabled = !input.value.trim(); };
    wrapper.before(form);
    function openEditor(index, mark) {
      if (!mark) return;
      editing = {index,mark};
      form.hidden = false;
      input.value = mark.text || "";
      input.oninput(); input.focus();
    }
    form.onsubmit = e => {
      e.preventDefault();
      if (!editing || !input.value.trim()) return;
      const {index,mark} = editing;
      const next = {...mark,text:input.value.trim()};
      if (index < 0) insert(next);
      else { const changed=items.slice(); changed[index]=next; commit(changed,index); choose("pan"); }
      wrapper.focus({preventScroll:true});
    };
    function choose(key) {
      abortDrag();
      mode = key; pending = []; hover = editing = null;
      form.hidden = true;
      if (key!=="pan") selected = -1;
      menu.value = key;
      root.dataset.drawing = key;
      pick.setAttribute("aria-pressed",String(key==="pan"));
      refresh();
    }
    function save() {
      try { localStorage.setItem("candle-drawings.v1/" + scope, JSON.stringify(items)); } catch {}
    }
    function commit(next,index) {
      history.push({items,selected});
      if (history.length>50) history.shift();
      items=next; selected=index; save();
    }
    function insert(mark) {
      commit([...items,mark],items.length);
      choose("pan");
    }
    function deleteSelected() {
      if (selected<0 || drag) return;
      commit(items.filter((_,i)=>i!==selected),-1);
      choose("pan"); wrapper.focus({preventScroll:true});
    }
    function undoAction() {
      if (drag) return;
      const last=history.pop();
      if (!last) return;
      items=last.items; selected=last.selected; save(); choose("pan");
    }
    function read(key) {
      try {
        const saved=JSON.parse(localStorage.getItem("candle-drawings.v1/"+key)) || [];
        return saved.filter(m=>m && Object.hasOwn(tools,m.type)).map(({a,b,...m})=>({...m,points:m.points || [a,b].filter(Boolean)})).filter(m=>
          (freehand(m.type)?m.points.length>=2:m.points.length===tools[m.type].count) &&
          m.points.every(p=>p && p.date!=null && Number.isFinite(p.price)));
      } catch { return []; }
    }
    function setPlot(key,geometry,data,offset) {
      if (scope!==key) {
        abortDrag();
        scope=key; items=read(key); history=[]; selected=-1;
        layer=null; choose("pan");
      }
      plot=geometry; bars=data; start=offset;
      indexes=new Map(data.map((bar,i)=>[bar.date,i]));
      const count=plot?Math.round((plot.right-plot.left)/plot.step):0;
      plus.disabled=count<=3; minus.disabled=!count || count>=bars.length;
      menu.disabled=pick.disabled=!plot;
      layer=plot?document.createElementNS(svg.namespaceURI,"g"):null;
      if (layer) {
        layer.setAttribute("data-drawings","");
        layer.setAttribute("clip-path","url(#"+plot.clipId+")");
        layer.setAttribute("pointer-events","none");
        svg.insertBefore(layer,svg.querySelector("[data-chart-cursor]"));
      }
      refresh();
    }
    function project(p) {
      const index=indexes.get(p.date);
      return {x:plot.x(index-start+(p.offset || 0)),y:plot.y(p.price),index};
    }
    function render(mark,i,preview=false) {
      const g=node(layer,"g",preview?{"class":"drawing-preview"}:{"data-mark":i,"aria-label":tools[mark.type].label});
      if (!preview && i===selected) g.classList.add("drawing-selected");
      const points=mark.points.map(project);
      draw(g,mark,points,plot,!preview);
      return points;
    }
    function paint() {
      if (!layer) return;
      layer.replaceChildren();
      let handles=[];
      items.forEach((mark,i)=>{
        const current=drag?.index===i && drag.next ? drag.next : mark;
        const pts=render(current,i);
        if (i===selected && !freehand(mark.type)) handles=pts;
      });
      if (pending.length) render({type:mode,points:hover?[...pending,hover]:pending},-1,true);
      if (drag?.stroke?.length) render({type:mode,points:drag.stroke},-1,true);
      if (selected<0 || !handles.length) return;
      const g=node(layer,"g",{"data-mark":selected,class:"drawing-handles"});
      handles.forEach((p,i)=>{
        if (!Number.isFinite(p.x)) return;
        node(g,"circle",{cx:p.x,cy:p.y,r:4,fill:"white",stroke:"#1357aa","stroke-width":2});
        node(g,"circle",{cx:p.x,cy:p.y,r:8,fill:"transparent","pointer-events":"all","data-handle":i});
      });
    }
    function refresh() {
      remove.disabled=selected<0; undo.disabled=!history.length;
      edit.hidden=items[selected]?.type!=="text";
      const tool=tools[mode];
      if (!tool) help.textContent=selected<0?"点击标注可选中 · 拖动空白处平移 · 滚轮缩放":
        "已选中"+tools[items[selected].type].label+(freehand(items[selected].type)?" · 拖动笔迹可移动":" · 拖动图形可移动，拖动圆点可调整");
      else if (freehand(mode)) help.textContent=tool.label+" · 按住并拖动绘制，松开完成";
      else help.textContent=tool.label+" · "+(tool.count===1?"点击图面放置":"点击第 "+(pending.length+1)+" / "+tool.count+" 个锚点")+" · Esc 取消";
      paint();
    }
    function point(e,clamp=false) {
      const matrix=svg.getScreenCTM();
      if (!plot || !bars.length || !matrix) return null;
      let {x,y}=new DOMPoint(e.clientX,e.clientY).matrixTransform(matrix.inverse());
      if (!clamp && (x<plot.left || x>plot.right || y<plot.top || y>plot.bottom)) return null;
      x=Math.max(plot.left,Math.min(plot.right-.001,x));
      y=Math.max(plot.top,Math.min(plot.bottom,y));
      const pos=start+(x-plot.left)/plot.step-.5;
      const index=Math.max(0,Math.min(bars.length-1,Math.round(pos)));
      return {fraction:(x-plot.left)/(plot.right-plot.left),index,offset:pos-index,date:bars[index].date,price:plot.priceAt(y)};
    }
    function anchor(p,smooth=false) {
      return smooth?{date:p.date,price:p.price,offset:p.offset}:{date:p.date,price:p.price};
    }
    function capture(e,state) {
      drag={...state,id:e.pointerId,clientX:e.clientX,clientY:e.clientY};
      wrapper.setPointerCapture(e.pointerId);
      root.classList.add("drawing-drag");
    }
    function abortDrag() {
      if (!drag) return;
      const id=drag.id;
      drag=null; root.classList.remove("drawing-drag");
      if (wrapper.hasPointerCapture(id)) wrapper.releasePointerCapture(id);
    }
    wrapper.addEventListener("pointerdown",e=>{
      if (!e.isPrimary || e.button!==0 || !svg.contains(e.target) || drag) return;
      const p=point(e);
      if (!p) return;
      const hit=e.target.closest("[data-mark]");
      if (mode==="pan" && !hit) {
        if (selected>=0 || editing) {selected=-1; choose("pan");}
        return;
      }
      e.preventDefault(); e.stopPropagation();
      if (editing) return;
      wrapper.focus({preventScroll:true});
      if (mode==="pan") {
        selected=Number(hit.dataset.mark);
        const handle=e.target.closest("[data-handle]");
        capture(e,{index:selected,handle:handle?Number(handle.dataset.handle):null,origin:p,original:items[selected]});
        // Let touchstart reach its original SVG target before painting selection handles.
        if (e.pointerType==="touch") requestAnimationFrame(refresh);
        else refresh();
        return;
      }
      if (freehand(mode)) {capture(e,{stroke:[anchor(p,true)]}); return;}
      pending.push(anchor(p)); hover=null;
      if (pending.length===tools[mode].count) {
        const mark={type:mode,points:pending};
        if (mode==="text") openEditor(-1,mark);
        else insert(mark);
      } else refresh();
    },true);
    function movedMark(p) {
      const {original,handle,origin}=drag;
      let points=original.points.slice();
      if (handle!==null) points[handle]=anchor(p);
      else {
        const indices=points.map(q=>indexes.get(q.date));
        const valid=indices.filter(Number.isFinite);
        const delta=valid.length?Math.max(-Math.min(...valid),Math.min(bars.length-1-Math.max(...valid),p.index-origin.index)):0;
        points=points.map((q,i)=>({...q,date:bars[indices[i]+delta]?.date ?? q.date,
          price:q.price+(p.price-origin.price)}));
      }
      return {...original,points};
    }
    wrapper.addEventListener("pointermove",e=>{
      if (!drag) {
        if (pending.length && !editing) {hover=point(e); paint();}
        return;
      }
      if (e.pointerId!==drag.id) return;
      const p=point(e,true);
      if (!p || Math.hypot(e.clientX-drag.clientX,e.clientY-drag.clientY)<2 && !drag.moved) return;
      drag.moved=true;
      if (drag.stroke) {
        if (drag.stroke.length<3500) drag.stroke.push(anchor(p,true));
      } else drag.next=movedMark(p);
      e.preventDefault(); e.stopPropagation(); paint();
    },true);
    wrapper.addEventListener("pointerup",e=>{
      if (!drag || e.pointerId!==drag.id) return;
      const done=drag; abortDrag();
      if (done.stroke?.length>1) insert({type:mode,points:done.stroke});
      else if (done.next) {const next=items.slice(); next[done.index]=done.next; commit(next,done.index);}
      refresh();
    });
    function cancelPointer(e) {
      if (drag && (e.pointerId===undefined || drag.id===e.pointerId)) {abortDrag(); refresh();}
    }
    wrapper.addEventListener("pointercancel",cancelPointer);
    wrapper.addEventListener("lostpointercapture",cancelPointer);
    window.addEventListener("blur",cancelPointer);
    root.addEventListener("keydown",e=>{
      if (e.key==="Escape" && (mode!=="pan" || drag || editing || selected>=0)) {
        e.preventDefault(); e.stopPropagation(); selected=-1; choose("pan"); wrapper.focus({preventScroll:true}); return;
      }
      if (e.target.matches("input,textarea,select") || e.target.isContentEditable) return;
      if ((e.key==="Delete" || e.key==="Backspace") && selected>=0) {e.preventDefault(); deleteSelected();}
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase()==="z" && !e.shiftKey) {e.preventDefault(); undoAction();}
    });

    svg.addEventListener("wheel", e => {
      const p = point(e);
      if (!p || !e.deltaY) return;
      e.preventDefault();
      zoom(e.deltaY < 0 ? 0.8 : 1.25, p.fraction);
    }, {passive:false});
    function fullState(active) {
      root.classList.toggle("chart-expanded", active);
      full.lastChild.textContent = active ? "退出全屏" : "全屏";
      full.setAttribute("aria-pressed", String(active));
      if (!active) full.focus({preventScroll:true});
    }
    async function toggleFull() {
      if (document.fullscreenElement === root) { await document.exitFullscreen(); return; }
      if (root.classList.contains("chart-expanded")) { fullState(false); return; }
      try { await root.requestFullscreen(); } catch { fullState(true); }
    }
    document.addEventListener("fullscreenchange", () => {
      if (document.fullscreenElement === root || root.classList.contains("chart-expanded")) fullState(document.fullscreenElement === root);
    });
    document.addEventListener("keydown", e => {
      if (e.key !== "Escape") return;
      if (mode !== "pan") choose("pan");
      if (!document.fullscreenElement && root.classList.contains("chart-expanded")) fullState(false);
    });
    new ResizeObserver(entries => {
      if (entries[0].contentRect.width && entries[0].contentRect.height) redraw();
    }).observe(svg);
    choose("pan");
    setPlot("", null, [], 0);
    return {setPlot};
  }
  return {mount, zoomWindow};
})();
