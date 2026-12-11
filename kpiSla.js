'use strict';
/* KPI Team → CS01 "SLA Phản Hồi" (First Response) và CS02 "SLA Hoàn Tất" (Resolution Time), đánh giá THEO THÁNG cho 1 thành viên.
   - Thành viên: chọn trong danh sách người tạo ticket (ticket-creators.json → /api/erp/ticket-creators).
   - Ticket của thành viên: mặc định là ticket được GIAO cho người đó (_assign); có thể đổi sang ticket do người đó TẠO (owner)
     hoặc "Owner dự án" (projectOwner): lấy hết ticket của các dự án đã tích, không cần quan tâm ai tạo.
   - Phạm vi: ticket có Opening On trong tháng, thuộc các dự án được chọn (mặc định AnVy + Merap).
   - Đúng/trượt SLA dùng đúng quy tắc của các trang SLA khác (customerReport.js → slaOne): ngưỡng theo Priority,
     Critical/Urgent tính giờ liên tục, mức khác tính giờ làm việc.
   - CS02: Ngày mở = opening_date, Ngày hoàn tất = resolution_date — giống trang /tickets/sla-resolution
     (ticket Closed mà thiếu resolution_date = thiếu log → Trượt).
   - Ticket CHƯA CÓ MỐC (CS01: First Responded On; CS02: Resolution Date/Closed) coi như thiếu log → tính là TRƯỢT, không có "Đang chờ".
   - Actual = đúng SLA ÷ (đúng + trượt) × 100%. Progress nội suy theo Min/Target/Max của level; KPI Completion = Progress × trọng số.
   - Riêng dự án ABI: dữ liệu vẫn từ ERP nhưng NGƯỠNG + khung giờ theo bảng SLA Jira (abiSla.js, cấu hình kpi-sla-config.json → abiJira).
   - Ngưỡng + trọng số theo level: kpi-sla-config.json (lấy từ file Master KPI). */

const fs = require('fs');
const path = require('path');
const { normalize, slaOne, vnNow, parseNaive } = require('./customerReport');
const { monthStartOf, monthEndOf, isMonthKey } = require('./customerReportMonthly');
const { slaMinutes } = require('./weeklyReport');
const abi = require('./abiSla'); // dự án ABI: ngưỡng + khung giờ theo bảng SLA Jira (abiSla.js)

const CONFIG_FILE = path.join(__dirname, 'kpi-sla-config.json');
function loadConfig() { return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); }

/** % hoàn thành (Progress) của KPI "Cao tốt" theo 4 mức của file Master KPI. actual/min/target/max cùng đơn vị (%). */
function progressOf(actual, { min, target, max }, cap) {
  if (actual == null || Number.isNaN(actual)) return null;
  if (actual < min) return { progress: 0, tier: 0, band: 'Chưa đạt Min' };
  // cap = 100 (vd CS01, kpi-sla-config.json → progressCap): từ Target trở lên đều 100%, không cộng thêm khi vượt
  if (cap === 100 && actual >= target) return max > target && actual > max
    ? { progress: 100, tier: 3, band: 'Vượt Max' }
    : { progress: 100, tier: 2, band: max > target ? 'Từ Target đến Max' : 'Đạt Target' };
  if (max > target && actual >= max) return { progress: 150, tier: 3, band: 'Vượt Max' };
  if (actual >= target) return max > target
    ? { progress: 100 + (50 * (actual - target)) / (max - target), tier: 2, band: 'Từ Target đến Max' }
    : { progress: 100, tier: 2, band: 'Đạt Target' };
  return { progress: 50 + (50 * (actual - min)) / (target - min), tier: 1, band: 'Từ Min đến dưới Target' };
}

/** % hoàn thành của KPI "Thấp tốt" (Min > Target > Max, ví dụ số lỗi 3 / 1 / 0). Thực tế > Min → 0%; Min→Target: 50%→100%; Target→Max: 100%→150%; ≤ Max: 150% (trần). */
function progressOfLow(actual, { min, target, max }) {
  if (actual == null || Number.isNaN(actual)) return null;
  if (actual > min) return { progress: 0, tier: 0, band: 'Chưa đạt Min' };
  if (actual <= max) return { progress: 150, tier: 3, band: 'Vượt Max' };
  if (actual > target) return { progress: 50 + (50 * (min - actual)) / (min - target), tier: 1, band: 'Từ Min đến dưới Target' };
  return target > max
    ? { progress: 100 + (50 * (target - actual)) / (target - max), tier: 2, band: 'Từ Target đến Max' }
    : { progress: 100, tier: 2, band: 'Đạt Target' };
}

const lc = (s) => String(s || '').trim().toLowerCase();
const round = (x, d) => { const f = 10 ** d; return Math.round(x * f) / f; };

/** SLA theo bảng ngưỡng RIÊNG của từng KPI (kpi-sla-config.json → kpis.<kpi>.priorityThresholds, phút), cho dự án không phải ABI.
 *  Critical/Urgent tính liên tục 24/7; mức khác chỉ tính giờ làm việc (slaMinutes). Priority trống/lạ/Low → mức "default". Cùng dạng kết quả với slaOne. */
function slaByPriority(config, kpiKey, t, now) {
  const th = config.kpis[kpiKey].priorityThresholds;
  if (!th) return slaOne(t, kpiKey === 'firstResponse' ? 'frt' : 'res', now);
  if (!t.openDt) return null;
  const k = lc(t.priority);
  const threshold = typeof th[k] === 'number' && !k.startsWith('_') ? th[k] : th.default;
  const target = kpiKey === 'firstResponse' ? t.frtDt : t.resolvedDt;
  if (target) { const m = slaMinutes(t.priority, t.openDt, target); return { minutes: Math.round(m), threshold, result: m < threshold ? 'Đạt' : 'Trượt', done: true }; }
  const m = slaMinutes(t.priority, t.openDt, now);
  return { minutes: Math.round(m), threshold, result: m >= threshold ? 'Trượt' : 'Đang chờ', done: false };
}

/** Ghi chú ngưỡng theo Priority cho các dự án không phải ABI (hiện ở đầu trang). */
function priorityNote(projects, config, kpiKey) {
  const th = config.kpis[kpiKey].priorityThresholds; if (!th) return '';
  if (!projects.some((p) => !abi.isAbi(config, p))) return '';
  const f = (m, bizDays) => (bizDays && m % 480 === 0 && m >= 1440 ? `${m / 480} ngày LV` : m % 60 === 0 ? `${m / 60}h` : `${m}p`); // ngày LV = 480 phút, chỉ áp cho mức tính giờ làm việc
  const live = ['critical', 'urgent'].map((k) => `${k[0].toUpperCase() + k.slice(1)} ${f(th[k])} (24/7)`);
  const biz = ['high', 'medium'].map((k) => `${k[0].toUpperCase() + k.slice(1)} ${f(th[k], true)}`).concat([`Low/trống ${f(th.default, true)}`]);
  return `Ngưỡng theo Priority (dự án khác ABI): ${live.join(' · ')} · ${biz.join(' · ')} (chỉ tính giờ làm việc).`;
}

/**
 * rows: ticket ERP (có thể trùng, đã lọc theo dự án + tháng ở truy vấn; vẫn lọc lại ở đây cho chắc).
 * by: 'assign' (người xử lý) | 'owner' (người tạo) | 'projectOwner' (owner dự án: mọi ticket của dự án đã chọn).
 */
function evaluateMember(rows, { month, projects, member, by = 'assign', level, kpiKey, config, now = vnNow() }) {
  const kpi = config.kpis[kpiKey];
  const ms = monthStartOf(month); const me = monthEndOf(month);
  const who = lc(member); const seen = new Set(); const tickets = [];
  for (const r of rows || []) {
    if (!r || !r.name || seen.has(r.name)) continue;
    seen.add(r.name);
    if (!projects.includes(r.project)) continue;
    const t = normalize(r);
    if (kpiKey === 'resolution') {
      // CS02 lấy mốc giống trang /tickets/sla-resolution: Ngày mở = opening_date, Ngày hoàn tất = resolution_date
      // (không lấy creation khi thiếu opening_date, không lấy modified của ticket Closed khi thiếu resolution_date).
      t.opening = r.opening_date || ''; t.openDt = parseNaive(t.opening); t.openDay = /^\d{4}-\d{2}-\d{2}/.test(t.opening) ? t.opening.slice(0, 10) : '';
      t.resolvedStr = r.resolution_date || ''; t.resolvedDt = parseNaive(t.resolvedStr);
    }
    if (!(t.openDay >= ms && t.openDay <= me)) continue;
    // by: 'assign' = ticket được giao cho thành viên · 'owner' = ticket do thành viên tạo
    //     'projectOwner' = owner dự án → lấy TOÀN BỘ ticket của các dự án đã chọn, không quan tâm ai tạo / ai xử lý
    const mine = by === 'projectOwner' ? true : by === 'owner' ? lc(r.owner) === who : t.assign.some((a) => lc(a) === who);
    if (!mine) continue;
    // Dự án ABI: dữ liệu vẫn từ ERP, nhưng ngưỡng + khung giờ theo bảng SLA Jira (abiSla.js)
    const isAbi = abi.isAbi(config, r.project);
    const sla = isAbi ? abi.slaAbi(config, t, kpiKey === 'firstResponse' ? 'frt' : 'res', now) : slaByPriority(config, kpiKey, t, now);
    tickets.push({
      name: t.name, project: r.project, subject: t.subject, priority: isAbi && sla && sla.code ? `${t.priority} (${sla.code})` : t.priority, status: t.status,
      opening: t.opening, firstResponded: t.firstResponded, resolvedAt: t.resolvedStr, owner: r.owner || '', assign: t.assign.join(', '),
      result: !sla ? '' : sla.done ? sla.result : 'Trượt', missingLog: Boolean(sla && !sla.done),
      minutes: sla && sla.done ? sla.minutes : null, threshold: sla ? sla.threshold : null,
    });
  }
  // Trượt SLA lên trước, rồi theo Ngày mở
  tickets.sort((a, b) => (a.result === 'Trượt' ? 0 : 1) - (b.result === 'Trượt' ? 0 : 1) || String(a.opening).localeCompare(String(b.opening)));

  const pass = tickets.filter((t) => t.result === 'Đạt').length;
  const fail = tickets.filter((t) => t.result === 'Trượt').length;
  const missingLog = tickets.filter((t) => t.missingLog).length;
  const decided = pass + fail;
  const th = kpi.thresholds[level]; const weight = kpi.weights[level];
  const applicable = Boolean(th) && weight != null;
  const actual = decided ? round((pass / decided) * 100, 4) : null;
  const p = applicable ? progressOf(actual, th, kpi.progressCap) : null;

  const byProject = {};
  for (const t of tickets) {
    const o = byProject[t.project] || (byProject[t.project] = { total: 0, pass: 0, fail: 0 });
    o.total++; if (t.result === 'Đạt') o.pass++; else if (t.result === 'Trượt') o.fail++;
  }
  return {
    month: { key: month, start: ms, end: me },
    member, by, level, projects,
    kpi: { key: kpiKey, code: kpi.code, weight: applicable ? weight : null, thresholds: th || null, applicable, progressCap: kpi.progressCap || null },
    result: {
      total: tickets.length, pass, fail, missingLog, decided,
      actual, progress: p ? round(p.progress, 4) : null, tier: p ? p.tier : null, band: p ? p.band : '',
      points: p && applicable ? round((p.progress * weight) / 100, 4) : null,
    },
    byProject, tickets,
    meta: { rows: seen.size, generatedAt: new Date().toISOString() },
  };
}

module.exports = { slaByPriority, priorityNote, abiNote: (projects, config, kpiKey) => abi.note(projects, config, kpiKey), loadConfig, progressOf, progressOfLow, evaluateMember, isMonthKey };
