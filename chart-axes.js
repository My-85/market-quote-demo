window.ChartAxes = (() => {
  const mounts = new WeakMap();

  function mount(wrapper, onChange, beginPan) {
    const svg = wrapper.querySelector("svg#daily-chart") || wrapper.querySelector("svg");
    if (!svg || typeof onChange !== "function") throw new TypeError("需要包含 SVG 的 wrapper 和 onChange");
    mounts.get(wrapper)?.();

    const ac = new AbortController(), handles = [];
    const originalPosition = wrapper.style.position;
    const patched = getComputedStyle(wrapper).position === "static";
    if (patched) wrapper.style.position = "relative";
    let drag = null, destroyed = false;
    const listen = (el, type, fn, options = {}) =>
      el.addEventListener(type, fn, { ...options, signal: ac.signal });
    const emit = (axis, factor, reset = false) =>
      reset ? onChange(axis, 1, true) : onChange(axis, factor);

    for (const axis of ["price", "time"]) {
      const h = document.createElement("div");
      h.className = "candle-axis axis-" + axis;
      const badge = document.createElement("span");
      badge.textContent = axis === "price" ? "↕ 价格" : "↔ 时间";
      h.append(badge);
      h.tabIndex = 0;
      h.setAttribute("role", "button");
      h.setAttribute("aria-label", `${axis === "price" ? "价格" : "时间"}轴缩放：方向键、加减键；Home 重置`);
      h.title = "拖动缩放；双击或 Home 重置；+ 放大，- 缩小";
      h.style.cssText = `position:absolute;z-index:10;background:transparent;touch-action:none;user-select:none;cursor:${axis === "price" ? "ns" : "ew"}-resize;`;
      wrapper.append(h);
      handles.push(h);

      listen(h, "pointerdown", e => {
        if (drag || !e.isPrimary || e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        h.focus({ preventScroll: true });
        drag = { id: e.pointerId, axis, h, pos: axis === "price" ? e.clientY : e.clientX };
        try { h.setPointerCapture(e.pointerId); } catch {}
      });
      listen(h, "dblclick", e => {
        e.preventDefault();
        e.stopPropagation();
        emit(axis, 1, true);
      });
      listen(h, "keydown", e => {
        let direction;
        if (e.key === "Home" || e.key === "0") {
          e.preventDefault();
          e.stopPropagation();
          emit(axis, 1, true);
          return;
        }
        if (["+", "="].includes(e.key)) direction = -1;
        else if (e.key === "-") direction = 1;
        else if (e.key === (axis === "price" ? "ArrowUp" : "ArrowLeft")) direction = -1;
        else if (e.key === (axis === "price" ? "ArrowDown" : "ArrowRight")) direction = 1;
        else return;
        e.preventDefault();
        e.stopPropagation();
        emit(axis, Math.exp(direction * (e.shiftKey ? 0.3 : 0.1)));
      });
    }

    let suppressClick = false;
    listen(svg, "pointerdown", e => {
      if (!e.isPrimary || e.button !== 0 || drag) return;
      suppressClick = false;
      const rect = svg.querySelector("clipPath rect");
      const matrix = svg.getScreenCTM();
      if (!rect || !matrix) return;
      const point = new DOMPoint(e.clientX, e.clientY).matrixTransform(matrix.inverse());
      const bounds = rect.getBBox();
      if (point.x < bounds.x || point.y < bounds.y || point.x > bounds.x + bounds.width || point.y > bounds.y + bounds.height) return;
      const pan = beginPan?.();
      if (!pan) return;
      drag = { id: e.pointerId, h: wrapper, axis: "plot", x: e.clientX, y: e.clientY, pan, moved: false };
    }, { capture: true });
    listen(wrapper, "click", e => {
      if (suppressClick && e.detail) {
        e.stopPropagation();
        suppressClick = false;
      }
    }, { capture: true });
    listen(document, "pointermove", e => {
      if (!drag || e.pointerId !== drag.id) return;
      if (drag.axis === "plot") {
        const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
        if (!drag.moved) {
          if (Math.hypot(dx, dy) < 4) return;
          drag.moved = true;
          wrapper.classList.add("panning");
          try { wrapper.setPointerCapture(e.pointerId); } catch {}
        }
        if (e.cancelable) e.preventDefault();
        e.stopPropagation();
        drag.pan(dx, dy);
        return;
      }
      const pos = drag.axis === "price" ? e.clientY : e.clientX;
      const delta = pos - drag.pos;
      if (drag.axis === "time" && Math.abs(delta) < 5) return;
      drag.pos = pos;
      if (e.cancelable) e.preventDefault();
      if (delta) emit(drag.axis, Math.exp(Math.max(-4, Math.min(4, delta / 120))));
    }, { capture: true, passive: false });

    function finish(e) {
      if (!drag || (e?.pointerId != null && e.pointerId !== drag.id)) return;
      const d = drag;
      drag = null;
      if (d.axis === "plot") {
        suppressClick = d.moved;
        wrapper.classList.remove("panning");
      }
      try { if (d.h.hasPointerCapture(d.id)) d.h.releasePointerCapture(d.id); } catch {}
    }
    listen(document, "pointerup", finish, { capture: true });
    listen(document, "pointercancel", finish, { capture: true });
    listen(wrapper, "lostpointercapture", e => { if (e.target === wrapper) finish(e); });
    listen(window, "blur", () => finish());

    function layout() {
      if (destroyed) return;
      const s = svg.getBoundingClientRect(), w = wrapper.getBoundingClientRect();
      const x = s.left - w.left - wrapper.clientLeft + wrapper.scrollLeft;
      const y = s.top - w.top - wrapper.clientTop + wrapper.scrollTop;
      const bottom = Math.min(38, s.height);
      Object.assign(handles[0].style, {
        left: `${x}px`, top: `${y}px`,
        width: `${Math.min(70, s.width)}px`, height: `${s.height - bottom}px`
      });
      Object.assign(handles[1].style, {
        left: `${x}px`, top: `${y + s.height - bottom}px`,
        width: `${s.width}px`, height: `${bottom}px`
      });
    }
    const ro = new ResizeObserver(layout);
    ro.observe(wrapper);
    ro.observe(svg);
    listen(window, "resize", layout);
    listen(document, "scroll", layout, { capture: true, passive: true });
    layout();

    function destroy() {
      if (destroyed) return;
      destroyed = true;
      finish();
      ac.abort();
      ro.disconnect();
      handles.forEach(h => h.remove());
      if (patched && wrapper.style.position === "relative") wrapper.style.position = originalPosition;
      if (mounts.get(wrapper) === destroy) mounts.delete(wrapper);
    }
    mounts.set(wrapper, destroy);
    return destroy;
  }

  return { mount }; // ChartAxes.mount(wrapper, (axis, factor, reset) => {...})
})();
