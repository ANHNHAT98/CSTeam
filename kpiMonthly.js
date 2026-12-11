'use strict';
/* Cài đặt → KPI tháng: setup role/KPI đầu tháng + chốt (snapshot) kết quả mọi KPI của từng thành viên cho 1 tháng.
   - Tự chạy 12:00 ngày 5 hằng tháng (cron-job.org → POST /api/cron/kpi-monthly) để chốt KPI THÁNG TRƯỚC; có thể bấm chốt lại trên trang.
   - Mỗi KPI tính bằng đúng hàm của trang KPI tương ứng (CS01/CS02 kpiSla, CS03 kpiComplaint, CS05 kpiDefect, CS07 kpiCr,
     CS21 kpiAi, CS23 kpiCert, CS25 kpiCrPlan) — server.js gọi các hàm đó, file này chỉ lo cấu hình thành viên + lưu kết quả.
   - Tổng KPI đạt = tổng điểm (points = Progress × trọng số) các KPI áp dụng cho level; KPI chưa có dữ liệu tính 0 và được đánh dấu.
   Lưu qua listStore: data/kpi-members.json (setup từng tháng: role/level, KPI áp dụng, dự án) và data/kpi-monthly.json (kết quả từng tháng). */
const { createListStore } = require('./listStore');

const membersStore = createListStore({ repoFilePath: 'data/kpi-members.json', localFile: 'data/kpi-members.json' });
const monthlyStore = createListStore({ repoFilePath: 'data/kpi-monthly.json', localFile: 'data/kpi-monthly.json' });

const KPI_LIST = [
  { key: 'cs01', code: 'CS01', name: 'SLA Phản Hồi' },
  { key: 'cs02', code: 'CS02', name: 'SLA Hoàn Tất' },
  { key: 'cs03', code: 'CS03', name: 'Complaint / CSAT' },
  { key: 'cs05', code: 'CS05', name: 'Lỗi lọt review' },
  { key: 'cs07', code: 'CS07', name: 'CR phân tích đúng hạn' },
  { key: 'cs21', code: 'CS21', name: 'AI workflow cá nhân' },
  { key: 'cs23', code: 'CS23', name: 'Chứng nhận sản phẩm' },
  { key: 'cs25', code: 'CS25', name: 'Quản lý plan CR' },
];

const lc = (s) => String(s || '').trim().toLowerCase();
const round = (x, d = 2) => { const f = 10 ** d; return Math.round(x * f) / f; };
const vnNow = () => new Date(Date.now() + 7 * 3600000);
const isMonth = (s) => /^\d{4}-(0[1-9]|1[0-2])$/.test(String(s || ''));
/** Tháng trước theo giờ VN ('YYYY-MM'). */
function previousMonth(now = vnNow()) { const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)); return d.toISOString().slice(0, 7); }

/** Role (level) mặc định khi chưa có setup tháng nào — theo chỉ định của trưởng nhóm (2026-12). */
const DEFAULT_LEVELS = { viltt: 'Fresher', kietlt: 'Fresher', nhuttm: 'Fresher', thaontt: 'Junior' };
const KPI_KEYS = KPI_LIST.map((k) => k.key);
/** Không xét KPI (leader…): env KPI_EXCLUDE = danh sách email cách nhau dấu phẩy. */
const EXCLUDE = new Set(String(process.env.KPI_EXCLUDE || 'nhatha@hqsoft.com.vn').split(',').map(lc).filter(Boolean));
const kpiMembersOf = (creatorsCfg) => creatorsCfg.creators.map(lc).filter((e) => !EXCLUDE.has(e));
const BY_MODES = ['assign', 'owner', 'projectOwner'];
const currentMonth = (now = vnNow()) => now.toISOString().slice(0, 7);

/** Setup KPI theo tháng: data/kpi-members.json = [{ month, members:[{email, level, projects, by, active, off:[kpiKey]}], savedAt, savedBy }].
    Setup đầu tháng M dùng để chốt KPI tháng M vào ngày 5 tháng M+1. Tháng chưa setup → kế thừa setup gần nhất trước đó, chưa có gì → mặc định. */
async function setupFor(month, creatorsCfg) {
  const all = (await membersStore.readAll() || []).filter((x) => x && isMonth(x.month) && Array.isArray(x.members));
  const exact = all.find((x) => x.month === month);
  const prev = exact ? null : all.filter((x) => x.month < month).sort((a, b) => b.month.localeCompare(a.month))[0];
  const src = exact || prev;
  const by = new Map((src ? src.members : []).map((m) => [lc(m.email), m]));
  const defaultsOf = (email) => Object.entries(creatorsCfg.defaults || {}).filter(([, v]) => (Array.isArray(v) ? v : [v]).map(lc).includes(email)).map(([p]) => p);
  const members = kpiMembersOf(creatorsCfg).map((email) => {
    const s = by.get(email);
    return {
      email,
      level: s ? s.level || '' : DEFAULT_LEVELS[email.split('@')[0]] || '',
      projects: s && Array.isArray(s.projects) && s.projects.length ? s.projects : defaultsOf(email),
      by: s && BY_MODES.includes(s.by) ? s.by : 'assign',
      active: s ? s.active !== false : true,
      off: s && Array.isArray(s.off) ? s.off.filter((k) => KPI_KEYS.includes(k)) : [],
      weights: s && s.weights && typeof s.weights === 'object' ? s.weights : null, // trọng số nhập tay của tháng (tổng 100%)
    };
  });
  return {
    month, members,
    source: exact ? 'saved' : prev ? 'inherited' : 'default',
    fromMonth: src ? src.month : null, savedAt: src ? src.savedAt : null, savedBy: src ? src.savedBy : null,
    createdAt: src ? src.createdAt || src.savedAt : null, createdBy: src ? src.createdBy || src.savedBy : null,
    months: all.map((x) => x.month).sort().reverse(),
  };
}

function cleanWeights(w, off) {
  if (!w || typeof w !== 'object') return null;
  const out = {};
  Object.entries(w).forEach(([k, v]) => { const n = Number(v); if (KPI_KEYS.includes(k) && !(off || []).includes(k) && Number.isFinite(n) && n > 0) out[k] = round(n, 4); });
  return Object.keys(out).length ? out : null;
}

async function saveSetup(month, list, levels, user, { mustNotExist = false } = {}) {
  if (!isMonth(month)) throw new Error('Tháng setup không hợp lệ (YYYY-MM).');
  const members = (Array.isArray(list) ? list : []).filter((m) => m && m.email && !EXCLUDE.has(lc(m.email))).map((m) => ({
    email: lc(m.email),
    level: levels.includes(m.level) ? m.level : '',
    projects: Array.isArray(m.projects) ? [...new Set(m.projects.map(String))] : [],
    by: BY_MODES.includes(m.by) ? m.by : 'assign',
    active: m.active !== false,
    off: Array.isArray(m.off) ? [...new Set(m.off)].filter((k) => KPI_KEYS.includes(k)) : [],
    weights: cleanWeights(m.weights, m.off),
  }));
  const bad = members.filter((m) => m.active && m.level && m.weights && Math.abs(Object.values(m.weights).reduce((a, b) => a + b, 0) - 100) > 0.01);
  if (bad.length) throw new Error('Tổng trọng số phải đúng 100%: ' + bad.map((m) => `${m.email.split('@')[0]} (${round(Object.values(m.weights).reduce((a, b) => a + b, 0))}%)`).join(', '));
  const now = new Date().toISOString();
  let rec = { month, members, savedAt: now, savedBy: user || '' };
  await membersStore.mutate((cur) => {
    const all = (Array.isArray(cur) ? cur : []).filter((x) => x && isMonth(x.month));
    const old = all.find((x) => x.month === month);
    if (old && mustNotExist) throw Object.assign(new Error(`Tháng ${month} đã có setup — dùng nút Sửa.`), { status: 409 });
    rec = { ...rec, createdAt: old ? old.createdAt || old.savedAt : now, createdBy: old ? old.createdBy || old.savedBy : user || '' };
    const rest = all.filter((x) => x.month !== month);
    return { list: [...rest, rec].sort((a, b) => a.month.localeCompare(b.month)), result: { month } };
  }, `Setup KPI tháng ${month}`);
  return rec;
}

/** Danh sách các tháng đã tạo setup (mới nhất trước). */
async function listSetups() {
  const all = (await membersStore.readAll() || []).filter((x) => x && isMonth(x.month) && Array.isArray(x.members));
  return all.map((x) => ({ month: x.month, members: x.members.filter((m) => !EXCLUDE.has(lc(m.email))).length, savedAt: x.savedAt, savedBy: x.savedBy || '', createdAt: x.createdAt || x.savedAt, createdBy: x.createdBy || x.savedBy || '' }))
    .sort((a, b) => b.month.localeCompare(a.month));
}
/** Sao chép setup tháng `from` sang tháng `to` (tháng đích chưa được tạo). */
async function copySetup(from, to, user) {
  if (!isMonth(from) || !isMonth(to)) throw new Error('Tháng không hợp lệ (YYYY-MM).');
  if (from === to) throw new Error('Tháng đích phải khác tháng nguồn.');
  const all = (await membersStore.readAll() || []).filter((x) => x && isMonth(x.month));
  const src = all.find((x) => x.month === from);
  if (!src) throw Object.assign(new Error(`Tháng ${from} chưa có setup để sao chép.`), { status: 404 });
  const now = new Date().toISOString();
  const rec = { month: to, members: JSON.parse(JSON.stringify(src.members)), savedAt: now, savedBy: user || '', createdAt: now, createdBy: user || '', copiedFrom: from };
  await membersStore.mutate((cur) => {
    const list = (Array.isArray(cur) ? cur : []).filter((x) => x && isMonth(x.month));
    if (list.some((x) => x.month === to)) throw Object.assign(new Error(`Tháng ${to} đã có setup — chỉ sao chép sang tháng chưa tạo.`), { status: 409 });
    return { list: [...list, rec].sort((a, b) => a.month.localeCompare(b.month)), result: { month: to } };
  }, `Sao chép setup KPI ${from} → ${to}`);
  return rec;
}

/** Trọng số tháng: dùng trọng số nhập tay ở setup (custom, tổng 100%); KPI nào không nhập thì lấy trọng số Master KPI.
    Nếu tổng các KPI đang áp dụng ≠ 100% (vd tắt CS07 mà không nhập lại) thì chia lại theo tỉ lệ cho đủ 100%. Trọng số Master giữ ở baseWeight. */
function normalizeWeights(kpis, custom) {
  const c = custom && typeof custom === 'object' ? custom : {};
  const used = Object.entries(kpis).filter(([key, k]) => k.applicable && Number(c[key] != null ? c[key] : k.weight) > 0);
  const raw = Object.fromEntries(used.map(([key, k]) => [key, Number(c[key] != null ? c[key] : k.weight)]));
  const sum = Object.values(raw).reduce((s, x) => s + x, 0);
  Object.entries(kpis).forEach(([key, k]) => { if (k.applicable && raw[key] == null) { k.baseWeight = Number(k.weight) || 0; k.weight = 0; k.points = 0; } });
  if (!sum) return kpis;
  used.forEach(([key, k]) => {
    k.baseWeight = Number(k.weight);
    k.custom = c[key] != null;
    k.weight = round((raw[key] * 100) / sum, 4);
    k.points = k.progress == null ? 0 : round((k.progress * k.weight) / 100);
  });
  return kpis;
}

/** Gộp kết quả 1 thành viên: kpis = { cs01: { code, applicable, weight, actual, progress, points, band, error, noData } } */
function totalOf(kpis) {
  const used = Object.values(kpis).filter((k) => k.applicable);
  const weight = round(used.reduce((s, k) => s + (Number(k.weight) || 0), 0));
  const points = round(used.reduce((s, k) => s + (Number(k.points) || 0), 0));
  return { points, weight, pct: weight ? round((points / weight) * 100) : null, missing: used.filter((k) => k.noData || k.error).map((k) => k.code) };
}

async function listSnapshots() {
  const all = await monthlyStore.readAll();
  return (Array.isArray(all) ? all : []).map((s) => ({ month: s.month, computedAt: s.computedAt, trigger: s.trigger, members: (s.members || []).length })).sort((a, b) => b.month.localeCompare(a.month));
}
async function getSnapshot(month) {
  const all = await monthlyStore.readAll();
  return (Array.isArray(all) ? all : []).find((s) => s.month === month) || null;
}
async function saveSnapshot(snap) {
  await monthlyStore.mutate((list) => {
    const rest = (Array.isArray(list) ? list : []).filter((s) => s.month !== snap.month);
    return { list: [...rest, snap].sort((a, b) => a.month.localeCompare(b.month)), result: { month: snap.month } };
  }, `Chốt KPI tháng ${snap.month} (${snap.trigger})`);
  return snap;
}

module.exports = { KPI_LIST, DEFAULT_LEVELS, EXCLUDE, normalizeWeights, listSetups, copySetup, previousMonth, currentMonth, isMonth, setupFor, saveSetup, totalOf, listSnapshots, getSnapshot, saveSnapshot, round };
