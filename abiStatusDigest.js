'use strict';
/* Bản tin Zalo định kỳ: TRẠNG THÁI TICKET JIRA ABI (mặc định 09:00 thứ 3 và thứ 6).
   - Dùng chung cron 5 phút của cảnh báo SLA (POST /api/cron/jira-frt-alert): mỗi lượt gọi tick(), đúng ngày + qua giờ hẹn thì gửi 1 lần.
     Lỡ giờ (server ngủ, cron trễ) vẫn gửi bù trong 3 tiếng; Jira/Zalo lỗi thì thử lại tối đa 3 lượt.
   - Nội dung: ticket chưa đóng gom theo VIỆC CẦN LÀM (cần phản hồi mail / tracking mail / chờ ABI xác nhận / cần đóng), suy từ trạng thái Jira
     (cfg.groups, chỉnh ở trang Cài đặt); trạng thái chưa gán nhóm nằm ở mục KHÁC để không sót ticket. Resolved / Closed / Cancelled không đưa vào.
   - CẦN ĐÓNG: ticket ở closeStatuses (Pending, Waiting for customer) mà comment công khai CUỐI CÙNG là của HQ, đã qua closeDays ngày,
     ABI/Solar không trả lời thêm. Người HQ = email @hqsoft.com.vn, hoặc tên trong hqNames, hoặc (Jira ẩn email) từng được giao ticket trong dự án.
   - Cấu hình data/abi-status-digest.json; trạng thái + lịch sử data/abi-status-digest-runs.json. */

const jira = require('./jiraClient');
const zalo = require('./zaloBot');
const { createListStore } = require('./listStore');
const { PRIOS, priorityOf, zaloIds } = require('./jiraFrtAlert');

const configStore = createListStore({ repoFilePath: 'data/abi-status-digest.json', localFile: 'data/abi-status-digest.json' });
const runStore = createListStore({ repoFilePath: 'data/abi-status-digest-runs.json', localFile: 'data/abi-status-digest-runs.json' });
const GROUPS = [
  { key: 'reply', icon: '📩', title: 'CẦN PHẢN HỒI MAIL' },
  { key: 'track', icon: '👀', title: 'TRACKING MAIL' },
  { key: 'confirm', icon: '⏳', title: 'CHỜ ABI XÁC NHẬN' },
  { key: 'close', icon: '✅', title: 'CẦN ĐÓNG' },
];
const DEFAULT_GROUPS = { reply: ['Waiting for support', 'Open', 'Reopened', 'In Progress'], track: ['Pending'], confirm: ['Waiting for customer'] };
const STATUS_GROUPS = GROUPS.filter((g) => g.key !== 'close'); // "cần đóng" xét theo người trả lời cuối, không theo trạng thái
const HQ_DOMAIN = /@([\w-]+\.)*hqsoft\.com\.vn$/i;
const DEFAULT_CONFIG = { enabled: false, days: [2, 5], time: '09:00', chatIds: [], groups: DEFAULT_GROUPS, closeStatuses: ['Pending', 'Waiting for customer'], closeDays: 2, hqNames: [] }; // days: 0 = CN … 6 = thứ 7
const CATCH_UP_MIN = 180;
const MAX_TRIES = 3;
const MAX_PER_GROUP = 8; // nhiều hơn thì phần còn lại chỉ ghi mã ticket
const DAY = 24 * 3600 * 1000;
const VN = 7 * 3600 * 1000;
const DOW = ['CN', 'Thứ 2', 'Thứ 3', 'Thứ 4', 'Thứ 5', 'Thứ 6', 'Thứ 7'];
const pad = (n) => String(n).padStart(2, '0');
const vn = (ms) => new Date(ms + VN); // đọc bằng getter UTC
const vnDay = (ms) => vn(ms).toISOString().slice(0, 10);
const dm = (ms) => { const d = vn(ms); return `${pad(d.getUTCDate())}/${pad(d.getUTCMonth() + 1)}`; };
const minOf = (hhmm) => { const [h, m] = hhmm.split(':').map(Number); return h * 60 + m; };

let lastCronAt = '';
let running = false;

const norm = (v) => String(v || '').replace(/\s+/g, ' ').trim();
const names = (v) => {
  const list = [...new Set((Array.isArray(v) ? v : String(v || '').split(',')).map(norm).filter(Boolean))].slice(0, 50);
  const bad = list.find((n) => n.length > 60 || /["\\]/.test(n)); if (bad) throw new Error(`Tên không hợp lệ: ${bad.slice(0, 60)}`);
  return list;
};
const has = (list, v) => (list || []).some((n) => n.toLowerCase() === norm(v).toLowerCase());
function parseGroups(input) {
  if (!input || typeof input !== 'object') return DEFAULT_GROUPS;
  const seen = new Map(); const out = {};
  for (const g of STATUS_GROUPS) {
    const src = input[g.key]; const list = names(src);
    out[g.key] = [];
    for (const n of list) {
      const k = n.toLowerCase(); if (seen.get(k) === g.key) continue;
      if (seen.has(k)) throw new Error(`Trạng thái "${n}" đang nằm ở 2 nhóm.`);
      seen.set(k, g.key); out[g.key].push(n);
    }
  }
  return out;
}
const groupOf = (groups, status) => { const k = norm(status).toLowerCase(); const g = STATUS_GROUPS.find((x) => (groups[x.key] || []).some((n) => n.toLowerCase() === k)); return g ? g.key : 'other'; };

async function getConfig() {
  const l = await configStore.readAll();
  return { ...DEFAULT_CONFIG, ...((Array.isArray(l) && l[0]) || {}) };
}
async function saveConfig(input, user) {
  const i = input || {};
  const days = [...new Set((Array.isArray(i.days) ? i.days : []).map(Number))].filter((d) => Number.isInteger(d) && d >= 0 && d <= 6).sort();
  const time = String(i.time || '');
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new Error('Giờ gửi không hợp lệ (HH:mm).');
  if (minOf(time) > 24 * 60 - 30) throw new Error('Giờ gửi muộn nhất là 23:30.');
  const closeDays = i.closeDays == null ? DEFAULT_CONFIG.closeDays : Number(i.closeDays);
  if (!(Number.isInteger(closeDays) && closeDays >= 1 && closeDays <= 60)) throw new Error('Số ngày không phản hồi phải từ 1 đến 60.');
  const next = { enabled: Boolean(i.enabled), days, time, chatIds: zaloIds(i.chatIds), groups: parseGroups(i.groups), closeStatuses: i.closeStatuses == null ? DEFAULT_CONFIG.closeStatuses : names(i.closeStatuses), closeDays, hqNames: names(i.hqNames), updatedAt: new Date().toISOString(), updatedBy: user || '' };
  if (next.enabled && !days.length) throw new Error('Chọn ít nhất 1 ngày trong tuần.');
  if (next.enabled && !next.chatIds.length) throw new Error('Chọn ít nhất 1 người/nhóm Zalo nhận.');
  await configStore.mutate(() => ({ list: [next], result: {} }), `abi-status-digest: cập nhật lịch (${user || ''})`);
  return next;
}
async function readRuns() { const r = await runStore.readAll(); return Array.isArray(r) ? r : []; }

/** Người trả lời công khai cuối cùng của từng ticket: { key: { hq, at, name } }. Bỏ ghi chú nội bộ và comment của app/automation. */
async function lastReplies(keys, cfg, hqIds) {
  const out = {}; const people = new Map(); let failed = 0; let n = 0;
  const isHq = (a) => {
    if (has(cfg.hqNames, a.displayName)) return true;
    if (a.emailAddress) return HQ_DOMAIN.test(a.emailAddress);
    return a.accountType !== 'customer' && hqIds.has(a.accountId);
  };
  const worker = async () => {
    while (n < keys.length) {
      const key = keys[n++];
      try {
        const c = (await jira.getLatestComments(key)).filter((x) => x.jsdPublic !== false && x.author && x.author.accountType !== 'app')
          .sort((a, b) => Date.parse(b.created) - Date.parse(a.created))[0];
        if (c) { const hq = isHq(c.author); const name = c.author.displayName || '(không tên)'; out[key] = { hq, at: Date.parse(c.created), name }; people.set(name, hq); }
      } catch { failed++; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(6, keys.length) }, worker));
  const pick = (v) => [...people].filter(([, hq]) => hq === v).map(([name]) => name).sort();
  return { last: out, failed, hqPeople: pick(true), otherPeople: pick(false) };
}

async function compute(cfg, now = Date.now()) {
  if (!jira.isConfigured()) throw new Error('Server chưa cấu hình kết nối Jira.');
  const project = process.env.ABI_JIRA_PROJECT || 'HQ';
  const finished = (i) => { const st = i.fields.status || {}; return (st.statusCategory && st.statusCategory.key === 'done') || /^(resolved|closed|done)$|cancel|won.?t do/i.test(norm(st.name)); };
  const [openRes, recent] = await Promise.all([
    jira.searchIssuesWithTicketPriority({ jql: `project = "${project}" AND statusCategory != Done ORDER BY created DESC`, maxTotal: 1000, fields: ['summary', 'status', 'created', 'assignee', 'priority'] }),
    jira.searchIssues({ jql: `project = "${project}" AND created >= -60d`, maxTotal: 1000, fields: ['assignee'] }), // chỉ để biết ai là người HQ khi Jira ẩn email
  ]);
  const open = openRes.issues.filter((i) => !finished(i));
  const { results, errors } = open.length ? await jira.getIssuesSlaBulk(open.map((i) => i.key)) : { results: {}, errors: {} };
  const hqIds = new Set([...open, ...recent].map((i) => i.fields.assignee && i.fields.assignee.accountId).filter(Boolean));
  const replies = await lastReplies(open.filter((i) => has(cfg.closeStatuses, i.fields.status && i.fields.status.name)).map((i) => i.key), cfg, hqIds);
  const items = open.map((i) => {
    const f = i.fields; const status = (f.status && f.status.name) || '—';
    const def = (results[i.key] || []).find((v) => /resolution/i.test(String(v.name || ''))); const cyc = def && def.ongoingCycle;
    const rem = cyc && cyc.remainingTime && typeof cyc.remainingTime.millis === 'number' ? cyc.remainingTime.millis : null;
    const last = replies.last[i.key]; const quiet = Boolean(last && last.hq && now - last.at >= cfg.closeDays * DAY);
    return { key: i.key, group: quiet ? 'close' : groupOf(cfg.groups, status), status, priority: priorityOf(f), created: Date.parse(f.created),
      summary: String(f.summary || '').replace(/\[\s*(ABI|[PS]\d)\s*\]\s*[-–]?\s*/gi, '').replace(/\s+/g, ' ').trim() || String(f.summary || ''),
      remMin: rem === null ? null : Math.round(rem / 60000), late: Boolean(cyc && (cyc.breached || (rem !== null && rem < 0))), paused: Boolean(cyc && cyc.paused), slaError: Boolean(errors[i.key]) };
  });
  const rank = (p) => { const n = PRIOS.indexOf(p); return n < 0 ? 99 : n; };
  items.sort((a, b) => (b.late - a.late) || (rank(a.priority) - rank(b.priority)) || (a.created - b.created));
  return { now, items, closeDays: cfg.closeDays, replyErrors: replies.failed, hqPeople: replies.hqPeople, otherPeople: replies.otherPeople };
}

/** Thời gian còn lại của Resolution theo SLA Jira (P3/P4/S2/S3 là giờ hành chính nên chỉ ghi giờ, không đổi ra ngày). */
function remainText(i) {
  if (i.remMin === null) return i.slaError ? 'không đọc được SLA' : i.late ? '🔴 trễ' : 'chưa có hạn';
  const m = Math.abs(i.remMin); const h = Math.floor(m / 60); const t = h >= 10 || !(m % 60) ? `${h}g` : h ? `${h}g${pad(m % 60)}` : `${m}p`;
  return i.late ? `🔴 trễ ${t}` : `${i.paused ? '⏸ ' : ''}còn ${t}`;
}

function buildText(d) {
  const t = vn(d.now);
  const of = (key) => d.items.filter((i) => i.group === key);
  const cut = (v, n) => (v.length > n ? v.slice(0, n - 1).trimEnd() + '…' : v);
  // Cần phản hồi + tracking: kèm hạn Resolution. Nhóm còn lại chỉ mã · tiêu đề (🔴 = đã trễ Resolution)
  const line = (i) => { const timed = i.group === 'reply' || i.group === 'track';
    return `• ${!timed && i.late ? '🔴 ' : ''}${i.key} ${i.priority || '—'} · ${cut(i.summary, 45)}${timed ? ` · ${remainText(i)}` : i.group === 'other' ? ` · ${i.status}` : ''}`; };
  const late = d.items.filter((i) => i.late).length;
  const out = [`📋 TICKET ABI · ${DOW[t.getUTCDay()]} ${dm(d.now)} ${pad(t.getUTCHours())}:${pad(t.getUTCMinutes())}`,
    d.items.length ? `${d.items.length} ticket đang mở${late ? ` · 🔴 ${late} trễ Resolution` : ''}` : 'Không còn ticket nào đang mở 🎉'];
  for (const g of [...GROUPS, { key: 'other', icon: '▫️', title: 'KHÁC' }]) {
    const list = of(g.key); if (!list.length) continue;
    if (g.key === 'reply' || g.key === 'track') list.sort((a, b) => (a.remMin === null) - (b.remMin === null) || a.remMin - b.remMin); // gấp nhất lên trước
    const more = list.slice(MAX_PER_GROUP);
    out.push('', `${g.icon} ${g.title} (${list.length})`, ...list.slice(0, MAX_PER_GROUP).map(line));
    if (more.length) out.push(`• Còn ${more.length}: ${more.map((i) => i.key).join(', ')}`);
  }
  if (d.replyErrors) out.push('', `⚠ ${d.replyErrors} ticket không đọc được phản hồi, có thể thiếu ở mục cần đóng.`);
  return out.join('\n');
}

async function preview() {
  const cfg = await getConfig(); const d = await compute(cfg); const text = buildText(d);
  return { text, messages: zalo.split(text).length, open: d.items.length, hqPeople: d.hqPeople, otherPeople: d.otherPeople, other: [...new Set(d.items.filter((i) => i.group === 'other').map((i) => i.status))] };
}

async function addRun(entry) {
  try { await runStore.mutate((all) => ({ list: [entry, ...(Array.isArray(all) ? all : [])].slice(0, 60), result: {} }), `abi-status-digest: ${entry.ok ? 'đã gửi' : 'lỗi'}`); }
  catch (e) { console.error('[abi-status] không ghi được lịch sử:', e.message); }
}

/** Gửi ngay tới chatIds (nút Gửi thử). */
async function sendNow({ chatIds, by, slot = '' }) {
  const cfg = await getConfig(); const ids = zaloIds(chatIds && chatIds.length ? chatIds : cfg.chatIds);
  const entry = { at: new Date().toISOString(), by, slot, ok: false, sent: 0, total: ids.length, open: null, error: '' };
  try {
    if (!ids.length) throw new Error('Chưa chọn người/nhóm Zalo nhận.');
    if (!zalo.ready()) throw new Error('Server chưa có ZALO_BOT_TOKEN.');
    const d = await compute(cfg); entry.open = d.items.length;
    const z = await zalo.sendText(ids, (slot ? '' : '[THỬ] ') + buildText(d));
    const bad = z.results.filter((r) => !r.ok);
    entry.sent = z.results.length - bad.length; entry.ok = entry.sent > 0; // có nơi nhận được rồi thì không gửi lại, tránh trùng
    if (bad.length) entry.error = `Lỗi ${bad.length}/${z.results.length}: ${bad[0].error}`;
  } catch (e) { entry.error = e.message; }
  await addRun(entry);
  return entry;
}

/** Tới giờ hẹn hôm nay chưa? Trả ngày (YYYY-MM-DD) nếu cần gửi. */
function dueSlot(cfg, runs, now) {
  if (!cfg.enabled || !cfg.chatIds.length) return '';
  const t = vn(now); if (!cfg.days.includes(t.getUTCDay())) return '';
  const m = t.getUTCHours() * 60 + t.getUTCMinutes(); const at = minOf(cfg.time);
  if (m < at || m >= at + CATCH_UP_MIN) return '';
  const day = vnDay(now); const mine = runs.filter((r) => r.slot === day);
  return mine.some((r) => r.ok) || mine.length >= MAX_TRIES ? '' : day;
}

/** Gọi ở mỗi lượt cron 5 phút. */
async function tick(now = Date.now()) {
  lastCronAt = new Date(now).toISOString();
  if (running) return null;
  running = true;
  try {
    const cfg = await getConfig(); if (!cfg.enabled) return null;
    const slot = dueSlot(cfg, await readRuns(), now); if (!slot) return null;
    const r = await sendNow({ by: 'lịch tự động', slot });
    console.log(`[abi-status] ${slot}: ${r.ok ? `đã gửi ${r.sent}/${r.total}` : 'lỗi'} ${r.error}`);
    return r;
  } finally { running = false; }
}

module.exports = { getConfig, saveConfig, readRuns, preview, sendNow, tick, dueSlot, buildText, cronSeenAt: () => lastCronAt };
