(function () {
  "use strict";
  const NS = "http://www.w3.org/2000/svg";
  const attached = new WeakMap();

  window.attachQuoteCursor = function (svg, options) {
    if (attached.has(svg)) attached.get(svg)();
    const { left, right, top, bottom, priceAt, nearest, unit = "" } = options;
    const width = right - left, height = bottom - top;
    if (!(width > 0 && height > 0)) return function () {};

    function node(tag, attrs, parent) {
      const el = document.createElementNS(NS, tag);
      Object.entries(attrs || {}).forEach(([key, value]) => el.setAttribute(key, value));
      if (tag === "text") el.style.fill = "#fff";
      (parent || layer).appendChild(el);
      return el;
    }
    function attrs(el, values) {
      Object.entries(values).forEach(([key, value]) => el.setAttribute(key, value));
    }
    const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
    const layer = document.createElementNS(NS, "g");
    attrs(layer, {
      "data-chart-cursor": "", "pointer-events": "none",
      "aria-hidden": "true", "font-family": "system-ui, sans-serif"
    });
    svg.appendChild(layer);
    const lineStyle = {
      stroke: "#788797", "stroke-dasharray": "4 3",
      "vector-effect": "non-scaling-stroke"
    };
    const horizontal = node("line", lineStyle);
    const vertical = node("line", lineStyle);
    function label() {
      const group = node("g");
      return {
        box: node("rect", { fill: "#263445", rx: 3 }, group),
        text: node("text", { fill: "#fff", "dominant-baseline": "middle" }, group)
      };
    }
    const timeLabel = label(), priceLabel = label();
    const panel = node("rect", { fill: "#172332", "fill-opacity": 0.96, rx: 5 });
    const rows = [];
    let captured = null, disposed = false;
    const oldTouchAction = svg.style.touchAction;
    svg.style.touchAction = "none";
    function hide() { layer.style.display = "none"; }
    hide();

    function measure(text, value, size) {
      text.textContent = value == null ? "" : String(value);
      text.setAttribute("font-size", size);
      text.removeAttribute("textLength");
      text.removeAttribute("lengthAdjust");
      return text.getComputedTextLength();
    }
    function fit(text, available) {
      if (text.getComputedTextLength() > available) {
        attrs(text, { textLength: available, lengthAdjust: "spacingAndGlyphs" });
      }
    }
    function drawLabel(label, value, x, y, font, pad, centered) {
      const w = Math.min(width, measure(label.text, value, font) + pad * 2);
      const h = Math.min(height, font * 1.5);
      x = centered ? clamp(x - w / 2, 0, svg.viewBox.baseVal.width - w) : Math.max(0, left - w - 1);
      y = centered ? Math.min(bottom + 4, svg.viewBox.baseVal.height - h) : clamp(y - h / 2, top, bottom - h);
      attrs(label.box, { x, y, width: w, height: h });
      attrs(label.text, { x: x + pad, y: y + h / 2 });
      fit(label.text, Math.max(0.01, w - pad * 2));
    }

    function update(event) {
      if (disposed) return false;
      const matrix = svg.getScreenCTM();
      if (!matrix) { hide(); return false; }
      let point;
      try {
        const p = svg.createSVGPoint();
        p.x = event.clientX;
        p.y = event.clientY;
        point = p.matrixTransform(matrix.inverse());
      } catch (_) { hide(); return false; }
      const { x, y } = point;
      if (!(x >= left && x <= right && y >= top && y <= bottom)) {
        hide(); return false;
      }
      const selected = nearest(x);
      if (!selected || !Number.isFinite(selected.x)) { hide(); return false; }
      const price = priceAt(y);
      const sx = clamp(selected.x, left, right);
      const scale = Math.hypot(matrix.c, matrix.d) || 1;
      const font = Math.min(12 / scale, width / 6, height / 4);
      const pad = font * 0.55, gap = font;
      layer.style.display = "";
      attrs(horizontal, { x1: left, x2: right, y1: y, y2: y });
      attrs(vertical, { x1: sx, x2: sx, y1: top, y2: bottom });
      drawLabel(timeLabel, selected.time, sx, bottom, font, pad, true);
      const priceText = typeof price === "number" && Number.isFinite(price)
        ? price.toFixed(2) : String(price == null ? "" : price);
      drawLabel(priceLabel, priceText + unit, left, y, font, pad, false);

      const values = [selected.time, ...(selected.fields || []).map(
        ([name, value]) => String(name) + "  " + (value == null ? "—" : String(value))
      )];
      const rowFont = Math.min(font, (height - pad * 2) / (values.length * 1.5));
      const step = rowFont * 1.5;
      let panelWidth = 0;
      values.forEach((value, i) => {
        if (!rows[i]) rows[i] = node("text", {
          fill: "#fff", "dominant-baseline": "middle"
        });
        rows[i].style.display = "";
        panelWidth = Math.max(panelWidth, measure(rows[i], value, rowFont));
      });
      for (let i = values.length; i < rows.length; i++) rows[i].style.display = "none";
      panelWidth = Math.min(width, panelWidth + pad * 2);
      const panelHeight = values.length * step + pad * 2;
      const px = clamp(x + gap + panelWidth <= right ? x + gap : x - gap - panelWidth,
        left, right - panelWidth);
      const py = clamp(y + gap + panelHeight <= bottom ? y + gap : y - gap - panelHeight,
        top, bottom - panelHeight);
      attrs(panel, { x: px, y: py, width: panelWidth, height: panelHeight });
      values.forEach((_, i) => {
        attrs(rows[i], { x: px + pad, y: py + pad + (i + 0.5) * step });
        fit(rows[i], Math.max(0.01, panelWidth - pad * 2));
      });
      return true;
    }

    function down(event) {
      if (!update(event) || event.pointerType === "mouse") return;
      if (event.cancelable) event.preventDefault();
      try { svg.setPointerCapture(event.pointerId); captured = event.pointerId; } catch (_) {}
    }
    function release(event) {
      if (captured !== event.pointerId) return;
      try { svg.releasePointerCapture(captured); } catch (_) {}
      captured = null;
    }
    function cancel(event) { release(event); hide(); }
    const listeners = [
      ["pointermove", update], ["pointerdown", down], ["pointerleave", hide],
      ["pointerup", release], ["pointercancel", cancel]
    ];
    listeners.forEach(([type, handler]) => svg.addEventListener(type, handler, { passive: false }));
    function cleanup() {
      if (disposed) return;
      disposed = true;
      listeners.forEach(([type, handler]) => svg.removeEventListener(type, handler));
      if (captured !== null) release({ pointerId: captured });
      svg.style.touchAction = oldTouchAction;
      layer.remove();
      if (attached.get(svg) === cleanup) attached.delete(svg);
    }
    attached.set(svg, cleanup);
    return cleanup;
  };
})();
