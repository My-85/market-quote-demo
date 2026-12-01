(function () {
  'use strict';
  window.createMarketMap = function (canvas, options) {
    const opts=options||{}, bg=canvas.getContext('2d');
    const overlay=document.createElement('canvas'),ctx=overlay.getContext('2d');
    overlay.setAttribute('aria-hidden','true');
    Object.assign(overlay.style,{position:'absolute',inset:'0',width:'100%',height:'100%',pointerEvents:'none'});
    canvas.after(overlay);
    const orders = new Map(), byId = new Map();
    let rows = [], sectors = [], selected = null, hovered = null;
    let width = 0, height = 0, ratio = 0, sectorName = '', colorMetric='pct';
    let pointer = null, gesture = null, lastTap = null, touchUntil = 0;
    canvas.style.width = canvas.style.height = '100%';
    canvas.style.display = 'block';
    canvas.style.touchAction = 'manipulation';
    const inside = (r, x, y) => x >= r.x && y >= r.y && x < r.x + r.w && y < r.y + r.h;
    const rect = (x, y, w, h) => ({ x, y, w, h });
    function ordered(items, key) {
      if (!orders.has(key)) orders.set(key, new Map());
      const ranks = orders.get(key);
      items.sort((a, b) => {
        const ar = ranks.get(a.key), br = ranks.get(b.key);
        if (ar !== undefined || br !== undefined)
          return ar === undefined ? 1 : br === undefined ? -1 : ar - br;
        return b.weight - a.weight || String(a.key).localeCompare(String(b.key));
      });
      items.forEach(item => { if (!ranks.has(item.key)) ranks.set(item.key, ranks.size); });
      return items;
    }
    function partition(items, box, visit) {
      const sums = [0];
      items.forEach(item => sums.push(sums[sums.length - 1] + item.weight));
      function split(a, b, r) {
        if (a >= b) return;
        if (b - a === 1) return visit(items[a], r);
        const total = sums[b] - sums[a], target = sums[a] + total / 2;
        let lo = a + 1, hi = b - 1;
        while (lo < hi) {
          const m = (lo + hi) >>> 1;
          if (sums[m] < target) lo = m + 1; else hi = m;
        }
        let k = lo;
        if (k > a + 1 && Math.abs(sums[k - 1] - target) < Math.abs(sums[k] - target)) k--;
        const fraction = (sums[k] - sums[a]) / total;
        if (r.w >= r.h) {
          const w = r.w * fraction;
          split(a, k, rect(r.x, r.y, w, r.h));
          split(k, b, rect(r.x + w, r.y, r.w - w, r.h));
        } else {
          const h = r.h * fraction;
          split(a, k, rect(r.x, r.y, r.w, h));
          split(k, b, rect(r.x, r.y + h, r.w, r.h - h));
        }
      }
      split(0, items.length, box);
    }
    function text(value, r, size, color, center) {
      if (r.w < 8 || r.h < size + 2) return;
      bg.save();
      bg.beginPath(); bg.rect(r.x, r.y, r.w, r.h); bg.clip();
      bg.font = size + 'px sans-serif'; bg.fillStyle = color;
      bg.textBaseline = 'middle'; bg.textAlign = center ? 'center' : 'left';
      let valueText = String(value), limit = r.w - 8;
      if (bg.measureText(valueText).width > limit) {
        const chars = Array.from(valueText);
        let lo = 0, hi = chars.length;
        while (lo < hi) {
          const mid = Math.ceil((lo + hi) / 2);
          if (bg.measureText(chars.slice(0, mid).join('') + '…').width <= limit) lo = mid;
          else hi = mid - 1;
        }
        valueText = lo ? chars.slice(0, lo).join('') + '…' : '';
      }
      bg.fillText(valueText, center ? r.x + r.w / 2 : r.x + 4, r.y + r.h / 2);
      bg.restore();
    }
    function header(node, r, label, isSector) {
      node.rect = r;
      const h = r.w >= 28 && r.h >= 32 ? Math.min(isSector ? 22 : 18, r.h * .18) : 0;
      node.title = rect(r.x, r.y, r.w, h);
      bg.fillStyle = isSector ? '#202b3b' : '#344154';
      bg.fillRect(r.x, r.y, r.w, h);
      text(label, node.title, isSector ? 12 : 11, '#eef2f7', false);
      return rect(r.x, r.y + h, r.w, r.h - h);
    }
    function layout() {
      byId.clear();
      const grouped = new Map();
      rows.forEach(row => {
        if (!Number.isFinite(row.weight) || row.weight <= 0) return;
        const sector = String(row.sector || sectorName || '未分类'), sub = String(row.sub || '未分类');
        if (!grouped.has(sector)) grouped.set(sector, { key: sector, weight: 0, groups: new Map() });
        const s = grouped.get(sector);
        if (!s.groups.has(sub)) s.groups.set(sub, { key: sub, weight: 0, items: [] });
        const g = s.groups.get(sub);
        s.weight += row.weight; g.weight += row.weight;
        g.items.push({ key: row.id, weight: row.weight, row });
      });
      sectors = ordered(Array.from(grouped.values()), 'sectors');
      bg.clearRect(0, 0, width, height);
      bg.fillStyle = '#111827'; bg.fillRect(0, 0, width, height);
      partition(sectors, rect(0, 0, width, height), (s, r) => {
        s.hit = { row: null, sector: s.key, sub: null };
        const members=Array.from(s.groups.values()).flatMap(group=>group.items).map(item=>item.row).filter(row=>row.current && Number.isFinite(row[colorMetric]));
        const mean=members.length?members.reduce((sum,row)=>sum+row[colorMetric],0)/members.length:null;
        const suffix=mean===null?"":("  "+(colorMetric==='pct'&&mean>0?"+":"")+mean.toFixed(2)+"%");
        const body = header(s, r, s.key+(r.w>105?suffix:""), true);
        s.subs = ordered(Array.from(s.groups.values()), JSON.stringify(['subs', s.key]));
        partition(s.subs, body, (g, box) => {
          g.hit = { row: null, sector: s.key, sub: g.key };
          const area = header(g, box, g.key, false);
          ordered(g.items, JSON.stringify(['stocks', s.key, g.key]));
          partition(g.items, area, (item, cell) => {
            item.rect = cell; item.group = g; item.sector = s;
            item.hit = { row: item.row, sector: s.key, sub: g.key };
            byId.set(item.row.id, item);
            const p = item.row[colorMetric];
            bg.fillStyle = MarketMetrics.colorFor(colorMetric,item.row.current?p:null);
            bg.fillRect(cell.x, cell.y, cell.w, cell.h);
            if (cell.w > 2 && cell.h > 2) {
              bg.strokeStyle = '#18212c'; bg.lineWidth = .7;
              bg.strokeRect(cell.x + .35, cell.y + .35, cell.w - .7, cell.h - .7);
            }
            if(item.row.moved && cell.w>8 && cell.h>8){
              bg.fillStyle='#f9d572';bg.fillRect(cell.x+1,cell.y+1,Math.min(6,cell.w-2),2);
            }
            const two = cell.h >= 30, half = two ? cell.h / 2 : cell.h;
            const font=cell.w>=105&&cell.h>=64?18:12;
            text(item.row.name, rect(cell.x, cell.y, cell.w, half), font, '#fff', true);
            if (two) text(item.row.current && Number.isFinite(p) ? (colorMetric==='pct' && p>0 ? '+' : '') + p.toFixed(2) + '%' : '—',
              rect(cell.x, cell.y + half, cell.w, half), font-1, '#fff', true);
          });
        });
      });
      hovered = pointer ? locate(pointer.x, pointer.y) : null;
      paint();
    }
    function locate(x, y) {
      if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
      for (const s of sectors) if (inside(s.rect, x, y)) {
        if (inside(s.title, x, y)) return s.hit;
        for (const g of s.subs) if (inside(g.rect, x, y)) {
          if (inside(g.title, x, y)) return g.hit;
          for (const item of g.items) if (inside(item.rect, x, y)) return item.hit;
          return g.hit;
        }
        return s.hit;
      }
      return null;
    }
    function outline(r, color, thickness) {
      const inset = Math.min(thickness / 2, r.w / 2, r.h / 2);
      ctx.strokeStyle = color; ctx.lineWidth = thickness;
      ctx.strokeRect(r.x + inset, r.y + inset, Math.max(0, r.w - inset * 2), Math.max(0, r.h - inset * 2));
    }
    function decorate(h) {
      if (!h) return;
      const s = sectors.find(s => s.key === h.sector);
      const g = s && s.subs.find(g => g.key === h.sub);
      if (g) outline(g.rect, '#ffdc35', 2); else if (s) outline(s.rect, '#ffdc35', 2);
      if (h.row) { const item = byId.get(h.row.id); if (item) outline(item.rect, '#fff', 2); }
    }
    function paint() {
      ctx.clearRect(0, 0, width, height);
      const item = byId.get(selected);
      if (item) decorate(item.hit);
      if (!item || hovered !== item.hit) decorate(hovered);
    }
    function resize() {
      const r = canvas.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
      if (r.width === width && r.height === height && ratio === dpr) return false;
      width = r.width; height = r.height; ratio = dpr;
      canvas.width = overlay.width = Math.max(1, Math.round(width * ratio));
      canvas.height = overlay.height = Math.max(1, Math.round(height * ratio));
      ctx.setTransform(canvas.width / (width || 1), 0, 0, canvas.height / (height || 1), 0, 0);
      bg.setTransform(canvas.width / (width || 1), 0, 0, canvas.height / (height || 1), 0, 0);
      layout(); return true;
    }
    function point(e) {
      const r = canvas.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    }
    function select(h, e) {
      if (!h) return;
      if (h.row) { if (opts.onSelect) opts.onSelect(h, e); }
      else if (opts.onSector) opts.onSector(h.sector);
    }
    canvas.addEventListener('pointermove', e => {
      if (e.pointerType === 'touch') return;
      pointer = point(e);
      const h = locate(pointer.x, pointer.y);
      if (h !== hovered) { hovered = h; paint(); if (opts.onHover) opts.onHover(h, e); }
    });
    canvas.addEventListener('pointerleave', e => {
      pointer = null;
      if (hovered) { hovered = null; paint(); }
      if (opts.onHover) opts.onHover(null, e);
    });
    canvas.addEventListener('pointerdown', e => {
      if (e.pointerType === 'touch') {
        const p = point(e);
        gesture = { id: e.pointerId, p, hit: locate(p.x, p.y), time: Date.now() };
        touchUntil = Date.now() + 1000;
      }
    });
    canvas.addEventListener('pointercancel', () => { gesture = null; lastTap = null; });
    canvas.addEventListener('pointerup', e => {
      if (e.pointerType !== 'touch') return;
      touchUntil = Date.now() + 1000;
      const p = point(e), h = locate(p.x, p.y), start = gesture; gesture = null;
      if (!start || start.id !== e.pointerId || start.hit !== h ||
          Math.hypot(p.x - start.p.x, p.y - start.p.y) > 12 || Date.now() - start.time > 600) {
        lastTap = null; return;
      }
      const now = Date.now();
      if (h && h.row && lastTap && lastTap.id === h.row.id && now - lastTap.time < 350 &&
          Math.hypot(p.x - lastTap.x, p.y - lastTap.y) < 24) {
        lastTap = null; if (opts.onOpen) opts.onOpen(h.row);
      } else {
        lastTap = h && h.row ? { id: h.row.id, time: now, x: p.x, y: p.y } : null;
        select(h, e);
      }
    });
    canvas.addEventListener('click', e => {
      if (Date.now() < touchUntil || e.detail > 1) return;
      const p = point(e); select(locate(p.x, p.y), e);
    });
    canvas.addEventListener('dblclick', e => {
      if (Date.now() < touchUntil) return;
      const p = point(e), h = locate(p.x, p.y);
      if (h && h.row && opts.onOpen) opts.onOpen(h.row);
    });
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(resize) : null;
    if (observer) observer.observe(canvas);
    window.addEventListener('resize', resize);
    resize();
    return {
      draw(input, name, selectedId, metric='pct') {
        colorMetric=metric;
        rows = Array.isArray(input) ? input.slice() : [];
        sectorName = name || ''; selected = selectedId;
        if (!resize()) layout();
      },
      highlight(id) {
        if (selected === id) return;
        selected = id; paint();
      },
      hit: locate
    };
  };
}());
