'use strict';
/* Báo Cáo Ma Trận Dự Án (COM-08 action plan): mỗi dự án (hoặc mảng của dự án) có CS chính, CS backup (nhiều người, gồm cả CTV Fulltime), CTV Parttime (nhiều người, không bắt buộc), Dev chính + backup.
   - Chưa lưu lần nào: danh sách dự án + CS + CTV lấy theo project-matrix-default.json; Dev để trống, gợi ý từ ERP.
   - Gợi ý Dev: ticket đang assign cho ĐÚNG 1 người nhóm DEC thì tính cho người đó; nhiều ticket nhất = chính, thứ hai = backup.
   Lưu các phiên bản ở data/project-matrix.json (Supabase nếu có STORE_PG_URL), bản mới nhất đứng đầu. */
const fs = require('fs'); const path = require('path');
const { createListStore } = require('./listStore');

const store = createListStore({ repoFilePath: 'data/project-matrix.json', localFile: 'data/project-matrix.json' });
const ROLES = ['csMain', 'devMain', 'devBackup']; // 1 người
const LISTS = ['csBackup', 'ctvPt'];              // nhiều người
const KEEP = 30;
const txt = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
const person = (v) => { const s = txt(v, 120); return s.includes('@') ? s.toLowerCase() : s; };

const people = (v) => [...new Set((Array.isArray(v) ? v : []).map(person).filter(Boolean))].slice(0, 10);
/** Bản lưu kiểu cũ: csBackup là 1 người + cột ctvFt riêng → gộp thành danh sách csBackup. */
const upgrade = ({ ctvFt, ...r }) => ({ ...r, csBackup: people([].concat(r.csBackup || [], ctvFt || [])), ctvPt: people(r.ctvPt) });

function readDefault() {
  try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'project-matrix-default.json'), 'utf8')).projects || []; }
  catch (e) { console.error('[ma-tran-du-an] không đọc được project-matrix-default.json:', e.message); return []; }
}

/** Bản đang dùng: đã lưu theo mẫu mới thì lấy nguyên. Chưa lưu, hoặc bản lưu cũ chưa có CTV: phân bổ mặc định, giữ lại Dev / mảng / ghi chú đã lưu. */
function current(cur) {
  if (cur && Array.isArray(cur.projects)) return { projects: cur.projects, rows: cur.rows.map(upgrade), draft: false };
  const def = readDefault();
  return { draft: true, projects: def.map(({ code, name }) => ({ code, name })),
    rows: def.flatMap((d) => {
      const cs = { csMain: person(d.csMain), csBackup: people(d.csBackup), ctvPt: people(d.ctvPt) };
      const old = ((cur && cur.rows) || []).filter((r) => r.project === d.code);
      return (old.length ? old : [{ project: d.code, area: '', devMain: '', devBackup: '', note: '' }]).map((r) => ({ ...r, ...cs }));
    }) };
}

function cleanProjects(list) {
  if (!Array.isArray(list) || !list.length) throw new Error('Ma trận chưa có dự án nào.');
  if (list.length > 60) throw new Error('Tối đa 60 dự án.');
  const out = list.map((p) => { const code = txt(p && p.code, 80); return { code, name: txt(p && p.name, 40) || code }; });
  if (out.some((p) => !p.code)) throw new Error('Có dự án chưa có mã.');
  if (new Set(out.map((p) => p.code.toLowerCase())).size !== out.length) throw new Error('Có dự án bị lặp.');
  return out;
}

function cleanRows(rows, codes) {
  if (!Array.isArray(rows) || !rows.length) throw new Error('Ma trận chưa có dòng nào.');
  if (rows.length > 100) throw new Error('Tối đa 100 dòng.');
  const seen = new Set();
  return rows.map((raw) => {
    const r = upgrade(raw || {}); const project = txt(r.project, 80);
    if (!codes.includes(project)) throw new Error(`Dự án không hợp lệ: ${project || '(trống)'}`);
    const o = { project, area: txt(r.area, 60), note: txt(r.note, 60) };
    ROLES.forEach((k) => { o[k] = person(r[k]); });
    LISTS.forEach((k) => { o[k] = people(r[k]); });
    const where = project + (o.area ? ` – ${o.area}` : '');
    const id = `${project}|${o.area.toLowerCase()}`;
    if (seen.has(id)) throw new Error(`${where} bị lặp 2 dòng — đặt tên mảng khác nhau.`);
    seen.add(id);
    if (o.devMain && o.devMain === o.devBackup) throw new Error(`${where}: Dev chính và Dev backup đang là cùng 1 người.`);
    const cs = [o.csMain, ...o.csBackup, ...o.ctvPt].filter(Boolean);
    if (new Set(cs).size !== cs.length) throw new Error(`${where}: 1 người đang giữ 2 vai trò CS / CTV.`);
    return o;
  });
}

async function readVersions() { const l = await store.readAll(); return Array.isArray(l) ? l : []; }

/** baseSavedAt: phiên bản người dùng đang sửa — khác bản mới nhất thì báo lỗi, không ghi đè bản của người khác. */
async function save({ projects, rows, names, effectiveDate, baseSavedAt }, by) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(effectiveDate || ''))) throw new Error('Chọn ngày hiệu lực.');
  const proj = cleanProjects(projects);
  const clean = cleanRows(rows, proj.map((p) => p.code));
  const kept = proj.filter((p) => clean.some((r) => r.project === p.code));
  const nm = {};
  Object.entries(names && typeof names === 'object' ? names : {}).slice(0, 200).forEach(([k, v]) => { const a = person(k); const b = txt(v, 60); if (a && b) nm[a] = b; });
  const doc = { projects: kept, rows: clean, names: nm, effectiveDate, savedAt: new Date().toISOString(), savedBy: by || '' };
  await store.mutate((all) => {
    const list = Array.isArray(all) ? all : [];
    if (((list[0] || {}).savedAt || '') !== String(baseSavedAt || '')) {
      const e = new Error(`Ma trận vừa được ${list[0] ? list[0].savedBy || 'người khác' : 'người khác'} cập nhật. Tải lại trang rồi sửa tiếp.`); e.status = 409; throw e;
    }
    return { list: [doc, ...list].slice(0, KEEP), result: {} };
  }, `ma-tran-du-an: hiệu lực ${effectiveDate}`);
  return doc;
}

/** tickets: [{ project, open, assign:[email] }] → số ticket mở theo dự án + gợi ý dev { project: [{ key, count }] } */
function analyze(tickets, devs) {
  const dev = new Set(devs); const openByProject = {}; const cnt = {}; let multi = 0;
  tickets.forEach((t) => {
    if (t.open) openByProject[t.project] = (openByProject[t.project] || 0) + 1;
    const d = [...new Set(t.assign)].filter((x) => dev.has(x));
    if (d.length > 1) multi++;
    if (d.length !== 1) return;
    const c = cnt[t.project] || (cnt[t.project] = {});
    c[d[0]] = (c[d[0]] || 0) + 1;
  });
  const suggest = {};
  Object.entries(cnt).forEach(([p, c]) => { suggest[p] = Object.entries(c).map(([key, count]) => ({ key, count })).sort((a, b) => b.count - a.count || a.key.localeCompare(b.key)); });
  return { openByProject, suggest, multi };
}

module.exports = { store, ROLES, current, cleanProjects, cleanRows, readVersions, save, analyze };
