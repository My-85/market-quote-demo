/* 量价异常面板：与 RSI 告警独立，复用 MarketSignals.anomaly。
 * 只读展示，不触发任何写操作；由 market-tools.js 在每次行情更新时驱动。 */
(function () {
  'use strict';
  if (window.AnomalyPanel) return;

  var style = document.createElement('style');
  style.textContent =
    '.badge.normal{color:#18714d;background:#eef8f3;border-color:#c7e4d6}' +
    '.badge.anomaly{color:#c73543;background:#fdf1f2;border-color:#e8c6ca}' +
    '.badge.insufficient{color:#946019;background:#fff8e9;border-color:#ead9b8}' +
    '[data-anomaly-result].normal{color:#18714d}' +
    '[data-anomaly-result].anomaly{color:#c73543}' +
    '[data-anomaly-result].insufficient{color:#946019}';
  document.head.appendChild(style);

  function el(sel) { return document.querySelector(sel); }
  function setText(sel, value) { var n = el(sel); if (n) n.textContent = value; }

  function classify(summary) {
    if (!summary) return 'insufficient';
    if (summary.indexOf('数据不足') >= 0) return 'insufficient';
    if (summary.indexOf('未见显著') >= 0) return 'normal';
    return 'anomaly';
  }
  function label(cls) {
    return cls === 'normal' ? '正常' : cls === 'anomaly' ? '异常' : '数据不足';
  }

  // 与 market-tools.js 的 closed 口径一致：仅保留北京时间 15:00 前已收盘柱。
  function closedBars(q, bars) {
    if (!q || typeof q.source_time !== 'string' || !Array.isArray(bars)) return [];
    var t = q.source_time.slice(0, 19);
    return bars.filter(function (b) {
      return b && b.date && (b.date + 'T15:00:00') <= t;
    });
  }

  window.AnomalyPanel = {
    update: function (q, bars) {
      if (!q) return;
      var closed = closedBars(q, bars);
      var latest = closed.length ? closed[closed.length - 1] : null;
      var dateText = latest && latest.date ? latest.date : (q.source_time || '—');
      setText('[data-anomaly-date]', '检测日期：' + dateText);

      var summary = '';
      try { summary = MarketSignals.anomaly(closed) || ''; }
      catch (e) { summary = ''; }

      var cls = classify(summary);
      var badge = el('[data-anomaly-badge]');
      if (badge) { badge.className = 'badge ' + cls; badge.textContent = label(cls); }
      var result = el('[data-anomaly-result]');
      if (result) {
        result.className = 'muted small ' + cls;
        result.textContent = summary || '（未得到检测结论）';
      }
    },
    reset: function () {
      var badge = el('[data-anomaly-badge]');
      if (badge) { badge.className = 'badge'; badge.textContent = '—'; }
      var result = el('[data-anomaly-result]');
      if (result) {
        result.className = 'muted small';
        result.textContent = '等待已收盘行情到达后自动检测。';
      }
      setText('[data-anomaly-date]', '检测日期：—');
    }
  };
})();
