(() => {
  "use strict";

  const NS = "http://www.w3.org/2000/svg";
  const instances = new WeakMap();
  const COLORS = {
    DIF: "#d97706",
    DEA: "#7c3aed",
    RSI: "#2563eb",
    up: "#dc2626",   // 红涨
    down: "#16a34a", // 绿跌
    text: "#334155",
    muted: "#64748b",
    grid: "#e2e8f0"
  };
  const PALETTE = ["#2563eb", "#d97706", "#7c3aed", "#0891b2", "#db2777"];

  function svgNode(tag, attrs = {}, text) {
    const node = document.createElementNS(NS, tag);
    for (const [key, value] of Object.entries(attrs)) {
      node.setAttribute(key, String(value));
    }
    if (text !== undefined) node.textContent = String(text);
    return node;
  }

  function format(value) {
    if (!Number.isFinite(value)) return "—";
    if (value !== 0 && Math.abs(value) < 0.0001) {
      return value.toExponential(2);
    }
    return value.toLocaleString("zh-CN", {
      maximumFractionDigits: 4
    });
  }

  function dateKey(date) {
    return date instanceof Date ? String(date.getTime()) : String(date);
  }

  function dateLabel(date) {
    if (date == null) return "—";
    if (date instanceof Date) {
      if (!Number.isFinite(date.getTime())) return "—";
      return [
        date.getFullYear(),
        String(date.getMonth() + 1).padStart(2, "0"),
        String(date.getDate()).padStart(2, "0")
      ].join("-");
    }
    return String(date);
  }

  window.IndicatorPane = {
    // 再次绘制同一 host 会自动销毁旧实例；移除 host 前请调用 destroy()。
    draw(host, points, kind, onSelect) {
      if (!host || host.nodeType !== 1) {
        throw new TypeError("host 必须是 DOM 元素");
      }

      instances.get(host)?.destroy();

      const type = String(kind || "指标").toUpperCase();
      const isMACD = type === "MACD";
      const isRSI = type.startsWith("RSI");
      const source = Array.isArray(points) ? points : [];
      const keys = isMACD ? ["DIF", "DEA", "柱"] : [];

      if (!isMACD) {
        for (const point of source) {
          const values = point?.values;
          if (!values || typeof values !== "object") continue;
          for (const key of Object.keys(values)) {
            if (!keys.includes(key)) keys.push(key);
          }
        }
        if (!keys.length && isRSI) keys.push("RSI");
      }

      // 快照数据：null、undefined、NaN、字符串均视为缺失，不转为 0。
      let data = source.map(point => {
        const values = point?.values;
        const normalized = Object.create(null);
        for (const key of keys) {
          const value = values && typeof values === "object" ? values[key] : null;
          normalized[key] =
            typeof value === "number" && Number.isFinite(value) ? value : null;
        }
        return { date: point?.date, values: normalized };
      });

      const dates = new Map();
      data.forEach((point, index) => {
        if (!dates.has(dateKey(point.date))) {
          dates.set(dateKey(point.date), index);
        }
      });

      const colorOf = key => {
        if (key === "柱") return COLORS.up;
        return COLORS[key] || PALETTE[Math.max(0, keys.indexOf(key)) % PALETTE.length];
      };

      let min = isRSI ? 0 : Infinity;
      let max = isRSI ? 100 : -Infinity;
      for (const point of data) {
        for (const key of keys) {
          const value = point.values[key];
          if (value === null) continue;
          min = Math.min(min, value);
          max = Math.max(max, value);
        }
      }
      if (!Number.isFinite(min) || !Number.isFinite(max)) {
        min = isRSI ? 0 : -1;
        max = isRSI ? 100 : 1;
      }
      if (isMACD) {
        min = Math.min(min, 0);
        max = Math.max(max, 0);
      }
      if (min === max) {
        const padding = Math.max(Math.abs(min) * 0.1, 1);
        min -= padding;
        max += padding;
      } else if (!isRSI) {
        const padding = (max - min) * 0.08;
        min -= padding;
        max += padding;
      }

      const root = document.createElement("div");
      Object.assign(root.style, {
        width: "100%",
        minWidth: "0",
        boxSizing: "border-box",
        font: '12px/1.5 system-ui, "Microsoft YaHei", sans-serif',
        color: COLORS.text
      });

      const header = document.createElement("div");
      Object.assign(header.style, {
        display: "flex",
        flexWrap: "wrap",
        alignItems: "center",
        gap: "4px 14px",
        padding: "4px 8px",
        minHeight: "26px"
      });

      const title = document.createElement("strong");
      title.textContent = type;
      const selectedDate = document.createElement("span");
      selectedDate.style.color = COLORS.muted;
      header.append(title, selectedDate);

      const legend = new Map();
      for (const key of keys) {
        const item = document.createElement("span");
        Object.assign(item.style, {
          display: "inline-flex",
          alignItems: "center",
          gap: "5px"
        });

        const swatch = document.createElement("span");
        Object.assign(swatch.style, {
          display: "inline-block",
          width: "9px",
          height: "9px",
          borderRadius: key === "柱" ? "1px" : "50%",
          background: key === "柱"
            ? `linear-gradient(90deg, ${COLORS.up} 50%, ${COLORS.down} 50%)`
            : colorOf(key)
        });

        const label = document.createElement("span");
        item.append(swatch, label);
        header.append(item);
        legend.set(key, label);
      }

      const chart = svgNode("svg", {
        width: "100%",
        height: "190",
        role: "group",
        tabindex: "0",
        "aria-label": `${type}辅助图；左右键选择日期，Home、End选择首尾日期`
      });
      Object.assign(chart.style, {
        display: "block",
        width: "100%",
        height: "190px",
        touchAction: "none",
        cursor: "crosshair"
      });

      const live = document.createElement("span");
      live.setAttribute("role", "status");
      live.setAttribute("aria-live", "polite");
      live.setAttribute("aria-atomic", "true");
      Object.assign(live.style, {
        position: "absolute",
        width: "1px",
        height: "1px",
        padding: "0",
        margin: "-1px",
        overflow: "hidden",
        clipPath: "inset(50%)",
        whiteSpace: "nowrap"
      });

      root.append(header, chart, live);
      host.append(root);

      let dead = false;
      let selected = data.length ? data.length - 1 : -1;
      let width = 640;
      let left = 72;
      let right = 628;
      const top = 12;
      const bottom = 163;
      const height = 190;
      let overlay = null;
      let activePointer = null;
      let frame = 0;
      let observer = null;

      const step = () => (right - left) / Math.max(1, data.length);
      const x = index => left + step() * (index + 0.5);
      const y = value => top + (max - value) / (max - min) * (bottom - top);

      function updateSelection() {
        if (dead) return;
        const point = data[selected];
        selectedDate.textContent = point ? dateLabel(point.date) : "无数据";

        const descriptions = [];
        for (const key of keys) {
          const value = point ? point.values[key] : null;
          const text = `${key} ${format(value)}`;
          legend.get(key).textContent = text;
          descriptions.push(text);
        }

        live.textContent = point
          ? `${type}，${dateLabel(point.date)}，${descriptions.join("，")}`
          : `${type}，无数据`;

        if (!overlay) return;
        overlay.replaceChildren();
        if (!point) return;

        overlay.append(svgNode("line", {
          x1: x(selected), x2: x(selected),
          y1: top, y2: bottom,
          stroke: COLORS.muted,
          "stroke-width": 1,
          "stroke-dasharray": "3 3"
        }));

        for (const key of keys) {
          const value = point.values[key];
          if (value === null || (isMACD && key === "柱")) continue;
          overlay.append(svgNode("circle", {
            cx: x(selected), cy: y(value), r: 3,
            fill: colorOf(key), stroke: "#fff", "stroke-width": 1.5
          }));
        }
      }

      function render() {
        if (dead) return;
        width = Math.max(240, root.getBoundingClientRect().width || 640);
        left = 72;
        right = width - 12;
        chart.setAttribute("viewBox", `0 0 ${width} ${height}`);
        chart.replaceChildren();

        function horizontal(value, label, dashed = false) {
          chart.append(svgNode("line", {
            x1: left, x2: right, y1: y(value), y2: y(value),
            stroke: COLORS.grid,
            "stroke-width": 1,
            ...(dashed ? { "stroke-dasharray": "4 4" } : {})
          }));
          chart.append(svgNode("text", {
            x: left - 7, y: y(value),
            fill: COLORS.muted,
            "font-size": 11,
            "text-anchor": "end",
            "dominant-baseline": "middle"
          }, label));
        }

        horizontal(max, format(max));
        horizontal(min, format(min));
        if (isRSI) {
          horizontal(70, "70", true);
          horizontal(30, "30", true);
        } else if (min < 0 && max > 0) {
          horizontal(0, "0");
        }

        if (isMACD) {
          const barWidth = Math.max(0.2, Math.min(18, step() * 0.7));
          for (let index = 0; index < data.length; index++) {
            const value = data[index].values["柱"];
            if (value === null) continue;
            const zeroY = y(0);
            const valueY = y(value);
            chart.append(svgNode("rect", {
              x: x(index) - barWidth / 2,
              y: Math.min(zeroY, valueY),
              width: barWidth,
              height: Math.abs(zeroY - valueY),
              fill: value >= 0 ? COLORS.up : COLORS.down
            }));
          }
        }

        for (const key of keys) {
          if (isMACD && key === "柱") continue;
          let path = "";
          let connected = false;
          for (let index = 0; index < data.length; index++) {
            const value = data[index].values[key];
            if (value === null) {
              connected = false;
              continue;
            }
            path += `${connected ? "L" : "M"}${x(index)},${y(value)} `;
            connected = true;
          }
          if (path) {
            chart.append(svgNode("path", {
              d: path,
              fill: "none",
              stroke: colorOf(key),
              "stroke-width": 1.5,
              "stroke-linecap": "round",
              "stroke-linejoin": "round"
            }));
          }
        }

        if (data.length) {
          chart.append(svgNode("text", {
            x: left, y: height - 7,
            fill: COLORS.muted, "font-size": 11
          }, dateLabel(data[0].date)));

          if (data.length > 1) {
            chart.append(svgNode("text", {
              x: right, y: height - 7,
              fill: COLORS.muted, "font-size": 11,
              "text-anchor": "end"
            }, dateLabel(data[data.length - 1].date)));
          }
        } else {
          chart.append(svgNode("text", {
            x: (left + right) / 2,
            y: (top + bottom) / 2,
            fill: COLORS.muted, "text-anchor": "middle",
            "font-size": 12
          }, "暂无指标数据"));
        }

        overlay = svgNode("g", { "pointer-events": "none" });
        chart.append(overlay);
        updateSelection();
      }

      function choose(index, notify) {
        if (dead || !data.length) return false;
        index = Math.max(0, Math.min(data.length - 1, index));
        if (selected === index) return true;
        selected = index;
        updateSelection();
        if (notify && typeof onSelect === "function") {
          onSelect(data[index].date);
        }
        return true;
      }

      function selectAtPointer(event) {
        if (!data.length) return;
        const rect = chart.getBoundingClientRect();
        if (!rect.width) return;
        const localX = (event.clientX - rect.left) * width / rect.width;
        choose(Math.floor((localX - left) / step()), true);
      }

      function pointerDown(event) {
        if (!event.isPrimary || (event.pointerType === "mouse" && event.button !== 0)) {
          return;
        }
        activePointer = event.pointerId;
        chart.focus({ preventScroll: true });
        try {
          chart.setPointerCapture(event.pointerId);
        } catch (_) {}
        event.preventDefault();
        // 点击当前日期也通知主图，但不重复触发一次移动选择。
        const previous = selected;
        selectAtPointer(event);
        if (!dead && previous === selected && selected >= 0 &&
            typeof onSelect === "function") {
          onSelect(data[selected].date);
        }
      }

      function pointerMove(event) {
        if (!event.isPrimary) return;
        if (event.pointerId === activePointer ||
            (activePointer === null && event.pointerType === "mouse")) {
          selectAtPointer(event);
        }
      }

      function pointerEnd(event) {
        if (event.pointerId !== activePointer) return;
        activePointer = null;
        try {
          if (chart.hasPointerCapture(event.pointerId)) {
            chart.releasePointerCapture(event.pointerId);
          }
        } catch (_) {}
      }

      function keyDown(event) {
        if (!data.length) return;
        let target;
        switch (event.key) {
          case "ArrowLeft": target = selected - 1; break;
          case "ArrowRight": target = selected + 1; break;
          case "Home": target = 0; break;
          case "End": target = data.length - 1; break;
          default: return;
        }
        event.preventDefault();
        choose(target, true);
      }

      function scheduleRender() {
        if (dead || frame) return;
        frame = requestAnimationFrame(() => {
          frame = 0;
          render();
        });
      }

      chart.addEventListener("pointerdown", pointerDown);
      chart.addEventListener("pointermove", pointerMove);
      chart.addEventListener("pointerup", pointerEnd);
      chart.addEventListener("pointercancel", pointerEnd);
      chart.addEventListener("lostpointercapture", pointerEnd);
      chart.addEventListener("keydown", keyDown);

      const controller = {
        // 主图同步调用；不触发 onSelect，避免双方递归。
        select(date) {
          if (dead) return false;
          const index = dates.get(dateKey(date));
          return index === undefined ? false : choose(index, false);
        },
        destroy() {
          if (dead) return;
          dead = true;
          observer?.disconnect();
          window.removeEventListener("resize", scheduleRender);
          if (frame) cancelAnimationFrame(frame);
          frame = 0;

          chart.removeEventListener("pointerdown", pointerDown);
          chart.removeEventListener("pointermove", pointerMove);
          chart.removeEventListener("pointerup", pointerEnd);
          chart.removeEventListener("pointercancel", pointerEnd);
          chart.removeEventListener("lostpointercapture", pointerEnd);
          chart.removeEventListener("keydown", keyDown);

          if (activePointer !== null) {
            try {
              if (chart.hasPointerCapture(activePointer)) {
                chart.releasePointerCapture(activePointer);
              }
            } catch (_) {}
          }
          activePointer = null;
          root.remove();
          chart.replaceChildren();
          overlay = null;
          data = [];
          dates.clear();
          legend.clear();
          onSelect = null;
          if (instances.get(host) === controller) instances.delete(host);
        }
      };

      instances.set(host, controller);
      render();
      if (typeof ResizeObserver === "function") {
        observer = new ResizeObserver(scheduleRender);
        observer.observe(root);
      } else {
        window.addEventListener("resize", scheduleRender);
      }
      return controller;
    }
  };
})();
