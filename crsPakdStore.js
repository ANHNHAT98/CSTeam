'use strict';
// PAKD & Quotation Crs đã lưu (trang /crs/pakd-bao-gia, tab "Đã lưu").
// Mỗi bản ghi giữ trạng thái để mở lại sửa tiếp + file xlsx đã xuất (base64) để tải lại
// và để trang /crs/loi-nhuan-du-an (Bước 2) lấy làm file PAKD tính lợi nhuận thực tế.
// Lưu qua listStore.js (Supabase / SQL Server / GitHub / ./data tuỳ cấu hình).

const { createListStore } = require('./listStore');

const store = createListStore({ repoFilePath: 'data/crs-pakd.json', localFile: 'data/crs-pakd.json' });
const MAX_FILE = 3 * 1024 * 1024; // xlsx tối đa 3MB
const newId = () => 'pakd_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
const str = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
const numOrNull = (v) => (v === '' || v == null || !isFinite(Number(v)) ? null : Number(v));

/** Bản ghi không kèm file (cho danh sách). */
const meta = ({ fileB64, state, ...r }) => ({ ...r, fileSize: fileB64 ? Math.round(fileB64.length * 0.75) : 0 });

async function list() {
  return (await store.readAll()).map(meta).sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}
async function get(id) {
  const r = (await store.readAll()).find((x) => x.id === id);
  if (!r) throw Object.assign(new Error('Không tìm thấy PAKD đã lưu: ' + id), { status: 404 });
  return r;
}

function clean(input) {
  const fileB64 = String(input.fileB64 || '').replace(/^data:[^,]*,/, '');
  if (!fileB64) throw new Error('Thiếu file PAKD.');
  if (!/^[A-Za-z0-9+/=]+$/.test(fileB64)) throw new Error('File PAKD không hợp lệ.');
  if (fileB64.length * 0.75 > MAX_FILE) throw new Error('File PAKD quá lớn (tối đa 3MB).');
  if (!input.state || typeof input.state !== 'object') throw new Error('Thiếu dữ liệu PAKD.');
  const s = input.summary || {};
  return {
    project: str(input.project, 40), customer: str(input.customer, 80), crName: str(input.crName, 300),
    code: str(input.code, 400), month: str(input.month, 10), fileName: str(input.fileName, 250).replace(/[\\/:*?"<>|]/g, ''),
    summary: { contract: numOrNull(s.contract), net: numOrNull(s.net), labour: numOrNull(s.labour), profit: numOrNull(s.profit), ratio: numOrNull(s.ratio), devQty: numOrNull(s.devQty), docQty: numOrNull(s.docQty), se: numOrNull(s.se) },
    state: input.state, fileB64,
  };
}

/** Thêm mới (không có id) hoặc ghi đè (có id). */
async function save(input, user) {
  const f = clean(input), now = new Date().toISOString(); let saved;
  if (JSON.stringify(f.state).length > 2 * 1024 * 1024) throw new Error('Dữ liệu PAKD quá lớn.');
  await store.mutate((all) => {
    const list = all.slice();
    const i = input.id ? list.findIndex((x) => x.id === input.id) : -1;
    if (input.id && i === -1) throw new Error('Không tìm thấy PAKD đã lưu: ' + input.id);
    saved = i >= 0 ? { ...list[i], ...f, updatedAt: now, updatedBy: user || '' } : { id: newId(), ...f, createdAt: now, updatedAt: now, createdBy: user || '', updatedBy: user || '' };
    if (i >= 0) list[i] = saved; else list.push(saved);
    return { list, result: {} };
  }, `pakd: ${input.id ? 'cập nhật' : 'lưu'} "${f.code || f.crName}"`);
  return meta(saved);
}

async function remove(id) {
  await store.mutate((all) => {
    if (!all.some((x) => x.id === id)) throw Object.assign(new Error('Không tìm thấy PAKD đã lưu: ' + id), { status: 404 });
    return { list: all.filter((x) => x.id !== id), result: {} };
  }, `pakd: xoá ${id}`);
}

module.exports = { list, get, save, remove, isPersistent: () => store.isGithubBacked() };
