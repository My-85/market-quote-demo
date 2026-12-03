window.CandleWorkspace = (() => {
  const modes = {
    pan: ["✥", "平移"], horizontal: ["─", "水平线"], vertical: ["│", "垂直线"],
    trend: ["╱", "趋势线"], box: ["▭", "矩形"]
  };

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
      parent.append(el);
      return el;
    }
    const nav = group("图表视图");
    const plus = button(nav, "＋", "放大", () => zoom(0.75, 0.5));
    const minus = button(nav, "−", "缩小", () => zoom(1.4, 0.5));
    button(nav, "↺", "还原", reset);
    const full = button(nav, "⛶", "全屏", toggleFull);
    const drawing = group("图表标注"), buttons = {};
    let mode = "pan", first = null, hover = null, plot, bars, start, indexes, scope;
    let layer, items = [];
    for (const [key, [icon, label]] of Object.entries(modes)) {
      buttons[key] = button(drawing, icon, label, () => setMode(key));
    }
    const undo = button(drawing, "↶", "撤销", () => { items.pop(); save(); setMode("pan"); });
    function setMode(key) {
      mode = key;
      first = hover = null;
      root.dataset.drawing = key;
      for (const [id, el] of Object.entries(buttons)) el.setAttribute("aria-pressed", String(key === id));
      help.textContent = key === "pan" ? "滚轮缩放 · 拖动图面平移" :
        key === "trend" || key === "box" ? "依次点选两个端点 · Esc 取消" : "点击图面放置" + modes[key][1] + " · Esc 取消";
      paint();
    }
    function save() {
      try { localStorage.setItem("candle-drawings.v1/" + scope, JSON.stringify(items)); } catch {}
    }
    function setPlot(key, geometry, history, offset) {
      if (key !== scope) {
        scope = key;
        try { items = JSON.parse(localStorage.getItem("candle-drawings.v1/" + scope)) || []; } catch { items = []; }
        if (!Array.isArray(items)) items = [];
        setMode("pan");
      }
      plot = geometry;
      bars = history;
      start = offset;
      indexes = new Map(history.map((b, i) => [b.date, i]));
      layer = null;
      const count = plot ? Math.round((plot.right - plot.left) / plot.step) : 0;
      plus.disabled = count <= 3;
      minus.disabled = !count || count >= history.length;
      Object.values(buttons).forEach(b => b.disabled = !plot);
      if (plot) {
        layer = document.createElementNS(svg.namespaceURI, "g");
        layer.setAttribute("data-drawings", "");
        layer.setAttribute("clip-path", "url(#" + plot.clipId + ")");
        layer.setAttribute("pointer-events", "none");
        svg.insertBefore(layer, svg.querySelector("[data-chart-cursor]"));
      }
      paint();
    }
    function paint() {
      undo.disabled = !items.length;
      if (!layer) return;
      layer.replaceChildren();
      function shape(mark, preview) {
        if (!mark?.a || !modes[mark.type]) return;
        const {a, b, type} = mark;
        const ax = plot.x(indexes.get(a.date) - start), ay = plot.y(a.price);
        let tag = "line", coords;
        if (type === "horizontal") coords = {x1:plot.left, x2:plot.right, y1:ay, y2:ay};
        else if (type === "vertical") coords = {x1:ax, x2:ax, y1:plot.top, y2:plot.bottom};
        else if (b) {
          const bx = plot.x(indexes.get(b.date) - start), by = plot.y(b.price);
          if (type === "box") {
            tag = "rect";
            coords = {x:Math.min(ax,bx), y:Math.min(ay,by), width:Math.abs(ax-bx), height:Math.abs(ay-by)};
          } else coords = {x1:ax, x2:bx, y1:ay, y2:by};
        } else { tag = "circle"; coords = {cx:ax, cy:ay, r:3}; }
        if (!Object.values(coords).every(Number.isFinite)) return;
        const el = document.createElementNS(svg.namespaceURI, tag);
        for (const [k,v] of Object.entries(coords)) el.setAttribute(k,v);
        el.setAttribute("stroke", "#225eb2");
        el.setAttribute("stroke-width", "1.7");
        el.setAttribute("fill", tag === "rect" ? "rgba(37,99,235,.09)" : tag === "circle" ? "#225eb2" : "none");
        if (preview) el.setAttribute("stroke-dasharray", "4 3");
        layer.append(el);
      }
      items.forEach(mark => shape(mark, false));
      if (first) shape({type:mode, a:first, b:hover}, true);
    }
    function point(e) {
      if (!plot || !svg.getScreenCTM()) return null;
      const {x,y} = new DOMPoint(e.clientX,e.clientY).matrixTransform(svg.getScreenCTM().inverse());
      if (x < plot.left || x > plot.right || y < plot.top || y > plot.bottom) return null;
      const fraction = (x - plot.left) / (plot.right - plot.left);
      const count = Math.round((plot.right - plot.left) / plot.step);
      const index = start + Math.min(count - 1, Math.floor((x - plot.left) / plot.step));
      return {fraction, date:bars[index].date, price:plot.priceAt(y)};
    }
    wrapper.addEventListener("pointerdown", e => {
      if (mode === "pan" || !e.isPrimary || e.button !== 0 || !svg.contains(e.target)) return;
      const p = point(e);
      if (!p) return;
      e.preventDefault(); e.stopPropagation();
      const a = {date:p.date, price:p.price};
      if ((mode === "trend" || mode === "box") && !first) {
        first = a;
        help.textContent = "点击第二个端点完成 · Esc 取消";
        paint();
      } else {
        items.push({type:mode, a:first || a, b:first ? a : undefined});
        save();
        setMode("pan");
      }
    }, true);
    svg.addEventListener("pointermove", e => { if (first) { hover = point(e); paint(); } });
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
      if (mode !== "pan") setMode("pan");
      if (!document.fullscreenElement && root.classList.contains("chart-expanded")) fullState(false);
    });
    new ResizeObserver(entries => {
      if (entries[0].contentRect.width && entries[0].contentRect.height) redraw();
    }).observe(svg);
    setMode("pan");
    setPlot("", null, [], 0);
    return {setPlot};
  }
  return {mount, zoomWindow};
})();
