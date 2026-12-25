'use strict';
/* Báo cáo Penalty L2 – ABI theo quý (theo skill abi-penalty-l2-tracking + điều khoản ABI_L2_Penalty_Clause_2026.11.27 v2.0).
   - Ticket B = ticket Jira HQ mức P1–P4, không Canceled. Ticket tính vào quý mà ticket được ĐÓNG; chưa đóng → chuyển kỳ.
   - Đạt / Vi phạm: tổng elapsed của SLA "Time to resolution" Jira (giờ làm việc, đã tự dừng khi chờ ABI) ≤ giờ cam kết (goal) của SLA.
   - Breach Resolution = KPI − tỷ lệ đạt (≥ 0); nhóm < 10 ticket được xem là đạt nếu vi phạm ≤ 1.
   - System Stability = lặp lại + kéo theo + miss build (mỗi release 1 lần) + room 1/2 vượt room + P1 do HQSOFT vượt room;
     2 kịch bản: chính thức (đã có căn cứ) và xấu nhất. Bậc thang breach: <4 → 0%, 4–6 → 30%, 7–9 → 60%, ≥10 → 100%.
   - Tiền phạt = Σ(Breach × Tỷ trọng) × Chi phí L2 (30% phí user quý), trần 50% Chi phí L2 (có thể tắt).
   - Phần CS nhập (loại trừ, CR, trách nhiệm P1, phân loại stability, phí user) lưu theo quý ở data/abi-penalty.json.
   - Tính RIÊNG từng dự án ABI DMS / ABI PG (abiProject.js): ticket, room, stability, phí user, quý thứ mấy đều tách.
     Bản lưu: ABI DMS id "2026-Q4" (như trước khi tách), ABI PG id "2026-Q4@PG". */

const { createListStore } = require('./listStore');
const { HOLIDAYS } = require('./ticketDefaults');
const abiProject = require('./abiProject');

const store = createListStore({ repoFilePath: 'data/abi-penalty.json', localFile: 'data/abi-penalty.json' });

const PRIOS = ['P1', 'P2', 'P3', 'P4'];
const SPRIOS = ['S1', 'S2', 'S3', 'S4']; // Service Request: theo dõi Resolution (không có tỷ trọng phạt trong bảng 5.3)
const DEFAULTS = {
  kpi: { P1: 0.95, P2: 0.95, P3: 0.90, P4: 0.90 },
  weight: { P1: 0.25, P2: 0.25, P3: 0.10, P4: 0.10, stability: 0.30 },
  goalH: { P1: 4, P2: 8, P3: 24, P4: 40, S1: 6, S2: 24, S3: 40, S4: 40 }, // chỉ dùng khi Jira không trả giờ cam kết
  smallGroup: 10, smallGroupAllowed: 1, room1: 1, room2: 5, repeatDays: 90, crStableDays: 10,
  l2Rate: 0.30, capRate: 0.50,
  steps: [[0, 0], [4, 0.30], [7, 0.60], [10, 1.0]],
};
const EXCL = ['Trùng ticket', 'Không phải sự cố (spam/thông báo)', 'Điều 1.3 – bên thứ ba/SAP/hạ tầng', 'Điều 1.3 – chờ ABI cho phép triển khai', 'Khác (ghi chú)'];
const CLASS = {
  repeat: 'Lỗi lặp lại (RCA thống nhất)', keotheo: 'Lỗi kéo theo (RCA thống nhất)', missbuild: 'Miss build',
  room1: 'Room 1 – lặp lại chưa có RCA', room2: 'Room 2 – chưa thống nhất RCA / nghi kéo theo',
  new: 'Không đếm – ticket mới thường', workaround: 'Không đếm – workaround chờ fix', excl13: 'Không đếm – Điều 1.3', wait: 'Chờ phân loại',
};

/* ---------- kỳ ---------- */
function quarterOf(key) { // "2026-Q4"
  const m = String(key || '').match(/^(\d{4})-Q([1-4])$/);
  if (!m) return null;
  const y = Number(m[1]); const q = Number(m[2]);
  const start = `${y}-${String((q - 1) * 3 + 1).padStart(2, '0')}-01`;
  const endD = new Date(Date.UTC(y, q * 3, 0));
  return { key, year: y, q, label: `Q${q}/${y}`, start, end: endD.toISOString().slice(0, 10) };
}
function currentQuarterKey(now = new Date(Date.now() + 7 * 3600e3)) { return `${now.getUTCFullYear()}-Q${Math.floor(now.getUTCMonth() / 3) + 1}`; }
function quarterIndexDefault(key) { // Q4/2026 = 1 (chạy thử), tăng mỗi quý
  const qq = quarterOf(key); if (!qq) return 1;
  return Math.max(1, (qq.year - 2026) * 4 + qq.q - 3);
}
const addMonths = (iso, n) => { const d = new Date(`${iso}T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() + n); return d.toISOString().slice(0, 10); };
const day = (s) => String(s || '').slice(0, 10);

function networkDays(a, b) { // số ngày làm việc từ a tới b (gồm 2 đầu), giống NETWORKDAYS của Excel
  if (!a || !b) return null;
  let d = new Date(`${day(a)}T00:00:00Z`); const e = new Date(`${day(b)}T00:00:00Z`);
  const sign = d <= e ? 1 : -1; let n = 0;
  for (let i = 0; i < 800; i++) {
    const w = d.getUTCDay(); const iso = d.toISOString().slice(0, 10);
    if (w >= 1 && w <= 5 && !HOLIDAYS.has(iso)) n++;
    if (d.getTime() === e.getTime()) break;
    d.setUTCDate(d.getUTCDate() + sign);
  }
  return n * sign;
}

/* ---------- đọc ticket Jira (cùng cột với scripts/extract_jira.js của skill) ---------- */
const clean = (s) => String(s == null ? '' : s).replace(/[\t\r\n]+/g, ' ').trim();
const fmtTs = (s) => (s ? String(s).slice(0, 16).replace('T', ' ') : '');
const textOf = (v) => {
  if (v == null) return '';
  if (typeof v === 'string' || typeof v === 'number') return String(v);
  if (v.value) return String(v.value);
  if (v.name) return String(v.name);
  if (v.content) { const out = []; const walk = (n) => { if (!n) return; if (n.text) out.push(n.text); (n.content || []).forEach(walk); }; walk(v); return out.join(' '); }
  return '';
};
/* Nguyên nhân HQ phản hồi: field "Nguyên nhân / Root cause" trên Jira (nếu có) → không có thì lấy comment mới nhất của HQSOFT có chữ "nguyên nhân / root cause / RCA". */
const CAUSE_KW = /nguy[eê]n nh[aâ]n|root ?cause|\brca\b/i;
function causeOf(f, causeField) {
  const fv = causeField ? clean(textOf(f[causeField])) : '';
  if (fv) return { text: fv.slice(0, 600), source: 'field Jira', at: '' };
  const cs = ((f.comment && f.comment.comments) || []).slice().reverse();
  for (const c of cs) {
    const body = clean(textOf(c.body)); const mail = String((c.author && c.author.emailAddress) || '').toLowerCase();
    const name = String((c.author && c.author.displayName) || '');
    if (!CAUSE_KW.test(body)) continue;
    if (mail && !/hqsoft/.test(mail) && !/hqsoft|hq soft/i.test(name)) continue; // chỉ lấy phản hồi của HQSOFT
    const i = body.search(CAUSE_KW);
    return { text: body.slice(Math.max(0, i), i + 600), source: 'comment ' + (name || mail || 'HQSOFT'), at: String(c.created || '').slice(0, 10) };
  }
  return null;
}
/* Phân loại gợi ý từ nguyên nhân HQ (theo bảng phân loại Điều 1.2 / 1.3). */
const CAUSE_RULES = [
  ['excl13', /\bsap\b|h[aạ] t[aầ]ng|server (c[uủ]a )?abi|m[aạ]ng (internet|n[oộ]i b[oộ])|b[eê]n th[uứ] (ba|3)|vendor|viettel|middleware|d[uữ] li[eệ]u (do|t[uừ]|c[uủ]a) (abi|sap|kh)|user (thao t[aá]c|nh[aậ]p)|thao t[aá]c (sai|ch[uư]a [dđ][uú]ng)|c[aấ]u h[iì]nh (c[uủ]a |ph[ií]a )?abi|ngo[aà]i ph[aạ]m vi|kh[oô]ng (ph[aả]i )?l[oỗ]i (c[uủ]a )?(h[eệ] th[oố]ng|hqsoft|ph[aầ]n m[eề]m)|ch[oờ] abi/i],
  ['missbuild', /r[oớ]t build|thi[eế]u build|miss ?build|sai build|deploy (thi[eế]u|sai|nh[aầ]m)|up (thi[eế]u|sai)|source (c[uũ]|ch[uư]a c[aậ]p nh[aậ]t)|ch[uư]a (deploy|c[aậ]p nh[aậ]t b[aả]n)|kh[oô]ng c[oó] rc/i],
  ['repeat', /ch[uư]a (fix|kh[aắ]c ph[uụ]c|x[uử] l[yý]|s[uử]a) (tri[eệ]t [dđ][eể]|h[eế]t)|l[aặ]p l[aạ]i|t[aá]i (di[eễ]n|ph[aá]t|xu[aấ]t hi[eệ]n)|l[oỗ]i c[uũ]/i],
  ['keotheo', /k[eé]o theo|do (b[aả]n|l[aầ]n) (s[uử]a|fix|release|c[aậ]p nh[aậ]t) (tr[uướ][oớ]c|l[aầ]n tr[uướ][oớ]c)|ph[aá]t sinh (sau|t[uừ]) (b[aả]n )?(release|c[aậ]p nh[aậ]t|s[uử]a)|[aả]nh h[uưở][oở]ng (t[uừ]|do) (b[aả]n )?(release|fix)/i],
  ['workaround', /workaround|gi[aả]i ph[aá]p t[aạ]m|x[uử] l[yý] t[aạ]m|t[aạ]m th[oờ]i/i],
];
function classifyCause(text) { if (!text) return ''; for (const [k, re] of CAUSE_RULES) if (re.test(text)) return k; return 'new'; }

function rowFromIssue(i, opts = {}) {
  const f = i.fields || {};
  const t = f.customfield_10120 || {}; const cc = t.completedCycles || []; const on = t.ongoingCycle;
  const goal = ((on || cc[0] || {}).goalDuration || {}).millis;
  const el = cc.reduce((a, c) => a + ((c.elapsedTime || {}).millis || 0), 0) + ((on && on.elapsedTime && on.elapsedTime.millis) || 0);
  const prio = String(f.ticketPriorityDropdown || textOf(f.customfield_11227) || '').trim().toUpperCase();
  return {
    key: i.key, created: fmtTs(f.created), resolved: fmtTs(f.resolutiondate), status: (f.status && f.status.name) || '',
    prio, module: textOf(f.customfield_11228), goalH: goal == null ? null : goal / 3600000, elH: (cc.length || on) ? el / 3600000 : null,
    project: abiProject.projectOf(f.summary), summary: clean(f.summary).slice(0, 160), ss: clean(textOf(f.customfield_11233)), note: clean(textOf(f.customfield_11230)).slice(0, 200),
    assignee: (f.assignee && f.assignee.displayName) || '', hasSla: Boolean(f.customfield_10120),
    cause: causeOf(f, opts.causeField),
  };
}

/* ---------- gợi ý tự động: ticket trùng, ứng viên System Stability ---------- */
const DUP_SUBJ = /^\s*(tr[aả] l[oờ]i|re|fw|fwd|recall|thu h[oồ]i)\s*[:：]/i;
const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/g, 'd')
  .replace(/\b(lan|lần)\s*\d+\b/g, ' ').replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
const STOP = new Set(['loi', 'khi', 'cua', 'tren', 'va', 'cho', 'bi', 'khong', 'the', 'duoc', 'ngay', 'tai', 'trong', 'sfa', 'dms', 'npp', 'kh', 'hien', 'thi', 'van', 'de', 'la', 'co', 'mot', 'cac', 'nhung', 'voi', 'so', 'sai']);
const tokens = (s) => new Set(norm(s).split(' ').filter((w) => w.length >= 3 && !STOP.has(w)));
const sim = (a, b) => { const A = tokens(a); const B = tokens(b); if (A.size < 2 || B.size < 2) return 0; let n = 0; A.forEach((w) => { if (B.has(w)) n++; }); return n < 3 ? 0 : n / Math.min(A.size, B.size); };

function autoDuplicates(rows) { // ticket mới cùng mã SS với ticket tạo trước, hoặc tiêu đề "Trả lời/RE/Recall"
  const out = {}; const bySS = new Map();
  [...rows].sort((a, b) => a.created.localeCompare(b.created)).forEach((r) => {
    const ss = (r.ss.match(/SS-\d+/i) || [])[0];
    if (ss && bySS.has(ss.toUpperCase())) out[r.key] = `tự nhận: cùng ${ss.toUpperCase()} với ${bySS.get(ss.toUpperCase())}`;
    else if (ss) bySS.set(ss.toUpperCase(), r.key);
    if (!out[r.key] && DUP_SUBJ.test(r.summary)) out[r.key] = 'tự nhận: tiêu đề "Trả lời/RE/Recall" (mail trả lời bị tạo thành ticket mới)';
  });
  return out;
}

function autoCandidates(inScope, history, qq) {
  const pool = [...inScope, ...history].filter((r) => r.resolved);
  const out = [];
  for (const r of inScope) {
    const cd = day(r.created); if (cd < qq.start || cd > qq.end) continue;
    let origin = null; let best = 0;
    for (const o of pool) {
      if (o.key === r.key || !o.resolved) continue;
      const od = day(o.resolved); if (od >= cd) continue;
      const days = (new Date(`${cd}T00:00:00Z`) - new Date(`${od}T00:00:00Z`)) / 864e5; if (days > DEFAULTS.repeatDays) continue;
      if (o.module && r.module && o.module !== r.module) continue;
      const s = sim(r.summary, o.summary); if (s > best && s >= 0.7) { best = s; origin = o; }
    }
    const lan = /\bl[aầ]n\s*(th[uứ]\s*)?[2-9]\b/i.test(r.summary);
    const build = /r[oớ]t build|kh[oô]ng c[oó] rc|miss ?build|thi[eế]u build/i.test(`${r.note} ${r.summary}`);
    const why = [lan && 'tiêu đề "Lần 2/3"', origin && `giống ${origin.key} (resolve ${day(origin.resolved)}, ${Math.round(best * 100)}% từ khoá)`, build && 'ghi chú Jira nhắc rớt build / không có RC'].filter(Boolean);
    if (!why.length) continue;
    out.push({
      ticket: r.key, created: cd, priority: r.prio, symptom: r.summary, origin: origin ? origin.key : '', origin_resolved: origin ? day(origin.resolved) : '',
      rca: '', source: 'Tự lọc từ Jira: ' + why.join('; '), official: 'wait', worst: build ? 'missbuild' : 'room1', release: build ? `REL-? (${r.key})` : '', todo: 'Tìm RCA trong mail, chốt phân loại với ABI', auto: true,
    });
  }
  return out;
}

/* ---------- tính toán ---------- */
function computeQuarter(rawRows, history, saved, qq, now = new Date(Date.now() + 7 * 3600e3)) {
  const cfg = { ...DEFAULTS, ...(saved.params || {}) };
  const qIndex = Number(saved.quarterIndex) || quarterIndexDefault(qq.key);
  const roomP1 = qIndex <= 2 ? 2 : 1;
  const fee = Number(saved.fee) || 0;
  const cap = true; // đã chốt: luôn áp dụng trần 50% Chi phí L2
  const ed = saved.tickets || {};
  const dup = autoDuplicates(rawRows);
  const inQ = (d) => d && day(d) >= qq.start && day(d) <= qq.end;

  const tickets = rawRows.map((r) => {
    const e = ed[r.key] || {};
    const goal = r.goalH != null ? r.goalH : cfg.goalH[r.prio];
    const el = r.elH;
    let excl = e.excl === '__none' ? '' : (e.excl || ''); let exclReason = e.exclReason || ''; let exclAuto = false;
    // đã chốt: chỉ tính theo Time to resolution, bỏ ticket Canceled — KHÔNG tự loại ticket trùng (CS vẫn loại tay được)
    const result = !r.resolved ? (el != null && el > goal ? 'Đang xử lý – đã quá hạn' : 'Đang xử lý') : (el == null ? 'Chưa có SLA' : el <= goal ? 'Đạt' : 'Vi phạm');
    const period = !r.resolved ? 'Chưa đóng → chuyển kỳ' : inQ(r.resolved) ? 'Trong kỳ' : 'Ngoài kỳ';
    const crSkip = Boolean(e.crCode && e.crDate && (r.prio === 'P3' || r.prio === 'P4') && networkDays(e.crDate, r.created) <= cfg.crStableDays);
    const countKpi = period === 'Trong kỳ' && !excl && !crSkip && result !== 'Chưa có SLA';
    const p1In = r.prio === 'P1' && !excl && (period === 'Trong kỳ' || inQ(r.created));
    const causeClass = r.cause ? classifyCause(r.cause.text) : '';
    // P1 chưa chốt → gợi ý từ nguyên nhân HQ: Điều 1.3 → N; lỗi lặp / kéo theo / build / lỗi phần mềm → Y
    const p1Set = e.p1Flag === 'Y' || e.p1Flag === 'N' ? e.p1Flag : '';
    const p1Auto = r.prio === 'P1' && !p1Set && causeClass ? (causeClass === 'excl13' ? 'N' : causeClass === 'workaround' ? '' : 'Y') : '';
    const p1Flag = r.prio === 'P1' ? (p1Set || p1Auto || '?') : '';
    return { ...r, goalH: goal, result, period, excl, exclReason, exclAuto, crCode: e.crCode || '', crDate: e.crDate || '', crSkip, countKpi, violation: countKpi && result === 'Vi phạm', p1In, p1Flag, p1Auto: Boolean(p1Auto), causeClass, csNote: e.csNote || '' };
  });

  // 1. Resolution theo mức P
  const res = PRIOS.map((p) => {
    const list = tickets.filter((t) => t.prio === p);
    const k = list.filter((t) => t.countKpi);
    const pass = k.filter((t) => t.result === 'Đạt').length; const fail = k.length - pass;
    const rate = k.length ? pass / k.length : null;
    const small = k.length > 0 && k.length < cfg.smallGroup;
    const smallOk = small && fail <= cfg.smallGroupAllowed;
    const breach = !k.length || smallOk ? 0 : Math.max(0, cfg.kpi[p] - rate);
    return {
      prio: p, count: k.length, pass, fail, rate, kpi: cfg.kpi[p], smallGroup: small ? (smallOk ? 'Có – đạt (≤1 vi phạm)' : 'Có – vẫn vi phạm') : 'Không',
      breach, weight: cfg.weight[p], weighted: breach * cfg.weight[p],
      openCarry: list.filter((t) => t.period === 'Chưa đóng → chuyển kỳ' && !t.excl).length,
      openOverdue: list.filter((t) => t.result === 'Đang xử lý – đã quá hạn' && !t.excl).length,
      excluded: list.filter((t) => t.period === 'Trong kỳ' && !t.countKpi).length,
    };
  });
  const resWeighted = res.reduce((s, r) => s + r.weighted, 0);
  // Service Request S1–S4: theo dõi Resolution theo Time to resolution (không có tỷ trọng phạt)
  const resS = SPRIOS.map((p) => {
    const list = tickets.filter((t) => t.prio === p); const k = list.filter((t) => t.countKpi);
    const pass = k.filter((t) => t.result === 'Đạt').length;
    return { prio: p, count: k.length, pass, fail: k.length - pass, rate: k.length ? pass / k.length : null, openCarry: list.filter((t) => t.period === 'Chưa đóng → chuyển kỳ' && !t.excl).length, openOverdue: list.filter((t) => t.result === 'Đang xử lý – đã quá hạn' && !t.excl).length };
  });
  // bảng giờ cam kết lấy từ SLA "Time to resolution" trên Jira (giá trị phổ biến nhất của từng mức)
  const goals = PRIOS.map((p) => {
    const m = new Map(); rawRows.filter((r) => r.prio === p && r.goalH != null).forEach((r) => { const g = Math.round(r.goalH * 100) / 100; m.set(g, (m.get(g) || 0) + 1); });
    const top = [...m.entries()].sort((a, b) => b[1] - a[1])[0];
    return { prio: p, goalH: top ? top[0] : cfg.goalH[p], fromJira: Boolean(top), tickets: rawRows.filter((r) => r.prio === p).length };
  });

  // 2. System Stability (2 kịch bản)
  const savedSt = Array.isArray(saved.stability) ? saved.stability : null;
  const exclKeys = new Set(tickets.filter((t) => t.excl).map((t) => t.key));
  const auto = autoCandidates(rawRows.filter((r) => !exclKeys.has(r.key) && PRIOS.includes(r.prio)), history.filter((r) => PRIOS.includes(r.prio)), qq);
  let stability;
  // đã lưu danh sách → ứng viên mới tự lọc chỉ là gợi ý (Chờ phân loại ở cả 2 kịch bản) cho tới khi CS xem
  if (savedSt) { const have = new Set(savedSt.map((c) => c.ticket)); stability = [...savedSt, ...auto.filter((c) => !have.has(c.ticket) && !(saved.dismissed || []).includes(c.ticket)).map((c) => ({ ...c, official: 'wait', worst: 'wait', isNew: true }))]; }
  else stability = auto.filter((c) => !(saved.dismissed || []).includes(c.ticket));
  // ticket có nguyên nhân HQ là lặp lại / kéo theo / miss build → thêm vào ứng viên nếu chưa có
  const tByKey = Object.fromEntries(tickets.map((t) => [t.key, t]));
  const haveC = new Set(stability.map((c) => c.ticket));
  tickets.filter((t) => !t.excl && ['repeat', 'keotheo', 'missbuild'].includes(t.causeClass) && inQ(t.created) && !haveC.has(t.key) && !(saved.dismissed || []).includes(t.key))
    .forEach((t) => stability.push({ ticket: t.key, created: day(t.created), priority: t.prio, symptom: t.summary, origin: '', origin_resolved: '', rca: '', source: 'Nguyên nhân HQ phản hồi', official: 'wait', worst: 'wait', release: t.causeClass === 'missbuild' ? `REL-? (${t.key})` : '', todo: 'Đối chiếu RCA với ABI', auto: true, isNew: savedSt ? true : undefined }));
  // áp nguyên nhân HQ: ticket đã đóng mà ABI không phản đối (Điều 1.2: quá 02 ngày làm việc coi như đồng ý) → dùng làm phân loại CHÍNH THỨC nếu CS chưa chốt;
  // kịch bản xấu nhất: nguyên nhân bất lợi (lặp/kéo theo/build) giữ nguyên, nguyên nhân có lợi (Điều 1.3/mới/workaround) vẫn tính Room 2 vì ABI có thể chưa đồng ý
  const DONE = /closed|resolved|done|completed|ho[aà]n t[aấ]t/i;
  stability = stability.map((c) => {
    // đã chốt: System Stability chỉ tính ticket đã RESOLVE (trong quý); ticket chưa resolve chưa đếm
    const t = tByKey[c.ticket];
    const resolvedAt = t ? day(t.resolved) : '';
    const autoIn = t ? (resolvedAt && inQ(resolvedAt) ? 'Y' : 'N') : (inQ(c.created) ? 'Y' : 'N');
    const out = { ...c, resolvedAt, notResolved: Boolean(t && !t.resolved), inPeriod: t && !t.resolved ? 'N' : (c.inPeriod === 'Y' || c.inPeriod === 'N' ? c.inPeriod : autoIn) };
    if (t && t.cause) {
      out.hqCause = t.cause.text; out.hqCauseSource = t.cause.source + (t.cause.at ? ' ' + t.cause.at : ''); out.hqClass = t.causeClass;
      if (!out.rca) out.rca = t.cause.text.slice(0, 300);
      const closedOk = t.resolved && DONE.test(t.status) && networkDays(t.resolved, now.toISOString().slice(0, 10)) > 2;
      if (out.official === 'wait' && closedOk) { out.official = t.causeClass; out.officialByHq = true; }
      if (out.worst === 'wait' || out.isNew || out.auto) { out.worst = ['repeat', 'keotheo', 'missbuild'].includes(t.causeClass) ? t.causeClass : 'room2'; out.worstByHq = true; }
    }
    return out;
  });
  const countScen = (field) => {
    const cnt = { repeat: 0, missbuild: 0, room1: 0, room2: 0 }; const seenRel = new Set(); let r1 = 0; let r2 = 0;
    stability.forEach((c) => {
      c[field + 'Count'] = 0;
      if (c.inPeriod !== 'Y') return;
      const k = c[field];
      if (k === 'repeat' || k === 'keotheo') { cnt.repeat++; c[field + 'Count'] = 1; }
      else if (k === 'missbuild') { const rel = c.release || c.ticket; if (!seenRel.has(rel)) { seenRel.add(rel); cnt.missbuild++; c[field + 'Count'] = 1; } }
      else if (k === 'room1') { r1++; if (r1 > cfg.room1) { cnt.room1++; c[field + 'Count'] = 1; } }
      else if (k === 'room2') { r2++; if (r2 > cfg.room2) { cnt.room2++; c[field + 'Count'] = 1; } }
    });
    return cnt;
  };
  const off = countScen('official'); const worst = countScen('worst');
  const p1Off = tickets.filter((t) => t.p1In && t.p1Flag === 'Y').length;
  const p1Worst = tickets.filter((t) => t.p1In && t.p1Flag !== 'N').length;
  const step = (n) => cfg.steps.reduce((b, [from, v]) => (n >= from ? v : b), 0);
  const stab = (c, p1) => { const p1Over = Math.max(0, p1 - roomP1); const total = c.repeat + c.missbuild + c.room1 + c.room2 + p1Over; const breach = step(total); return { ...c, p1, p1Over, total, breach, weighted: breach * cfg.weight.stability }; };
  const stabOff = stab(off, p1Off); const stabWorst = stab(worst, p1Worst);

  // 3. Tiền phạt
  const l2 = fee * cfg.l2Rate;
  const money = (stw) => { const total = resWeighted + stw; const before = total * l2; const capV = cap ? cfg.capRate * l2 : null; const penalty = cap ? Math.min(before, capV) : before; return { resWeighted, stabWeighted: stw, total, l2, before, cap: capV, penalty, pctFee: fee ? penalty / fee : null }; };
  const penalty = { official: money(stabOff.weighted), worst: money(stabWorst.weighted) };

  // 4. Tracking từng ngày (lũy kế ticket đóng trong quý tới mỗi ngày; stability lấy theo ngày tạo)
  const today = now.toISOString().slice(0, 10); const lastDay = today < qq.end ? today : qq.end;
  const daily = [];
  for (let d = qq.start; d <= lastDay; d = addDays(d, 1)) {
    let w = 0; const per = {};
    PRIOS.forEach((p) => {
      const k = tickets.filter((t) => t.prio === p && t.countKpi && day(t.resolved) <= d);
      const pass = k.filter((t) => t.result === 'Đạt').length; const fail = k.length - pass; const rate = k.length ? pass / k.length : null;
      const ok = !k.length || (k.length < cfg.smallGroup && fail <= cfg.smallGroupAllowed);
      const b = ok ? 0 : Math.max(0, cfg.kpi[p] - rate); w += b * cfg.weight[p]; per[p] = { n: k.length, fail, rate };
    });
    const sOff = stability.filter((c) => c.officialCount && (c.resolvedAt || c.created) <= d).length; const sW = stability.filter((c) => c.worstCount && (c.resolvedAt || c.created) <= d).length;
    const p1o = tickets.filter((t) => t.p1In && t.p1Flag === 'Y' && day(t.created) <= d).length; const p1w = tickets.filter((t) => t.p1In && t.p1Flag !== 'N' && day(t.created) <= d).length;
    const tOff = sOff + Math.max(0, p1o - roomP1); const tW = sW + Math.max(0, p1w - roomP1);
    const pOff = Math.min((w + step(tOff) * cfg.weight.stability) * l2, cap ? cfg.capRate * l2 : Infinity);
    const pW = Math.min((w + step(tW) * cfg.weight.stability) * l2, cap ? cfg.capRate * l2 : Infinity);
    daily.push({ date: d, per, resWeighted: w, stabOff: tOff, stabWorst: tW, penaltyOff: Math.round(pOff), penaltyWorst: Math.round(pW), closed: tickets.filter((t) => t.countKpi && day(t.resolved) === d).length, violated: tickets.filter((t) => t.violation && day(t.resolved) === d).length });
  }

  // 5. Đầu mục cần chốt
  const p1Unknown = tickets.filter((t) => t.p1In && t.p1Flag === '?').map((t) => t.key);
  const autoDup = tickets.filter((t) => t.exclAuto).map((t) => t.key);
  const waiting = stability.filter((c) => c.inPeriod === 'Y' && c.official === 'wait').length;
  const todo = [
    'Giờ cam kết giải quyết P1–P4: điều khoản dẫn Điều 4.5 nhưng không ghi số; đang dùng SLA "Time to resolution" trên Jira (P1 4h, P2 8h, P3 24h, P4 40h giờ làm việc).',
    autoDup.length && `${autoDup.length} ticket được tool tự loại trừ là trùng (cùng mã SS / mail trả lời): ${autoDup.slice(0, 8).join(', ')}${autoDup.length > 8 ? '…' : ''} — cần ABI đồng ý loại khỏi phép tính.`,
    p1Unknown.length && `Trách nhiệm ${p1Unknown.length} ticket P1 đang "?": ${p1Unknown.join(', ')} — chốt do HQSOFT hay thuộc Điều 1.3.`,
    waiting && `${waiting} ứng viên System Stability đang "Chờ phân loại" — cần RCA để chốt; đây là phần làm chênh lệch lớn nhất giữa 2 kịch bản.`,
    cap && 'Trần 50%: ABI chưa đồng ý (mail 20/11) — tắt "Áp dụng trần" để xem kịch bản không trần.',
    !fee && 'Chưa nhập phí dịch vụ hỗ trợ theo user của quý — tiền phạt đang = 0.',
  ].filter(Boolean);

  // các phần đã chốt dùng để tính phạt (popup "Đã chốt")
  const confirmed = {
    params: { fee, feeSource: saved.feeSource || '', quarterIndex: qIndex, roomP1, cap, savedAt: saved.savedAt || null, savedBy: saved.savedBy || '' },
    exclusions: tickets.filter((t) => t.excl && t.period === 'Trong kỳ').map((t) => ({ key: t.key, prio: t.prio, summary: t.summary, excl: t.excl, reason: t.exclReason, by: t.exclAuto ? 'tool tự nhận' : 'CS' })),
    crSkip: tickets.filter((t) => t.crSkip).map((t) => ({ key: t.key, prio: t.prio, summary: t.summary, cr: t.crCode, crDate: t.crDate })),
    p1: tickets.filter((t) => t.p1In && t.p1Flag !== '?').map((t) => ({ key: t.key, summary: t.summary, flag: t.p1Flag, by: t.p1Auto ? 'theo nguyên nhân HQ' : 'CS', cause: t.cause ? t.cause.text.slice(0, 200) : '' })),
    stability: stability.filter((c) => c.inPeriod === 'Y' && c.official !== 'wait').map((c) => ({ ticket: c.ticket, symptom: c.symptom, official: CLASS[c.official], counted: c.officialCount || 0, by: c.officialByHq ? 'theo nguyên nhân HQ' : 'CS', rca: (c.rca || '').slice(0, 200) })),
  };

  // top ticket vi phạm (gồm ticket tồn từ quý trước)
  const topViol = tickets.filter((t) => t.violation && PRIOS.includes(t.prio)).sort((a, b) => (b.elH - b.goalH) - (a.elH - a.goalH)).slice(0, 10)
    .map((t) => ({ key: t.key, prio: t.prio, summary: t.summary, overH: Math.round((t.elH - t.goalH) * 10) / 10, carried: day(t.created) < qq.start }));

  return {
    quarter: qq, quarterIndex: qIndex, roomP1, fee, feeSource: saved.feeSource || '', cap, cfg: { kpi: cfg.kpi, weight: cfg.weight, smallGroup: cfg.smallGroup, room1: cfg.room1, room2: cfg.room2, l2Rate: cfg.l2Rate, capRate: cfg.capRate },
    tickets, res, resS, goals, resWeighted, stability, stabOff, stabWorst, penalty, daily, todo, topViol, confirmed,
    counts: (() => { const P = tickets.filter((t) => PRIOS.includes(t.prio)); return { total: P.length, inKpi: P.filter((t) => t.countKpi).length, open: P.filter((t) => t.period === 'Chưa đóng → chuyển kỳ' && !t.excl).length, excluded: P.filter((t) => t.period === 'Trong kỳ' && !t.countKpi).length, sResolved: tickets.filter((t) => SPRIOS.includes(t.prio) && t.countKpi).length }; })(),
    excl: EXCL, classes: CLASS,
  };
}
function addDays(iso, n) { const d = new Date(`${iso}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }

/* ---------- lưu phần CS nhập theo quý ---------- */
const docId = (key, project) => (project === abiProject.PG ? `${key}@PG` : key);
/* Bản lưu trước khi tách dự án gồm ticket của cả ABI DMS và ABI PG → giữ lại ở `legacy` để ABI PG dùng cho tới khi PG có bản lưu riêng. */
const legacyOf = (doc) => (!doc ? null : doc.legacy || (doc.project ? null : { tickets: doc.tickets || {}, stability: doc.stability, dismissed: doc.dismissed || [] }));
/** Phần CS đã nhập của 1 dự án. projByKey: { 'HQ-1': dự án } theo ticket Jira đang có, để không lẫn ticket của dự án kia. */
async function getSaved(key, project = abiProject.DMS, projByKey = {}) {
  const all = await store.readAll(); const list = Array.isArray(all) ? all : [];
  const own = list.find((x) => x.id === docId(key, project));
  const old = own || project !== abiProject.PG ? null : legacyOf(list.find((x) => x.id === key));
  const src = own || old; if (!src) return { id: docId(key, project) };
  const mine = (k) => (own ? !projByKey[k] || projByKey[k] === project : projByKey[k] === project);
  const stability = Array.isArray(src.stability) ? src.stability.filter((c) => mine(c.ticket)) : undefined;
  return {
    ...(own || { id: docId(key, project) }), // phí user + quý thứ mấy KHÔNG lấy từ bản cũ vì mỗi dự án 1 phí
    tickets: Object.fromEntries(Object.entries(src.tickets || {}).filter(([k]) => mine(k))),
    stability: own || (stability && stability.length) ? stability : undefined,
    dismissed: (src.dismissed || []).filter(mine),
  };
}
const s = (v, n) => String(v == null ? '' : v).slice(0, n);
async function save(key, input, by) {
  const qq = quarterOf(key); if (!qq) throw new Error('Quý không hợp lệ.');
  const i = input || {};
  const project = i.project || abiProject.DMS; if (!abiProject.isAbiJira(project)) throw new Error('Dự án không hợp lệ.');
  const id = docId(key, project);
  const tickets = {};
  Object.entries(i.tickets || {}).slice(0, 2000).forEach(([k, e]) => {
    if (!/^[A-Z]+-\d+$/.test(k)) return;
    const v = { excl: e.excl === '__none' || EXCL.includes(e.excl) ? e.excl : '', exclReason: s(e.exclReason, 300), p1Flag: ['Y', 'N', '?'].includes(e.p1Flag) ? e.p1Flag : '', crCode: s(e.crCode, 40), crDate: /^\d{4}-\d{2}-\d{2}$/.test(e.crDate || '') ? e.crDate : '', csNote: s(e.csNote, 500) };
    if (Object.values(v).some(Boolean)) tickets[k] = v;
  });
  const okClass = (c) => (CLASS[c] ? c : 'wait');
  const stability = (Array.isArray(i.stability) ? i.stability : []).slice(0, 200).map((c) => ({
    ticket: s(c.ticket, 20), created: /^\d{4}-\d{2}-\d{2}$/.test(c.created || '') ? c.created : '', priority: s(c.priority, 4), symptom: s(c.symptom, 300),
    origin: s(c.origin, 60), origin_resolved: /^\d{4}-\d{2}-\d{2}$/.test(c.origin_resolved || '') ? c.origin_resolved : '', rca: s(c.rca, 800), source: s(c.source, 300),
    official: okClass(c.official), worst: okClass(c.worst), release: s(c.release, 60), todo: s(c.todo, 300), inPeriod: ['Y', 'N'].includes(c.inPeriod) ? c.inPeriod : '',
  })).filter((c) => c.ticket);
  const doc = {
    id, project, fee: Math.max(0, Math.round(Number(i.fee) || 0)), feeSource: s(i.feeSource, 300), quarterIndex: Math.max(1, Math.min(40, Math.round(Number(i.quarterIndex) || quarterIndexDefault(key)))),
    cap: i.cap !== false, tickets, stability, dismissed: (Array.isArray(i.dismissed) ? i.dismissed : []).map((x) => s(x, 20)).slice(0, 300),
    savedAt: new Date().toISOString(), savedBy: by || '',
  };
  await store.mutate((all) => {
    const list = Array.isArray(all) ? all : [];
    const legacy = project === abiProject.DMS ? legacyOf(list.find((x) => x.id === id)) : null;
    return { list: [legacy ? { ...doc, legacy } : doc, ...list.filter((x) => x.id !== id)], result: {} };
  }, `abi-penalty: lưu ${abiProject.labelOf(project)} ${qq.label}`);
  return doc;
}

module.exports = { quarterOf, currentQuarterKey, quarterIndexDefault, rowFromIssue, computeQuarter, getSaved, save, networkDays, DEFAULTS, EXCL, CLASS, PRIOS };
