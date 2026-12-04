'use strict';
/* Báo Cáo Health-Check tuần theo dự án (COM-05 action plan): cập nhật thứ 5, trình họp AM & CS thứ 6.
   5 mục, mỗi mục xếp Xanh / Vàng / Đỏ (tool gợi ý theo quy tắc dưới, người làm báo cáo có thể chọn lại):
     1. Ticket: đang mở / trễ SLA Resolution / chưa giao / chưa phản hồi khách          — tự lấy từ ERP
     2. Ticket P1 (Critical/Urgent) & lỗi lặp (Re-open, cùng mã màn hình ≥ 2 lần/30 ngày) — tự lấy từ ERP
     3. Release trong tuần & lỗi sau release (ticket mở trong 7 ngày sau release)        — nhập release, tool tự đếm ticket
     4. Complain / email phản ánh của khách                                               — lấy từ KPI CS03 + nhập tay
     5. Rủi ro thương mại (phạt, thanh toán, nghiệm thu)                                   — nhập tay
   + tiến độ action plan (nhập tay). Mức tổng = mục tệ nhất. Mục Đỏ cần owner + action trong 24h.
   SLA theo công thức chung của tool (customerReport.slaOne): Critical 60', Urgent 240' (24/7); High 8h, Medium 72h, Low 120h giờ làm việc.
   Lưu mỗi (dự án, tuần) 1 bản ghi ở data/health-check.json (Supabase nếu có STORE_PG_URL). */

const { createListStore } = require('./listStore');
const { normalize, slaOne, vnNow, fmtNaive, slaDueAt } = require('./customerReport');
const { mondayOf, addDays, BACKLOG_STATUSES } = require('./weeklyReport');

const store = createListStore({ repoFilePath: 'data/health-check.json', localFile: 'data/health-check.json' });
const LEVELS = ['green', 'yellow', 'red'];
const LEVEL_TXT = { green: 'Xanh', yellow: 'Vàng', red: 'Đỏ' };
const SECTIONS = ['tickets', 'p1', 'release', 'complain', 'risk'];
const HQ_SIDE = ['Open', 'Assign', 'Working', 'Re-open']; // HQ đang xử lý; còn lại (Reviewing/Waiting/Pending) = chờ khách
const isP1 = (p) => /^(critical|urgent|p1|p2)$/i.test(String(p || '').trim()); // ERP Critical/Urgent · Jira ABI P1/P2
const SCREEN_RE = /\b([A-Z]{2}\d{4,5})\b/g; // mã màn hình HQSOFT, vd OM45400, AR10100
const isoDay = (d) => d.toISOString().slice(0, 10);
// Bảng chấm KPI theo tháng (giống KPI Dashboard của action plan) — mục tiêu mặc định
const KPI_TARGETS = { frt: 95, res: 90, weighted: 90, p1res: 95, closed: 90, repeatDrop: 50 };
const PRIO_ORDER = ['Critical', 'Urgent', 'High', 'Medium', 'Low'];
const PRIO_THRESHOLD_TXT = { Critical: "60' (24/7)", Urgent: "240' (24/7)", High: '8 giờ làm việc', Medium: '72 giờ làm việc', Low: '120 giờ làm việc' };
const monthAdd = (ym, n) => { const [y, m] = ym.split('-').map(Number); const d = new Date(Date.UTC(y, m - 1 + n, 1)); return d.toISOString().slice(0, 7); };
const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : null);

/** Chỉ số 1 nhóm ticket (đã normalize + slaOne). */
function kpiOf(list, prevRepeat) {
  const dec = (k, l = list) => { const d = l.filter((t) => t[k] && (t[k].done || t[k].result === 'Trượt')); return { pass: d.filter((t) => t[k].result === 'Đạt').length, decided: d.length }; };
  const fr = dec('frt'); const rs = dec('res');
  const p1 = list.filter((t) => isP1(t.priority)); const other = list.filter((t) => !isP1(t.priority));
  const rp1 = dec('res', p1); const rot = dec('res', other);
  const p1Rate = rp1.decided ? rp1.pass / rp1.decided : 1; const otRate = rot.decided ? rot.pass / rot.decided : 1;
  const closed = list.filter((t) => t.isClosed).length;
  const open = list.filter((t) => t.isOpen);
  return {
    total: list.length, closed, open: open.length,
    waitCustomer: open.filter((t) => !t.isHq).length, hqOpen: open.filter((t) => t.isHq).length,
    p1: p1.length,
    frt: { ...fr, pct: pct(fr.pass, fr.decided) }, res: { ...rs, pct: pct(rs.pass, rs.decided) },
    weighted: list.length ? Math.round((0.7 * p1Rate + 0.3 * otRate) * 1000) / 10 : null,
    resPending: list.filter((t) => t.res && !t.res.done && t.res.result === 'Đang chờ').length,
    p1res: { ...rp1, pct: pct(rp1.pass, rp1.decided) },
    closedPct: pct(closed, list.length),
    repeat: list.filter((t) => t.isRepeat || t.isReopen).length,
  };
}

/** Bảng KPI tháng M-2, M-1 (thực tế) + tháng M (đang chạy) — M = tháng của tuần đang xem. */
function monthlyKpi(all, month) {
  const months = [monthAdd(month, -2), monthAdd(month, -1), month];
  // đánh dấu ticket lặp: cùng mã màn hình với 1 ticket khác mở trong 30 ngày trước đó
  const byScreen = new Map();
  all.forEach((t) => t.screens.forEach((sc) => { const g = byScreen.get(sc) || []; g.push(t); byScreen.set(sc, g); }));
  all.forEach((t) => { t.isRepeat = t.screens.some((sc) => (byScreen.get(sc) || []).some((o) => o !== t && o.openDay < t.openDay && o.openDay >= addDays(t.openDay, -30))); });
  const per = months.map((m) => ({ month: m, ...kpiOf(all.filter((t) => String(t.openDay).slice(0, 7) === m)) }));
  const both = kpiOf(all.filter((t) => [months[0], months[1]].includes(String(t.openDay).slice(0, 7))));
  const jiraP = all.some((t) => /^P[1-4]$/.test(t.priority));
  const prios = (jiraP ? ['P1', 'P2', 'P3', 'P4'] : PRIO_ORDER).map((p) => {
    const of = (m) => all.filter((t) => t.priority.toLowerCase() === p.toLowerCase() && (!m || String(t.openDay).slice(0, 7) === m));
    const two = [...of(months[0]), ...of(months[1])]; const last = of(months[1]);
    const r = (l, k) => { const d = l.filter((t) => t[k] && (t[k].done || t[k].result === 'Trượt')); return pct(d.filter((t) => t[k].result === 'Đạt').length, d.length); };
    return { priority: p, m2: of(months[0]).length, m1: last.length, m0: of(months[2]).length, frtM1: r(last, 'frt'), resM1: r(last, 'res'), resBoth: r(two, 'res'), target: isP1(p) ? 95 : 90, threshold: jiraP ? 'Theo SLA Jira (Time to resolution)' : PRIO_THRESHOLD_TXT[p] };
  });
  return { months, per, both, prios, targets: KPI_TARGETS };
}

const worst = (arr) => arr.reduce((w, l) => (LEVELS.indexOf(l) > LEVELS.indexOf(w) ? l : w), 'green');

/** Gom số liệu ERP của 1 tuần. rows: ticket ERP (đang mở + mở trong 60 ngày gần nhất), assignees: {name:[email]} */
function compute(rows, { weekStart, now = vnNow(), assignees = {}, releases = [], complaints = [], source = 'erp' }) {
  const SRC = source === 'jira' ? 'Jira' : 'ERP';
  const ws = mondayOf(weekStart); const we = addDays(ws, 6);
  const today = isoDay(now);
  const asOf = we < today ? we : today; // tuần cũ: tính tới cuối tuần đó
  const seen = new Set(); const all = [];
  for (const r of rows || []) {
    if (!r || !r.name || seen.has(r.name)) continue; seen.add(r.name);
    const t = normalize(r);
    t.assign = [...new Set([...t.assign, ...(assignees[r.name] || [])].map((x) => String(x).trim().toLowerCase()).filter(Boolean))];
    // ticket Jira (ABI) mang sẵn cờ trạng thái + kết quả SLA của Jira; ticket ERP tính theo công thức chung
    t.isOpen = r._open != null ? Boolean(r._open) : BACKLOG_STATUSES.includes(t.status);
    t.isHq = r._hqSide != null ? Boolean(r._hqSide) : HQ_SIDE.includes(t.status);
    t.isClosed = r._closed != null ? Boolean(r._closed) : t.status === 'Closed';
    t.isReopen = r._reopen != null ? Boolean(r._reopen) : t.status === 'Re-open';
    t.res = r._res !== undefined ? r._res : slaOne(t, 'res', now); t.frt = r._frt !== undefined ? r._frt : slaOne(t, 'frt', now);
    if (r._due !== undefined) t.dueStr = r._due || '';
    else { const due = t.openDt ? slaDueAt(t.priority, t.openDt) : null; t.dueStr = due ? fmtNaive(due) : ''; }
    t.screens = [...new Set([...String(t.subject).toUpperCase().matchAll(SCREEN_RE)].map((m) => m[1]))];
    all.push(t);
  }
  const brief = (t) => ({ name: t.name, subject: t.subject, status: t.status, priority: t.priority, opening: t.opening, assign: t.assign, due: t.dueStr,
    res: t.res ? t.res.result : '', frt: t.frt ? t.frt.result : '', firstResponded: t.firstResponded });

  // ---- 1. Ticket đang mở (trạng thái hiện tại) ----
  const open = all.filter((t) => t.isOpen);
  const hqSide = open.filter((t) => t.isHq);
  const overdue = open.filter((t) => t.res && t.res.result === 'Trượt');
  const unassigned = open.filter((t) => !t.assign.length);
  const noResponse = open.filter((t) => !t.firstResponded);
  const noResponseLate = noResponse.filter((t) => t.frt && t.frt.result === 'Trượt');
  // ticket mở trong tuần + SLA của nhóm này
  const inWeek = all.filter((t) => t.openDay >= ws && t.openDay <= we);
  const closedInWeek = all.filter((t) => t.resolvedDay >= ws && t.resolvedDay <= we);
  const rate = (list, k) => { const d = list.filter((t) => t[k] && (t[k].done || t[k].result === 'Trượt')); const p = d.filter((t) => t[k].result === 'Đạt').length; return { pass: p, decided: d.length, pct: d.length ? Math.round((p / d.length) * 1000) / 10 : null }; };
  const tickets = {
    open: open.length, hqSide: hqSide.length, customerSide: open.length - hqSide.length,
    overdue: overdue.length, unassigned: unassigned.length, noResponse: noResponse.length, noResponseLate: noResponseLate.length,
    newInWeek: inWeek.length, closedInWeek: closedInWeek.length, frtWeek: rate(inWeek, 'frt'), resWeek: rate(inWeek, 'res'),
    byStatus: Object.entries(open.reduce((m, t) => { m[t.status] = (m[t.status] || 0) + 1; return m; }, {})).sort((a, b) => b[1] - a[1]),
    lists: { overdue: overdue.map(brief), unassigned: unassigned.map(brief), noResponse: noResponse.map(brief) },
  };
  const ticketLevel = overdue.length >= 3 || noResponseLate.length ? 'red' : overdue.length || unassigned.length || noResponse.length ? 'yellow' : 'green';
  const ticketWhy = [overdue.length && `${overdue.length} ticket trễ SLA Resolution`, noResponseLate.length && `${noResponseLate.length} ticket quá hạn phản hồi đầu`, unassigned.length && `${unassigned.length} ticket chưa giao`, noResponse.length && `${noResponse.length} ticket chưa phản hồi KH`].filter(Boolean);

  // ---- 2. P1 & lỗi lặp ----
  const p1Week = inWeek.filter((t) => isP1(t.priority));
  const p1Open = open.filter((t) => isP1(t.priority));
  const p1Late = [...new Set([...p1Week, ...p1Open])].filter((t) => t.res && t.res.result === 'Trượt');
  const reopen = open.filter((t) => t.isReopen);
  const from30 = addDays(we, -29);
  const groups = new Map();
  all.filter((t) => t.openDay >= from30 && t.openDay <= we).forEach((t) => t.screens.forEach((s) => { const g = groups.get(s) || []; g.push(t); groups.set(s, g); }));
  const repeat = [...groups.entries()].filter(([, g]) => g.length >= 2 && g.some((t) => t.openDay >= ws))
    .map(([screen, g]) => ({ screen, count: g.length, tickets: g.map(brief) })).sort((a, b) => b.count - a.count);
  const p1 = { week: p1Week.length, open: p1Open.length, late: p1Late.length, reopen: reopen.length, repeatGroups: repeat.length,
    lists: { p1: [...new Set([...p1Week, ...p1Open])].map(brief), reopen: reopen.map(brief), repeat } };
  const p1Level = p1Open.length || p1Late.length ? 'red' : p1Week.length || reopen.length || repeat.length ? 'yellow' : 'green';
  const p1Why = [p1Open.length && `${p1Open.length} ticket P1 còn mở`, p1Late.length && `${p1Late.length} ticket P1 trễ SLA`, p1Week.length && `${p1Week.length} ticket P1 phát sinh trong tuần`, reopen.length && `${reopen.length} ticket Re-open`, repeat.length && `${repeat.length} màn hình lỗi lặp (${repeat.slice(0, 3).map((r) => r.screen).join(', ')})`].filter(Boolean);

  // ---- 3. Release & lỗi sau release — tự nhận từ ERP (không nhập tay) ----
  //  (a) ticket trong tuần nhắc tới release / cập nhật / phiên bản mới → lỗi sau release
  //  (b) số ticket mới trong tuần so với trung bình 4 tuần trước → tăng đột biến thường do bản cập nhật
  const RELEASE_RE = /release|deploy|\bup (prod|bản)|update|c[aậ]p nh[aậ]t|n[aâ]ng c[aấ]p|phi[eê]n b[aả]n|version|b[aả]n m[oớ]i|sau khi (up|l[eê]n|c[aậ]p)/i;
  const postRelease = inWeek.filter((t) => RELEASE_RE.test(`${t.requestType} ${t.subject}`));
  const prevWeeks = [1, 2, 3, 4].map((k) => { const a2 = addDays(ws, -7 * k); const b2 = addDays(a2, 6); return all.filter((t) => t.openDay >= a2 && t.openDay <= b2).length; });
  const avg4 = Math.round((prevWeeks.reduce((x, y) => x + y, 0) / 4) * 10) / 10;
  const spike = avg4 ? Math.round(((inWeek.length - avg4) / avg4) * 100) : (inWeek.length ? 100 : 0);
  const releaseLevel = postRelease.length >= 3 || (spike >= 100 && inWeek.length >= 5) ? 'red' : postRelease.length || (spike >= 50 && inWeek.length >= 3) ? 'yellow' : 'green';
  const releaseWhy = [postRelease.length ? `${postRelease.length} ticket nhắc tới release / cập nhật` : 'Không có ticket lỗi sau release', `${inWeek.length} ticket mới (TB 4 tuần trước ${avg4}${avg4 ? `, ${spike >= 0 ? '+' : ''}${spike}%` : ''})`].filter(Boolean);
  const rel = { postRelease: postRelease.length, list: postRelease.map(brief), newInWeek: inWeek.length, avg4, spike, prevWeeks };

  // ---- 4. Complain: ticket ERP trong tuần có loại yêu cầu / tiêu đề mang tính phàn nàn + complain ghi nhận (CS03, nhập tay) ----
  const COMPLAIN_RE = /complain|khi[eế]u n[aạ]i|ph[aà]n n[aà]n|ph[aả]n [aá]nh|b[uứ]c x[uú]c|kh[oô]ng h[aà]i l[oò]ng|escalat/i;
  const erpComplain = inWeek.filter((t) => COMPLAIN_RE.test(`${t.requestType} ${t.subject}`))
    .map((t) => ({ date: t.openDay, channel: 'Ticket ' + SRC, content: t.subject, ticket: t.name, serious: isP1(t.priority), source: SRC }));
  const comp = [...erpComplain, ...(complaints || [])];
  const serious = comp.filter((c) => c.serious);
  const complainLevel = serious.length || comp.length >= 2 ? 'red' : comp.length ? 'yellow' : 'green';
  const complainWhy = [comp.length ? `${comp.length} complain / email phản ánh` : 'Không có complain', serious.length && `${serious.length} complain nghiêm trọng`].filter(Boolean);

  const kpi = monthlyKpi(all, ws.slice(0, 7) < we.slice(0, 7) && today >= we.slice(0, 7) + '-01' ? we.slice(0, 7) : ws.slice(0, 7));

  // ---- 5. Rủi ro thương mại — suy ra từ ERP: SLA tháng so với cam kết (phạt), P1 trễ, complain, tồn đọng lâu (nghiệm thu) ----
  const cur = kpi.per[2].frt.decided + kpi.per[2].res.decided ? kpi.per[2] : kpi.per[1]; // tháng đang chạy, chưa có kết quả thì lấy tháng trước
  const T = kpi.targets;
  const old30 = open.filter((t) => t.openDay && t.openDay <= addDays(asOf, -30));
  const riskItems = [];
  if (cur.res.pct != null && cur.res.pct < T.res) riskItems.push({ level: 'red', text: `SLA Resolution ${cur.month.slice(5)}/${cur.month.slice(0, 4)} ${cur.res.pct}% < cam kết ${T.res}% — rủi ro phạt SLA` });
  if (cur.frt.pct != null && cur.frt.pct < T.frt) riskItems.push({ level: 'red', text: `SLA First Response ${cur.frt.pct}% < cam kết ${T.frt}% — rủi ro phạt SLA` });
  if (p1Late.length) riskItems.push({ level: 'red', text: `${p1Late.length} ticket P1 trễ SLA` });
  if (comp.length >= 2) riskItems.push({ level: 'red', text: `${comp.length} complain trong tuần — rủi ro uy tín / gia hạn hợp đồng` });
  else if (comp.length) riskItems.push({ level: 'yellow', text: '1 complain trong tuần' });
  if (old30.length) riskItems.push({ level: old30.length >= 3 ? 'red' : 'yellow', text: `${old30.length} ticket mở quá 30 ngày — rủi ro chậm nghiệm thu / thanh toán` });
  if (cur.res.pct != null && cur.res.pct >= T.res && cur.res.pct < T.res + 3) riskItems.push({ level: 'yellow', text: `SLA Resolution ${cur.res.pct}% sát ngưỡng cam kết ${T.res}%` });
  const riskLevel = worst(riskItems.map((r) => r.level));
  const riskWhy = riskItems.length ? riskItems.map((r) => r.text) : ['SLA đạt cam kết, không có P1 trễ / complain / ticket tồn quá 30 ngày'];

  // ---- bảng chỉ số: mỗi chỉ số tự xếp màu theo ngưỡng; mức của mục = chỉ số tệ nhất ----
  // ind(tên, giá trị số, chữ hiển thị, ngưỡng Vàng, ngưỡng Đỏ, ghi chú ngưỡng) — giá trị ≥ ngưỡng thì lên màu đó (cao = xấu)
  const ind = (name, v, display, y, r, rule) => ({ name, value: v, display: display == null ? String(v) : display, rule, level: r != null && v >= r ? 'red' : y != null && v >= y ? 'yellow' : 'green' });
  const lowBad = (name, v, display, yBelow, rBelow, rule) => ({ name, value: v, display, rule, level: v == null ? 'green' : v < rBelow ? 'red' : v < yBelow ? 'yellow' : 'green' }); // thấp = xấu
  const indicators = {
    tickets: [
      ind('Ticket đang mở trễ SLA Resolution', overdue.length, null, 1, 3, 'Xanh 0 · Vàng 1–2 · Đỏ ≥ 3'),
      ind('Ticket quá hạn phản hồi đầu (chưa phản hồi)', noResponseLate.length, null, null, 1, 'Xanh 0 · Đỏ ≥ 1'),
      ind('Ticket chưa giao người xử lý', unassigned.length, null, 1, null, 'Xanh 0 · Vàng ≥ 1'),
      ind('Ticket chưa phản hồi khách', noResponse.length, null, 1, null, 'Xanh 0 · Vàng ≥ 1'),
    ],
    p1: [
      ind(SRC === 'Jira' ? 'Ticket P1/P2 còn mở' : 'Ticket P1 (Critical/Urgent) còn mở', p1Open.length, null, null, 1, 'Xanh 0 · Đỏ ≥ 1'),
      ind('Ticket P1 trễ SLA', p1Late.length, null, null, 1, 'Xanh 0 · Đỏ ≥ 1'),
      ind('Ticket P1 phát sinh trong tuần', p1Week.length, null, 1, null, 'Xanh 0 · Vàng ≥ 1'),
      ind('Ticket Re-open', reopen.length, null, 1, null, 'Xanh 0 · Vàng ≥ 1'),
      ind('Màn hình lỗi lặp (≥ 2 ticket / 30 ngày)', repeat.length, repeat.length ? `${repeat.length} (${repeat.slice(0, 3).map((g) => g.screen).join(', ')})` : '0', 1, null, 'Xanh 0 · Vàng ≥ 1'),
    ],
    release: [
      ind('Ticket nhắc tới release / cập nhật', postRelease.length, null, 1, 3, 'Xanh 0 · Vàng 1–2 · Đỏ ≥ 3'),
      { name: 'Ticket mới so với TB 4 tuần trước', value: spike, display: `${inWeek.length} ticket (TB ${avg4}${avg4 ? `, ${spike >= 0 ? '+' : ''}${spike}%` : ''})`, rule: 'Xanh < +50% · Vàng ≥ +50% (≥ 3 ticket) · Đỏ ≥ +100% (≥ 5 ticket)',
        level: spike >= 100 && inWeek.length >= 5 ? 'red' : spike >= 50 && inWeek.length >= 3 ? 'yellow' : 'green' },
    ],
    complain: [
      ind('Complain / phản ánh trong tuần', comp.length, null, 1, 2, 'Xanh 0 · Vàng 1 · Đỏ ≥ 2'),
      ind('Complain nghiêm trọng (ticket P1)', serious.length, null, null, 1, 'Xanh 0 · Đỏ ≥ 1'),
    ],
    risk: [
      lowBad(`SLA Resolution tháng ${cur.month.slice(5)}`, cur.res.pct, cur.res.pct == null ? 'Chưa có kết quả' : cur.res.pct + '%', T.res + 3, T.res, `Xanh ≥ ${T.res + 3}% · Vàng ${T.res}–${T.res + 3}% · Đỏ < ${T.res}% (phạt SLA)`),
      lowBad(`SLA First Response tháng ${cur.month.slice(5)}`, cur.frt.pct, cur.frt.pct == null ? 'Chưa có kết quả' : cur.frt.pct + '%', T.frt, T.frt, `Xanh ≥ ${T.frt}% · Đỏ < ${T.frt}% (phạt SLA)`),
      ind('Ticket P1 trễ SLA', p1Late.length, null, null, 1, 'Xanh 0 · Đỏ ≥ 1'),
      ind('Complain trong tuần (uy tín / gia hạn HĐ)', comp.length, null, 1, 2, 'Xanh 0 · Vàng 1 · Đỏ ≥ 2'),
      ind('Ticket mở quá 30 ngày (nghiệm thu / thanh toán)', old30.length, null, 1, 3, 'Xanh 0 · Vàng 1–2 · Đỏ ≥ 3'),
    ],
  };
  const secLevel = (k) => worst(indicators[k].map((x) => x.level));

  return {
    weekStart: ws, weekEnd: we, asOf, computedAt: fmtNaive(now), totalLoaded: all.length, source, kpi, indicators,
    complainErp: erpComplain, complaintsAll: comp, tickets, p1, release: rel, risk: { items: riskItems, old30: old30.length, old30List: old30.map(brief) },
    suggest: {
      tickets: { level: secLevel('tickets'), why: ticketWhy },
      p1: { level: secLevel('p1'), why: p1Why },
      release: { level: secLevel('release'), why: releaseWhy },
      complain: { level: secLevel('complain'), why: complainWhy },
      risk: { level: secLevel('risk'), why: riskWhy },
    },
  };
}

/** Mức cuối của từng mục = tự tính từ ERP (giữ hỗ trợ override cũ nếu có trong bản đã lưu). */
function finalLevels(suggest, manual = {}) {
  const ov = manual.overrides || {};
  const out = {};
  for (const s of SECTIONS) {
    const auto = (suggest[s] && suggest[s].level) || 'green';
    out[s] = { auto, level: LEVELS.includes(ov[s]) ? ov[s] : auto, overridden: LEVELS.includes(ov[s]) && ov[s] !== auto };
  }
  out.overall = worst(SECTIONS.map((s) => out[s].level));
  return out;
}

const keyOf = (project, weekStart) => `${project}|${mondayOf(weekStart)}`;
async function listAll() { const r = await store.readAll(); return Array.isArray(r) ? r : []; }
async function getSaved(project, weekStart) { return (await listAll()).find((x) => x.id === keyOf(project, weekStart)) || null; }
async function history(project, limit = 8) {
  return (await listAll()).filter((x) => x.project === project).sort((a, b) => String(b.weekStart).localeCompare(String(a.weekStart))).slice(0, limit)
    .map((x) => ({ weekStart: x.weekStart, levels: x.levels, summary: x.summary, savedAt: x.savedAt, savedBy: x.savedBy }));
}

const s = (v, n) => String(v == null ? '' : v).slice(0, n);
function cleanManual(m = {}) {
  const day = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : '');
  const arr = (v, n) => (Array.isArray(v) ? v.slice(0, n) : []);
  return {
    releases: arr(m.releases, 20).map((r) => ({ date: day(r.date), version: s(r.version, 80), content: s(r.content, 500), testReport: Boolean(r.testReport), note: s(r.note, 300) })).filter((r) => r.date),
    complaints: arr(m.complaints, 40).map((c) => ({ date: day(c.date), channel: s(c.channel, 40), content: s(c.content, 800), ticket: s(c.ticket, 80), serious: Boolean(c.serious), status: s(c.status, 200), source: s(c.source, 20) })).filter((c) => c.content || c.ticket),
    risks: arr(m.risks, 20).map((r) => ({ type: s(r.type, 40), content: s(r.content, 800), level: LEVELS.includes(r.level) ? r.level : 'yellow', owner: s(r.owner, 80), action: s(r.action, 500) })).filter((r) => r.content),
    actionPlan: { total: Math.max(0, Math.round(Number((m.actionPlan || {}).total) || 0)), done: Math.max(0, Math.round(Number((m.actionPlan || {}).done) || 0)), doing: Math.max(0, Math.round(Number((m.actionPlan || {}).doing) || 0)), late: Math.max(0, Math.round(Number((m.actionPlan || {}).late) || 0)), note: s((m.actionPlan || {}).note, 2000) },
    overrides: Object.fromEntries(SECTIONS.filter((k) => LEVELS.includes((m.overrides || {})[k])).map((k) => [k, m.overrides[k]])),
    redActions: Object.fromEntries(SECTIONS.map((k) => [k, { owner: s(((m.redActions || {})[k] || {}).owner, 80), action: s(((m.redActions || {})[k] || {}).action, 800), due: s(((m.redActions || {})[k] || {}).due, 20) }])),
    notes: Object.fromEntries(SECTIONS.map((k) => [k, s((m.notes || {})[k], 1500)])),
    summary: s(m.summary, 3000),
  };
}

/** Lưu báo cáo tuần: phần nhập tay + ảnh chụp số liệu lúc lưu (để xem lại tuần cũ đúng như lúc trình họp). */
async function save({ project, weekStart, manual, metrics }, by) {
  if (!project) throw new Error('Thiếu dự án.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(weekStart || ''))) throw new Error('Tuần không hợp lệ.');
  const m = cleanManual(manual);
  const levels = finalLevels((metrics && metrics.suggest) || {}, m);
  // mục Đỏ nên có owner + action trong 24h — chỉ nhắc, không chặn lưu
  const missing = SECTIONS.filter((k) => levels[k].level === 'red' && (!m.redActions[k].owner || !m.redActions[k].action));
  const t = (metrics && metrics.tickets) || {};
  const summary = { open: t.open, overdue: t.overdue, unassigned: t.unassigned, noResponse: t.noResponse, newInWeek: t.newInWeek, closedInWeek: t.closedInWeek, p1Open: metrics && metrics.p1 ? metrics.p1.open : null, complaints: ((metrics && metrics.complaintsAll) || []).length, risks: ((metrics && metrics.risk && metrics.risk.items) || []).length };
  const id = keyOf(project, weekStart);
  const doc = { id, project, weekStart: mondayOf(weekStart), manual: m, levels, summary, missingRedActions: missing, metrics: metrics || null, savedAt: new Date().toISOString(), savedBy: by || '' };
  if (Buffer.byteLength(JSON.stringify(doc), 'utf8') > 600 * 1024) doc.metrics = { ...doc.metrics, tickets: { ...t, lists: undefined }, p1: { ...(metrics.p1 || {}), lists: undefined } }; // tránh bản ghi quá lớn
  await store.mutate((all) => {
    const arr = (Array.isArray(all) ? all : []).filter((x) => x.id !== id);
    return { list: [doc, ...arr].slice(0, 500), result: {} };
  }, `health-check: ${project} tuần ${doc.weekStart} (${LEVEL_TXT[levels.overall]})`);
  return doc;
}

/* ---------- Nguồn Jira (dự án ABI): issue Jira HQ → dòng dạng ERP + cờ trạng thái + kết quả SLA của Jira ---------- */
const vnNaive = (iso) => { if (!iso) return ''; const d = new Date(iso); if (isNaN(d)) return ''; return new Date(d.getTime() + 7 * 3600 * 1000).toISOString().slice(0, 19).replace('T', ' '); };
const slaIso = (t) => (t && (t.iso8601 || t.jira || (t.epochMillis && new Date(t.epochMillis).toISOString()))) || '';
/** Kết quả 1 SLA Jira: chu kỳ đang chạy → Trượt (đã quá hạn) / Đang chờ; đã xong → Đạt / Trượt. Không có SLA → null. */
function jiraSlaResult(s) {
  if (!s || typeof s !== 'object') return null;
  const cc = Array.isArray(s.completedCycles) ? s.completedCycles : []; const on = s.ongoingCycle;
  if (on) return { result: on.breached ? 'Trượt' : 'Đang chờ', done: false, due: vnNaive(slaIso(on.breachTime)) };
  if (cc.length) return { result: cc.some((c) => c.breached) ? 'Trượt' : 'Đạt', done: true, due: vnNaive(slaIso(cc[cc.length - 1].breachTime)), stop: vnNaive(slaIso(cc[0].stopTime)) };
  return null;
}
const CUSTOMER_SIDE_RE = /waiting for (customer|reporter|approval)|pending|ch[oờ] kh[aá]ch|customer|reviewing|uat|confirm/i;
/** issues: kết quả searchIssuesWithTicketPriority; sla: { key: { frt, res } } (object SLA Jira). Bỏ ticket Canceled / Won't do. */
function rowsFromJira(issues, sla = {}) {
  const out = [];
  for (const i of issues || []) {
    const f = i.fields || {}; const st = (f.status && f.status.name) || '';
    if (/cancel|won.?t do/i.test(st)) continue;
    const cat = String((f.status && f.status.statusCategory && f.status.statusCategory.key) || '').toLowerCase();
    const done = cat === 'done';
    const m = String(f.summary || '').match(/\[\s*(P[1-4])\s*\]/i);
    const prio = String(f.ticketPriorityDropdown || (m ? m[1] : '') || (f.priority && f.priority.name) || '').trim().toUpperCase();
    const s = sla[i.key] || {};
    const res = jiraSlaResult(s.res); const frt = jiraSlaResult(s.frt);
    const a = f.assignee || {};
    const who = String(a.emailAddress || a.displayName || '').trim();
    out.push({
      name: i.key, subject: f.summary || '', status: st, priority: prio, opening_date: vnNaive(f.created),
      resolution_date: done ? vnNaive(f.resolutiondate) || vnNaive(f.updated) : '',
      // đã có phản hồi đầu khi chu kỳ First Response đã dừng; ticket không có SLA FR → không tính "chưa phản hồi"
      first_responded_on: frt ? (frt.done ? (frt.stop || vnNaive(f.created)) : '') : '(không có SLA FR)',
      _assign: JSON.stringify(who ? [who] : []),
      _src: 'jira', _open: !done, _closed: done, _hqSide: !done && !CUSTOMER_SIDE_RE.test(st), _reopen: /re-?open/i.test(st),
      _res: res, _frt: frt, _due: res ? res.due : '',
    });
  }
  return out;
}

module.exports = { compute, rowsFromJira, jiraSlaResult, finalLevels, cleanManual, save, getSaved, history, SECTIONS, LEVELS, LEVEL_TXT, store, BACKLOG_STATUSES };
