'use strict';
/* Ticket → Timesheet tháng: kiểm tra thành viên team đã log timesheet (ERP + SynergyHub) cho MỌI ngày Thứ 2 → Thứ 6 của tháng chưa.
   Nguồn ERP (chỉ đọc):
     - Timesheet (+ bảng con Timesheet Detail: from_time, hours)  → giờ log theo ngày, bỏ bản đã Cancel (docstatus 2)
     - SynergyHub time log (synergyhub.js → fetchDailyLogs)        → cộng thêm vào giờ log theo ngày; tính cả log chờ duyệt (giống Timesheet ERP Draft),
                                                                    bỏ log bị từ chối / huỷ và log đã gắn với 1 Timesheet ERP đang được tính
     - Employee (user_id / company_email / holiday_list)          → nối nhân viên ERP với email thành viên
     - Leave Application (from_date, to_date, half_day, status)   → nghỉ phép; bỏ đơn Rejected / Cancelled
     - Holiday List của nhân viên                                → ngày lễ (không cần log)
   Quy tắc 1 ngày làm việc (T2–T6 trong tháng):
     - Nghỉ phép CẢ NGÀY (đơn Approved hoặc đang chờ duyệt) → không cần log.
     - Nghỉ NỬA NGÀY → vẫn phải log (đủ DAY_HOURS / 2).
     - Đơn "làm việc online" (loại phép có chữ online / WFH / remote…) KHÔNG phải nghỉ → vẫn phải log đủ giờ.
     - Phải log đủ DAY_HOURS giờ (mặc định 8, env TIMESHEET_DAY_HOURS); log ít hơn → "Thiếu giờ", tính như chưa log đủ ngày đó.
     - Ngày lễ → không cần log.
     - Có giờ log > 0 → Đã log. Không có → Chưa log; hôm nay chưa log → "Hôm nay" (chưa tính thiếu); ngày tương lai → Chưa đến.
   build() là hàm thuần (không gọi ERP) để dễ kiểm tra; fetchWeek() lấy dữ liệu ERP rồi gọi build(). */

const synergyhub = require('./synergyhub');
const DAY_MS = 86400000;
const WD = ['T2', 'T3', 'T4', 'T5', 'T6'];
const isoDay = (d) => d.toISOString().slice(0, 10);
const monthRange = (ym) => { const [y, m] = ym.split('-').map(Number); return { from: `${ym}-01`, to: isoDay(new Date(Date.UTC(y, m, 0))) }; };
const isMonth = (s) => /^\d{4}-(0[1-9]|1[0-2])$/.test(String(s || ''));
const addDays = (iso, n) => isoDay(new Date(new Date(`${iso}T00:00:00Z`).getTime() + n * DAY_MS));
const mondayOf = (iso) => { const d = new Date(`${iso}T00:00:00Z`); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); return isoDay(d); };
const todayVN = () => isoDay(new Date(Date.now() + 7 * 3600000));
const lc = (s) => String(s || '').trim().toLowerCase();
const normName = (s) => lc(s).normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/g, 'd').replace(/[^a-z0-9]/g, '');
const round2 = (x) => Math.round(x * 100) / 100;
const DAY_HOURS = Number(process.env.TIMESHEET_DAY_HOURS) > 0 ? Number(process.env.TIMESHEET_DAY_HOURS) : 8;
// Loại "phép" thực chất là làm việc online → không phải nghỉ
const ONLINE_RE = /online|wfh|work\s*from\s*home|remote|t[aạ]i\s*nh[aà]|l[aà]m\s*vi[eệ]c\s*(t[uừ]\s*xa|online)/i;
const isOnlineLeave = (t) => ONLINE_RE.test(String(t || '')) || ONLINE_RE.test(String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, ''));
const SH_APPROVED = /^(approved|da duyet|đã duyệt)$/i; const SH_VOID = /reject|cancel|từ chối|tu choi|huỷ|hủy/i;
/** Time log SynergyHub → dòng log cho build(): bỏ log bị từ chối / huỷ, bỏ log đã gắn Timesheet ERP đang được tính (tránh cộng 2 lần). */
function shToLogs(shLogs, erpLogs) {
  const erpNames = new Set(erpLogs.map((l) => l.timesheet).filter(Boolean));
  return shLogs.filter((l) => !SH_VOID.test(l.status || '') && !(l.erpTimesheet && erpNames.has(l.erpTimesheet)))
    .map((l) => ({ source: 'sh', employee: l.employee.includes('@') ? '' : l.employee, owner: l.employee.includes('@') ? l.employee : '', employee_name: l.employee_name, day: l.day, hours: l.hours, status: l.status }));
}
const userOf = (m) => lc(m).split('@')[0];

/**
 * members:    [{ email, name }]
 * employees:  [{ name (mã NV), employee_name, user_id, company_email, holiday_list }]
 * logs:       [{ employee, employee_name, owner, day: 'YYYY-MM-DD', hours, timesheet }]
 * leaves:     [{ employee, employee_name, owner, from_date, to_date, half_day, half_day_date, status, leave_type, name }]
 * holidays:   { [holiday_list]: { 'YYYY-MM-DD': 'mô tả' } }
 */
function build({ month, members = [], employees = [], logs = [], leaves = [], holidays = {}, today = todayVN() }) {
  const { from, to } = monthRange(month);
  const days = []; // mọi ngày T2–T6 trong tháng
  for (let k = from; k <= to; k = addDays(k, 1)) { const wd = (new Date(`${k}T00:00:00Z`).getUTCDay() + 6) % 7; if (wd < 5) days.push({ key: k, label: WD[wd], dm: `${k.slice(8, 10)}/${k.slice(5, 7)}` }); }
  const dayKeys = new Set(days.map((d) => d.key));

  // Nối nhân viên ERP ↔ thành viên: theo email (user_id / company_email), không có thì theo họ tên
  const byEmail = new Map(); const byName = new Map();
  for (const e of employees) {
    [e.user_id, e.company_email, e.prefered_email, e.personal_email].filter(Boolean).forEach((m) => { byEmail.set(lc(m), e); if (!byEmail.has('@' + userOf(m))) byEmail.set('@' + userOf(m), e); });
    if (e.employee_name) byName.set(normName(e.employee_name), e);
  }
  const empOf = (m) => byEmail.get(lc(m.email)) || byEmail.get('@' + userOf(m.email)) || (m.name && byName.get(normName(m.name))) || null;
  const empToMember = new Map(); const nameToMember = new Map(); const emailToMember = new Map();
  const rows = members.map((m) => {
    const emp = empOf(m);
    const row = { email: lc(m.email), name: m.name || (emp && emp.employee_name) || m.email, employee: emp ? emp.name : '', holidayList: emp ? emp.holiday_list || '' : '', days: {}, totalHours: 0, erpHours: 0, shHours: 0, missing: 0, logged: 0, leave: 0, pendingToday: false, matched: Boolean(emp) };
    if (emp) empToMember.set(emp.name, row);
    nameToMember.set(normName(row.name), row);
    emailToMember.set(row.email, row);
    days.forEach((d) => { row.days[d.key] = { hours: 0, erpHours: 0, shHours: 0, shPending: 0, timesheets: [], leave: null, holiday: '', online: '' }; });
    return row;
  });
  // Bản ghi ERP → thành viên: mã nhân viên, rồi người tạo (owner = email), rồi họ tên
  const memberOf = (x) => (x.employee && empToMember.get(x.employee)) || (x.owner && emailToMember.get(lc(x.owner))) || (x.owner && byEmail.get(lc(x.owner)) && empToMember.get(byEmail.get(lc(x.owner)).name)) || (x.employee_name && nameToMember.get(normName(x.employee_name))) || null;

  for (const l of logs) {
    if (!dayKeys.has(l.day)) continue;
    const r = memberOf(l); if (!r) continue;
    const c = r.days[l.day]; const h = Number(l.hours) || 0; c.hours += h;
    if (l.source === 'sh') { c.shHours += h; if (!SH_APPROVED.test(l.status || '')) c.shPending += h; continue; }
    c.erpHours += h;
    if (l.timesheet && !c.timesheets.includes(l.timesheet)) c.timesheets.push(l.timesheet);
  }
  for (const lv of leaves) {
    const st = lc(lv.status);
    if (st === 'rejected' || st === 'cancelled' || Number(lv.docstatus) === 2) continue;
    const r = memberOf(lv); if (!r) continue;
    const lf = String(lv.from_date || '').slice(0, 10); const lt = String(lv.to_date || lv.from_date || '').slice(0, 10);
    const halfDay = Number(lv.half_day) === 1 ? String(lv.half_day_date || (lf === lt ? lf : '')).slice(0, 10) : '';
    const online = isOnlineLeave(lv.leave_type);
    for (const d of days) {
      if (d.key < lf || d.key > lt) continue;
      if (online) { r.days[d.key].online = lv.leave_type || 'Online'; continue; } // làm online: vẫn phải log đủ
      const half = halfDay ? d.key === halfDay : false;
      const prev = r.days[d.key].leave;
      if (prev && !prev.half) continue; // đã có đơn cả ngày
      r.days[d.key].leave = { half, approved: st === 'approved', type: lv.leave_type || '', name: lv.name || '' };
    }
  }
  for (const r of rows) for (const d of days) {
    const h = (holidays[r.holidayList] || {})[d.key]; if (h) r.days[d.key].holiday = h;
  }

  for (const r of rows) {
    for (const d of days) {
      const c = r.days[d.key]; c.hours = round2(c.hours); c.erpHours = round2(c.erpHours); c.shHours = round2(c.shHours); c.shPending = round2(c.shPending); r.totalHours += c.hours; r.erpHours += c.erpHours; r.shHours += c.shHours;
      const fullLeave = c.leave && !c.leave.half;
      c.need = fullLeave || c.holiday ? 0 : c.leave && c.leave.half ? DAY_HOURS / 2 : DAY_HOURS; // số giờ phải log
      if (fullLeave) { c.status = 'leave'; r.leave++; }
      else if (c.holiday) { c.status = c.hours > 0 ? 'logged' : 'holiday'; }
      else if (c.hours >= c.need) { c.status = 'logged'; r.logged++; }
      else if (d.key > today) c.status = c.hours > 0 ? 'short' : 'future';
      else if (d.key === today) { c.status = 'today'; r.pendingToday = true; }
      else { c.status = c.hours > 0 ? 'short' : 'missing'; r.missing++; }
    }
    r.totalHours = round2(r.totalHours); r.erpHours = round2(r.erpHours); r.shHours = round2(r.shHours);
    r.missingDays = days.filter((d) => ['missing', 'short'].includes(r.days[d.key].status) && d.key <= today).map((d) => `${d.label} ${d.dm}` + (r.days[d.key].hours > 0 ? ` (${r.days[d.key].hours}h/${r.days[d.key].need}h)` : ''));
    r.required = days.filter((d) => ['logged', 'missing', 'today'].includes(r.days[d.key].status) && !(r.days[d.key].leave && !r.days[d.key].leave.half)).length; // ngày phải log tính đến nay
    r.state = r.missing ? 'missing' : r.pendingToday ? 'today' : 'ok';
  }
  rows.sort((a, b) => (b.missing - a.missing) || a.name.localeCompare(b.name, 'vi'));
  const summary = {
    members: rows.length,
    ok: rows.filter((r) => r.state === 'ok').length,
    missing: rows.filter((r) => r.state === 'missing').length,
    today: rows.filter((r) => r.state === 'today').length,
    missingDays: rows.reduce((a, r) => a + r.missing, 0),
    leaveDays: rows.reduce((a, r) => a + r.leave, 0),
    hours: round2(rows.reduce((a, r) => a + r.totalHours, 0)),
    unmatched: rows.filter((r) => !r.matched).map((r) => r.email),
  };
  summary.workDays = days.length; summary.dayHours = DAY_HOURS;
  summary.erpHours = round2(rows.reduce((a, r) => a + r.erpHours, 0)); summary.shHours = round2(rows.reduce((a, r) => a + r.shHours, 0));
  return { month: { key: month, from, to, today }, days, rows, summary };
}

/* ---------- lấy dữ liệu ERP ---------- */
async function mapLimit(items, n, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k]); } }));
  return out;
}

async function fetchLogs(erp, from, to, warnings) {
  const filters = [['start_date', '<=', to], ['end_date', '>=', from], ['docstatus', '<', 2]];
  const base = ['name', 'employee', 'employee_name', 'owner'];
  try { // 1 lần gọi: lấy kèm cột bảng con Timesheet Detail
    const list = await erp.listDocs('Timesheet', { filters, fields: [...base, '`tabTimesheet Detail`.from_time as log_from', '`tabTimesheet Detail`.hours as log_hours'], limit: 20000 });
    return list.filter((x) => x.log_from).map((x) => ({ employee: x.employee, employee_name: x.employee_name, owner: x.owner, timesheet: x.name, day: String(x.log_from).slice(0, 10), hours: Number(x.log_hours) || 0 }));
  } catch (e) { // ERP không cho lấy cột bảng con qua list → đọc từng Timesheet
    const heads = await erp.listDocs('Timesheet', { filters, fields: base, limit: 5000 });
    if (heads.length > 1500) warnings.push(`Có ${heads.length} Timesheet trong tháng, chỉ đọc chi tiết 1500 bản đầu.`);
    const docs = await mapLimit(heads.slice(0, 1500), 8, (h) => erp.getDoc('Timesheet', h.name).catch(() => null));
    const out = [];
    docs.forEach((d, i) => { if (!d) return; const h = heads[i]; (d.time_logs || []).forEach((t) => { if (t.from_time) out.push({ employee: h.employee, employee_name: h.employee_name, owner: h.owner, timesheet: h.name, day: String(t.from_time).slice(0, 10), hours: Number(t.hours) || 0 }); }); });
    return out;
  }
}

async function fetchMonth(erp, { month, members }) {
  const { from, to } = monthRange(month); // đầu / cuối tháng
  const warnings = [];
  let employees = [];
  try {
    employees = await erp.listDocs('Employee', { fields: ['name', 'employee_name', 'user_id', 'company_email', 'prefered_email', 'personal_email', 'holiday_list', 'status'], limit: 5000 });
  } catch (e0) { try {
    employees = await erp.listDocs('Employee', { fields: ['name', 'employee_name', 'user_id', 'company_email', 'holiday_list', 'status'], limit: 5000 });
  } catch (e) {
    try { employees = await erp.listDocs('Employee', { fields: ['name', 'employee_name', 'user_id'], limit: 5000 }); }
    catch (e2) { warnings.push('Không đọc được danh sách Employee trên ERP (' + e2.message.slice(0, 120) + ') — nối theo người tạo Timesheet / họ tên.'); }
  } }
  const sh = { ok: false, rows: 0 };
  const [erpLogs, shRaw] = await Promise.all([
    fetchLogs(erp, from, to, warnings),
    synergyhub.fetchDailyLogs(async (p) => { const b = await erp.callMethod(synergyhub.METHODS.timeLogs, p); return b && b.message !== undefined ? b.message : b; }, { from_date: from, to_date: to })
      .then((r) => { sh.ok = true; sh.info = r.info; if (r.info.incomplete) warnings.push(`SynergyHub có ${r.info.total || 'nhiều'} dòng time log nhưng chỉ lấy được ${r.info.fetched} dòng — có thể thiếu giờ của một số người.`); return r.logs; })
      .catch((e) => { console.error('[timesheet] SynergyHub lỗi:', e.message); warnings.push('Không đọc được time log SynergyHub — đang chỉ tính giờ log ở ERP, người log ở SynergyHub sẽ bị hiện thiếu. Lỗi: ' + String(e.message).replace(/:\s*\{[\s\S]*$/, '').slice(0, 200)); return []; }),
  ]);
  const shLogs = shToLogs(shRaw, erpLogs); sh.rows = shLogs.length;
  const logs = erpLogs.concat(shLogs);
  let leaves = [];
  try {
    leaves = await erp.listDocs('Leave Application', { filters: [['from_date', '<=', to], ['to_date', '>=', from], ['docstatus', '<', 2]], fields: ['name', 'employee', 'employee_name', 'owner', 'from_date', 'to_date', 'half_day', 'half_day_date', 'status', 'leave_type', 'docstatus'], limit: 2000 });
  } catch (e) { warnings.push('Không đọc được đơn nghỉ phép (Leave Application) trên ERP — ngày nghỉ phép sẽ hiện là "Chưa log". Lỗi: ' + e.message.slice(0, 120)); }
  const holidays = {};
  const lists = [...new Set(employees.filter((e) => members.some((m) => [e.user_id, e.company_email, e.prefered_email, e.personal_email].map(lc).includes(lc(m.email)))).map((e) => e.holiday_list).filter(Boolean))];
  await Promise.all(lists.map(async (hl) => {
    try { const d = await erp.getDoc('Holiday List', hl); holidays[hl] = Object.fromEntries((d.holidays || []).filter((h) => !Number(h.weekly_off)).map((h) => [String(h.holiday_date).slice(0, 10), h.description ? String(h.description).replace(/<[^>]+>/g, '').trim() : 'Ngày lễ'])); }
    catch (e) { /* không có quyền đọc Holiday List thì bỏ qua */ }
  }));
  const data = build({ month, members, employees, logs, leaves, holidays });
  return { ...data, warnings, meta: { timesheetLogs: erpLogs.length, synergyLogs: sh.rows, synergyOk: sh.ok, synergyInfo: sh.info || null, leaves: leaves.length, employees: employees.length, generatedAt: new Date().toISOString() } };
}

module.exports = { shToLogs, build, fetchMonth, monthRange, isMonth, mondayOf, addDays, todayVN };
