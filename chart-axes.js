window.ChartAxes = (() => {
  const mounts = new WeakMap();

  function mount(wrapper, onChange) {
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

    // 手柄位于 SVG 外，svg.replaceChildren() 不会破坏 pointer capture。
    listen(document, "pointermove", e => {
      if (!drag || e.pointerId !== drag.id) return;
      const pos = drag.axis === "price" ? e.clientY : e.clientX;
      const delta = pos - drag.pos;
      drag.pos = pos;
      if (e.cancelable) e.preventDefault();
      if (delta) emit(drag.axis, Math.exp(Math.max(-4, Math.min(4, delta / 120))));
    }, { capture: true, passive: false });

    function finish(e) {
      if (!drag || (e?.pointerId != null && e.pointerId !== drag.id)) return;
      const d = drag;
      drag = null;
      try { if (d.h.hasPointerCapture(d.id)) d.h.releasePointerCapture(d.id); } catch {}
    }
    listen(document, "pointerup", finish, { capture: true });
    listen(document, "pointercancel", finish, { capture: true });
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
