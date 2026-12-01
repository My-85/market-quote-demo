// github-pages/futures-board.js
(() => {
  "use strict";

  const root = document.getElementById("futures-board");
  if (!root) return;

  const PRODUCTS = [
    { code: "IF", name: "沪深300股指", category: "股指", exchange: "CFFEX" },
    { code: "IH", name: "上证50股指", category: "股指", exchange: "CFFEX" },
    { code: "IC", name: "中证500股指", category: "股指", exchange: "CFFEX" },
    { code: "IM", name: "中证1000股指", category: "股指", exchange: "CFFEX" },
    { code: "AU", name: "沪金", category: "贵金属", exchange: "SHFE" }
  ];

  const cache = new Map();
  const queue = [];
  const states = PRODUCTS.map(product => ({
    ...product,
    contracts: [],
    results: new Map(),
    summary: null,
    expanded: false,
    loadingSummary: false,
    loadingDetails: false,
    detailsLoaded: false
  }));

  let activeRequests = 0;
  let operations = 0;
  let category = "全部";
  let sortKey = "percent";
  let descending = true;

  function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
  }

  function button(text, handler, className) {
    const node = element("button", text, className);
    node.type = "button";
    node.addEventListener("click", handler);
    return node;
  }

  const style = element("style");
  style.textContent = `
    #futures-board {
      --fb-bg:#ffffff; --fb-panel:#f6f8fb; --fb-line:#d8e2ee;
      --fb-text:#183653; --fb-muted:#4b637c; --fb-blue:#2962ff;
      background:var(--fb-bg); color:var(--fb-text); border-radius:10px;
      margin-bottom:14px; padding:18px; font:14px/1.5 system-ui,-apple-system,"Microsoft YaHei",sans-serif;
    }
    #futures-board * { box-sizing:border-box; }
    #futures-board h2 { margin:0; font-size:21px; }
    #futures-board .fb-toolbar,#futures-board .fb-filters {
      display:flex; align-items:center; flex-wrap:wrap; gap:8px;
    }
    #futures-board .fb-toolbar { justify-content:space-between; margin-bottom:14px; }
    #futures-board button {
      border:1px solid var(--fb-line); border-radius:5px; padding:6px 11px;
      background:var(--fb-panel); color:inherit; cursor:pointer; font:inherit;
    }
    #futures-board button:disabled { opacity:.5; cursor:wait; }
    #futures-board button[aria-pressed="true"] {
      background:var(--fb-blue); border-color:var(--fb-blue); color:white;
    }
    #futures-board button:focus-visible,#futures-board a:focus-visible {
      outline:2px solid #245b91; outline-offset:3px;
    }
    #futures-board .fb-scroll { overflow-x:auto; margin-top:14px; }
    #futures-board table { width:100%; border-collapse:collapse; white-space:nowrap; }
    #futures-board th,#futures-board td {
      padding:12px 10px; border-bottom:1px solid var(--fb-line);
      text-align:right; font-variant-numeric:tabular-nums;
    }
    #futures-board th:first-child,#futures-board td:first-child { text-align:left; }
    #futures-board th { color:var(--fb-muted); font-weight:500; }
    #futures-board th button { border:0; background:none; padding:0; }
    #futures-board .fb-product { border:0; background:none; padding:0; text-align:left; }
    #futures-board .fb-product strong { font-size:16px; margin-right:8px; }
    #futures-board .fb-muted { color:var(--fb-muted); }
    #futures-board .fb-up { color:#ba3244; }
    #futures-board .fb-down { color:#157644; }
    #futures-board a { color:#245b91; text-decoration:none; }
    #futures-board a:hover { text-decoration:underline; }
    #futures-board .fb-detail > td { padding:14px; background:var(--fb-panel); }
    #futures-board .fb-detail table { font-size:13px; }
    #futures-board .fb-note { margin:12px 0 0; color:var(--fb-muted); font-size:12px; }
    #futures-board .fb-status { white-space:normal; min-width:100px; }
  `;

  const toolbar = element("div", undefined, "fb-toolbar");
  const refreshButton = button("刷新", refresh);
  toolbar.append(element("h2", "期货市场总览"), refreshButton);

  const filters = element("div", undefined, "fb-filters");
  const filterButtons = new Map();
  ["全部", "股指", "贵金属"].forEach(value => {
    const node = button(value, () => {
      category = value;
      render();
    });
    filterButtons.set(value, node);
    filters.append(node);
  });

  const scroll = element("div", undefined, "fb-scroll");
  const table = element("table");
  table.setAttribute("aria-label", "期货品种行情");
  scroll.append(table);

  root.replaceChildren(
    style,
    toolbar,
    filters,
    scroll,
    element(
      "p",
      "每个品种先显示最近有报价的候选月份。点品种名比较月份，点合约代码查看走势。",
      "fb-note"
    )
  );

  function candidates(product) {
    const now = new Date(Date.now() + 8 * 60 * 60 * 1000);
    let month = now.getUTCFullYear() * 12 + now.getUTCMonth();

    if (product.exchange === "CFFEX") {
      const firstWeekday = new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)
      ).getUTCDay();
      const thirdFriday = 1 + ((5 - firstWeekday + 7) % 7) + 14;
      if (
        now.getUTCDate() > thirdFriday ||
        (now.getUTCDate() === thirdFriday && now.getUTCHours() >= 15)
      ) {
        month++;
      }
    }

    const months = [month, month + 1];
    if (product.exchange === "CFFEX") {
      for (let next = month + 2; months.length < 4; next++) {
        if ((next % 12 + 1) % 3 === 0) months.push(next);
      }
    } else {
      months.push(month + 2);
      for (let next = month + 3; months.length < 4; next++) {
        if ((next % 12 + 1) % 2 === 0) months.push(next);
      }
    }

    return months.map(value => {
      const year = Math.floor(value / 12);
      const monthNumber = value % 12 + 1;
      const suffix = String(year % 100).padStart(2, "0") +
        String(monthNumber).padStart(2, "0");
      return {
        symbol: `${product.exchange}.${product.code}${suffix}`,
        label: `${year}-${String(monthNumber).padStart(2, "0")}`
      };
    });
  }

  function numeric(value) {
    if (typeof value === "number") return Number.isFinite(value) ? value : null;
    if (typeof value !== "string" || !value.trim()) return null;
    const text = value.trim().replace(/,/g, "").replace(/%$/, "");
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(text)) return null;
    const number = Number(text);
    return Number.isFinite(number) ? number : null;
  }

  function normalize(q) {
    if (!q || !q.source_time || numeric(q.last_price) === null) return null;
    return {price:numeric(q.last_price),percent:numeric(q.stats?.change_pct),
      volume:numeric(q.stats?.volume_lots),interest:numeric(q.extensions?.open_interest),
      time:q.source_time.slice(0,16).replace('T',' ')};
  }

  function pump() {
    while (activeRequests < 3 && queue.length) {
      const { task, resolve } = queue.shift();
      activeRequests++;
      Promise.resolve().then(task).then(resolve).finally(() => {
        activeRequests--;
        pump();
      });
    }
  }

  function load(symbol) {
    const existing = cache.get(symbol);
    if (existing && (existing.pending || existing.expires > Date.now())) {
      return existing.promise;
    }

    const entry = { pending: true, expires: 0, promise: null };
    entry.promise = new Promise(resolve => {
      queue.push({
        resolve,
        task: async () => {
          const controller = new AbortController();
          let timer;
          let result;
          try {
            if (!globalThis.CffexFeed?.load) {
              throw new Error("未提供 CffexFeed.load");
            }
            const timeout = new Promise((_, reject) => {
              timer = setTimeout(() => {
                controller.abort();
                reject(new Error("行情请求超时"));
              }, 15000);
            });
            const response = await Promise.race([
              globalThis.CffexFeed.load(symbol, controller.signal),
              timeout
            ]);
            const quote = normalize(response?.quote);
            result = { quote, error: quote?"":"暂无报价" };
          } catch (error) {
            result = {
              quote: null,
              error: error instanceof Error ? error.message : "行情加载失败"
            };
          } finally {
            clearTimeout(timer);
          }
          entry.pending = false;
          entry.expires = Date.now() + (result.error ? 10000 : 60000);
          return result;
        }
      });
    });

    cache.set(symbol, entry);
    pump();
    return entry.promise;
  }

  async function operate(task) {
    operations++;
    refreshButton.disabled = true;
    try {
      await task();
    } finally {
      operations--;
      refreshButton.disabled = operations > 0;
      render();
    }
  }

  function chooseSummary(state) {
    const contract = state.contracts.find(item =>
      state.results.get(item.symbol)?.quote
    );
    state.summary = contract
      ? { contract, quote: state.results.get(contract.symbol).quote }
      : null;
  }

  async function loadSummary(state) {
    state.loadingSummary = true;
    render();
    try {
      for (const contract of state.contracts) {
        const result = await load(contract.symbol);
        state.results.set(contract.symbol, result);
        chooseSummary(state);
        if (result.quote) break;
      }
    } finally {
      state.loadingSummary = false;
      render();
    }
  }

  function loadDetails(state) {
    if (state.loadingDetails || state.detailsLoaded) return;
    state.loadingDetails = true;
    render();

    return operate(async () => {
      try {
        await Promise.all(state.contracts.map(async contract => {
          const result = await load(contract.symbol);
          state.results.set(contract.symbol, result);
          chooseSummary(state);
          render();
        }));
        state.detailsLoaded = true;
      } finally {
        state.loadingDetails = false;
      }
    });
  }

  const format = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 8 });
  const percentFormat = new Intl.NumberFormat("zh-CN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  });

  function valueCell(value, percent = false) {
    const cell = element("td", value === null ? "—" : (
      percent
        ? `${value > 0 ? "+" : ""}${percentFormat.format(value)}%`
        : format.format(value)
    ));
    if (value === null) cell.className = "fb-muted";
    else if (percent) cell.className = value > 0 ? "fb-up" : value < 0 ? "fb-down" : "";
    return cell;
  }

  function contractLink(contract) {
    const link = element("a", contract.symbol);
    link.href = `./futures.html?symbol=${encodeURIComponent(contract.symbol)}`;
    return link;
  }

  function status(state) {
    if (state.loadingSummary) return "加载中…";
    return [...state.results.values()].some(result => result.error)
      ? "暂无报价 / 请求失败"
      : "候选月份暂无报价";
  }

  function renderDetails(state) {
    const row = element("tr", undefined, "fb-detail");
    const cell = element("td");
    cell.colSpan = 7;
    cell.append(element(
      "div",
      state.loadingDetails ? "月份比较 · 加载中…" : "月份合约比较",
      "fb-muted"
    ));

    const comparison = element("table");
    comparison.setAttribute("aria-label", `${state.code}月份比较`);
    const head = element("thead");
    const headings = element("tr");
    ["月份 / 合约", "最新价", "涨跌幅", "成交量", "持仓量", "报价时间", "状态"]
      .forEach(label => headings.append(element("th", label)));
    head.append(headings);

    const body = element("tbody");
    state.contracts.forEach(contract => {
      const result = state.results.get(contract.symbol);
      const quote = result?.quote;
      const item = element("tr");
      const name = element("td");
      name.append(element("div", contract.label), contractLink(contract));
      item.append(
        name,
        valueCell(quote?.price ?? null),
        valueCell(quote?.percent ?? null, true),
        valueCell(quote?.volume ?? null),
        valueCell(quote?.interest ?? null),
        element("td", quote?.time ?? "—", "fb-muted"),
        element("td", !result ? "加载中…" : quote ? "有报价" :
          result.error ? `请求失败：${result.error}` : "暂无报价", "fb-status")
      );
      body.append(item);
    });

    comparison.append(head, body);
    cell.append(comparison);
    row.append(cell);
    return row;
  }

  function render() {
    filterButtons.forEach((node, value) => {
      node.setAttribute("aria-pressed", String(value === category));
    });

    const head = element("thead");
    const heading = element("tr");
    heading.append(element("th", "品种"));
    [
      ["price", "最新价"],
      ["percent", "涨跌幅"],
      ["volume", "成交量"],
      ["interest", "持仓量"]
    ].forEach(([key, label]) => {
      const th = element("th");
      th.setAttribute("aria-sort", key === sortKey
        ? descending ? "descending" : "ascending"
        : "none");
      th.append(button(
        `${label}${key === sortKey ? descending ? " ↓" : " ↑" : ""}`,
        () => {
          descending = key === sortKey ? !descending : true;
          sortKey = key;
          render();
        }
      ));
      heading.append(th);
    });
    heading.append(element("th", "展示合约"), element("th", "报价时间 / 状态"));
    head.append(heading);

    const body = element("tbody");
    const visible = states.filter(state =>
      category === "全部" || state.category === category
    ).sort((a, b) => {
      const left = a.summary?.quote[sortKey] ?? null;
      const right = b.summary?.quote[sortKey] ?? null;
      if (left === null && right !== null) return 1;
      if (right === null && left !== null) return -1;
      if (left !== null && right !== null && left !== right) {
        return descending ? right - left : left - right;
      }
      return PRODUCTS.findIndex(item => item.code === a.code) -
        PRODUCTS.findIndex(item => item.code === b.code);
    });

    visible.forEach(state => {
      const row = element("tr");
      const name = element("td");
      const toggle = button("", () => {
        state.expanded = !state.expanded;
        render();
        if (state.expanded) void loadDetails(state);
      }, "fb-product");
      toggle.setAttribute("aria-expanded", String(state.expanded));
      toggle.setAttribute("aria-label", `${state.expanded ? "收起" : "展开"}${state.code}月份比较`);
      toggle.append(
        element("strong", `${state.expanded ? "▾" : "▸"} ${state.code}`),
        element("span", state.name)
      );
      name.append(toggle);

      const quote = state.summary?.quote;
      const contract = element("td");
      if (state.summary) contract.append(contractLink(state.summary.contract));
      else contract.textContent = "—";

      row.append(
        name,
        valueCell(quote?.price ?? null),
        valueCell(quote?.percent ?? null, true),
        valueCell(quote?.volume ?? null),
        valueCell(quote?.interest ?? null),
        contract,
        element("td", quote?.time ?? status(state), "fb-muted fb-status")
      );
      body.append(row);
      if (state.expanded) body.append(renderDetails(state));
    });

    table.replaceChildren(head, body);
  }

  function refresh() {
    if (operations) return;
    cache.clear();
    states.forEach(state => {
      state.contracts = candidates(state);
      state.results.clear();
      state.summary = null;
      state.detailsLoaded = false;
      state.loadingSummary = true;
    });
    render();

    void operate(async () => {
      await Promise.all(states.map(async state => {
        await loadSummary(state);
        if (state.expanded) await loadDetails(state);
      }));
    });
  }

  refresh();
})();
