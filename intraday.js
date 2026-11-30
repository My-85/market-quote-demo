"use strict";
window.drawIntraday = function (svg, points, select, unit = "元") {

  if (!svg || svg.namespaceURI !== "http://www.w3.org/2000/svg") {
    throw new TypeError("svg 必须是原生 SVG 元素");
  }

  const cleanupKey = Symbol.for("drawIntraday.cleanup");
  if (typeof svg[cleanupKey] === "function") svg[cleanupKey]();

  const NS = "http://www.w3.org/2000/svg";
  const doc = svg.ownerDocument;
  const win = doc.defaultView || window;
  const data = [];

  for (const point of Array.isArray(points) ? points : []) {
    if (!point || typeof point.price !== "number" ||
        !Number.isFinite(point.price) ||
        typeof point.minute !== "string" ||
        !/^\d{2}:\d{2}$/.test(point.minute)) continue;

    const hour = Number(point.minute.slice(0, 2));
    const minute = Number(point.minute.slice(3));
    if (minute > 59) continue;

    const time = hour * 60 + minute;
    let session, position;

    if (time >= 570 && time <= 690) {
      session = 0;
      position = time - 570;
    } else if (time >= 780 && time <= 900) {
      session = 1;
      position = 120 + time - 780;
    } else {
      continue;
    }

    data.push({ point, time, session, position });
  }

  let low = Infinity;
  let high = -Infinity;

  for (const item of data) {
    low = Math.min(low, item.point.price);
    high = Math.max(high, item.point.price);
  }

  if (!data.length) {
    low = 0;
    high = 1;
  } else {
    const padding = high === low
      ? Math.max(Math.abs(low) * 0.005, 0.01)
      : (high - low) * 0.08;
    low -= padding;
    high += padding;
  }

  const decimals = Math.min(
    6,
    Math.max(2, 1 - Math.floor(Math.log10((high - low) / 4)))
  );
  const formatPrice = value => value.toFixed(decimals) + unit;
  const height = 240;
  const top = 30;
  const bottom = 207;
  const oldTouchAction = svg.style.touchAction;
  const oldUserSelect = svg.style.userSelect;

  let width = 0;
  let left = 72;
  let right = 0;
  let selected = -1;
  let pending = -1;
  let selectionFrame = 0;
  let resizeFrame = 0;
  let dragging = false;
  let activePointer = null;
  let guide, marker, caption;
  let disposed = false;
  let observer = null;

  svg.style.display = "block";
  svg.style.width = "100%";
  svg.style.height = height + "px";
  svg.style.touchAction = "pan-y";
  svg.style.userSelect = "none";
  svg.setAttribute("preserveAspectRatio", "none");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", "当日分时，单位"+unit);

  function node(tag, attributes, text) {
    const element = doc.createElementNS(NS, tag);
    for (const key in attributes) {
      element.setAttribute(key, String(attributes[key]));
    }
    if (text !== undefined) element.textContent = text;
    return element;
  }

  function x(position) {
    return left + position / 240 * (right - left);
  }

  function y(price) {
    return bottom - (price - low) / (high - low) * (bottom - top);
  }

  function showSelection(index) {
    if (!guide || index < 0 || index >= data.length) return;

    const item = data[index];
    const px = x(item.position);
    const py = y(item.point.price);

    guide.setAttribute("x1", px);
    guide.setAttribute("x2", px);
    guide.setAttribute("visibility", "visible");
    marker.setAttribute("cx", px);
    marker.setAttribute("cy", py);
    marker.setAttribute("visibility", "visible");
    caption.textContent = item.point.minute + "  " + formatPrice(item.point.price);
  }

  function render() {
    if (disposed) return;

    width = Math.max(240, svg.getBoundingClientRect().width || 640);
    left = Math.max(
      64,
      Math.max(formatPrice(low).length, formatPrice(high).length) * 6.5 + 12
    );
    left = Math.min(left, width * 0.4);
    right = width - 14;

    svg.setAttribute("viewBox", "0 0 " + width + " " + height);

    const fragment = doc.createDocumentFragment();
    fragment.appendChild(node("rect", {
      width,
      height,
      fill: "#ffffff"
    }));

    for (let i = 0; i <= 4; i++) {
      const price = high - i * (high - low) / 4;
      const py = top + i * (bottom - top) / 4;

      fragment.appendChild(node("line", {
        x1: left, x2: right, y1: py, y2: py,
        stroke: "#dce5ec", "stroke-width": 1
      }));
      fragment.appendChild(node("text", {
        x: left - 8, y: py + 4,
        fill: "#53687b", "font-size": 11,
        "font-family": "system-ui, sans-serif",
        "text-anchor": "end"
      }, formatPrice(price)));
    }

    const ticks = width < 480
      ? [[0, "09:30"], [120, "11:30/13:00"], [240, "15:00"]]
      : [[0, "09:30"], [60, "10:30"], [120, "11:30/13:00"],
         [180, "14:00"], [240, "15:00"]];

    for (const [position, label] of ticks) {
      const px = x(position);
      fragment.appendChild(node("line", {
        x1: px, x2: px, y1: top, y2: bottom,
        stroke: "#dce5ec",
        "stroke-dasharray": position === 120 ? "3 4" : "2 6"
      }));
      fragment.appendChild(node("text", {
        x: px, y: 228,
        fill: "#53687b", "font-size": 11,
        "font-family": "system-ui, sans-serif",
        "text-anchor": position === 0 ? "start" :
          position === 240 ? "end" : "middle"
      }, label));
    }

    const lineParts = [];
    const dotParts = [];
    let runStart = 0;

    function addSingleton(index) {
      const px = x(data[index].position);
      const py = y(data[index].point.price);
      const radius = 2.5;
      dotParts.push(
        "M", px - radius, py,
        "a", radius, radius, 0, 1, 0, radius * 2, 0,
        "a", radius, radius, 0, 1, 0, -radius * 2, 0
      );
    }

    for (let i = 0; i < data.length; i++) {
      const item = data[i];
      const previous = data[i - 1];
      const connected = previous &&
        item.session === previous.session &&
        item.time === previous.time + 1;

      if (!connected) {
        if (i > 0 && i - runStart === 1) addSingleton(runStart);
        runStart = i;
      }

      lineParts.push(
        connected ? "L" : "M",
        x(item.position),
        y(item.point.price)
      );
    }

    if (data.length && data.length - runStart === 1) addSingleton(runStart);

    fragment.appendChild(node("path", {
      d: lineParts.join(" "),
      fill: "none",
      stroke: "#1769aa",
      "stroke-width": 1.6,
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
      "vector-effect": "non-scaling-stroke"
    }));
    fragment.appendChild(node("path", {
      d: dotParts.join(" "),
      fill: "#1769aa"
    }));

    if (!data.length) {
      fragment.appendChild(node("text", {
        x: (left + right) / 2,
        y: (top + bottom) / 2,
        fill: "#53687b", "font-size": 13,
        "font-family": "system-ui, sans-serif",
        "text-anchor": "middle"
      }, "暂无有效交易点"));
    }

    guide = node("line", {
      y1: top, y2: bottom,
      stroke: "#517c9e", "stroke-dasharray": "3 3",
      visibility: "hidden", "pointer-events": "none"
    });
    marker = node("circle", {
      r: 4, fill: "#1769aa", stroke: "#ffffff",
      "stroke-width": 1.5,
      visibility: "hidden", "pointer-events": "none"
    });
    caption = node("text", {
      x: left, y: 18,
      fill: "#19344b", "font-size": 12,
      "font-family": "system-ui, sans-serif",
      "pointer-events": "none"
    });

    fragment.appendChild(guide);
    fragment.appendChild(marker);
    fragment.appendChild(caption);
    svg.replaceChildren(fragment);
    showSelection(selected);
  }

  function nearest(clientX) {
    if (!data.length) return -1;

    const rect = svg.getBoundingClientRect();
    if (!rect.width) return -1;

    const localX = (clientX - rect.left) * width / rect.width;
    const position = Math.max(
      0,
      Math.min(240, (localX - left) / (right - left) * 240)
    );

    let start = 0;
    let end = data.length;

    while (start < end) {
      const middle = (start + end) >>> 1;
      if (data[middle].position < position) start = middle + 1;
      else end = middle;
    }

    if (start === 0) return 0;
    if (start === data.length) return data.length - 1;

    return position - data[start - 1].position <=
      data[start].position - position ? start - 1 : start;
  }

  function requestSelection(event) {
    pending = nearest(event.clientX);
    if (pending < 0 || selectionFrame) return;

    selectionFrame = win.requestAnimationFrame(function () {
      selectionFrame = 0;
      if (disposed || pending < 0 || pending === selected) return;
      selected = pending;
      showSelection(selected);
      if (typeof select === "function") select(data[selected].point);
    });
  }

  function onDown(event) {
    if (event.isPrimary === false || event.button !== 0) return;
    dragging = true;
    activePointer = event.pointerId;
    try {
      svg.setPointerCapture(event.pointerId);
    } catch (_) {}
    requestSelection(event);
  }

  function onMove(event) {
    if (event.isPrimary === false) return;
    if (event.pointerType === "mouse" ||
        (dragging && event.pointerId === activePointer)) {
      requestSelection(event);
    }
  }

  function onEnd(event) {
    if (event.pointerId !== activePointer) return;
    if (event.type === "pointerup") requestSelection(event);
    dragging = false;
    activePointer = null;
    try {
      if (svg.hasPointerCapture(event.pointerId)) {
        svg.releasePointerCapture(event.pointerId);
      }
    } catch (_) {}
  }

  function onResize() {
    if (disposed || resizeFrame) return;
    resizeFrame = win.requestAnimationFrame(function () {
      resizeFrame = 0;
      const nextWidth = Math.max(240, svg.getBoundingClientRect().width || 640);
      if (Math.abs(nextWidth - width) > 0.5) render();
    });
  }

  svg.addEventListener("pointerdown", onDown);
  svg.addEventListener("pointermove", onMove);
  svg.addEventListener("pointerup", onEnd);
  svg.addEventListener("pointercancel", onEnd);
  svg.addEventListener("lostpointercapture", onEnd);

  if (typeof win.ResizeObserver === "function") {
    observer = new win.ResizeObserver(onResize);
    observer.observe(svg);
  } else {
    win.addEventListener("resize", onResize);
  }

  svg[cleanupKey] = function () {
    disposed = true;
    if (selectionFrame) win.cancelAnimationFrame(selectionFrame);
    if (resizeFrame) win.cancelAnimationFrame(resizeFrame);
    if (observer) observer.disconnect();
    else win.removeEventListener("resize", onResize);

    svg.removeEventListener("pointerdown", onDown);
    svg.removeEventListener("pointermove", onMove);
    svg.removeEventListener("pointerup", onEnd);
    svg.removeEventListener("pointercancel", onEnd);
    svg.removeEventListener("lostpointercapture", onEnd);

    if (activePointer !== null) {
      try {
        if (svg.hasPointerCapture(activePointer)) {
          svg.releasePointerCapture(activePointer);
        }
      } catch (_) {}
    }

    svg.style.touchAction = oldTouchAction;
    svg.style.userSelect = oldUserSelect;
    delete svg[cleanupKey];
  };

  render();
};
