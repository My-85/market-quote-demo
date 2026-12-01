/* Browse contract months separately from the continuous futures heatmap. */
window.mountWorldContracts = function (api) {
  const get = id => document.getElementById(id);
  const open = get("contracts-open"), dialog = get("contracts-dialog");
  const exchange = get("contracts-ex"), query = get("contracts-query");
  const tbody = get("contracts-rows"), count = get("contracts-count");
  const venues = {101:"纽约商品交易所",102:"纽约商业交易所",103:"芝加哥市场",104:"新加坡交易所",
    108:"美国洲际交易所",109:"伦敦金属交易所",110:"马来西亚衍生品交易所",111:"日本商品市场",112:"欧洲洲际交易所"};
  const format = v => typeof v === "number" && Number.isFinite(v) ? String(v) : "—";
  let rows = [], stamp = "";
  function render() {
    const key = query.value.trim().toUpperCase();
    const match = rows.filter(r => (!exchange.value || String(r.sc) === exchange.value) &&
      (r.dm + r.name).toUpperCase().includes(key));
    const families = new Set(match.map(r => r.sc + ":" + r.dm.replace(/\d.*$/, "")));
    count.textContent = families.size + " 个品种系列 · " + match.length + " 条合约及连续报价 · " + stamp;
    const fragment = document.createDocumentFragment();
    for (const r of match) {
      const tr = document.createElement("tr"), cell = tr.insertCell();
      const link = document.createElement("a"), code = document.createElement("small");
      link.href = "https://quote.eastmoney.com/globalfuture/" + encodeURIComponent(r.dm) + ".html";
      link.target = "_blank"; link.rel = "noopener"; link.textContent = r.name;
      code.textContent = r.dm; cell.append(link,code);
      tr.insertCell().textContent = venues[r.sc] || String(r.sc);
      tr.insertCell().textContent = format(r.p);
      const change = tr.insertCell(); change.textContent = typeof r.zdf === "number" ? r.zdf + "%" : "—";
      change.className = r.zdf > 0 ? "up" : r.zdf < 0 ? "down" : "";
      tr.insertCell().textContent = format(r.zjsj);
      fragment.append(tr);
    }
    tbody.replaceChildren(fragment);
  }
  function apply(packet) {
    rows = packet.rows;
    stamp = packet.label + " " + new Date(packet.recorded_at).toLocaleString("zh-CN", {timeZone:"Asia/Shanghai",hour12:false});
    const selected = exchange.value;
    exchange.replaceChildren(new Option("全部交易所",""));
    [...new Set(rows.map(r => r.sc))].sort().forEach(v => exchange.add(new Option(venues[v] || v,v)));
    exchange.value = selected;
    render();
  }
  open.hidden = false;
  open.addEventListener("click", async () => {
    dialog.showModal();
    if (!rows.length) count.textContent = "载入合约目录…";
    try {
      const response = await fetch("./world-cache/contracts.json");
      if (response.ok) apply(await response.json());
      const current = await fetch(api + "/globalfutures/contracts", {signal:AbortSignal.timeout(8000)});
      if (current.ok && dialog.open) apply(await current.json());
    } catch { if (!rows.length) count.textContent = "合约目录暂时无法读取"; }
  });
  exchange.addEventListener("change",render);
  query.addEventListener("input",render);
};
