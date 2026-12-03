window.drawDailyCandles = function (svg, bars, selectDay, unit = "元", volumeUnit = "", priceScale = 1, priceRange = null) {
  const NS = "http://www.w3.org/2000/svg";
  svg.quoteCursorCleanup?.();
  svg.replaceChildren();

  const data = (Array.isArray(bars) ? bars : []).map(bar => ({
    bar,
    open: Number(bar.open),
    high: Number(bar.high),
    low: Number(bar.low),
    close: Number(bar.close)
  })).filter(d =>
    [d.open, d.high, d.low, d.close].every(Number.isFinite)
  );
  if (!data.length) return;

  svg.style.display = "block";
  svg.style.width = "100%";
  const width = svg.getBoundingClientRect().width ||
    (svg.parentElement && svg.parentElement.clientWidth) || 320;
  const height = svg.closest(".candle-workspace") ? (svg.clientHeight || 260) : (width < 480 ? 240 : 300);
  svg.setAttribute("height", height);
  svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", "K线图，单位"+unit);

  const left = 72, right = 12, top = 24, bottom = 38;
  const plotWidth = Math.max(1, width - left - right);
  const plotHeight = height - top - bottom;
  const floorY = top + plotHeight;
  let min = Math.min(...data.map(d => Math.min(d.low, d.open, d.close)));
  let max = Math.max(...data.map(d => Math.max(d.high, d.open, d.close)));
  const padding = max === min ? Math.max(Math.abs(min) * 0.02, 0.01) :
    (max - min) * 0.08;
  min -= padding;
  max += padding;

  const center = priceRange?.center ?? (min + max) / 2;
  const baseSpan = priceRange?.baseSpan ?? (max - min);
  const span = baseSpan * priceScale;
  min = center - span / 2;
  max = center + span / 2;
  const y = price => top + (max - price) / (max - min) * plotHeight;
  const step = plotWidth / data.length;
  const x = index => left + step * (index + 0.5);
  const bodyWidth = Math.min(12, step * 0.65);
  const decimals = max - min < 0.1 ? 4 : max - min < 1 ? 3 : 2;

  function add(tag, attrs, parent = svg, text) {
    const node = document.createElementNS(NS, tag);
    Object.entries(attrs).forEach(([key, value]) =>
      node.setAttribute(key, value)
    );
    if (text !== undefined) node.textContent = text;
    parent.appendChild(node);
    return node;
  }

  function label(px, py, text, anchor) {
    return add("text", {
      x: px, y: py,
      fill: "#52667b",
      "font-size": 11,
      "font-family": "system-ui, sans-serif",
      "text-anchor": anchor
    }, svg, text);
  }

  for (let i = 0; i <= 4; i++) {
    const price = max - (max - min) * i / 4;
    const py = top + plotHeight * i / 4;
    add("line", {
      x1: left, x2: left + plotWidth, y1: py, y2: py,
      stroke: "#dce4eb", "stroke-width": 1
    });
    label(left - 8, py + 4, `${price.toFixed(decimals)}${unit}`, "end");
  }

  const clipId=svg.id+'-plot-clip';
  const clip=add("clipPath",{id:clipId},add("defs",{}));
  add("rect",{x:left,y:top,width:plotWidth,height:plotHeight},clip);
  const layer=add("g",{"clip-path":"url(#"+clipId+")"});
  data.forEach((d, index) => {
    const cx = x(index);
    const color = d.close >= d.open ? "#c63741" : "#167749";
    const openY = y(d.open), closeY = y(d.close);
    const bodyTop = Math.min(openY, closeY);
    const bodyBottom = Math.max(openY, closeY);
    const group = add("g", {
      "data-date": d.bar.date,
      tabindex: 0,
      "aria-label": `${d.bar.date}，开盘${d.open}${unit}，最高${d.high}${unit}，最低${d.low}${unit}，收盘${d.close}${unit}`,
      style: "cursor:inherit"
    },layer);

    add("line", {
      x1: cx, x2: cx, y1: y(d.high), y2: bodyTop,
      stroke: color, "stroke-width": 1
    }, group);
    add("line", {
      x1: cx, x2: cx, y1: bodyBottom, y2: y(d.low),
      stroke: color, "stroke-width": 1
    }, group);

    if (d.open === d.close) {
      add("line", {
        x1: cx - bodyWidth / 2, x2: cx + bodyWidth / 2,
        y1: openY, y2: openY,
        stroke: color, "stroke-width": 1.5
      }, group);
    } else {
      const bodyHeight = Math.max(1, bodyBottom - bodyTop);
      add("rect", {
        x: cx - bodyWidth / 2,
        y: (bodyTop + bodyBottom - bodyHeight) / 2,
        width: bodyWidth, height: bodyHeight,
        fill: color
      }, group);
    }

    add("rect", {
      x: left + index * step, y: top,
      width: step, height: plotHeight,
      fill: "transparent", "pointer-events": "all"
    }, group);

    const select = () => {
      if (typeof selectDay === "function") selectDay(d.bar);
    };

    group.addEventListener("click", select);
    group.addEventListener("focus", select);
    group.addEventListener("keydown", event => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        select();
      }
    });
  });

  if (data.length === 1) {
    label(x(0), floorY + 24, data[0].bar.date, "middle");
  } else {
    label(left, floorY + 24, data[0].bar.date, "start");
    label(left + plotWidth, floorY + 24, data[data.length - 1].bar.date, "end");
    if (width >= 480 && data.length > 2) {
      const middle = Math.floor((data.length - 1) / 2);
      label(x(middle), floorY + 24, data[middle].bar.date, "middle");
    }
  }
  svg.quoteCursorCleanup=window.attachQuoteCursor(svg,{
    left,right:left+plotWidth,top,bottom:floorY,unit,
    priceAt:py=>max-(py-top)/plotHeight*(max-min),
    nearest:px=>{
      const index=Math.max(0,Math.min(data.length-1,Math.floor((px-left)/step)));
      const d=data[index],previous=data[index-1]?.close;
      if(typeof selectDay==="function")selectDay(d.bar);
      const fields=[["开盘",d.open.toFixed(decimals)],["最高",d.high.toFixed(decimals)],
        ["最低",d.low.toFixed(decimals)],["收盘",d.close.toFixed(decimals)]];
      if(previous>0)fields.push(["涨跌额",(d.close-previous).toFixed(decimals)],["涨跌幅",((d.close/previous-1)*100).toFixed(2)+"%"]);
      if(volumeUnit && Number.isFinite(d.bar.volume))fields.push(["成交量",d.bar.volume.toLocaleString("zh-CN")+" "+volumeUnit]);
      return {x:x(index),time:d.bar.date,fields};
    }
  });
  return { step, center, baseSpan, pricePerPixel: span / plotHeight,
    left, right: left + plotWidth, top, bottom: floorY, y, x,
    priceAt: py => max - (py - top) * span / plotHeight, clipId };
};
