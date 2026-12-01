// github-pages/gold-chart.js
(function () {
  "use strict";

  const NS = "http://www.w3.org/2000/svg";
  const instances = new WeakMap();
  let nextId = 0;

  window.drawGoldMinutes = function (svg, points, onSelect, unit) {
    if (!svg || svg.namespaceURI !== NS || svg.localName !== "svg") {
      throw new TypeError("请传入有效的 SVG 元素。");
    }

    const previous = instances.get(svg);
    if (previous) previous.destroy();

    const unitText = unit == null ? "元/克" : String(unit);
    const minuteMap = new Map();

    // 仅使用明确的北京时间日期，不根据 HH:mm 推断日期或交易日。
    for (const point of Array.isArray(points) ? points : []) {
      if (!point || typeof point.stamp !== "string") continue;
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+08:00$/.test(point.stamp)) {
        continue;
      }

      const time = Date.parse(point.stamp);
      if (!Number.isFinite(time)) continue;

      // 拒绝被 Date.parse 自动修正的非法日期、时间。
      const localISO = new Date(time + 8 * 3600000).toISOString().slice(0, 19);
      if (localISO !== point.stamp.slice(0, 19)) continue;

      const price = point.price;
      if (typeof price !== "number" || !Number.isFinite(price)) continue;

      const minuteKey = Math.floor(time / 60000);
      const existing = minuteMap.get(minuteKey);

      // 同一真实分钟只画一个点：保留时间最新的记录，同时间保留最后一条。
      if (!existing || time >= existing.time) {
        minuteMap.set(minuteKey, { point, time, minuteKey, price });
      }
    }

    const data = Array.from(minuteMap.values()).sort((a, b) => a.time - b.time);
    const id = "gold-minutes-" + (++nextId);
    const height = 320;
    let width = 800;
    let selected = -1;
    let geometry = null;
    let overlay = null;
    let observer = null;
    let frame = 0;
    let destroyed = false;
    const removers = [];

    function element(name, attributes, text) {
      const node = document.createElementNS(NS, name);
      for (const [key, value] of Object.entries(attributes || {})) {
        node.setAttribute(key, String(value));
      }
      if (text != null) node.textContent = String(text);
      return node;
    }

    function append(parent, name, attributes, text) {
      const node = element(name, attributes, text);
      parent.appendChild(node);
      return node;
    }

    function listen(target, type, handler, options) {
      target.addEventListener(type, handler, options);
      removers.push(() => target.removeEventListener(type, handler, options));
    }

    function number(value, digits) {
      return value.toLocaleString("zh-CN", {
        minimumFractionDigits: digits,
        maximumFractionDigits: digits
      });
    }

    function fullTime(row) {
      return row.point.stamp.slice(0, 19).replace("T", " ");
    }

    function tickTime(row) {
      const stamp = row.point.stamp;
      return stamp.slice(5, 10) + " " + stamp.slice(11, 16);
    }

    function labelSelection(row) {
      return fullTime(row) + "，价格 " + number(row.price, 2) +
        (unitText ? " " + unitText : "") + "，北京时间";
    }

    svg.style.display = "block";
    svg.style.width = "100%";
    svg.style.height = height + "px";
    svg.style.background = "#ffffff";
    svg.style.fontFamily = 'system-ui, "Microsoft YaHei", sans-serif';
    svg.style.fontSize = "12px";
    svg.style.touchAction = "pan-y";
    svg.setAttribute("height", String(height));
    svg.setAttribute("role", "img");
    svg.setAttribute("tabindex", "0");
    svg.setAttribute("focusable", "true");
    svg.setAttribute("aria-labelledby", id + "-title");
    svg.setAttribute("aria-describedby", id + "-desc " + id + "-status");

    function showSelection(index, notify) {
      if (!data.length || !geometry || !overlay) return;
      index = Math.max(0, Math.min(data.length - 1, index));
      const changed = selected !== index;
      selected = index;

      const row = data[index];
      const { x, y, left, right, top, bottom } = geometry;
      const px = x(index);
      const py = y(row.price);

      overlay.group.setAttribute("visibility", "visible");
      overlay.line.setAttribute("x1", px);
      overlay.line.setAttribute("x2", px);
      overlay.line.setAttribute("y1", top);
      overlay.line.setAttribute("y2", bottom);
      overlay.dot.setAttribute("cx", px);
      overlay.dot.setAttribute("cy", py);

      const tooltipWidth = Math.min(270, width - 16);
      const tooltipHeight = 72;
      let tx = px + 12;
      if (tx + tooltipWidth > width - 8) tx = px - tooltipWidth - 12;
      tx = Math.max(8, Math.min(width - tooltipWidth - 8, tx));
      const ty = Math.max(top + 4, Math.min(bottom - tooltipHeight, py - 82));

      overlay.box.setAttribute("x", tx);
      overlay.box.setAttribute("y", ty);
      overlay.box.setAttribute("width", tooltipWidth);
      overlay.date.setAttribute("x", tx + 10);
      overlay.date.setAttribute("y", ty + 20);
      overlay.date.textContent = fullTime(row);
      overlay.price.setAttribute("x", tx + 10);
      overlay.price.setAttribute("y", ty + 41);
      overlay.price.textContent = "价格：" + number(row.price, 2) +
        (unitText ? " " + unitText : "");
      overlay.zone.setAttribute("x", tx + 10);
      overlay.zone.setAttribute("y", ty + 60);

      const message = labelSelection(row);
      overlay.status.textContent = message;
      overlay.title.textContent = message;

      if (notify && changed && typeof onSelect === "function") {
        onSelect(row.point);
      }
    }

    function hideSelection() {
      selected = -1;
      if (overlay) {
        overlay.group.setAttribute("visibility", "hidden");
        overlay.status.textContent = "使用左右方向键查看分钟价格。";
      }
    }

    function render() {
      if (destroyed) return;
      width = Math.max(280, svg.getBoundingClientRect().width || 800);
      svg.setAttribute("viewBox", "0 0 " + width + " " + height);
      svg.replaceChildren();
      geometry = null;
      overlay = null;

      append(svg, "title", { id: id + "-title" }, "黄金分钟价格走势图");
      append(svg, "desc", { id: id + "-desc" },
        "北京时间。按实际日期时间排序，同一分钟去重。" +
        "横轴为已提供的交易分钟序号，各点等间距；实际间隔超过两分钟时断线。" +
        "不补点，不推断交易日。左右方向键浏览，Home 和 End 跳到首尾，Escape 隐藏提示。"
      );
      const status = append(svg, "text", {
        id: id + "-status",
        "aria-live": "polite",
        "aria-atomic": "true",
        opacity: 0,
        "pointer-events": "none",
        x: 0,
        y: 0
      }, data.length ? "使用左右方向键查看分钟价格。" : "暂无有效分钟数据。");

      append(svg, "rect", {
        x: 0, y: 0, width, height, fill: "#ffffff",
        "aria-hidden": "true"
      });

      if (!data.length) {
        append(svg, "text", {
          x: width / 2, y: height / 2,
          "text-anchor": "middle", fill: "#64748b",
          "aria-hidden": "true"
        }, "暂无有效分钟数据");
        return;
      }

      let minimum = data[0].price;
      let maximum = minimum;
      for (const row of data) {
        minimum = Math.min(minimum, row.price);
        maximum = Math.max(maximum, row.price);
      }

      const padding = maximum === minimum
        ? Math.max(Math.abs(minimum) * 0.002, 0.01)
        : (maximum - minimum) * 0.08;
      const low = minimum - padding;
      const high = maximum + padding;
      const range = high - low;
      const digits = range < 0.1 ? 4 : range < 1 ? 3 : 2;
      const axisLabels = Array.from({ length: 5 }, (_, i) =>
        number(low + range * i / 4, digits)
      );
      const left = Math.min(width * 0.42,
        Math.max(58, Math.max(...axisLabels.map(s => s.length)) * 7 + 14));
      const right = width - 18;
      const top = 38;
      const bottom = height - 65;
      const x = index => data.length === 1
        ? (left + right) / 2
        : left + index * (right - left) / (data.length - 1);
      const y = price => bottom - (price - low) / range * (bottom - top);
      geometry = { x, y, left, right, top, bottom };

      const drawing = append(svg, "g", { "aria-hidden": "true" });

      append(drawing, "text", {
        x: left, y: 21, fill: "#334155"
      }, "价格" + (unitText ? "（" + unitText + "）" : ""));

      for (let i = 0; i < 5; i++) {
        const py = bottom - i * (bottom - top) / 4;
        append(drawing, "line", {
          x1: left, x2: right, y1: py, y2: py,
          stroke: "#e2e8f0", "stroke-width": 1
        });
        append(drawing, "text", {
          x: left - 8, y: py + 4,
          "text-anchor": "end", fill: "#64748b"
        }, axisLabels[i]);
      }

      append(drawing, "path", {
        d: `M ${left} ${top} V ${bottom} H ${right}`,
        fill: "none", stroke: "#94a3b8", "stroke-width": 1
      });

      // 横坐标仅按已有分钟的序号排列；休市缺口不占额外横轴宽度。
      let path = "";
      data.forEach((row, index) => {
        const disconnected = index === 0 ||
          row.minuteKey - data[index - 1].minuteKey > 2;
        path += (disconnected ? "M " : " L ") +
          x(index) + " " + y(row.price) + " ";
      });
      append(drawing, "path", {
        d: path, fill: "none", stroke: "#b7791f",
        "stroke-width": 2, "stroke-linejoin": "round",
        "stroke-linecap": "round"
      });

      // 断线段中的孤立分钟仍然可见，不连接没有提供的数据。
      data.forEach((row, index) => {
        const isolatedLeft = index === 0 ||
          row.minuteKey - data[index - 1].minuteKey > 2;
        const isolatedRight = index === data.length - 1 ||
          data[index + 1].minuteKey - row.minuteKey > 2;
        if (isolatedLeft && isolatedRight) {
          append(drawing, "circle", {
            cx: x(index), cy: y(row.price), r: 3, fill: "#b7791f"
          });
        }
      });

      const tickCount = Math.min(data.length,
        Math.max(2, Math.floor((right - left) / 125) + 1));
      const tickIndices = new Set();
      for (let i = 0; i < tickCount; i++) {
        tickIndices.add(tickCount === 1 ? 0 :
          Math.round(i * (data.length - 1) / (tickCount - 1)));
      }

      for (const index of tickIndices) {
        const px = x(index);
        append(drawing, "line", {
          x1: px, x2: px, y1: bottom, y2: bottom + 5, stroke: "#94a3b8"
        });
        append(drawing, "text", {
          x: px, y: bottom + 23, fill: "#64748b",
          "text-anchor": data.length === 1 ? "middle" :
            index === 0 ? "start" :
              index === data.length - 1 ? "end" : "middle"
        }, tickTime(data[index]));
      }

      append(drawing, "text", {
        x: (left + right) / 2, y: height - 12,
        "text-anchor": "middle", fill: "#64748b"
      }, "交易分钟序号 · 北京时间 · 不补缺失数据");

      const group = append(svg, "g", {
        visibility: "hidden", "pointer-events": "none", "aria-hidden": "true"
      });
      const title = append(group, "title", {});
      const line = append(group, "line", {
        stroke: "#64748b", "stroke-width": 1, "stroke-dasharray": "4 4"
      });
      const dot = append(group, "circle", {
        r: 4, fill: "#b7791f", stroke: "#ffffff", "stroke-width": 2
      });
      const box = append(group, "rect", {
        height: 72, rx: 6, fill: "#ffffff",
        stroke: "#cbd5e1", "stroke-width": 1
      });
      const date = append(group, "text", { fill: "#334155" });
      const price = append(group, "text", {
        fill: "#854d0e", "font-weight": "600"
      });
      const zone = append(group, "text", { fill: "#64748b" }, "北京时间（UTC+08:00）");
      overlay = { group, title, line, dot, box, date, price, zone, status };

      if (selected >= 0) showSelection(selected, false);
    }

    function selectAtPointer(event) {
      if (!geometry || !data.length) return;
      const matrix = svg.getScreenCTM();
      if (!matrix) return;
      const position = svg.createSVGPoint();
      position.x = event.clientX;
      position.y = event.clientY;
      const local = position.matrixTransform(matrix.inverse());
      const { left, right, top, bottom } = geometry;
      if (local.x < left || local.x > right ||
          local.y < top || local.y > bottom) {
        if (event.pointerType !== "touch") hideSelection();
        return;
      }
      const index = data.length === 1 ? 0 :
        Math.round((local.x - left) / (right - left) * (data.length - 1));
      showSelection(index, true);
    }

    listen(svg, "pointermove", selectAtPointer);
    listen(svg, "pointerdown", selectAtPointer);
    listen(svg, "pointerleave", () => {
      if (document.activeElement !== svg) hideSelection();
    });
    listen(svg, "focus", () => {
      if (selected < 0 && data.length) showSelection(0, true);
    });
    listen(svg, "blur", hideSelection);
    listen(svg, "keydown", event => {
      if (!data.length) return;
      let index = selected < 0 ? 0 : selected;
      switch (event.key) {
        case "ArrowLeft": index = selected < 0 ? 0 : index - 1; break;
        case "ArrowRight": index = selected < 0 ? 0 : index + 1; break;
        case "Home": index = 0; break;
        case "End": index = data.length - 1; break;
        case "Escape":
          event.preventDefault();
          hideSelection();
          return;
        default: return;
      }
      event.preventDefault();
      showSelection(index, true);
    });

    function scheduleResize() {
      if (frame || destroyed) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        const nextWidth = Math.max(280, svg.getBoundingClientRect().width || 800);
        if (Math.abs(nextWidth - width) > 0.5) render();
      });
    }

    render();
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(scheduleResize);
      observer.observe(svg);
    } else {
      listen(window, "resize", scheduleResize);
    }

    const instance = {
      destroy() {
        destroyed = true;
        if (observer) observer.disconnect();
        if (frame) cancelAnimationFrame(frame);
        removers.forEach(remove => remove());
        if (instances.get(svg) === instance) instances.delete(svg);
      }
    };
    instances.set(svg, instance);

    // 可选：调用返回的函数停止监听；再次绘制同一 SVG 时自动清理旧监听。
    return instance.destroy;
  };
})();
