(() => {
  "use strict";

  const instances = new WeakMap();
  const SVG_NS = "http://www.w3.org/2000/svg";
  const moneyFormatter = new Intl.NumberFormat("zh-CN", {
    style: "currency",
    currency: "CNY",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  });

  function svgElement(tag, attributes = {}) {
    const element = document.createElementNS(SVG_NS, tag);
    for (const [key, value] of Object.entries(attributes)) {
      element.setAttribute(key, String(value));
    }
    return element;
  }

  function text(value, fallback = "—") {
    return value == null || String(value).trim() === ""
      ? fallback
      : String(value);
  }

  function sumAmounts(items) {
    let sum = 0;
    let correction = 0;
    for (const item of items) {
      const adjusted = item.amount - correction;
      const next = sum + adjusted;
      correction = (next - sum) - adjusted;
      sum = next;
    }
    return sum;
  }

  /*
   * 按金额递归二分矩形，不预留板块标题、间距或内边距：
   * 板块矩形面积 ∝ 板块 amount 合计；
   * 品种矩形面积 ∝ 品种 amount。
   * 标题和边界仅作为覆盖层绘制，不参与金额或面积计算。
   */
  function partition(items, rectangle) {
    const ordered = items.slice().sort((a, b) => b.amount - a.amount);
    const result = [];
    const stack = [{ items: ordered, rectangle }];

    while (stack.length) {
      const current = stack.pop();
      const group = current.items;
      const box = current.rectangle;

      if (group.length === 1) {
        result.push({ ...box, item: group[0] });
        continue;
      }

      const total = sumAmounts(group);
      let partial = 0;
      let split = 1;
      let leftAmount = group[0].amount;
      let bestDistance = Infinity;

      for (let i = 1; i < group.length; i++) {
        partial += group[i - 1].amount;
        const distance = Math.abs(partial / total - 0.5);
        if (distance < bestDistance) {
          bestDistance = distance;
          split = i;
          leftAmount = partial;
        }
      }

      const fraction = Math.max(0, Math.min(1, leftAmount / total));
      let first;
      let second;

      if (box.width >= box.height) {
        const width = box.width * fraction;
        first = { ...box, width };
        second = {
          x: box.x + width,
          y: box.y,
          width: box.width - width,
          height: box.height
        };
      } else {
        const height = box.height * fraction;
        first = { ...box, height };
        second = {
          x: box.x,
          y: box.y + height,
          width: box.width,
          height: box.height - height
        };
      }

      stack.push({ items: group.slice(split), rectangle: second });
      stack.push({ items: group.slice(0, split), rectangle: first });
    }

    return result;
  }

  window.drawFuturesHeatmap = function drawFuturesHeatmap(host, rows, onSelect) {
    if (typeof host === "string") host = document.querySelector(host);
    if (!host || host.nodeType !== 1) {
      throw new TypeError("host 必须是 DOM 元素或有效选择器。");
    }
    if (!Array.isArray(rows)) {
      throw new TypeError("rows 必须是数组。");
    }
    if (onSelect != null && typeof onSelect !== "function") {
      throw new TypeError("onSelect 必须是函数。");
    }

    const ids = new Set();
    const data = rows.map((row, index) => {
      if (!row || typeof row !== "object") {
        throw new TypeError(`rows[${index}] 必须是对象。`);
      }
      if (
        !["string", "number"].includes(typeof row.id) ||
        (typeof row.id === "number" && !Number.isFinite(row.id)) ||
        (typeof row.id === "string" && !row.id.trim())
      ) {
        throw new TypeError(`rows[${index}].id 必须是有效的字符串或数字。`);
      }
      if (ids.has(row.id)) {
        throw new Error(`品种 id 重复：${String(row.id)}`);
      }
      ids.add(row.id);

      if (
        typeof row.amount !== "number" ||
        !Number.isFinite(row.amount) ||
        row.amount < 0
      ) {
        throw new TypeError(
          `rows[${index}].amount 必须是非负有限数，单位为人民币元。`
        );
      }

      return {
        original: row,
        id: row.id,
        name: text(row.name, String(row.id)),
        sector: text(row.sector, "未提供板块"),
        contract: text(row.contract),
        amount: row.amount,
        pct:
          typeof row.pct === "number" && Number.isFinite(row.pct)
            ? row.pct
            : null,
        date: text(row.date)
      };
    });

    const totalAmount = sumAmounts(data);
    if (!Number.isFinite(totalAmount)) {
      throw new RangeError("amount 合计超出 JavaScript 有限数值范围。");
    }

    const positiveRows = data.filter(row => row.amount > 0);
    const zeroRows = data.filter(row => row.amount === 0);
    const sectorMap = new Map();

    for (const row of positiveRows) {
      if (!sectorMap.has(row.sector)) sectorMap.set(row.sector, []);
      sectorMap.get(row.sector).push(row);
    }

    const sectors = Array.from(sectorMap, ([name, children]) => ({
      name,
      children,
      amount: sumAmounts(children)
    }));

    let maxAbsPct = 0;
    for (const row of data) {
      if (row.pct !== null) {
        maxAbsPct = Math.max(maxAbsPct, Math.abs(row.pct));
      }
    }

    function pctLabel(row) {
      if (row.pct === null) return "未提供";
      return `${row.pct > 0 ? "+" : ""}${row.pct.toFixed(2)}%`;
    }

    function fullLabel(row) {
      return [
        row.name,
        `板块：${row.sector}`,
        `合约：${row.contract}`,
        `成交额：${moneyFormatter.format(row.amount)}`,
        `相对昨结涨跌：${pctLabel(row)}`,
        `日期：${row.date}`
      ].join("；");
    }

    function colors(row) {
      if (row.pct === null) return { fill: "#e5e7eb", ink: "#374151" };
      if (row.pct === 0) return { fill: "#f1f3f5", ink: "#374151" };

      const strength = Math.sqrt(Math.abs(row.pct) / maxAbsPct);
      const from = row.pct > 0 ? [255, 233, 233] : [229, 245, 236];
      const to = row.pct > 0 ? [184, 28, 43] : [15, 115, 65];
      const rgb = from.map((value, i) =>
        Math.round(value + (to[i] - value) * strength)
      );
      const luminance = rgb
        .map(value => {
          const s = value / 255;
          return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
        })
        .reduce((sum, value, i) => sum + value * [0.2126, 0.7152, 0.0722][i], 0);

      return {
        fill: `rgb(${rgb.join(",")})`,
        ink: luminance < 0.24 ? "#ffffff" : "#17212b"
      };
    }

    instances.get(host)?.destroy();

    const root = document.createElement("div");
    root.style.cssText = [
      "width:100%",
      "min-width:0",
      "box-sizing:border-box",
      "font:13px/1.5 system-ui,-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif",
      "color:#e6ebf3",
      "background:#11161b"
    ].join(";");

    const header = document.createElement("div");
    header.style.cssText =
      "display:flex;flex-wrap:wrap;justify-content:space-between;gap:6px 20px;margin-bottom:8px";

    const heading = document.createElement("strong");
    heading.textContent = `期货成交额分板块树图 · 合计 ${moneyFormatter.format(totalAmount)}`;

    const legend = document.createElement("span");
    legend.textContent = "红：上涨 · 绿：下跌 · 浅灰：持平 · 灰：涨跌未提供";
    legend.style.color = "#becada";
    header.append(heading, legend);

    const help = document.createElement("div");
    help.textContent =
      "面积仅按人民币成交额计算；颜色按相对昨结涨跌幅。Tab 进入，方向键切换，Enter / 空格选择。";
    help.style.cssText = "color:#a6afbc;font-size:12px;margin-bottom:8px";

    const chart = document.createElement("div");
    chart.style.cssText = "width:100%;min-width:0;position:relative";
    root.append(header, help, chart);

    const tooltip = document.createElement("div");
    tooltip.setAttribute("role", "tooltip");
    tooltip.setAttribute("aria-hidden", "true");
    tooltip.style.cssText = [
      "display:none",
      "position:fixed",
      "z-index:30",
      "pointer-events:none",
      "box-sizing:border-box",
      "max-width:calc(100vw - 16px)",
      "padding:10px 12px",
      "border:1px solid #cbd5e1",
      "border-radius:7px",
      "background:#fff",
      "color:#1e293b",
      "box-shadow:0 5px 20px rgba(15,23,42,.16)",
      "font:13px/1.6 system-ui,-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif",
      "overflow-wrap:anywhere"
    ].join(";");

    host.append(root);
    (document.body || document.documentElement).append(tooltip);

    let previewRow=null;
    const preview=document.createElement('div');
    tooltip.style.width='min(325px,calc(100vw - 16px))';
    const sizeWatcher=new ResizeObserver(()=>{if(hovered||focused)positionTooltip(hovered||focused);});
    sizeWatcher.observe(tooltip);
    let destroyed = false;
    let frame = 0;
    let lastWidth = -1;
    let tileRecords = [];
    let tabId = positiveRows[0]?.id;
    let hovered = null;
    let focused = null;
    let pointer = null;

    function positionTooltip(record) {
      if (!record) return;
      const bounds = record.element.getBoundingClientRect();
      const viewportWidth = document.documentElement.clientWidth;
      const viewportHeight = document.documentElement.clientHeight;

      let x = pointer && hovered ? pointer.x + 14 : bounds.left + 10;
      let y = pointer && hovered ? pointer.y + 14 : bounds.bottom + 8;

      const tooltipBounds = tooltip.getBoundingClientRect();
      if (y + tooltipBounds.height > viewportHeight - 8) {
        y = pointer && hovered
          ? pointer.y - tooltipBounds.height - 14
          : bounds.top - tooltipBounds.height - 8;
      }
      x = Math.max(8, Math.min(x, viewportWidth - tooltipBounds.width - 8));
      y = Math.max(8, Math.min(y, viewportHeight - tooltipBounds.height - 8));
      tooltip.style.left = `${x}px`;
      tooltip.style.top = `${y}px`;
    }

    function updateInteraction() {
      const active = hovered || focused;

      for (const record of tileRecords) {
        const selected = record === active;
        record.outline.setAttribute("visibility", selected ? "visible" : "hidden");
        record.outline.setAttribute(
          "stroke",
          record === focused ? "#111827" : "#ffffff"
        );
      }

      if (!active) {
        FuturesPreview.clear(preview);previewRow=null;tooltip.setAttribute("aria-hidden","true");
        tooltip.style.display = "none";
        return;
      }

      if(previewRow===active.row){positionTooltip(active);return;}
      previewRow=active.row;
      tooltip.replaceChildren();
      const title = document.createElement("strong");
      title.textContent = active.row.name+" · "+active.row.contract;
      tooltip.append(title);

      for (const line of [
        "最新 "+(active.row.original.price??"—")+"　持仓量 "+(active.row.original.interest?.toLocaleString()??"—")+" 手",
        `板块：${active.row.sector}`,
        `合约：${active.row.contract}`,
        `成交额：${moneyFormatter.format(active.row.amount)}`,
        `相对昨结涨跌：${pctLabel(active.row)}`,
        `日期：${active.row.date}`
      ]) {
        const div = document.createElement("div");
        div.textContent = line;
        tooltip.append(div);
      }

      tooltip.setAttribute("aria-hidden","false");
      tooltip.append(preview);
      FuturesPreview.attach(preview,active.row.original).load();
      tooltip.style.display = "block";
      positionTooltip(active);
    }

    function setTabStop(record) {
      tabId = record.row.id;
      for (const tile of tileRecords) {
        tile.element.setAttribute("tabindex", tile === record ? "0" : "-1");
      }
    }

    function navigate(record, key) {
      const index = tileRecords.indexOf(record);
      if (key === "Home") return tileRecords[0];
      if (key === "End") return tileRecords[tileRecords.length - 1];

      const horizontal = key === "ArrowLeft" || key === "ArrowRight";
      const direction = key === "ArrowRight" || key === "ArrowDown" ? 1 : -1;
      const centerX = record.x + record.width / 2;
      const centerY = record.y + record.height / 2;

      let best = null;
      let bestScore = Infinity;
      for (const candidate of tileRecords) {
        if (candidate === record) continue;
        const dx = candidate.x + candidate.width / 2 - centerX;
        const dy = candidate.y + candidate.height / 2 - centerY;
        const forward = (horizontal ? dx : dy) * direction;
        if (forward <= 0) continue;
        const sideways = Math.abs(horizontal ? dy : dx);
        const score = forward + sideways * 3 + sideways ** 2 / forward;
        if (score < bestScore) {
          best = candidate;
          bestScore = score;
        }
      }

      return best || tileRecords[index];
    }

    function select(row) {
      if (!destroyed && onSelect) onSelect(row.original);
    }

    function render(force = false) {
      if (destroyed) return;
      const width = chart.getBoundingClientRect().width;
      if (!(width > 0) || (!force && Math.abs(width - lastWidth) < 0.5)) return;
      lastWidth = width;

      const restoreFocus = !!focused;
      const focusedId = focused?.row.id;
      hovered = null;
      focused = null;
      pointer = null;
      tooltip.style.display = "none";
      tileRecords = [];
      chart.replaceChildren();

      if (!positiveRows.length) {
        const empty = document.createElement("div");
        empty.textContent = data.length
          ? "成交额合计为 0，无法生成有面积的矩形。"
          : "暂无数据。";
        empty.style.cssText =
          "padding:36px 12px;text-align:center;background:#f8fafc;color:#64748b";
        chart.append(empty);
        return;
      }

      const height = Math.max(300, Math.min(720, width * 0.58));
      const svg = svgElement("svg", {
        width: "100%",
        height,
        viewBox: `0 0 ${width} ${height}`,
        role: "group",
        "aria-label": "按板块分组、按人民币成交额分配面积的期货树图"
      });
      svg.style.cssText = "display:block;overflow:hidden;touch-action:pan-y";
      const defs = svgElement("defs");
      const sectorOverlay = svgElement("g", { "pointer-events": "none" });
      svg.append(defs);
      chart.append(svg);

      const sectorBoxes = partition(sectors, { x: 0, y: 0, width, height });
      let clipIndex = 0;
      const prefix = `futures-${Math.random().toString(36).slice(2)}-`;

      for (const sectorBox of sectorBoxes) {
        const labelWidth = Math.min(
          sectorBox.width,
          18 + sectorBox.item.name.length * 13
        );
        const hasSectorLabel = sectorBox.width >= 48 && sectorBox.height >= 25;

        for (const box of partition(sectorBox.item.children, sectorBox)) {
          const row = box.item;
          const palette = colors(row);
          const group = svgElement("g", {
            role: "button",
            tabindex: row.id === tabId ? "0" : "-1",
            "aria-label": fullLabel(row)
          });
          group.style.cssText = "cursor:pointer;outline:none";

          const title = svgElement("title");
          title.textContent = fullLabel(row);
          group.append(
            title,
            svgElement("rect", {
              x: box.x,
              y: box.y,
              width: box.width,
              height: box.height,
              fill: palette.fill
            })
          );

          const clipId = prefix + clipIndex++;
          const clip = svgElement("clipPath", { id: clipId });
          clip.append(svgElement("rect", {
            x: box.x + Math.min(4, box.width / 2),
            y: box.y,
            width: Math.max(0, box.width - 8),
            height: box.height
          }));
          defs.append(clip);

          const underSectorLabel =
            hasSectorLabel &&
            box.x < sectorBox.x + labelWidth &&
            box.y < sectorBox.y + 25;
          const topPadding = underSectorLabel ? 32 : 19;

          if (box.width >= 38 && box.height >= topPadding + 3) {
            const labels = svgElement("g", {
              fill: palette.ink,
              "clip-path": `url(#${clipId})`,
              "pointer-events": "none"
            });
            const name = svgElement("text", {
              x: box.x + 7,
              y: box.y + topPadding,
              "font-size": 13,
              "font-weight": 600
            });
            name.textContent = box.width >= 125 ? row.name + " " + row.contract : row.name;
            labels.append(name);

            if (box.height >= topPadding + 24) {
              const change = svgElement("text", {
                x: box.x + 7,
                y: box.y + topPadding + 20,
                "font-size": 12
              });
              change.textContent =
                row.pct === null ? "涨跌未提供" : pctLabel(row);
              labels.append(change);
            }
            group.append(labels);
          }

          const inset = Math.min(1.5, box.width / 2, box.height / 2);
          const outline = svgElement("rect", {
            x: box.x + inset,
            y: box.y + inset,
            width: Math.max(0, box.width - inset * 2),
            height: Math.max(0, box.height - inset * 2),
            fill: "none",
            stroke: "#111827",
            "stroke-width": 2.5,
            visibility: "hidden",
            "pointer-events": "none"
          });
          group.append(outline);

          const record = { ...box, row, element: group, outline };
          tileRecords.push(record);

          group.addEventListener("pointerenter", event => {
            hovered = record;
            pointer = { x: event.clientX, y: event.clientY };
            updateInteraction();
          });
          group.addEventListener("pointermove", event => {
            pointer = { x: event.clientX, y: event.clientY };
            positionTooltip(hovered || focused);
          });
          group.addEventListener("pointerleave", () => {
            if (hovered === record) hovered = null;
            pointer = null;
            updateInteraction();
          });
          group.addEventListener("focus", () => {
            focused = record;
            setTabStop(record);
            updateInteraction();
          });
          group.addEventListener("blur", () => {
            if (focused === record) focused = null;
            updateInteraction();
          });
          bindMarketTile(group,()=>{
            setTabStop(record);group.focus();
            window.dispatchEvent(new CustomEvent('market-selection',{detail:row.original.symbol}));
          },()=>select(row));
          group.addEventListener("keydown", event => {
            if (
              ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"]
                .includes(event.key)
            ) {
              event.preventDefault();
              const target = navigate(record, event.key);
              if (target) {
                hovered = null;
                pointer = null;
                setTabStop(target);
                target.element.focus();
              }
            } else if (event.key === "Escape") {
              hovered = null;
              tooltip.style.display = "none";
            }
          });

          svg.append(group);
        }

        sectorOverlay.append(svgElement("rect", {
          x: sectorBox.x,
          y: sectorBox.y,
          width: sectorBox.width,
          height: sectorBox.height,
          fill: "none",
          stroke: "#ffffff",
          "stroke-width": 1.5
        }));

        if (hasSectorLabel) {
          sectorOverlay.append(svgElement("rect", {
            x: sectorBox.x,
            y: sectorBox.y,
            width: labelWidth,
            height: 25,
            fill: "#ffffff",
            "fill-opacity": 0.88
          }));
          const label = svgElement("text", {
            x: sectorBox.x + 7,
            y: sectorBox.y + 17,
            fill: "#263445",
            "font-size": 12,
            "font-weight": 700,
            textLength: Math.max(1, labelWidth - 14),
            lengthAdjust: "spacingAndGlyphs"
          });
          label.textContent = sectorBox.item.name;
          sectorOverlay.append(label);
        }
      }

      svg.append(sectorOverlay);

      if (!tileRecords.some(record => record.row.id === tabId)) {
        setTabStop(tileRecords[0]);
      }
      if (restoreFocus) {
        const target = tileRecords.find(record => record.row.id === focusedId);
        target?.element.focus({ preventScroll: true });
      }
    }

    if (zeroRows.length) {
      const details = document.createElement("details");
      details.style.cssText = "margin-top:10px;font-size:12px;color:#64748b";
      const summary = document.createElement("summary");
      summary.textContent =
        `零成交额品种（${zeroRows.length}）：面积为 0，不赋予虚构面积`;
      summary.style.cursor = "pointer";
      details.append(summary);

      const list = document.createElement("div");
      list.style.cssText = "display:flex;flex-wrap:wrap;gap:6px;margin-top:8px";

      for (const row of zeroRows) {
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = `${row.name} · ${moneyFormatter.format(row.amount)}`;
        button.setAttribute("aria-label", fullLabel(row));
        button.title = fullLabel(row);
        button.style.cssText =
          "background:#fff;border:1px solid #cbd5e1;border-radius:4px;padding:5px 8px;color:#334155;cursor:pointer;font:inherit";

        const record = { row, element: button };
        button.addEventListener("pointerenter", event => {
          hovered = record;
          pointer = { x: event.clientX, y: event.clientY };
          updateInteraction();
        });
        button.addEventListener("pointerleave", () => {
          if (hovered === record) hovered = null;
          pointer = null;
          updateInteraction();
        });
        button.addEventListener("focus", () => {
          focused = record;
          updateInteraction();
        });
        button.addEventListener("blur", () => {
          if (focused === record) focused = null;
          updateInteraction();
        });
        button.addEventListener("keydown", event => {
          if (event.key === "Escape") tooltip.style.display = "none";
        });
        bindMarketTile(button,()=>window.dispatchEvent(new CustomEvent("market-selection",{detail:row.original.symbol})),()=>select(row));
        list.append(button);
      }

      details.append(list);
      root.append(details);
    }

    function scheduleRender() {
      if (destroyed || frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        render();
      });
    }

    function hideOnViewportChange() {
      hovered = null;
      pointer = null;
      tooltip.style.display = "none";
    }

    const observer =
      typeof ResizeObserver === "function"
        ? new ResizeObserver(scheduleRender)
        : null;

    observer?.observe(chart);
    window.addEventListener("resize", scheduleRender);
    window.addEventListener("scroll", hideOnViewportChange, true);

    const controller = {
      redraw() {
        render(true);
      },
      destroy() {
        if (destroyed) return;
        destroyed = true;
        if (frame) cancelAnimationFrame(frame);
        observer?.disconnect();
        window.removeEventListener("resize", scheduleRender);
        window.removeEventListener("scroll", hideOnViewportChange, true);
        root.remove();
        FuturesPreview.clear(preview);sizeWatcher.disconnect();tooltip.remove();
        if (instances.get(host) === controller) instances.delete(host);
      }
    };

    instances.set(host, controller);
    render(true);
    return controller;
  };
})();
