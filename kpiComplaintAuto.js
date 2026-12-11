'use strict';
/* KPI Team → CS03: GỢI Ý complaint tự động từ ERP và mail — leader bấm "Tính" thì mới ghi vào CS03 (kpiComplaint.js), "Bỏ qua" thì thôi.
   Nguồn:
     erp-followup : khách NHẮC LẠI trên cùng 1 ticket (email nhận vào ticket khi tin trước đó cũng là của khách — chưa ai trả lời,
                    hoặc khách gửi tiếp sau khi ticket đã có Resolution Date) → phản hồi lặp lại, số lần = số lần nhắc.
     erp-reopen   : ticket bị MỞ LẠI trong tháng (cùng dữ liệu CS05)                    → phản hồi lặp lại của ticket đó.
     erp-related  : ticket MỚI lặp lại / liên quan ticket cũ (cùng dữ liệu CS05)         → phản hồi lặp lại của ticket cũ.
     mail         : mail đẩy sang từ Power Automate (hoặc dán tay) — đoán loại tiến độ / lặp lại theo từ khoá, dò mã ticket trong mail.
   Người bị tính = owner dự án theo Setup KPI tháng (Cài đặt → Setup role & KPI tháng), leader sửa được trước khi bấm Tính.
   Lưu: data/kpi-complaint-suggest.json. Complaint ghi từ gợi ý mang auto=<id gợi ý> để Bỏ tính thì xoá đúng các dòng đó. */
const { createListStore } = require('./listStore');
const kpiComplaint = require('./kpiComplaint');

const store = createListStore({ repoFilePath: 'data/kpi-complaint-suggest.json', localFile: 'data/kpi-complaint-suggest.json' });
const lc = (s) => String(s || '').trim().toLowerCase();
const isMonth = (s) => /^\d{4}-(0[1-9]|1[0-2])$/.test(String(s || ''));
const newId = () => 'sug_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
const stripHtml = (s) => String(s || '').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;|&quot;/g, "'").replace(/\s+/g, ' ').trim();
const fold = (s) => stripHtml(s).normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/gi, 'd').toLowerCase();
const SOURCES = { 'erp-followup': 'ERP · khách nhắc lại', 'erp-reopen': 'ERP · ticket mở lại', 'erp-related': 'ERP · lặp lại ticket cũ', mail: 'Mail' };

/* ---------- Mail: đoán loại + mã ticket ---------- */
const PROGRESS_WORDS = ['tien do', 'cham tre', 'cham qua', 'qua cham', 'bi cham', 'tre han', 'qua han', 'tre deadline', 'deadline', 'han chot', 'delay', 'cham tien do', 'chua xong', 'bao gio xong', 'khi nao xong', 'lau qua', 'qua lau', 'cham tre'];
const REPEAT_WORDS = ['lai bi', 'van bi', 'van loi', 'van con loi', 'van chua', 'lap lai', 'lap di lap lai', 'tiep tuc loi', 'loi lai', 'bi lai', 'nhac lai', 'lan thu', 'lan nua', 'mot lan nua', 'again', 'still', 'recurring', 'chua duoc xu ly', 'chua fix'];
const ID_TOKEN = /[A-Za-z][A-Za-z0-9_]*[-_/]?\d{3,}[A-Za-z0-9_-]*|\b\d{4,}\b/g;

function classifyMail({ subject, body }) {
  const t = ` ${fold(subject)} ${fold(body)} `;
  const hits = (ws) => ws.filter((w) => t.includes(` ${w} `) || t.includes(` ${w}`)).length;
  const p = hits(PROGRESS_WORDS); const r = hits(REPEAT_WORDS);
  return { type: p > r ? 'progress' : 'repeat', progressHits: p, repeatHits: r };
}
function ticketTokens(text) { return [...new Set((stripHtml(text).match(ID_TOKEN) || []).map((x) => x.trim()))].slice(0, 40); }

/** Tách mail dán tay: các dòng "From:/Từ:", "Subject:/Tiêu đề:", "Sent:/Date:/Ngày:" ở đầu; phần còn lại là nội dung. */
function parsePasted(text) {
  const lines = String(text || '').replace(/\r/g, '').split('\n');
  const out = { from: '', subject: '', date: '', body: '' }; const rest = [];
  for (const ln of lines) {
    const m = /^\s*(from|từ|người gửi|subject|tiêu đề|chủ đề|sent|date|ngày gửi|ngày)\s*:\s*(.*)$/i.exec(ln);
    if (m && !rest.length) {
      const k = m[1].toLowerCase();
      if (/from|từ|người gửi/.test(k)) out.from = m[2]; else if (/subject|tiêu đề|chủ đề/.test(k)) out.subject = m[2]; else out.date = m[2];
    } else rest.push(ln);
  }
  out.body = rest.join('\n').trim();
  if (!out.subject) out.subject = (out.body.split('\n').find((x) => x.trim()) || '').slice(0, 160);
  return out;
}
function toDay(s, fallback) {
  const d = s ? new Date(s) : null;
  if (d && !Number.isNaN(d.getTime())) return new Date(d.getTime() + 7 * 3600000).toISOString().slice(0, 10);
  const m = /(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})/.exec(String(s || ''));
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  return fallback;
}

/* ---------- ERP: khách nhắc lại trên ticket ---------- */
/** comms: Communication của các ticket (mọi thời điểm) · tickets: Map name → ticket. Trả về [{ticket, count, last, evidence}] trong tháng. */
function followUps(comms, tickets, month) {
  const by = new Map();
  for (const c of comms) { if (!c.reference_name) continue; (by.get(c.reference_name) || by.set(c.reference_name, []).get(c.reference_name)).push(c); }
  const out = [];
  for (const [name, list] of by) {
    const t = tickets.get(name); if (!t) continue;
    list.sort((a, b) => String(a.communication_date || a.creation).localeCompare(String(b.communication_date || b.creation)));
    const resolved = String(t.resolution_date || '');
    const hits = [];
    list.forEach((c, i) => {
      const at = String(c.communication_date || c.creation || '');
      if (c.sent_or_received !== 'Received' || at.slice(0, 7) !== month || i === 0) return;
      const prev = list[i - 1];
      const afterResolved = resolved && at > resolved;
      if (prev.sent_or_received === 'Received' || afterResolved) hits.push({ at, why: afterResolved ? 'khách gửi tiếp sau khi ticket đã có Resolution Date' : 'khách gửi lại khi chưa có phản hồi từ team', sender: c.sender || '', subject: c.subject || '' });
    });
    if (hits.length) out.push({ ticket: t, count: hits.length, last: hits[hits.length - 1].at, evidence: hits.slice(0, 6).map((h) => `${h.at.slice(0, 16)} · ${h.sender} — ${h.why}${h.subject ? ` ("${h.subject.slice(0, 80)}")` : ''}`) });
  }
  return out;
}

/* ---------- Kho gợi ý ---------- */
async function list(month) {
  const all = await store.readAll();
  return (Array.isArray(all) ? all : []).filter((x) => !month || x.month === month).sort((a, b) => String(b.date).localeCompare(String(a.date)));
}
async function pendingByMember(month) {
  const out = {};
  for (const s of await list(month)) if (s.status === 'pending') for (const m of s.members || []) out[m] = (out[m] || 0) + 1;
  return out;
}

const AUTO_USER = 'Tự động khi chốt KPI';
/** Ghi kết quả quét ERP của 1 tháng: thêm gợi ý mới, cập nhật gợi ý đang chờ; gợi ý chờ không còn thấy thì xoá.
    Gợi ý do hệ thống TỰ Tính lúc chốt mà nay không còn đạt điều kiện → gỡ luôn (xoá complaint đã ghi). Gợi ý leader tự Tính/Bỏ qua giữ nguyên. */
async function saveScan(month, found) {
  const now = new Date().toISOString();
  let dropped = [];
  const res = await store.mutate((cur) => {
    const all = Array.isArray(cur) ? cur : [];
    const keys = new Set(found.map((f) => f.key));
    const stale = (s) => s.month === month && s.source.startsWith('erp-') && !keys.has(s.key) && (s.status === 'pending' || (s.status === 'accepted' && s.decidedBy === AUTO_USER));
    dropped = all.filter((s) => stale(s) && s.status === 'accepted').map((s) => s.id);
    const next = all.filter((s) => !stale(s));
    let added = 0; let updated = 0;
    for (const f of found) {
      const i = next.findIndex((s) => s.key === f.key);
      if (i < 0) { next.push({ id: newId(), ...f, status: 'pending', createdAt: now, updatedAt: now }); added++; }
      else if (next[i].status === 'pending') { next[i] = { ...next[i], ...f, members: next[i].membersEdited ? next[i].members : f.members, updatedAt: now }; updated++; }
    }
    return { list: next, result: { added, updated, total: found.length } };
  }, `Quét gợi ý complaint ERP ${month}`);
  if (dropped.length) {
    const ids = new Set(dropped);
    await kpiComplaint.store.mutate((cur) => ({ list: (cur || []).filter((e) => !ids.has(e.auto)), result: {} }), `complaint: gỡ ${dropped.length} gợi ý tự tính không còn hợp lệ`);
  }
  return { ...res, removedAuto: dropped.length };
}

async function addMail(sug) {
  const now = new Date().toISOString();
  return store.mutate((cur) => {
    const all = Array.isArray(cur) ? cur : [];
    if (sug.key && all.some((s) => s.key === sug.key)) return { list: all, result: { duplicate: true } };
    const item = { id: newId(), ...sug, status: 'pending', createdAt: now, updatedAt: now };
    return { list: [...all, item], result: { item } };
  }, 'Gợi ý complaint từ mail');
}

/** Tính / Bỏ qua / Đưa về chờ. Tính → ghi complaint (mỗi người × số lần); đưa về chờ hoặc Bỏ qua sau khi đã Tính → xoá các complaint đã ghi. */
async function decide(id, { decision, members, type, project, issue, user }, ctx) {
  const all = await store.readAll();
  const s = (Array.isArray(all) ? all : []).find((x) => x.id === id);
  if (!s) throw Object.assign(new Error('Không tìm thấy gợi ý.'), { status: 404 });
  if (!['accept', 'reject', 'pending'].includes(decision)) throw new Error('Thao tác không hợp lệ.');
  // gỡ complaint đã ghi từ gợi ý này (nếu có)
  if (s.status === 'accepted') await kpiComplaint.store.mutate((cur) => ({ list: (cur || []).filter((e) => e.auto !== id), result: {} }), `complaint: gỡ gợi ý ${id}`);
  let entryIds = [];
  const patch = { status: decision === 'accept' ? 'accepted' : decision === 'reject' ? 'rejected' : 'pending', decidedBy: decision === 'pending' ? '' : user || '', decidedAt: decision === 'pending' ? '' : new Date().toISOString() };
  if (decision === 'accept') {
    const mem = [...new Set((Array.isArray(members) && members.length ? members : s.members || []).map(lc))];
    const t = type === 'progress' || type === 'repeat' ? type : s.type;
    const pj = project || s.project; const iss = String(issue != null ? issue : s.issue || '').trim();
    if (!mem.length) throw new Error('Chọn ít nhất 1 thành viên bị tính.');
    if (t === 'repeat' && !iss) throw new Error('Phản hồi lặp lại cần mã ticket / issue để gom các lần lặp.');
    const times = Math.max(1, Math.min(Number(s.count) || 1, 10));
    const entries = [];
    for (const m of mem) for (let i = 0; i < times; i++) {
      const e = kpiComplaint.cleanEntry({ date: s.date, member: m, project: pj, type: t, issue: iss, channel: s.source === 'mail' ? 'Email' : 'Khác', note: `[Tự động · ${SOURCES[s.source] || s.source}] ${s.subject || ''}`.slice(0, 1000) }, ctx);
      entries.push({ id: `cmp_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`, ...e, auto: id, createdAt: new Date().toISOString() });
    }
    await kpiComplaint.store.mutate((cur) => ({ list: [...(cur || []), ...entries], result: {} }), `complaint: tính gợi ý ${id}`);
    entryIds = entries.map((e) => e.id);
    Object.assign(patch, { members: mem, type: t, project: pj, issue: iss });
  }
  await store.mutate((cur) => ({ list: (cur || []).map((x) => (x.id === id ? { ...x, ...patch, entryIds, updatedAt: new Date().toISOString() } : x)), result: {} }), `Gợi ý complaint ${id}: ${decision}`);
  return { ...s, ...patch, entryIds };
}

module.exports = { store, SOURCES, classifyMail, ticketTokens, parsePasted, toDay, followUps, list, pendingByMember, saveScan, addMail, decide, isMonth, stripHtml };
