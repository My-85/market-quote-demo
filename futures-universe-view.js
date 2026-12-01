(() => {
  "use strict";

  const instances = new WeakMap();
  const numberFormat = new Intl.NumberFormat("zh-CN", {
    maximumFractionDigits: 4
  });
  const integerFormat = new Intl.NumberFormat("zh-CN", {
    maximumFractionDigits: 0
  });

  // amount 按人民币元传入，展示时换算为亿元；pct 按百分数传入，例如 1.25 表示 1.25%。
  window.mountFuturesUniverse = function mountFuturesUniverse(root, data, onSelect) {
    if (!root || root.nodeType !== 1) {
      throw new TypeError("root 必须是 DOM 元素");
    }

    instances.get(root)?.destroy();

    const doc = root.ownerDocument;
    const state = {
      sector: "",
      exchange: "",
      search: "",
      sort: "amount",
      direction: "desc",
      view: new URLSearchParams(location.search).get("panel")==="heatmap" ? "heatmap":"list"
    };
    let source = normalizeData(data);
    let filteredRows = [];
    let heatmapCleanup = null;
    let destroyed = false;

    function normalizeData(value) {
      return {
        date: value?.date == null ? "" : String(value.date),
        rows: Array.isArray(value?.rows)
          ? value.rows.filter(row => row && typeof row === "object")
          : []
      };
    }

    function text(value) {
      return value == null ? "" : String(value);
    }

    function numeric(value) {
      if (typeof value === "number") return Number.isFinite(value) ? value : null;
      if (typeof value !== "string" || !value.trim()) return null;
      const result = Number(value.trim());
      return Number.isFinite(result) ? result : null;
    }

    function el(tag, className, content) {
      const node = doc.createElement(tag);
      if (className) node.className = className;
      if (content !== undefined) node.textContent = text(content);
      return node;
    }

    function button(label) {
      const node = el("button", "fu-button", label);
      node.type = "button";
      return node;
    }

    function selectRow(row) {
      if (!destroyed && typeof onSelect === "function") onSelect(row);
    }

    const app = el("section", "fu-universe");
    app.setAttribute("aria-label", "期货品种浏览器");

    const style = el("style");
    style.textContent = `
      .fu-universe {
        --fu-line: #e8ebf0;
        --fu-muted: #6a7382;
        color: #18212f;
        background: #fff;
        font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI",
          "PingFang SC", "Microsoft YaHei", sans-serif;
        border: 1px solid var(--fu-line);
        border-radius: 12px;
        overflow: hidden;
      }
      .fu-universe *, .fu-universe *::before, .fu-universe *::after {
        box-sizing: border-box;
      }
      .fu-universe .fu-top {
        display: flex; align-items: center; justify-content: space-between;
        flex-wrap: wrap; gap: 12px; padding: 18px 20px 12px;
      }
      .fu-universe .fu-title { margin: 0; font-size: 20px; font-weight: 650; }
      .fu-universe .fu-date { color: var(--fu-muted); font-size: 12px; }
      .fu-universe .fu-tabs { display: flex; gap: 6px; }
      .fu-universe .fu-button, .fu-universe select, .fu-universe input {
        min-height: 44px; border: 1px solid #dce1e8; border-radius: 7px;
        background: #fff; color: inherit; font: inherit; padding: 9px 12px;
      }
      .fu-universe .fu-button { cursor: pointer; touch-action: manipulation; }
      .fu-universe .fu-button:hover { background: #f3f6fb; }
      .fu-universe .fu-button[aria-pressed="true"] {
        color: #2962ff; border-color: #b8caff; background: #eef3ff;
      }
      .fu-universe :is(button, input, select, tr):focus-visible {
        outline: 2px solid #2962ff; outline-offset: -2px;
      }
      .fu-universe .fu-controls {
        display: flex; gap: 10px; flex-wrap: wrap; align-items: end;
        padding: 0 20px 14px;
      }
      .fu-universe .fu-field {
        display: flex; flex-direction: column; gap: 4px;
        min-width: 130px; flex: 1 1 130px;
      }
      .fu-universe .fu-field > span { font-size: 12px; color: var(--fu-muted); }
      .fu-universe .fu-search-field { flex: 2 1 220px; }
      .fu-universe .fu-field :is(input, select) { width: 100%; min-width: 0; }
      .fu-universe .fu-summary {
        padding: 10px 20px; border-top: 1px solid var(--fu-line);
        color: var(--fu-muted); font-size: 12px;
      }
      .fu-universe .fu-table-wrap { overflow: auto; max-height: 65vh; }
      .fu-universe table {
        width: 100%; border-collapse: collapse; white-space: nowrap;
        font-variant-numeric: tabular-nums;
      }
      .fu-universe th, .fu-universe td {
        padding: 12px 14px; border-bottom: 1px solid var(--fu-line);
        text-align: right;
      }
      .fu-universe th {
        background: #f8f9fc; color: var(--fu-muted); font-size: 12px;
        font-weight: 500;
      }
      .fu-universe .fu-left { text-align: left; }
      .fu-universe .fu-sort-button {
        border: 0; background: transparent; color: inherit; font: inherit;
        cursor: pointer; min-height: 44px; padding: 5px 0;
        touch-action: manipulation;
      }
      .fu-universe tbody tr { cursor: pointer; }
      .fu-universe tbody tr:hover, .fu-universe tbody tr:focus-visible {
        background: #f3f6fc;
      }
      .fu-universe .fu-name { font-weight: 600; }
      .fu-universe .fu-up { color: #d64045; }
      .fu-universe .fu-down { color: #168767; }
      .fu-universe .fu-flat { color: var(--fu-muted); }
      .fu-universe .fu-empty {
        padding: 40px 20px; text-align: center; color: var(--fu-muted);
      }
      .fu-universe .fu-heatmap { padding: 12px; min-height: 360px; }
      .fu-universe .fu-note {
        padding: 10px 20px 14px; color: var(--fu-muted); font-size: 12px;
      }
      .fu-universe [hidden] { display: none !important; }
      @media (max-width: 600px) {
        .fu-universe .fu-top { padding: 14px 12px 10px; }
        .fu-universe .fu-controls { padding: 0 12px 12px; gap: 8px; }
        .fu-universe .fu-summary, .fu-universe .fu-note {
          padding-left: 12px; padding-right: 12px;
        }
        .fu-universe .fu-search-field { flex-basis: 100%; }
        .fu-universe .fu-title { font-size: 18px; }
      }
    `;
    app.append(style);

    const top = el("header", "fu-top");
    const heading = el("div");
    const title = el("h2", "fu-title", "期货市场");
    const dateLabel = el("div", "fu-date");
    heading.append(title, dateLabel);

    const tabs = el("div", "fu-tabs");
    tabs.setAttribute("role", "group");
    tabs.setAttribute("aria-label", "展示方式");
    const listButton = button("行情列表");
    const heatmapButton = button("期货热力图");
    tabs.append(listButton, heatmapButton);
    top.append(heading, tabs);

    const controls = el("div", "fu-controls");

    function field(label, input, extraClass = "") {
      const wrapper = el("label", `fu-field ${extraClass}`.trim());
      wrapper.append(el("span", "", label), input);
      controls.append(wrapper);
      return input;
    }

    const sectorSelect = field("板块", el("select"));
    const exchangeSelect = field("交易所", el("select"));
    const searchInput = field("搜索", el("input"), "fu-search-field");
    searchInput.type = "search";
    searchInput.placeholder = "品种 / 代表合约 / 交易所";
    searchInput.autocomplete = "off";

    const sortSelect = field("排序", el("select"));
    const directionButton = button("降序 ↓");
    directionButton.setAttribute("aria-label", "切换排序方向");
    const resetButton = button("重置");
    controls.append(directionButton, resetButton);

    const summary = el("div", "fu-summary");
    summary.setAttribute("role", "status");
    summary.setAttribute("aria-live", "polite");

    const tableWrap = el("div", "fu-table-wrap");
    tableWrap.tabIndex = 0;
    tableWrap.setAttribute("aria-label", "期货行情表，可横向滚动");
    const table = el("table");
    const caption = el("caption");
    caption.hidden = true;
    caption.textContent = "同品种实月合约按持仓量选第一名，同持仓量时优先成交额较大的合约。";
    const thead = el("thead");
    const headerRow = el("tr");
    const tbody = el("tbody");

    const columns = [
      { key: "name", label: "品种", left: true },
      { key: "sector", label: "板块", left: true },
      { key: "exchange", label: "交易所", left: true },
      { key: "contract", label: "代表月份合约", left: true },
      { key: "price", label: "最新价", number: true },
      { key: "prevSettlement", label: "昨结算", number: true },
      { key: "pct", label: "较昨结算（%）", number: true },
      { key: "amount", label: "成交额(亿元)", number: true },
      { key: "volume", label: "成交量", number: true },
      { key: "interest", label: "持仓量", number: true }
    ];

    const headerButtons = new Map();
    columns.forEach(column => {
      const th = el("th", column.left ? "fu-left" : "");
      th.scope = "col";
      const control = el("button", "fu-sort-button", column.label);
      control.type = "button";
      control.addEventListener("click", () => {
        if (state.sort === column.key) {
          state.direction = state.direction === "desc" ? "asc" : "desc";
        } else {
          state.sort = column.key;
          state.direction = column.number ? "desc" : "asc";
        }
        render();
      });
      th.append(control);
      headerRow.append(th);
      headerButtons.set(column.key, { th, control, label: column.label });
      const option = el("option", "", column.label);
      option.value = column.key;
      sortSelect.append(option);
    });

    thead.append(headerRow);
    table.append(caption, thead, tbody);
    tableWrap.append(table);

    const listEmpty = el("div", "fu-empty", "没有匹配的代表合约，请调整筛选条件。");
    const heatmapHost = el("div", "fu-heatmap");
    heatmapHost.setAttribute("aria-label", "期货热力图");
    const note = el(
      "div",
      "fu-note",
      "面积按代表合约成交额（人民币元），颜色按最新价相对昨结算的涨跌幅。各市场显示最近报价；休市时保留最后一笔。"
    );

    app.append(top, controls, summary, tableWrap, listEmpty, heatmapHost, note);
    root.replaceChildren(app);

    function populateFilter(select, key, allLabel) {
      const values = [...new Set(source.rows.map(row => text(row[key])).filter(Boolean))]
        .sort((a, b) => a.localeCompare(b, "zh-CN"));
      const options = [el("option", "", allLabel)];
      options[0].value = "";
      values.forEach(value => {
        const option = el("option", "", value);
        option.value = value;
        options.push(option);
      });
      select.replaceChildren(...options);
      if (!values.includes(state[key])) state[key] = "";
      select.value = state[key];
    }

    function rebuildFilters() {
      populateFilter(sectorSelect, "sector", "全部板块");
      populateFilter(exchangeSelect, "exchange", "全部交易所");
    }

    function filterAndSort() {
      const terms = state.search.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
      const column = columns.find(item => item.key === state.sort);
      const direction = state.direction === "asc" ? 1 : -1;

      return source.rows
        .map((row, index) => ({ row, index }))
        .filter(({ row }) => {
          if (state.sector && text(row.sector) !== state.sector) return false;
          if (state.exchange && text(row.exchange) !== state.exchange) return false;
          const haystack = [
            row.id, row.name, row.sector, row.exchange, row.contract
          ].map(text).join(" ").toLocaleLowerCase();
          return terms.every(term => haystack.includes(term));
        })
        .sort((a, b) => {
          const av = column.number ? numeric(a.row[column.key]) : text(a.row[column.key]);
          const bv = column.number ? numeric(b.row[column.key]) : text(b.row[column.key]);
          const aMissing = av === null || av === "";
          const bMissing = bv === null || bv === "";
          if (aMissing !== bMissing) return aMissing ? 1 : -1;
          if (aMissing && bMissing) return a.index - b.index;
          const result = column.number
            ? av - bv
            : av.localeCompare(bv, "zh-CN", { numeric: true });
          return result * direction || a.index - b.index;
        })
        .map(item => item.row);
    }

    function cellValue(row, column) {
      if (!column.number) return text(row[column.key]) || "—";
      const value = numeric(row[column.key]);
      if (value === null) return "—";
      if (column.key === "amount") {
        return (value / 1e8).toLocaleString("zh-CN", {
          minimumFractionDigits: 2,
          maximumFractionDigits: 2
        });
      }
      if (column.key === "pct") {
        return `${value > 0 ? "+" : ""}${value.toFixed(2)}%`;
      }
      if (column.key === "volume" || column.key === "interest") {
        return integerFormat.format(value);
      }
      return numberFormat.format(value);
    }

    function clearHeatmap() {
      const cleanup = heatmapCleanup;
      heatmapCleanup = null;
      try {
        if (cleanup) cleanup();
      } catch (error) {
        console.warn("期货热力图清理失败", error);
      }
      heatmapHost.replaceChildren();
    }

    function render() {
      if (destroyed) return;

      filteredRows = filterAndSort();
      const heatmapRows = filteredRows.filter(row => {
        const amount = numeric(row.amount);
        return row.date === source.date && amount !== null && amount > 0 && numeric(row.pct) !== null;
      });
      const isHeatmap = state.view === "heatmap";

      dateLabel.textContent = source.date ? `行情日期：${source.date}` : "行情日期：未提供";
      listButton.setAttribute("aria-pressed", String(!isHeatmap));
      heatmapButton.setAttribute("aria-pressed", String(isHeatmap));
      sortSelect.value = state.sort;
      directionButton.textContent = state.direction === "desc" ? "降序 ↓" : "升序 ↑";

      headerButtons.forEach(({ th, control, label }, key) => {
        const active = state.sort === key;
        th.setAttribute(
          "aria-sort",
          active ? (state.direction === "asc" ? "ascending" : "descending") : "none"
        );
        control.textContent = `${label}${active ? (state.direction === "asc" ? " ↑" : " ↓") : ""}`;
      });

      summary.textContent = isHeatmap
        ? `匹配 ${filteredRows.length} / ${source.rows.length} 个代表合约 · 可绘制 ${heatmapRows.length} 个 · 仅收录当日有成交额和涨跌幅的合约`
        : `匹配 ${filteredRows.length} / ${source.rows.length} 个代表合约 · 点击行情行查看合约`;

      tableWrap.hidden = isHeatmap || filteredRows.length === 0;
      listEmpty.hidden = isHeatmap || filteredRows.length !== 0;
      heatmapHost.hidden = !isHeatmap;
      clearHeatmap();

      if (isHeatmap) {
        tbody.replaceChildren();
        if (!heatmapRows.length) {
          heatmapHost.append(el("div", "fu-empty", "当前筛选下没有可绘制的热力图数据。"));
          return;
        }
        if (typeof window.drawFuturesHeatmap !== "function") {
          heatmapHost.append(el("div", "fu-empty", "热力图组件未加载，请使用行情列表。"));
          return;
        }
        try {
          const result = window.drawFuturesHeatmap(
            heatmapHost,
            heatmapRows.slice(),
            selectRow
          );
          if (typeof result === "function") heatmapCleanup = result;
          else if (result && typeof result.destroy === "function") {
            heatmapCleanup = () => result.destroy();
          }
        } catch (error) {
          clearHeatmap();
          heatmapHost.append(el("div", "fu-empty", "热力图绘制失败，请切换到行情列表。"));
          console.error("期货热力图绘制失败", error);
        }
        return;
      }

      const fragment = doc.createDocumentFragment();
      filteredRows.forEach(row => {
        const tr = el("tr");
        tr.tabIndex = 0;
        tr.setAttribute(
          "aria-label",
          `${text(row.name)}，代表合约 ${text(row.contract) || "未提供"}，点击查看`
        );
        if (row.date != null) tr.title = `行情日期：${text(row.date)}`;
        columns.forEach(column => {
          const td = el("td", column.left ? "fu-left" : "", cellValue(row, column));
          if (column.key === "name") td.classList.add("fu-name");
          if (column.key === "pct") {
            const pct = numeric(row.pct);
            td.classList.add(pct === null || pct === 0 ? "fu-flat" : pct > 0 ? "fu-up" : "fu-down");
          }
          tr.append(td);
        });
        tr.addEventListener("click", () => selectRow(row));
        tr.addEventListener("keydown", event => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            selectRow(row);
          }
        });
        fragment.append(tr);
      });
      tbody.replaceChildren(fragment);
    }

    sectorSelect.addEventListener("change", () => {
      state.sector = sectorSelect.value;
      render();
    });
    exchangeSelect.addEventListener("change", () => {
      state.exchange = exchangeSelect.value;
      render();
    });
    searchInput.addEventListener("input", () => {
      state.search = searchInput.value;
      render();
    });
    sortSelect.addEventListener("change", () => {
      state.sort = sortSelect.value;
      state.direction = columns.find(column => column.key === state.sort).number ? "desc" : "asc";
      render();
    });
    directionButton.addEventListener("click", () => {
      state.direction = state.direction === "asc" ? "desc" : "asc";
      render();
    });
    listButton.addEventListener("click", () => {
      state.view = "list";
      render();
    });
    heatmapButton.addEventListener("click", () => {
      state.view = "heatmap";
      render();
    });
    resetButton.addEventListener("click", () => {
      Object.assign(state, {
        sector: "", exchange: "", search: "", sort: "amount", direction: "desc"
      });
      sectorSelect.value = "";
      exchangeSelect.value = "";
      searchInput.value = "";
      render();
    });

    const api = {
      setData(nextData) {
        if (destroyed) return;
        source = normalizeData(nextData);
        rebuildFilters();
        render();
      },
      getFilteredRows() {
        return filteredRows.slice();
      },
      refresh() {
        render();
      },
      destroy() {
        if (destroyed) return;
        destroyed = true;
        clearHeatmap();
        app.remove();
        if (instances.get(root) === api) instances.delete(root);
        filteredRows = [];
        source = { date: "", rows: [] };
      }
    };

    instances.set(root, api);
    rebuildFilters();
    render();
    return api;
  };
})();
