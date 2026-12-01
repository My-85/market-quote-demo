'use strict';

// Use prices at both endpoints for interval returns. A snapshot's pct is relative to yesterday.
async function summarizeMarketSession(question, name, members, replay, readSlot) {
  const now = new Date(Date.now() + 8 * 3600000).toISOString();
  const today = now.slice(0, 10);
  const day = /今天|今日|当日/.test(question) ? today : replay?.date || today;
  const useReplay = replay?.date === day && !/今天|今日/.test(question);
  const until = useReplay ? replay.actual || replay.time : now.slice(11, 16);
  const afternoon = /下午|午后|下半场/.test(question);
  const morning = /上午|早盘|午盘/.test(question) && !afternoon;
  const title = day + ' ' + name + (afternoon ? '午后行情' : morning ? '上午行情' : '行情摘要');
  if (/昨天|昨日|上周|上月|本周|近\d+天|\d{4}[-年/]/.test(question))
    return name + '摘要支持今天或热力图选中的复盘日期。';
  if (afternoon && until < '13:00') return title + '：截至 ' + until + '，尚未开市交易午后时段。';

  let quotes, endTime;
  if (morning && until >= '11:30') {
    endTime = '11:30';
    quotes = await readSlot(day, endTime);
  } else if (useReplay) {
    endTime = until;
    quotes = replay.quotes;
  } else if (until >= '15:00') {
    endTime = '15:00';
    quotes = await readSlot(day, endTime);
  }
  if (!quotes?.size && !(morning && until >= '11:30')) {
    quotes = new Map();
    endTime = '';
    for (const row of members) {
      const time = row.stamp.slice(11,16);
      if (row.stamp.slice(0,10) !== day || time < (afternoon ? '13:00' : '09:30') || time > until) continue;
      quotes.set(row.id, {price:row.price, pct:row.pct});
      if (time > endTime) endTime = time;
    }
  }
  if (!quotes?.size) return title + '：暂无该时段的有效行情。';
  const baseline = afternoon ? await readSlot(day, '11:30') : null;
  if (afternoon && !baseline.size) return title + '：缺少当天 11:30 的行情快照，暂时无法计算午后涨跌。';
  const changes = [];
  for (const row of members) {
    const end = quotes.get(row.id);
    if (!(end?.price > 0)) continue;
    const base = baseline?.get(row.id)?.price;
    const pct = afternoon ? (base > 0 ? (end.price / base - 1) * 100 : null) : end.pct;
    if (Number.isFinite(pct)) changes.push({name:row.name, pct});
  }
  if (!changes.length) return title + '：该范围没有足够的有效报价。';
  changes.sort((a,b) => b.pct - a.pct);
  const up = changes.filter(r => r.pct > 0).length;
  const down = changes.filter(r => r.pct < 0).length;
  const pct = x => (x > 0 ? '+' : '') + x.toFixed(2) + '%';
  const mean = changes.reduce((sum,r) => sum + r.pct, 0) / changes.length;
  const lines = [
    title + '（北京时间）',
    (afternoon ? '以 11:30 午间收盘价为基准，截至 ' : '相对昨收，截至 ') + endTime + '。',
    '上涨 ' + up + ' 家，下跌 ' + down + ' 家，持平 ' + (changes.length-up-down) + ' 家。成分股等权平均涨跌幅 ' + pct(mean) + '。',
    '参与统计 ' + changes.length + ' / ' + members.length + ' 家。'
  ];
  if (up) lines.push('涨幅最大：' + changes[0].name + ' ' + pct(changes[0].pct) + '。');
  if (down) lines.push('跌幅最大：' + changes.at(-1).name + ' ' + pct(changes.at(-1).pct) + '。');
  return lines.join('\n');
}
