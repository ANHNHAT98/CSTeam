'use strict';
/* Trang tổng quan SLA (/tickets/sla-first-response, /tickets/sla-resolution): xem theo NHIỀU THÁNG, cả các dự án,
   để thấy tháng nào trễ, trễ ở đâu và VÌ SAO trễ → có cách cải thiện cho các tháng sau.
   - Đúng/trượt SLA tính GIỐNG KPI CS01 / CS02 (kpiSla.js): ngưỡng theo Priority trong kpi-sla-config.json,
     dự án ABI theo bảng SLA Jira (abiSla.js); ticket chưa có mốc (thiếu log) tính là Trượt.
   - Mỗi ticket trượt được gán 1 NGUYÊN NHÂN CHÍNH (luật ở causeOf), xét theo thứ tự ưu tiên trong CAUSES. */

const { normalize, parseNaive, vnNow } = require('./customerReport');
const { monthStartOf, monthEndOf, addMonths } = require('./customerReportMonthly');
const { slaMinutes, businessMinutes } = require('./weeklyReport');
const kpiSla = require('./kpiSla');
const abi = require('./abiSla');

/* Nguyên nhân trượt SLA: key → nhãn, giải thích, gợi ý cải thiện. kinds: áp dụng cho KPI nào. */
const CAUSES = [
  { key: 'notYet', kinds: ['frt', 'res'], label: 'Chưa có mốc, còn trong hạn', hint: 'Ticket mới, chưa phản hồi / chưa xong nhưng chưa hết thời gian SLA. KPI tạm tính trượt vì thiếu mốc.', fix: 'Tự hết nếu xử lý xong trong hạn. Theo dõi để không bị quá hạn trước khi chốt tháng.' },
  { key: 'noLog', kinds: ['frt'], label: 'Chưa ghi nhận phản hồi đầu, đã quá hạn', hint: 'Ticket không có First Responded On và đã quá ngưỡng.', fix: 'Phản hồi khách xong phải cập nhật ngay First Responded On trên ERP (hoặc trả lời qua ERP để hệ thống tự ghi).' },
  { key: 'closedNoDate', kinds: ['res'], label: 'Đóng ticket nhưng thiếu Resolution Date', hint: 'Status Closed mà trống Resolution Date: thiếu log nên KPI tính trượt.', fix: 'Đóng ticket phải điền Resolution Date; rà các ticket Closed thiếu ngày trước khi chốt tháng.' },
  { key: 'waitingOver', kinds: ['res'], label: 'Chờ khách / tạm dừng, đã quá hạn', hint: 'Ticket đang Waiting / Pending và đã dùng hết thời gian SLA.', fix: 'Ticket chờ khách quá 2 ngày làm việc: nhắc khách, hết hạn chờ thì đóng theo quy trình; đừng để treo qua tháng.' },
  { key: 'openOver', kinds: ['res'], label: 'Còn tồn chưa xử lý xong, đã quá hạn', hint: 'Ticket chưa Closed, chưa có Resolution Date và đã quá ngưỡng.', fix: 'Họp backlog hằng tuần: ticket sắp hết SLA phải có người nhận và hạn xử lý rõ.' },
  { key: 'lateCreate', kinds: ['frt', 'res'], label: 'Nhập ticket lên ERP trễ', hint: 'Phần lớn thời gian trôi qua trước khi ticket được tạo trên ERP (Opening On sớm hơn ngày tạo).', fix: 'Nhận yêu cầu qua Zalo / mail / điện thoại thì tạo ticket ngay, không gom cuối ngày.' },
  { key: 'customerConfirm', kinds: ['res'], label: 'Trả kết quả đúng hạn, khách xác nhận / đóng trễ', hint: 'Resolution On Customer còn trong hạn SLA nhưng Resolution Date ghi trễ.', fix: 'Trả kết quả xong thì chốt Resolution Date theo ngày trả cho khách; thoả thuận thời hạn khách xác nhận.' },
  { key: 'reopen', kinds: ['res'], label: 'Ticket bị mở lại (Reopen)', hint: 'Internal Request Type là Reopen: xử lý lần đầu chưa đạt.', fix: 'Kiểm tra lại kỹ trước khi trả kết quả (test lại đúng case khách báo), ghi rõ nguyên nhân Reopen để rút kinh nghiệm.' },
  { key: 'changeRequest', kinds: ['res'], label: 'Yêu cầu thay đổi / làm báo cáo mới', hint: 'Request Type là thay đổi yêu cầu / thêm mới báo cáo: khối lượng lớn, khó xong trong SLA hỗ trợ.', fix: 'Yêu cầu thay đổi nên tách thành Crs (có báo giá, có hạn riêng) thay vì để chạy SLA ticket hỗ trợ.' },
  { key: 'offHours', kinds: ['frt', 'res'], label: 'Critical / Urgent phát sinh ngoài giờ', hint: 'Critical / Urgent tính giờ liên tục 24/7, ticket mở ngoài giờ làm việc hoặc cuối tuần.', fix: 'Phân công trực ngoài giờ / cuối tuần cho ticket Critical, Urgent; bật cảnh báo Zalo khi có ticket mới.' },
  { key: 'nearMiss', kinds: ['frt', 'res'], label: 'Trễ sát ngưỡng (vượt ≤ 25%)', hint: 'Xử lý gần kịp: chỉ vượt ngưỡng không quá 25%.', fix: 'Dùng cảnh báo nhắc SLA (sắp hết hạn) để xử lý trước hạn; ưu tiên ticket sắp hết giờ đầu ngày.' },
  { key: 'slow', kinds: ['frt', 'res'], label: 'Xử lý chậm', hint: 'Vượt ngưỡng hơn 25%, không thuộc nhóm nào ở trên.', fix: 'Xem theo người xử lý và loại yêu cầu bên dưới để tìm điểm nghẽn (thiếu người, chờ dev, thiếu tài liệu…).' },
];

const lc = (s) => String(s || '').trim().toLowerCase();
const pad = (n) => String(n).padStart(2, '0');
const WD = ['CN', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7'];

/** Danh sách tháng YYYY-MM từ from đến to (tối đa 24). */
function monthRange(from, to) {
  const out = []; let m = from;
  while (m <= to && out.length < 24) { out.push(m); m = addMonths(m, 1); }
  return out;
}

/** Thời gian SLA (phút) giữa 2 mốc theo đúng đồng hồ của ticket (ABI theo Jira, còn lại theo Priority). */
function clockMinutes(config, isAbi, code, priority, a, b) {
  if (!a || !b || !(b > a)) return 0;
  return isAbi ? abi.minutesBetween(config, code, a, b) : slaMinutes(priority, a, b);
}

function causeOf(kind, t, r, sla, ctx) {
  const { config, isAbi } = ctx;
  const code = sla.code; const th = sla.threshold;
  if (!sla.done) {
    if (sla.result !== 'Trượt') return 'notYet'; // còn trong hạn, chỉ thiếu mốc
    if (kind === 'frt') return 'noLog';
    if (t.status === 'Closed') return 'closedNoDate';
    if (['Waiting', 'Pending'].includes(t.status)) return 'waitingOver';
    return 'openOver';
  }
  const created = parseNaive(r.creation);
  const lag = clockMinutes(config, isAbi, code, t.priority, t.openDt, created);
  if (lag > 0 && (lag >= th || lag >= sla.minutes * 0.5)) return 'lateCreate';
  if (kind === 'res') {
    const rc = parseNaive(r.resolution_on_customer);
    if (rc && rc < t.resolvedDt && clockMinutes(config, isAbi, code, t.priority, t.openDt, rc) < th) return 'customerConfirm';
    if (/reopen/i.test(r.internal_request_type || '')) return 'reopen';
    if (/thay đổi yêu cầu|thêm mới báo cáo|chỉnh sửa\/thêm mới/i.test(r.request_type || '')) return 'changeRequest';
  }
  const p = lc(t.priority);
  if ((p === 'critical' || p === 'urgent') && t.openDt && businessMinutes(t.openDt, new Date(t.openDt.getTime() + 60000)) === 0) return 'offHours';
  if (sla.minutes <= th * 1.25) return 'nearMiss';
  return 'slow';
}

/**
 * rows: ticket ERP của các dự án + khoảng tháng. assignees: { ticket: [email] } (người được giao gần nhất).
 * kind: 'frt' (CS01) | 'res' (CS02).
 */
function analyze(rows, { kind, months, projects, config, assignees = {}, now = vnNow() }) {
  const kpiKey = kind === 'frt' ? 'firstResponse' : 'resolution';
  const first = monthStartOf(months[0]); const last = monthEndOf(months[months.length - 1]);
  const seen = new Set(); const tickets = [];
  for (const r of rows || []) {
    if (!r || !r.name || seen.has(r.name) || !projects.includes(r.project)) continue;
    seen.add(r.name);
    const t = normalize(r);
    if (kind === 'res') { // giống kpiSla.js: Ngày mở = opening_date, Ngày hoàn tất = resolution_date
      t.opening = r.opening_date || ''; t.openDt = parseNaive(t.opening); t.openDay = /^\d{4}-\d{2}-\d{2}/.test(t.opening) ? t.opening.slice(0, 10) : '';
      t.resolvedStr = r.resolution_date || ''; t.resolvedDt = parseNaive(t.resolvedStr);
    }
    if (!(t.openDay >= first && t.openDay <= last)) continue;
    const isAbi = abi.isAbi(config, r.project);
    const sla = isAbi ? abi.slaAbi(config, t, kind, now) : kpiSla.slaByPriority(config, kpiKey, t, now);
    if (!sla) continue;
    const fail = !sla.done || sla.result === 'Trượt';
    const o = t.openDt;
    const x = {
      name: t.name, project: r.project, subject: t.subject, priority: isAbi && sla.code ? `${t.priority} (${sla.code})` : t.priority,
      prioKey: t.priority, status: t.status, requestType: r.request_type || '(trống)', owner: lc(r.owner), assign: (assignees[t.name] || []).join(', '),
      opening: t.opening, created: r.creation || '', target: kind === 'frt' ? t.firstResponded : t.resolvedStr, onCustomer: r.resolution_on_customer || '',
      month: t.openDay.slice(0, 7), wd: o ? o.getUTCDay() : null, hour: o ? o.getUTCHours() : null,
      minutes: sla.done ? sla.minutes : null, threshold: sla.threshold, result: fail ? 'Trượt' : 'Đạt', missingLog: !sla.done,
    };
    if (fail) { x.cause = causeOf(kind, t, r, sla, { config, isAbi }); if (sla.done) x.over = sla.minutes - sla.threshold; }
    tickets.push(x);
  }

  const blank = () => ({ total: 0, pass: 0, fail: 0 });
  const add = (o, t) => { o.total++; if (t.result === 'Đạt') o.pass++; else o.fail++; };
  const rate = (o) => (o.total ? Math.round((o.pass / o.total) * 1000) / 10 : null);
  const group = (keyFn) => {
    const m = new Map();
    for (const t of tickets) { const k = keyFn(t) || '(trống)'; if (!m.has(k)) m.set(k, { key: k, ...blank(), byMonth: {} }); const g = m.get(k); add(g, t); if (!g.byMonth[t.month]) g.byMonth[t.month] = blank(); add(g.byMonth[t.month], t); }
    return [...m.values()].map((g) => ({ ...g, rate: rate(g) })).sort((a, b) => b.fail - a.fail || b.total - a.total);
  };

  const byMonth = months.map((k) => { const o = blank(); tickets.filter((t) => t.month === k).forEach((t) => add(o, t)); return { key: k, ...o, rate: rate(o), missing: tickets.filter((t) => t.month === k && t.missingLog).length }; });
  const causeKinds = CAUSES.filter((c) => c.kinds.includes(kind));
  const fails = tickets.filter((t) => t.result === 'Trượt');
  const causes = causeKinds.map((c) => {
    const list = fails.filter((t) => t.cause === c.key);
    const byM = {}; months.forEach((k) => { byM[k] = list.filter((t) => t.month === k).length; });
    return { key: c.key, label: c.label, hint: c.hint, fix: c.fix, count: list.length, byMonth: byM };
  });
  // Giờ / thứ tiếp nhận ticket trượt (giờ VN), để thấy khung giờ hay trễ
  const heat = {}; for (const t of tickets) { if (t.wd == null) continue; const k = `${t.wd}-${t.hour}`; heat[k] = heat[k] || blank(); add(heat[k], t); }

  fails.sort((a, b) => String(b.opening).localeCompare(String(a.opening)));
  return {
    kind, kpiCode: config.kpis[kpiKey].code, months, projects,
    summary: { ...(() => { const o = blank(); tickets.forEach((t) => add(o, t)); return { ...o, rate: rate(o) }; })(), missing: tickets.filter((t) => t.missingLog).length },
    byMonth, causes,
    byProject: group((t) => t.project), byPriority: group((t) => t.prioKey), byRequestType: group((t) => t.requestType),
    byAssignee: group((t) => (t.assign ? t.assign.split(', ')[0] : '(chưa giao)')), byOwner: group((t) => t.owner),
    heat, weekdays: WD,
    tickets: fails.map(({ prioKey, wd, hour, ...t }) => t),
    meta: { rows: seen.size, evaluated: tickets.length, generatedAt: new Date().toISOString() },
  };
}

module.exports = { analyze, monthRange, CAUSES, pad };
