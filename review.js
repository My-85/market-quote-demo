/* 验收演示页逻辑：加载 review-evidence.json，按步骤/自动回放采证，纯只读、无任何写接口。 */
(function () {
  "use strict";

  const app = document.getElementById("review-app");
  if (!app) return;

  const KIND_LABEL = {
    sse: "SSE 订阅",
    comparison: "同事件比对",
    observation: "观察",
    action: "操作"
  };

  let evidence = null;
  let stepIndex = 0;
  let autoTimer = null;
  let stepNodes = [];

  /* ---------- 小工具 ---------- */

  function node(tag, className, text) {
    const n = document.createElement(tag);
    if (className) n.className = className;
    if (text !== undefined && text !== null) n.textContent = String(text);
    return n;
  }

  function clear() {
    while (app.firstChild) app.removeChild(app.firstChild);
  }

  function fmtTime(iso) {
    if (!iso) return "—";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    const p = (x) => String(x).padStart(2, "0");
    return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) +
      " " + p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds());
  }

  function isQuote(obj) {
    return obj && typeof obj === "object" &&
      typeof obj.symbol === "string" &&
      (Array.isArray(obj.bids) || Array.isArray(obj.asks) || "last_price" in obj);
  }

  function isStatus(obj) {
    return obj && typeof obj === "object" &&
      ("accepted" in obj && "persisted" in obj && "pending" in obj);
  }

  /* ---------- 渲染单元 ---------- */

  function renderBook(q) {
    const bids = Array.isArray(q.bids) ? q.bids : [];
    const asks = Array.isArray(q.asks) ? q.asks : [];
    if (!bids.length && !asks.length) return null;
    const wrap = node("div", "book");
    const head = ["档", "买价", "买量", "卖价", "卖量"];
    head.forEach((t) => wrap.appendChild(node("span", "cell head", t)));
    const rows = Math.max(bids.length, asks.length);
    for (let i = 0; i < rows; i++) {
      const bid = bids[i];
      const ask = asks[i];
      wrap.appendChild(node("span", "cell", i + 1));
      wrap.appendChild(node("span", "cell p-bid", bid ? bid.price : ""));
      wrap.appendChild(node("span", "cell qty", bid ? bid.qty : ""));
      wrap.appendChild(node("span", "cell p-ask", ask ? ask.price : ""));
      wrap.appendChild(node("span", "cell qty", ask ? ask.qty : ""));
    }
    return wrap;
  }

  function renderQuote(q) {
    const box = node("div");
    const book = renderBook(q);
    if (book) box.appendChild(book);
    const kv = node("table", "kv");
    const rows = [
      ["代码", q.symbol], ["名称", q.name], ["最新价", q.last_price],
      ["时间", q.source_time], ["单位", q.qty_unit],
      ["event_id", q.event_id], ["version", q.version],
      ["received_ms", q.received_ms], ["mode", q.mode]
    ];
    rows.forEach(([k, v]) => {
      if (v === undefined || v === null) return;
      const tr = node("tr");
      tr.appendChild(node("th", null, k));
      tr.appendChild(node("td", null, v));
      kv.appendChild(tr);
    });
    box.appendChild(kv);
    return box;
  }

  function renderStatusChips(body) {
    const wrap = node("div", "stats");
    [["accepted", "接收"], ["persisted", "已落盘"], ["pending", "待写"], ["errors", "错误"]]
      .forEach(([key, label]) => {
        if (!(key in body)) return;
        const stat = node("div", "stat");
        stat.appendChild(node("div", "k", label));
        const v = node("div", "v", body[key]);
        if (key === "pending" && body[key] > 0) v.className = "v warn";
        stat.appendChild(v);
        wrap.appendChild(stat);
      });
    return wrap;
  }

  function renderJson(obj, label) {
    const box = node("div");
    if (label) box.appendChild(node("div", "k", label));
    const pre = node("pre", "json");
    pre.textContent = JSON.stringify(obj, null, 2);
    box.appendChild(pre);
    return box;
  }

  function renderComparison(step) {
    const resp = step.response || {};
    const box = node("div");
    box.appendChild(renderJson({ event_id: resp.event_id }, "事件 ID"));
    if (isQuote(resp.http_latest)) box.appendChild(renderQuote(resp.http_latest));
    const grid = node("div");
    grid.appendChild(renderJson(resp.redis_raw, "直读 Redis（latest 键）"));
    grid.appendChild(renderJson(resp.sqlite_row, "直读 SQLite（quote_events 行）"));
    grid.appendChild(renderJson(resp.http_history_item, "HTTP /api/history（=SQLite）"));
    box.appendChild(grid);
    return box;
  }

  function renderObservation(step) {
    const box = node("div");
    const resp = step.response || {};
    if (resp.samples && Array.isArray(resp.samples)) {
      box.appendChild(node("div", "k", "连续采样"));
      const tbl = node("table", "kv");
      ["at", "accepted", "persisted", "pending", "latest_version", "latest_event_id"]
        .forEach((key) => {
          const tr = node("tr");
          tr.appendChild(node("th", null, key));
          tr.appendChild(node("td", null, resp.samples.map((s) => s[key]).join(" → ")));
          tbl.appendChild(tr);
        });
      box.appendChild(tbl);
    }
    if (isQuote(resp.redis_latest)) box.appendChild(renderQuote(resp.redis_latest));
    if (isQuote(resp.history_item)) box.appendChild(renderQuote(resp.history_item));
    if (resp.sqlite_row) box.appendChild(renderJson(resp.sqlite_row, "直读 SQLite 行"));
    if (resp.history_has_pending !== undefined) {
      box.appendChild(node("div", "k", resp.history_has_pending
        ? "SQLite 历史已含待写事件" : "SQLite 历史尚未含待写事件"));
    }
    if (isStatus(resp)) box.appendChild(renderStatusChips(resp));
    box.appendChild(renderJson(resp, "响应"));
    return box;
  }

  function renderResponse(step) {
    const kind = step.kind;
    const resp = step.response;
    if (kind === "comparison") return renderComparison(step);
    if (kind === "observation") return renderObservation(step);
    const box = node("div");
    if (isStatus(resp)) box.appendChild(renderStatusChips(resp));
    if (isQuote(resp)) box.appendChild(renderQuote(resp));
    box.appendChild(renderJson(resp, "响应"));
    return box;
  }

  function renderStepBody(step) {
    const body = node("div", "step-body");
    body.appendChild(node("p", "step-summary", step.summary));
    const hl = step.highlights;
    if (hl && hl.match !== undefined) {
      body.appendChild(node("div", hl.match ? "match ok" : "match fail",
        hl.match ? "✓ 同一事件在 Redis 与 SQLite 四路一致" : "✗ 存在不一致"));
    }
    body.appendChild(renderResponse(step));
    if (step.request) body.appendChild(renderJson(step.request, "请求"));
    return body;
  }

  function renderStepHead(step, index) {
    const head = node("div", "step-head");
    head.appendChild(node("span", "step-seq", step.seq != null ? step.seq : index + 1));
    head.appendChild(node("span", "kind " + (step.kind || ""), KIND_LABEL[step.kind] || (step.kind || "步骤")));
    head.appendChild(node("span", "step-title", step.title));
    head.appendChild(node("span", "step-time", fmtTime(step.at)));
    head.appendChild(node("span", "step-caret", "▸"));
    head.addEventListener("click", () => {
      stopAuto();
      setActive(index);
    });
    return head;
  }

  function renderStep(step, index) {
    const li = node("li", "step");
    li.appendChild(renderStepHead(step, index));
    li.appendChild(renderStepBody(step));
    return li;
  }

  function setActive(index) {
    if (!stepNodes.length) return;
    stepIndex = Math.max(0, Math.min(index, stepNodes.length - 1));
    stepNodes.forEach((li, i) => {
      li.classList.toggle("active", i === stepIndex);
      if (i <= stepIndex) li.classList.add("done");
      else li.classList.remove("done");
    });
    if (stepNodes[stepIndex]) {
      stepNodes[stepIndex].scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
    updateProgress();
  }

  function updateProgress() {
    const bar = document.getElementById("review-progress-bar");
    const text = document.getElementById("review-progress-text");
    if (bar) bar.style.width = stepNodes.length
      ? Math.round(((stepIndex + 1) / stepNodes.length) * 100) + "%" : "0%";
    if (text) text.textContent = "第 " + (stepIndex + 1) + " / " + stepNodes.length + " 步";
  }

  function startAuto() {
    stopAuto();
    if (!stepNodes.length) return;
    autoTimer = setInterval(() => {
      if (stepIndex >= stepNodes.length - 1) {
        setActive(0);
      } else {
        setActive(stepIndex + 1);
      }
    }, 1800);
    const btn = document.getElementById("review-auto");
    if (btn) btn.textContent = "⏸ 暂停回放";
  }

  function stopAuto() {
    if (autoTimer) { clearInterval(autoTimer); autoTimer = null; }
    const btn = document.getElementById("review-auto");
    if (btn) btn.textContent = "▶ 自动回放";
  }

  function renderControls() {
    const bar = node("div", "review-controls");
    bar.appendChild(node("span", "label", "回放："));
    const prev = node("button", "btn", "‹ 上一步");
    const next = node("button", "btn", "下一步 ›");
    const auto = node("button", "btn primary", "▶ 自动回放");
    auto.id = "review-auto";
    const reset = node("button", "btn", "↺ 重置");
    prev.addEventListener("click", () => { stopAuto(); setActive(stepIndex - 1); });
    next.addEventListener("click", () => { stopAuto(); setActive(stepIndex + 1); });
    auto.addEventListener("click", () => { autoTimer ? stopAuto() : startAuto(); });
    reset.addEventListener("click", () => { stopAuto(); setActive(0); });
    const prog = node("div", "progress");
    prog.appendChild(node("span", null, ""));
    const track = node("div", "bar");
    const fill = node("i");
    fill.id = "review-progress-bar";
    track.appendChild(fill);
    prog.appendChild(track);
    const ptext = node("span", null, "—");
    ptext.id = "review-progress-text";
    prog.appendChild(ptext);
    [prev, next, auto, reset].forEach((b) => bar.appendChild(b));
    bar.appendChild(prog);
    return bar;
  }

  function renderChecks(checks) {
    const wrap = node("div");
    wrap.appendChild(node("h3", "checks-title", "验收结论"));
    const allOk = checks.every((c) => c.passed);
    wrap.appendChild(node("div", allOk ? "match ok" : "match fail",
      allOk ? "✓ 全部通过" : "✗ 存在未通过项"));
    const ul = node("ul", "checks");
    checks.forEach((c) => {
      const li = node("li", "check-item " + (c.passed ? "ok" : "fail"));
      li.appendChild(node("span", "check-mark", c.passed ? "✓" : "✗"));
      const detail = node("div", "check-detail");
      detail.appendChild(node("div", null, c.name));
      if (c.detail) detail.appendChild(node("div", "check-detail", c.detail));
      li.appendChild(detail);
      ul.appendChild(li);
    });
    wrap.appendChild(ul);
    return wrap;
  }

  function renderMeta(cap) {
    const grid = node("div", "meta-grid");
    const items = [
      ["采样时间", fmtTime(cap.generated_at)],
      ["运行模式", cap.mode === "replay" ? "回放（样本重放）" : cap.mode],
      ["订阅证券", cap.symbol_name + "（" + cap.symbol + "）"],
      ["五档单位", cap.qty_unit + " / 5 档盘口"],
      ["数据来源", cap.data_source],
      ["隔离", cap.isolation && cap.isolation.redis
        ? "Redis db " + (cap.isolation.redis.url || "") + " · 临时 SQLite" : "临时 SQLite + 独立 Redis"],
      ["会话 ID", cap.session_id],
      ["采集耗时", cap.elapsed_seconds + " 秒"]
    ];
    items.forEach(([k, v]) => {
      if (v === undefined || v === null || v === "") return;
      const card = node("div", "meta-card");
      card.appendChild(node("div", "k", k));
      card.appendChild(node("div", "v", v));
      grid.appendChild(card);
    });
    return grid;
  }

  function renderNotCaptured() {
    const wrap = node("div");
    const banner = node("div", "banner not-captured");
    const strong = node("strong", null, "尚未在本机采证");
    banner.appendChild(strong);
    banner.appendChild(document.createTextNode("：当前 review-evidence.json 是占位脚手架，不代表真实观测结果。请在本机运行以下命令，脚本会真实回放并生成完整证据："));
    const code = node("div");
    const pre = node("code", null, evidence.run_instruction || ".venv\\Scripts\\python.exe capture_review.py");
    code.appendChild(pre);
    banner.appendChild(code);
    banner.appendChild(node("div", "k", "采证全程只用临时 SQLite 与独立 Redis 命名空间(db 15)、临时端口，不触碰 8765/8766 的数据。"));
    wrap.appendChild(banner);

    const list = evidence.expected_checks;
    if (Array.isArray(list) && list.length) {
      const box = node("div");
      box.appendChild(node("h3", null, "采证后页面将逐条展示以下验收点"));
      const ul = node("ul", "checks");
      list.forEach((c) => {
        const li = node("li", "check-item");
        li.appendChild(node("span", "check-mark", "·"));
        li.appendChild(node("div", "check-detail", c));
        ul.appendChild(li);
      });
      box.appendChild(ul);
      wrap.appendChild(box);
    }
    return wrap;
  }

  function renderCaptured() {
    const wrap = node("div");

    const banner = node("div", "banner");
    banner.appendChild(node("strong", null, "已录制验收 · 非实时双库查询"));
    banner.appendChild(document.createTextNode("：以下为 capture_review.py 在本机真实回放时录制的响应证据与步骤，非页面打开时的实时双库查询。" +
      (evidence.capture && evidence.capture.data_source ? " 数据源：" + evidence.capture.data_source + "。" : "")));
    wrap.appendChild(banner);

    if (evidence.capture) wrap.appendChild(renderMeta(evidence.capture));

    wrap.appendChild(renderControls());

    if (evidence.result && Array.isArray(evidence.result.checks) && evidence.result.checks.length) {
      wrap.appendChild(renderChecks(evidence.result.checks));
    }

    const ul = node("ul", "step-list");
    (evidence.steps || []).forEach((step, i) => {
      ul.appendChild(renderStep(step, i));
    });
    wrap.appendChild(ul);

    stepNodes = Array.prototype.slice.call(ul.children);
    setActive(0);
    return wrap;
  }

  function renderError(err) {
    const banner = node("div", "banner not-captured");
    banner.appendChild(node("strong", null, "无法加载采证文件"));
    banner.appendChild(document.createTextNode("：" + err.message +
      "。请确认 github-pages/review-evidence.json 存在，或先运行 capture_review.py 生成。"));
    return banner;
  }

  async function load() {
    try {
      const resp = await fetch("review-evidence.json", { cache: "no-store" });
      if (!resp.ok) throw new Error("HTTP " + resp.status);
      evidence = await resp.json();
    } catch (err) {
      clear();
      app.appendChild(renderError(err));
      return;
    }
    clear();
    if (evidence && evidence.captured === true) {
      app.appendChild(renderCaptured());
    } else {
      app.appendChild(renderNotCaptured());
    }
  }

  load();
})();
