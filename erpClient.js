// Client goi ERPNext (Frappe). Hai cach xac thuc:
//  1) Dang nhap email/mat khau (ERP_USER/ERP_PASS) -> tao PHIEN dang nhap. Neu ERP chi cho 1 phien moi nguoi dung
//     (System Settings > Deny Multiple Sessions) thi moi lan tool dang nhap se lam tai khoan do bi DANG XUAT o trinh duyet.
//  2) API key/secret (ERP_API_KEY/ERP_API_SECRET) -> header "Authorization: token key:secret", KHONG tao phien dang nhap
//     nen khong lam ai bi dang xuat. Uu tien dung cach nay neu co the (key tao trong ERP: User > API Access > Generate Keys).

const relay = require('./erpRelay'); // có ERP_RELAY_KEY: gọi ERP qua máy đang bật VPN
const fetch = relay.enabled() ? relay.relayFetch : require('./netFetch')('ERP'); // báo rõ hệ thống nào mất kết nối thay cho "fetch failed"
const ERP_BASE_URL = (process.env.ERP_BASE_URL || '').replace(/\/+$/, '');
const ERP_USER = process.env.ERP_USER || '';
const ERP_PASS = (process.env.ERP_PASS || '').replace(/[\r\n]+$/, ''); // bỏ xuống dòng dính theo khi dán vào Render
const ERP_LDAP_PASS = (process.env.ERP_LDAP_PASS || '').replace(/[\r\n]+$/, ''); // mật khẩu LDAP nếu khác ERP_PASS
const HAS_LOGIN = Boolean(ERP_USER && (ERP_PASS || ERP_LDAP_PASS));
const ERP_API_KEY = (process.env.ERP_API_KEY || '').trim();
const ERP_API_SECRET = (process.env.ERP_API_SECRET || '').trim();
const TOKEN_AUTH = Boolean(ERP_API_KEY && ERP_API_SECRET);
console.log(TOKEN_AUTH
  ? '[erp] Xác thực ERP bằng API key/secret (không tạo phiên đăng nhập, không làm ai bị đăng xuất)'
  : '[erp] Xác thực ERP bằng đăng nhập ERP_USER (tạo phiên — nếu ERP chỉ cho 1 phiên/người dùng, tài khoản này sẽ bị đăng xuất ở trình duyệt mỗi lần tool đăng nhập; nên dùng ERP_API_KEY/ERP_API_SECRET)');

let cachedCookie = null;
let loginPromise = null;

function assertConfigured() {
  if (!ERP_BASE_URL || !(TOKEN_AUTH || HAS_LOGIN)) {
    const err = new Error(
      'Chưa cấu hình ERP_BASE_URL và ERP_API_KEY/ERP_API_SECRET (hoặc ERP_USER/ERP_PASS) trên server (xem docker-compose.yml).'
    );
    err.code = 'NOT_CONFIGURED';
    throw err;
  }
}

/* Kiểu đăng nhập ERP_USER/ERP_PASS (ERP_LOGIN_MODE):
   auto (mặc định) = thử đăng nhập thường, ERP từ chối thì thử LDAP; ldap = chỉ LDAP (nút "Login with LDAP"); password = chỉ đăng nhập thường.
   ERP_LDAP_USER: tên đăng nhập LDAP nếu khác ERP_USER (ERP_USER vẫn là email tài khoản trên ERP). ERP_LDAP_PASS: mật khẩu LDAP nếu khác ERP_PASS. */
const LOGIN_MODE = ['ldap', 'password'].includes((process.env.ERP_LOGIN_MODE || '').trim().toLowerCase()) ? process.env.ERP_LOGIN_MODE.trim().toLowerCase() : 'auto';
const ERP_LDAP_USER = (process.env.ERP_LDAP_USER || '').trim() || ERP_USER;
const LOGIN_KINDS = {
  password: { label: 'thường', method: 'login', usr: ERP_USER, pwd: ERP_PASS, passVar: 'ERP_PASS' },
  ldap: { label: 'LDAP', method: 'frappe.integrations.doctype.ldap_settings.ldap_settings.login', usr: ERP_LDAP_USER, pwd: ERP_LDAP_PASS || ERP_PASS, passVar: ERP_LDAP_PASS ? 'ERP_LDAP_PASS' : 'ERP_PASS' },
};
/** Dấu hiệu mật khẩu trên Render bị nhập lệch (không ghi ra mật khẩu). */
function passHints(k) {
  const p = k.pwd; const h = [];
  if (!p) return `chưa đặt ${k.passVar}`;
  if (/^\s|\s$/.test(p)) h.push('có dấu cách ở đầu/cuối');
  if (/^(["'`]).*\1$/.test(p)) h.push('đang bọc trong dấu nháy');
  if (/[^\x20-\x7e]/.test(p)) h.push('có chữ có dấu / ký tự ẩn (bộ gõ tiếng Việt?)');
  if (p === ERP_USER || p === ERP_LDAP_USER) h.push('trùng với tên đăng nhập');
  return h.length ? `${k.passVar} ${h.join(', ')}` : '';
}
let loginBlock = null; // { until, err }: ERP vừa từ chối tài khoản → nghỉ 10 phút, tránh thử sai liên tục làm khoá tài khoản LDAP
let goodLoginKind = null; // kiểu đã đăng nhập được → lần sau dùng luôn, không thử lại kiểu bị từ chối

/** Đăng nhập ERP theo 1 kiểu, trả về chuỗi cookie phiên. */
async function loginRequest(kind) {
  const k = LOGIN_KINDS[kind];
  const res = await fetch(`${ERP_BASE_URL}/api/method/${k.method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({ usr: k.usr, pwd: k.pwd }).toString(),
  });
  const text = await res.text().catch(() => '');

  if (!res.ok) {
    let why = ''; try { why = extractFrappeError(text); } catch (_) { /* không đọc được lý do */ }
    const err = new Error(`Đăng nhập ERP kiểu ${k.label} thất bại cho "${k.usr}" (HTTP ${res.status})${why ? ': ' + String(why).slice(0, 200) : ''}`);
    err.code = 'LOGIN_FAILED';
    err.rejected = res.status >= 400 && res.status < 500 && res.status !== 429; // ERP từ chối (không phải ERP lỗi / quá tải)
    throw err;
  }

  const cookie = getSetCookies(res).map((c) => c.split(';')[0]).join('; ');
  if (!/(^|; )sid=(?!Guest(;|$))[^;]+/.test(cookie)) { // không có phiên thật (vd ERP đòi mã xác thực 2 lớp)
    const otp = /"verification"|"tmp_id"/.test(text);
    const err = new Error(otp ? `ERP yêu cầu mã xác thực 2 lớp cho "${k.usr}" nên tool không tự đăng nhập được — dùng ERP_API_KEY/ERP_API_SECRET.` : `Đăng nhập ERP kiểu ${k.label} không trả về phiên — kiểm tra lại ERP_BASE_URL.`);
    err.code = 'NO_COOKIE';
    throw err;
  }
  return cookie;
}

async function erpLogin() {
  assertConfigured();
  if (loginBlock && Date.now() < loginBlock.until) throw loginBlock.err;
  const kinds = LOGIN_MODE !== 'auto' ? [LOGIN_MODE] : goodLoginKind ? [goodLoginKind] : ['password', 'ldap'].filter((x) => LOGIN_KINDS[x].pwd);
  const errors = [];
  for (const kind of kinds) {
    try {
      console.log(`[erp] Đăng nhập ERP kiểu ${LOGIN_KINDS[kind].label} bằng ${LOGIN_KINDS[kind].usr} (tạo phiên mới)`);
      cachedCookie = await loginRequest(kind);
      goodLoginKind = kind;
      return cachedCookie;
    } catch (e) {
      errors.push(e); console.warn(`[erp] ${e.message}`);
      if (e.rejected && goodLoginKind === kind) goodLoginKind = null; // ERP vừa đổi kiểu đăng nhập → lần sau thử lại cả 2
      if (!e.rejected) break;
    }
  }
  const err = new Error(errors.map((e) => e.message).join(' · ')); err.code = errors[errors.length - 1].code;
  if (errors.every((e) => e.rejected) && !(LOGIN_MODE === 'auto' && kinds.length === 1)) {
    const used = kinds.map((x) => LOGIN_KINDS[x]);
    const hint = [...new Set(used.map(passHints).filter(Boolean))].join(' · ');
    used.forEach((k) => console.warn(`[erp] Kiểm tra cấu hình: kiểu ${k.label} dùng ${k.passVar} dài ${k.pwd.length} ký tự${passHints(k) ? ' · ' + passHints(k) : ', không thấy dấu cách / dấu nháy / ký tự lạ'}`));
    err.message += (hint ? ` · ⚠ ${hint}` : '') + ' — tool tạm ngưng đăng nhập 10 phút để không làm khoá tài khoản; sửa ERP_USER / ERP_PASS (LDAP: ERP_LDAP_USER / ERP_LDAP_PASS) trên Render thì có hiệu lực ngay.';
    loginBlock = { until: Date.now() + 10 * 60 * 1000, err };
  }
  throw err;
}

function ensureLoggedIn() {
  if (TOKEN_AUTH) return Promise.resolve(null); // dùng API key/secret, không cần phiên
  if (cachedCookie) return Promise.resolve(cachedCookie);
  if (!loginPromise) {
    loginPromise = erpLogin().finally(() => {
      loginPromise = null;
    });
  }
  return loginPromise;
}

/** Header xác thực: API token cho tài khoản mặc định (nếu cấu hình), ngược lại cookie phiên của ngữ cảnh. */
async function authHeaders(ctx) {
  if (TOKEN_AUTH && ctx === defaultCtx) return { Authorization: `token ${ERP_API_KEY}:${ERP_API_SECRET}` };
  return { Cookie: await ctx.cookie() };
}
const isTokenCtx = (ctx) => TOKEN_AUTH && ctx === defaultCtx;

async function erpFetch(pathWithQuery, { retry = true } = {}) {
  assertConfigured();
  await ensureLoggedIn();

  const res = await fetch(`${ERP_BASE_URL}${pathWithQuery}`, {
    headers: { ...(await authHeaders(defaultCtx)), Accept: 'application/json' },
  });

  if ((res.status === 401 || res.status === 403) && retry && !TOKEN_AUTH) {
    cachedCookie = null;
    await ensureLoggedIn();
    return erpFetch(pathWithQuery, { retry: false });
  }

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    const err = new Error(`ERP API lỗi HTTP ${res.status}${TOKEN_AUTH && (res.status === 401 || res.status === 403) ? ' (ERP từ chối API key/secret hoặc tài khoản của key thiếu quyền)' : ''}: ${text.slice(0, 300)}`);
    err.code = 'ERP_HTTP_ERROR';
    err.status = res.status;
    throw err;
  }

  return res.json();
}

/**
 * Lay danh sach ticket theo doctype "Ticket".
 * projects: string | string[] -> loc theo project (operator "=" neu 1 gia tri, "in" neu nhieu)
 * statuses: string | (string|null)[] -> loc theo status, ho tro ca gia tri null (chua co status)
 * openingFrom/openingTo: 'YYYY-MM-DD' -> loc theo opening_date ngay tren ERP (tranh bi cat bot
 *   du lieu khi project co qua limit_page_length ticket va API khong sap xep theo ngay).
 * modifiedFrom/modifiedTo: 'YYYY-MM-DD' -> loc theo modified (lan cap nhat gan nhat), dung de
 *   lay danh sach ticket co thao tac/cap nhat trong 1 khoang ngay (vd de gen "Thuc hien trong tuan").
 */
async function fetchTickets({ projects, statuses, limit = 2000, openingFrom, openingTo, modifiedFrom, modifiedTo } = {}) {
  const filters = [];

  const projList = normalizeList(projects);
  if (projList.length === 1) filters.push(['project', '=', projList[0]]);
  else if (projList.length > 1) filters.push(['project', 'in', projList]);

  const statusList = normalizeList(statuses, { keepNull: true });
  if (statusList.length === 1 && statusList[0] !== null) filters.push(['status', '=', statusList[0]]);
  else if (statusList.length > 1) filters.push(['status', 'in', statusList]);

  if (openingFrom) filters.push(['opening_date', '>=', `${openingFrom} 00:00:00`]);
  if (openingTo) filters.push(['opening_date', '<=', `${openingTo} 23:59:59`]);
  if (modifiedFrom) filters.push(['modified', '>=', `${modifiedFrom} 00:00:00`]);
  if (modifiedTo) filters.push(['modified', '<=', `${modifiedTo} 23:59:59`]);

  const qs = new URLSearchParams();
  qs.set('filters', JSON.stringify(filters));
  qs.set('fields', JSON.stringify(['*']));
  qs.set('limit_page_length', String(limit));
  qs.set('order_by', modifiedFrom || modifiedTo ? 'modified desc' : 'opening_date desc');

  return erpFetch(`/api/resource/Ticket?${qs.toString()}`);
}

function normalizeList(value, { keepNull = false } = {}) {
  if (value === undefined || value === null) return [];
  const arr = Array.isArray(value) ? value : [value];
  return arr
    .map((v) => (v === 'null' || v === null ? (keepNull ? null : undefined) : v))
    .filter((v) => v !== undefined && v !== '');
}

/**
 * Lay danh sach du an (doctype "Project"), loc theo project_type neu co.
 * Dung cho combobox chon du an o cac man hinh loc theo project (vd Timesheet).
 */
async function fetchProjects({ project_type, project_owner, limit = 500 } = {}) {
  const filters = [];
  if (project_type) filters.push(['project_type', '=', project_type]);

  const ownerList = normalizeList(project_owner);
  if (ownerList.length === 1) filters.push(['project_owner', '=', ownerList[0]]);
  else if (ownerList.length > 1) filters.push(['project_owner', 'in', ownerList]);

  const qs = new URLSearchParams();
  qs.set('filters', JSON.stringify(filters));
  qs.set('fields', JSON.stringify(['name', 'project_name', 'status', 'project_type', 'project_owner']));
  qs.set('limit_page_length', String(limit));
  qs.set('order_by', 'project_name asc');

  return erpFetch(`/api/resource/Project?${qs.toString()}`);
}

/**
 * Chay Query Report "Detail Timesheet Report" truc tiep tren ERP (khong can
 * export file .xlsx thu cong). Query Report khac doctype thuong nen phai goi
 * qua endpoint frappe.desk.query_report.run, khong phai /api/resource.
 */
async function fetchTimesheetReport({ from_date, to_date, project } = {}) {
  const filters = {};
  if (from_date) filters.from_date = from_date;
  if (to_date) filters.to_date = to_date;
  if (project) filters.project = project;

  const qs = new URLSearchParams();
  qs.set('report_name', 'Detail Timesheet Report');
  qs.set('filters', JSON.stringify(filters));
  qs.set('ignore_prepared_report', '1');

  return erpFetch(`/api/method/frappe.desk.query_report.run?${qs.toString()}`);
}

/** Log thay đổi (DocType Version) của Ticket trong khoảng ngày — dùng dò ticket chuyển Closed → mở lại, và dựng lại trạng thái tại 1 ngày. Cần quyền đọc Version.
    docnames: chỉ lấy log của các ticket này (chia lô để URL không quá dài). */
async function fetchVersions({ from, to, docnames, maxRows = 20000 } = {}) {
  const base = [['ref_doctype', '=', 'Ticket']];
  if (from) base.push(['creation', '>=', `${from} 00:00:00`]);
  if (to) base.push(['creation', '<=', `${to} 23:59:59`]);
  const page = 1000; const all = [];
  const run = async (filters) => {
    for (let start = 0; start < maxRows; start += page) {
      const qs = new URLSearchParams();
      qs.set('filters', JSON.stringify(filters));
      qs.set('fields', JSON.stringify(['docname', 'data', 'creation', 'owner']));
      qs.set('order_by', 'creation asc');
      qs.set('limit_page_length', String(page));
      qs.set('limit_start', String(start));
      const r = await erpFetch(`/api/resource/Version?${qs.toString()}`);
      const rows = r.data || [];
      all.push(...rows);
      if (rows.length < page) break;
    }
  };
  if (Array.isArray(docnames)) {
    const list = [...new Set(docnames)].filter(Boolean);
    for (let i = 0; i < list.length; i += 80) await run(base.concat([['docname', 'in', list.slice(i, i + 80)]]));
  } else await run(base);
  return all;
}

/** Dự phòng khi tài khoản API không được đọc DocType Version (HTTP 403): lấy log thay đổi qua form của từng ticket
    (frappe.desk.form.load.getdoc → docinfo.versions, chỉ cần quyền đọc Ticket). Chạy song song có giới hạn; cache theo ticket + modified. */
const docinfoVersionCache = new Map();
async function fetchVersionsViaDocinfo(tickets, { from, concurrency = 8 } = {}) {
  const list = (tickets || []).filter((t) => t && t.name);
  const out = []; let failed = 0; let firstErr = '';
  let i = 0;
  const worker = async () => {
    while (i < list.length) {
      const t = list[i++]; const key = `${t.name}|${t.modified || ''}`;
      try {
        let vs = docinfoVersionCache.get(key);
        if (!vs) {
          const r = await erpFetch(`/api/method/frappe.desk.form.load.getdoc?doctype=Ticket&name=${encodeURIComponent(t.name)}`);
          vs = ((r.docinfo || {}).versions || []).map((v) => ({ docname: t.name, data: v.data, creation: v.creation, owner: v.owner }));
          docinfoVersionCache.set(key, vs);
          if (docinfoVersionCache.size > 20000) docinfoVersionCache.delete(docinfoVersionCache.keys().next().value);
        }
        out.push(...vs.filter((v) => !from || String(v.creation || '') >= `${from} 00:00:00`));
      } catch (e) { failed++; if (!firstErr) firstErr = e.message; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, list.length) }, worker));
  if (failed && failed === list.length) throw new Error(`Không đọc được lịch sử ticket qua form (${failed} ticket): ${firstErr}`);
  return { versions: out, failed, checked: list.length };
}

/** Lịch sử giao việc của ticket (DocType ToDo, bỏ ToDo đã huỷ): { tênTicket: [email người được giao] }. Dùng khi ticket đã đóng nên _assign đã bị xoá. */
async function fetchTodoAssignees(names, { activeOnly = false, lastOnly = false } = {}) { // activeOnly: chỉ ToDo đang mở (người đang được giao) · lastOnly: chỉ người được giao GẦN NHẤT (ToDo chưa huỷ mới nhất)
  const out = {}; const list = [...new Set(names)].filter(Boolean);
  for (let i = 0; i < list.length; i += 80) {
    const qs = new URLSearchParams();
    qs.set('filters', JSON.stringify([['reference_type', '=', 'Ticket'], ['reference_name', 'in', list.slice(i, i + 80)], activeOnly ? ['status', '=', 'Open'] : ['status', '!=', 'Cancelled']]));
    qs.set('fields', JSON.stringify(['reference_name', 'allocated_to', 'status', 'creation']));
    qs.set('order_by', 'creation desc');
    qs.set('limit_page_length', '2000');
    const r = await erpFetch(`/api/resource/ToDo?${qs.toString()}`);
    for (const t of r.data || []) {
      if (!t.allocated_to) continue;
      if (lastOnly && out[t.reference_name]) continue; // đã có người mới hơn
      (out[t.reference_name] = out[t.reference_name] || []).push(String(t.allocated_to).trim().toLowerCase());
    }
  }
  for (const k of Object.keys(out)) out[k] = [...new Set(out[k])];
  return out;
}

/** Các lần giao việc (DocType ToDo, bỏ ToDo đã huỷ) của Ticket được TẠO trong khoảng ngày — dùng cho Báo Cáo Effort (đếm ticket được assign). */
async function fetchTodos({ from, to, maxRows = 30000 } = {}) {
  const filters = [['reference_type', '=', 'Ticket'], ['status', '!=', 'Cancelled']];
  if (from) filters.push(['creation', '>=', `${from} 00:00:00`]);
  if (to) filters.push(['creation', '<=', `${to} 23:59:59`]);
  const page = 1000; const all = [];
  for (let start = 0; start < maxRows; start += page) {
    const qs = new URLSearchParams();
    qs.set('filters', JSON.stringify(filters));
    qs.set('fields', JSON.stringify(['reference_name', 'allocated_to', 'creation', 'status']));
    qs.set('order_by', 'creation asc');
    qs.set('limit_page_length', String(page));
    qs.set('limit_start', String(start));
    const r = await erpFetch(`/api/resource/ToDo?${qs.toString()}`);
    const rows = r.data || [];
    all.push(...rows);
    if (rows.length < page) break;
  }
  return all;
}

/** Lấy ticket theo danh sách mã (chia lô để URL không quá dài). */
async function fetchTicketsByNames(names) {
  const out = []; const list = [...new Set(names)].filter(Boolean);
  for (let i = 0; i < list.length; i += 80) {
    const qs = new URLSearchParams();
    qs.set('filters', JSON.stringify([['name', 'in', list.slice(i, i + 80)]]));
    qs.set('fields', JSON.stringify(['*']));
    qs.set('limit_page_length', '200');
    const r = await erpFetch(`/api/resource/Ticket?${qs.toString()}`);
    out.push(...(r.data || []));
  }
  return out;
}

/* ===================== GHI DỮ LIỆU (tạo ticket) ===================== */
let cachedCsrf = null;

const defaultCtx = {
  label: ERP_USER || 'API key',
  async cookie() { await ensureLoggedIn(); return cachedCookie || ''; },
  get csrf() { return cachedCsrf; },
  set csrf(v) { cachedCsrf = v; },
  reset() { cachedCookie = null; cachedCsrf = null; },
};

/** Ngữ cảnh cho phiên impersonate (người tạo thay mặt): chỉ giữ cookie phiên, KHÔNG giữ mật khẩu. */
function makeCookieCtx(user, cookie) {
  const st = { cookie, csrf: null, expired: false };
  return {
    label: user,
    async cookie() {
      if (st.expired) {
        const err = new Error(`Phiên ERP của "${user}" đã hết hạn — hãy đăng nhập lại tài khoản ERP.`);
        err.code = 'SESSION_EXPIRED';
        throw err;
      }
      return st.cookie;
    },
    get csrf() { return st.csrf; },
    set csrf(v) { st.csrf = v; },
    reset() { st.expired = true; st.cookie = null; st.csrf = null; },
  };
}

async function fetchCsrfToken(ctx) {
  if (isTokenCtx(ctx)) return null; // xác thực bằng API token thì ERP không đòi CSRF
  // Frappe nhúng csrf_token trong trang /app khi dùng phiên đăng nhập bằng cookie.
  const res = await fetch(`${ERP_BASE_URL}/app`, { headers: { Cookie: await ctx.cookie(), Accept: 'text/html' } });
  const html = await res.text();
  const m = html.match(/csrf_token\s*[=:]\s*["']([^"']+)["']/);
  ctx.csrf = m ? m[1] : null;
  return ctx.csrf;
}

async function erpPost(pathname, body, { ctx = defaultCtx, retry = true, csrfTried = false, method = 'POST' } = {}) {
  assertConfigured();
  const headers = { ...(await authHeaders(ctx)), Accept: 'application/json', 'Content-Type': 'application/json' };
  if (ctx.csrf && !isTokenCtx(ctx)) headers['X-Frappe-CSRF-Token'] = ctx.csrf;

  const res = await fetch(`${ERP_BASE_URL}${pathname}`, { method, headers, body: JSON.stringify(body) });

  if (res.status === 401 && retry && !isTokenCtx(ctx)) {
    ctx.reset();
    return erpPost(pathname, body, { ctx, retry: false, csrfTried, method });
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    if (!csrfTried && !isTokenCtx(ctx) && /csrf/i.test(text)) {
      await fetchCsrfToken(ctx);
      return erpPost(pathname, body, { ctx, retry, csrfTried: true, method });
    }
    const err = new Error(`ERP API lỗi HTTP ${res.status} (người tạo: ${ctx.label}): ${extractFrappeError(text)}`);
    err.code = 'ERP_HTTP_ERROR';
    err.status = res.status;
    throw err;
  }
  return res.json();
}

// Frappe trả lỗi trong _server_messages (chuỗi JSON lồng nhau) hoặc exception.
function extractFrappeError(text) {
  try {
    const j = JSON.parse(text);
    if (j._server_messages) {
      const msgs = JSON.parse(j._server_messages).map((m) => {
        try { return JSON.parse(m).message; } catch (_) { return m; }
      });
      return msgs.join(' | ').replace(/<[^>]+>/g, '').slice(0, 400);
    }
    if (j.exception) return String(j.exception).slice(0, 400);
  } catch (_) { /* không phải JSON */ }
  return String(text).slice(0, 300);
}

const LAYOUT_TYPES = new Set(['Section Break', 'Column Break', 'Tab Break', 'HTML', 'Button', 'Heading', 'Fold']);
let metaCache = { at: 0, data: null };

/* Bản chụp form Ticket (erp-ticket-form.json): dùng khi không kết nối được ERP, để trang Tạo Ticket vẫn soạn được và mở
   form điền sẵn trên ERP. Sau 1 lần lỗi, 3 phút tiếp theo dùng luôn bản chụp, không bắt người dùng chờ ERP báo lỗi lại. */
let formSnapshot; let offlineUntil = 0;
function getFormSnapshot() {
  if (formSnapshot === undefined) {
    try { formSnapshot = JSON.parse(require('fs').readFileSync(require('path').join(__dirname, 'erp-ticket-form.json'), 'utf8')); }
    catch (e) { console.error('[erp/meta] không đọc được erp-ticket-form.json:', e.message); formSnapshot = null; }
  }
  return formSnapshot;
}
function withTimeout(p, ms) {
  let t;
  return Promise.race([p, new Promise((_, no) => { t = setTimeout(() => no(new Error(`ERP không trả lời sau ${ms / 1000} giây`)), ms); })]).finally(() => clearTimeout(t));
}
/** Cấu trúc form Ticket từ ERP (có đệm); không lấy được thì trả bản chụp kèm offline: true + lý do. */
async function getTicketMeta() {
  if (metaCache.data && CACHE_MS > 0 && Date.now() - metaCache.at < CACHE_MS) return metaCache.data;
  const snap = getFormSnapshot();
  const offline = (why) => ({ fields: snap.fields, children: snap.children, offline: true, offlineReason: why });
  if (snap && Date.now() < offlineUntil) return offline('ERP vừa báo lỗi, tool sẽ thử lại sau ít phút');
  try { return await withTimeout(loadTicketMeta(), 15000); }
  catch (e) {
    if (!snap) throw e;
    console.warn('[erp/meta] dùng bản chụp form Ticket vì:', e.message);
    offlineUntil = Date.now() + 3 * 60 * 1000;
    return offline(e.message);
  }
}
async function loadTicketMeta() {
  const raw = await erpFetch('/api/method/frappe.desk.form.load.getdoctype?doctype=Ticket&with_parent=1');
  const docs = raw.docs || [];
  const simplify = (d) => (d.fields || [])
    .filter((f) => !LAYOUT_TYPES.has(f.fieldtype))
    .map((f) => ({
      fieldname: f.fieldname, label: f.label || '', fieldtype: f.fieldtype, options: f.options || '',
      reqd: f.reqd ? 1 : 0, read_only: f.read_only ? 1 : 0, hidden: f.hidden ? 1 : 0, default: f.default || '', fetch_from: f.fetch_from || '',
    }));
  const main = docs.find((d) => d.name === 'Ticket');
  if (!main) throw new Error('Không đọc được cấu trúc DocType Ticket từ ERP (kiểm tra quyền của ERP_USER).');
  const children = {};
  docs.filter((d) => d.name !== 'Ticket').forEach((d) => { children[d.name] = simplify(d); });
  // Một số bản ERP không trả kèm DocType con -> tự lấy riêng (cần cho Products: Table MultiSelect).
  const mainFields = simplify(main);
  for (const f of mainFields) {
    if ((f.fieldtype === 'Table MultiSelect' || f.fieldtype === 'Table') && f.options && !children[f.options]) {
      try {
        const sub = await erpFetch(`/api/method/frappe.desk.form.load.getdoctype?doctype=${encodeURIComponent(f.options)}`);
        const d = (sub.docs || []).find((x) => x.name === f.options);
        if (d) children[f.options] = simplify(d);
      } catch (e) {
        console.error(`[erp/meta] không lấy được DocType con ${f.options}:`, e.message);
      }
    }
  }
  metaCache = { at: Date.now(), data: { fields: mainFields, children } };
  persistCache();
  return metaCache.data;
}

let masterCache = { at: 0, data: null };
/** Danh sách giá trị master của các trường chọn trên form Ticket, lấy trực tiếp từ ERP (cache 10 phút). */
async function getMasterLists() {
  if (masterCache.data && Date.now() - masterCache.at < 10 * 60 * 1000) return masterCache.data;
  const meta = await getTicketMeta();
  const WANT = [['request_type', 'Request Type'], ['internal_request_type', 'Internal Request Type'], ['region', 'Region'], ['contact_role', 'Contact Role'], ['products', 'Products']];
  const out = {};
  for (const [key, label] of WANT) {
    const f = meta.fields.find((x) => x.label.trim().toLowerCase() === label.toLowerCase());
    if (!f) continue;
    try {
      let values = [];
      if (f.fieldtype === 'Select') {
        values = String(f.options || '').split('\n').map((x) => x.trim()).filter(Boolean);
      } else {
        let doctype = f.options;
        if (f.fieldtype === 'Table MultiSelect') {
          const child = meta.children[f.options] || [];
          const lf = child.find((x) => x.fieldtype === 'Link');
          doctype = lf && lf.options;
        }
        if (doctype) values = (await searchLink(doctype, '', 200)).map((x) => x.value);
      }
      if (values.length) out[key] = values;
    } catch (e) { console.error(`[erp/masters] ${label}:`, e.message); }
  }
  if (!meta.offline) masterCache = { at: Date.now(), data: out };
  return out;
}

const linkedCache = new Map(); // "DocType|name|field" -> {at, v}
/** Đọc 1 trường của bản ghi liên kết (vd Project.customer). Cache 5 phút. */
async function getLinkedValue(doctype, name, field) {
  const key = `${doctype}|${name}|${field}`;
  const hit = linkedCache.get(key);
  if (hit && CACHE_MS > 0 && Date.now() - hit.at < CACHE_MS) return hit.v;
  const r = await erpFetch(`/api/resource/${encodeURIComponent(doctype)}/${encodeURIComponent(name)}`);
  const v = (r.data || r)[field] || '';
  linkedCache.set(key, { at: Date.now(), v });
  persistCache();
  return v;
}

/** Gợi ý người liên hệ (Contact): khớp chính xác theo email, hoặc tìm theo tên. Trả [{value, description, match}]. */
async function suggestContacts({ doctype = 'Contact', email = '', name = '' } = {}) {
  const out = new Map();
  if (email) {
    try {
      const qs = new URLSearchParams({
        fields: JSON.stringify(['name', 'email_id', 'mobile_no']),
        filters: JSON.stringify([['email_id', '=', email]]),
        limit_page_length: '5',
      });
      const r = await erpFetch(`/api/resource/${encodeURIComponent(doctype)}?${qs.toString()}`);
      (r.data || []).forEach((c) => out.set(c.name, { value: c.name, description: [c.email_id, c.mobile_no].filter(Boolean).join(' · '), match: 'email' }));
    } catch (e) { console.error('[erp/contact] tìm theo email lỗi:', e.message); }
  }
  if (name) {
    try {
      (await searchLink(doctype, name, 5)).forEach((x) => { if (!out.has(x.value)) out.set(x.value, { ...x, match: 'tên' }); });
    } catch (e) { console.error('[erp/contact] tìm theo tên lỗi:', e.message); }
  }
  return [...out.values()];
}

/** Gợi ý giá trị cho trường Link (cùng cơ chế ô tìm kiếm trên form ERP). */
async function searchLink(doctype, txt = '', pageLength = 20) {
  const saved = ((getFormSnapshot() || {}).masters || {})[doctype];
  const fromSnapshot = () => saved.filter((v) => v.toLowerCase().includes(String(txt).trim().toLowerCase())).slice(0, Math.max(pageLength, 100)).map((value) => ({ value, description: '' }));
  if (saved && Date.now() < offlineUntil) return fromSnapshot();
  try { return await searchLinkErp(doctype, txt, pageLength); }
  catch (e) { if (saved) return fromSnapshot(); throw e; }
}
async function searchLinkErp(doctype, txt, pageLength) {
  const qs = new URLSearchParams({ doctype, txt, page_length: String(pageLength) });
  const r = await erpFetch(`/api/method/frappe.desk.search.search_link?${qs.toString()}`);
  const list = r.message || r.results || [];
  return list.map((x) => ({ value: x.value, description: x.description || '' }));
}

/** Tạo 1 Ticket mới. fields: object {fieldname: value}. Trả về document vừa tạo. */
async function createTicket(fields, ctxOverride = null) {
  const r = await erpPost('/api/resource/Ticket', fields, { ctx: ctxOverride || defaultCtx });
  return r.data || r;
}

/* ===================== ĐÍNH KÈM FILE/ẢNH vào Ticket =====================
   Dùng API chuẩn của Frappe: POST /api/method/upload_file (multipart) với doctype + docname => file hiện ở mục Attachments của ticket. */
async function uploadAttachment(ticketName, filename, mimeType, buffer) {
  return uploadFileTo('Ticket', ticketName, filename, mimeType, buffer);
}
/** Đính kèm file vào 1 bản ghi bất kỳ (doctype + docname). Trả về File doc ({ file_url, ... }). */
async function uploadFileTo(doctype, docname, filename, mimeType, buffer) {
  assertConfigured();
  const ctx = defaultCtx;
  for (let attempt = 0; attempt < 3; attempt++) {
    const form = new FormData();
    form.append('file', new Blob([buffer], { type: mimeType || 'application/octet-stream' }), filename);
    form.append('doctype', doctype);
    form.append('docname', docname);
    form.append('is_private', '1');
    form.append('folder', 'Home/Attachments');
    const headers = { ...(await authHeaders(ctx)), Accept: 'application/json' };
    if (ctx.csrf && !isTokenCtx(ctx)) headers['X-Frappe-CSRF-Token'] = ctx.csrf;
    const res = await fetch(`${ERP_BASE_URL}/api/method/upload_file`, { method: 'POST', headers, body: form });
    if (res.ok) {
      const j = await res.json().catch(() => ({}));
      return j.message || j;
    }
    const text = await res.text().catch(() => '');
    if (attempt < 2 && !isTokenCtx(ctx) && /csrf/i.test(text)) { await fetchCsrfToken(ctx); continue; }
    if (attempt < 2 && !isTokenCtx(ctx) && res.status === 401) { ctx.reset(); continue; }
    throw new Error(`Tải "${filename}" lên ERP lỗi HTTP ${res.status}: ${extractFrappeError(text)}`);
  }
  throw new Error(`Tải "${filename}" lên ERP thất bại.`);
}

/** Chèn ảnh (đã tải lên ERP) vào mô tả ticket: ngay sau mục "Ảnh chụp màn hình / File đính kèm", không có mục đó thì thêm cuối mô tả. */
async function embedImagesInDescription(ticketName, urls) {
  if (!urls.length) return 0;
  const meta = await getTicketMeta();
  const df = meta.fields.find((f) => f.fieldname === 'description' || f.label.trim().toLowerCase() === 'description');
  if (!df) throw new Error('Ticket không có trường Description.');
  const enc = encodeURIComponent(ticketName);
  const doc = await erpFetch(`/api/resource/Ticket/${enc}`);
  const cur = String((doc.data || doc)[df.fieldname] || '');
  const attr = (u) => String(u).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  const imgs = urls.map((u) => `<p><img src="${attr(u)}"></p>`).join('');
  let html;
  const h = cur.search(/<h4>\s*Ảnh (?:chụp màn hình|đính kèm)[^<]*<\/h4>/i);
  if (h >= 0) {
    const afterHead = cur.indexOf('</h4>', h) + 5;
    const next = cur.indexOf('<h4>', afterHead);
    let at = next >= 0 ? next : cur.length;
    if (next < 0 && cur.endsWith('</div>')) at = cur.length - 6; // chèn trong khung soạn thảo, trước thẻ đóng
    html = cur.slice(0, at) + imgs + cur.slice(at);
  } else {
    html = cur + '<h4>Ảnh đính kèm</h4>' + imgs;
  }
  await updateDoc('Ticket', ticketName, { [df.fieldname]: html });
  return urls.length;
}

/* ===================== BẢN GHI BẤT KỲ (dùng cho Báo Cáo Tuần ERP tự động) ===================== */
/** Cấu trúc 1 DocType: { fields:[{fieldname,label,fieldtype,options,reqd,read_only,hidden}], is_submittable, title_field }. */
async function getDoctypeMeta(doctype) {
  const raw = await erpFetch(`/api/method/frappe.desk.form.load.getdoctype?doctype=${encodeURIComponent(doctype)}`);
  const docs = raw.docs || [];
  const d = docs.find((x) => x.name === doctype);
  if (!d) throw new Error(`Không tìm thấy DocType "${doctype}" trên ERP (kiểm tra tên hoặc quyền của tài khoản ERP).`);
  const simple = (x) => (x.fields || []).filter((f) => !LAYOUT_TYPES.has(f.fieldtype)).map((f) => ({
    fieldname: f.fieldname, label: f.label || '', fieldtype: f.fieldtype, options: f.options || '',
    reqd: f.reqd ? 1 : 0, read_only: f.read_only ? 1 : 0, hidden: f.hidden ? 1 : 0, default: f.default || '',
  }));
  const fields = simple(d);
  // bảng con (vd bảng Notes của tab Progress): lấy luôn cấu trúc DocType con
  const children = {};
  for (const f of fields.filter((x) => x.fieldtype === 'Table' && x.options)) {
    let c = docs.find((x) => x.name === f.options);
    if (!c) { try { c = ((await erpFetch(`/api/method/frappe.desk.form.load.getdoctype?doctype=${encodeURIComponent(f.options)}`)).docs || []).find((x) => x.name === f.options); } catch (e) { c = null; } }
    if (c) children[f.options] = simple(c);
  }
  return { fields, children, is_submittable: d.is_submittable ? 1 : 0, title_field: d.title_field || '' };
}
/** Người đang được assign 1 bản ghi, đọc qua frappe.desk.form.load.getdoc (docinfo.assignments).
 *  Không phụ thuộc quyền xem ToDo của tài khoản API (danh sách ToDo chỉ thấy ToDo của chính mình). Trả [email]. */
async function getAssignments(doctype, name) {
  const r = await erpFetch(`/api/method/frappe.desk.form.load.getdoc?doctype=${encodeURIComponent(doctype)}&name=${encodeURIComponent(name)}`);
  const out = new Set();
  const di = r.docinfo || (r.message && r.message.docinfo) || {};
  (di.assignments || []).forEach((a) => { const e = a && (a.owner || a.allocated_to || a.name_of_assignee); if (e && String(e).includes('@')) out.add(String(e).trim().toLowerCase()); });
  const doc = (r.docs && r.docs[0]) || {};
  try { const x = JSON.parse(doc._assign || '[]'); if (Array.isArray(x)) x.forEach((e) => e && out.add(String(e).trim().toLowerCase())); } catch (_) { /* rỗng */ }
  return [...out];
}

/** Danh sách bản ghi 1 DocType bất kỳ (GET /api/resource/<doctype>), chỉ đọc. Trả mảng data. */
async function listDocs(doctype, { filters = [], fields = ['name'], limit = 2000, orderBy } = {}) {
  const qs = new URLSearchParams({ filters: JSON.stringify(filters), fields: JSON.stringify(fields), limit_page_length: String(limit) });
  if (orderBy) qs.set('order_by', orderBy);
  const r = await erpFetch(`/api/resource/${encodeURIComponent(doctype)}?${qs.toString()}`);
  return Array.isArray(r.data) ? r.data : [];
}
async function getDoc(doctype, name) {
  const r = await erpFetch(`/api/resource/${encodeURIComponent(doctype)}/${encodeURIComponent(name)}`);
  return r.data || r;
}
/** Thêm 1 dòng vào bảng con của bản ghi cha (giống bấm "New Note" → Add). row: { doctype (DocType con), ...giá trị }. */
async function addChildRow(parentDoctype, parentName, parentfield, row) {
  const r = await erpPost('/api/method/frappe.client.insert', { doc: { ...row, parenttype: parentDoctype, parent: parentName, parentfield } });
  return r.message || r;
}
let loggedUser = null;
/** Email tài khoản ERP mà tool đang dùng (API key hoặc ERP_USER). */
async function getLoggedUser() {
  if (loggedUser) return loggedUser;
  try { loggedUser = (await erpFetch('/api/method/frappe.auth.get_logged_user')).message || ERP_USER || ''; } catch (e) { loggedUser = ERP_USER || ''; }
  return loggedUser;
}
async function createDoc(doctype, fields) {
  const r = await erpPost(`/api/resource/${encodeURIComponent(doctype)}`, fields);
  return r.data || r;
}
async function updateDoc(doctype, name, fields) {
  // Cổng (nginx) của ERP trả 403 cho mọi lệnh PUT, nên cập nhật bằng POST qua hàm chuẩn của Frappe (quyền kiểm tra như nhau).
  const r = await erpPost('/api/method/frappe.client.set_value', { doctype, name, fieldname: JSON.stringify(fields) });
  return r.message || r;
}
/** Submit bản ghi (docstatus 0 → 1). Trả về true nếu đã Submit. */
async function submitDoc(doctype, name) {
  const cur = await erpFetch(`/api/resource/${encodeURIComponent(doctype)}/${encodeURIComponent(name)}`);
  const doc = cur.data || cur;
  if (Number(doc.docstatus) === 1) return true;
  await erpPost('/api/method/frappe.client.submit', { doc });
  return true;
}

/* ===================== GIAO TICKET (Assign) =====================
   Dùng chức năng "Assign To" của Frappe (frappe.desk.form.assign_to.add) bằng tài khoản ERP_USER. Người xử lý mặc định là
   người tạo ticket; chỉ khi có người xử lý KHÁC người tạo thì đặt Status = ERP_ASSIGN_STATUS (mặc định "Assign",
   để trống = không đổi), ngược lại ticket giữ Status Open. */
const ASSIGN_STATUS = process.env.ERP_ASSIGN_STATUS === undefined ? 'Assign' : String(process.env.ERP_ASSIGN_STATUS).trim();

async function assignTicket(ticketName, emails, description = '') {
  const list = [...new Set([].concat(emails).filter(Boolean))];
  const r = await erpPost('/api/method/frappe.desk.form.assign_to.add', {
    doctype: 'Ticket',
    name: ticketName,
    assign_to: JSON.stringify(list), // Frappe nhận chuỗi JSON của danh sách user
    description,
    notify: 0,
  });
  return { assigned: true, todo: r.message || null };
}

/* ===================== NHÓM NGƯỜI DÙNG (User Group) =====================
   Giống ô "Assign To User Group" trong hộp thoại Assign To của ERP: DocType "User Group", thành viên nằm ở bảng con
   (User Group Member, cột "user" = email). Đọc thành viên để trang Tạo Ticket chọn người xử lý. Đệm 10 phút. */
const userGroupCache = new Map(); // tên nhóm -> { at, data }
const USER_GROUP_TTL = 10 * 60 * 1000;

async function listUserGroups(txt = '') {
  return (await searchLink('User Group', txt, 200)).map((x) => x.value).filter(Boolean);
}

/** Họ tên theo email: { email: full_name }. Không có quyền đọc User thì trả {}. */
async function getUserNames(emails) {
  const list = [...new Set((emails || []).map((e) => String(e).trim().toLowerCase()).filter((e) => e.includes('@')))];
  if (!list.length) return {};
  const qs = new URLSearchParams({ filters: JSON.stringify([['name', 'in', list]]), fields: JSON.stringify(['name', 'full_name']), limit_page_length: '500' });
  try { const u = await erpFetch(`/api/resource/User?${qs.toString()}`); return Object.fromEntries((u.data || []).filter((x) => x.full_name).map((x) => [String(x.name).toLowerCase(), x.full_name])); }
  catch (e) { console.error('[erp/user] không đọc được họ tên:', e.message); return {}; }
}

async function getUserGroupMembers(groupName) {
  const name = String(groupName || '').trim();
  const hit = userGroupCache.get(name);
  if (hit && Date.now() - hit.at < USER_GROUP_TTL) return hit.data;
  const r = await erpFetch(`/api/resource/${encodeURIComponent('User Group')}/${encodeURIComponent(name)}`);
  const doc = r.data || r || {};
  // Không phụ thuộc tên bảng con: lấy mọi dòng con có cột "user"
  const emails = new Set();
  for (const v of Object.values(doc)) {
    if (!Array.isArray(v)) continue;
    v.forEach((row) => { if (row && typeof row === 'object' && row.user) emails.add(String(row.user).trim().toLowerCase()); });
  }
  let members = [...emails].map((email) => ({ email, name: '' }));
  if (members.length) {
    try { // lấy họ tên + bỏ người dùng đã khoá; không có quyền đọc User thì chỉ hiện email
      const qs = new URLSearchParams({
        filters: JSON.stringify([['name', 'in', [...emails]]]),
        fields: JSON.stringify(['name', 'full_name', 'enabled']),
        limit_page_length: '500',
      });
      const u = await erpFetch(`/api/resource/User?${qs.toString()}`);
      const by = new Map((u.data || []).map((x) => [String(x.name).toLowerCase(), x]));
      members = members
        .filter((m) => { const x = by.get(m.email); return !x || Number(x.enabled) !== 0; })
        .map((m) => ({ email: m.email, name: (by.get(m.email) || {}).full_name || '' }));
    } catch (e) {
      console.error(`[erp/user-group] không đọc được họ tên thành viên nhóm ${name}:`, e.message);
    }
  }
  members.sort((a, b) => (a.name || a.email).localeCompare(b.name || b.email, 'vi'));
  const data = { group: doc.name || name, members };
  userGroupCache.set(name, { at: Date.now(), data });
  return data;
}

/** Đặt Status = ERP_ASSIGN_STATUS (mặc định "Assign"). Chỉ gọi khi có người xử lý KHÁC người tạo. Trả về giá trị đã đặt hoặc null. */
async function setAssignStatus(ticketName) {
  if (!ASSIGN_STATUS) return null;
  try {
    const meta = await getTicketMeta();
    const sf = meta.fields.find((f) => f.fieldname === 'status' || f.label.trim().toLowerCase() === 'status');
    const options = sf ? String(sf.options || '').split('\n').map((x) => x.trim()) : [];
    if (sf && options.includes(ASSIGN_STATUS)) {
      await updateDoc('Ticket', ticketName, { [sf.fieldname]: ASSIGN_STATUS });
      return ASSIGN_STATUS;
    }
  } catch (e) {
    console.error('[erp/assign] đã giao nhưng không đổi được Status:', e.message);
  }
  return null;
}

/* ===================== GHI NHẬN THAY NGƯỜI KHÁC (không cần mật khẩu) =====================
   Tài khoản ERP_USER (Render) là "người thực hiện". Người dùng chỉ chọn email trên giao diện; ticket được gắn
   người tạo (owner) là email đó. Hai cách, thử theo thứ tự (ERP_ONBEHALF_MODE = auto | impersonate | set-owner):
   1) impersonate : dùng chức năng "Impersonate" của Frappe để tạo ticket trong phiên của người đó (cần ERP bản hỗ trợ
                    và ERP_USER là System Manager). ERP tự ghi owner = người đó và lưu vết "impersonated by".
   2) set-owner   : tạo bằng ERP_USER rồi cập nhật trường owner của ticket sang email đó (PUT), đọc lại để xác nhận. */
const ONBEHALF_MODE = String(process.env.ERP_ONBEHALF_MODE || 'auto').trim().toLowerCase();
console.log(`[erp] Ghi người tạo thay mặt: ${ONBEHALF_MODE}${ONBEHALF_MODE === 'set-owner' ? ' (không tạo phiên đăng nhập cho người tạo)' : ' (impersonate tạo phiên cho người tạo — nếu ERP chỉ cho 1 phiên/người dùng, người đó bị đăng xuất; đặt ERP_ONBEHALF_MODE=set-owner để tránh)'}`);

function getSetCookies(res) {
  if (typeof res.headers.getSetCookie === 'function') return res.headers.getSetCookie();
  const raw = res.headers.get('set-cookie');
  return raw ? [raw] : [];
}

function codedError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/** Kiểm tra email có là user đang hoạt động trên ERP không (chống gõ sai / gửi giá trị bậy). */
async function userExists(email) {
  try {
    const r = await erpFetch(`/api/resource/User/${encodeURIComponent(email)}`);
    const d = r.data || r;
    return Boolean(d && d.name && Number(d.enabled) !== 0);
  } catch (_) {
    return false;
  }
}

/** Mở phiên ERP của `email` bằng impersonate (qua phiên ERP_USER). Trả về cookie phiên mới. */
async function impersonateCookie(email) {
  const ctx = defaultCtx;
  for (let attempt = 0; attempt < 2; attempt++) {
    const headers = { ...(await authHeaders(ctx)), Accept: 'application/json', 'Content-Type': 'application/json' };
    if (ctx.csrf && !isTokenCtx(ctx)) headers['X-Frappe-CSRF-Token'] = ctx.csrf;
    const res = await fetch(`${ERP_BASE_URL}/api/method/frappe.core.doctype.user.user.impersonate`, {
      method: 'POST', headers,
      body: JSON.stringify({ user: email, reason: 'Ops Console: tạo ticket thay người dùng' }),
    });
    if (res.ok) {
      const cookies = getSetCookies(res).map((c) => c.split(';')[0]);
      if (!cookies.length) throw codedError('IMPERSONATE_NO_COOKIE', 'Impersonate không trả về phiên đăng nhập mới.');
      const cookie = cookies.join('; ');
      const who = await fetch(`${ERP_BASE_URL}/api/method/frappe.auth.get_logged_user`, { headers: { Cookie: cookie, Accept: 'application/json' } })
        .then((r) => r.json()).then((j) => j.message).catch(() => null);
      if (who !== email) throw codedError('IMPERSONATE_MISMATCH', `Impersonate không chuyển được sang "${email}" (đang là "${who}").`);
      return cookie;
    }
    const text = await res.text().catch(() => '');
    if (attempt === 0 && !isTokenCtx(ctx) && /csrf/i.test(text)) { await fetchCsrfToken(ctx); continue; }
    if (attempt === 0 && !isTokenCtx(ctx) && res.status === 401) { ctx.reset(); continue; }
    throw codedError('IMPERSONATE_FAILED', `Impersonate bị ERP từ chối (HTTP ${res.status}): ${extractFrappeError(text)}`);
  }
  throw codedError('IMPERSONATE_FAILED', 'Impersonate thất bại.');
}

async function logoutCookie(cookie) {
  try { await fetch(`${ERP_BASE_URL}/api/method/logout`, { method: 'POST', headers: { Cookie: cookie } }); } catch (_) { /* bỏ qua */ }
}

/** Tạo ticket rồi đổi owner sang email (cách 2). Trả {doc, applied}. */
async function createThenSetOwner(fields, email) {
  const doc = await createTicket(fields);
  let applied = false;
  try {
    await erpPost(`/api/resource/Ticket/${encodeURIComponent(doc.name)}`, { owner: email }, { method: 'PUT' });
    const back = await erpFetch(`/api/resource/Ticket/${encodeURIComponent(doc.name)}`);
    applied = ((back.data || back).owner || '') === email;
    if (applied) doc.owner = email; // phản ánh đúng owner sau khi đổi
  } catch (e) {
    console.error('[erp/set-owner] không đổi được owner:', e.message);
  }
  return { doc, applied };
}

/** Tạo ticket với người tạo = email. Trả {doc, method, warning}. */
async function createTicketOnBehalf(fields, email) {
  if (ONBEHALF_MODE === 'auto' || ONBEHALF_MODE === 'impersonate') {
    let cookie = null;
    try {
      cookie = await impersonateCookie(email);
    } catch (e) {
      if (ONBEHALF_MODE === 'impersonate') throw e;
      console.warn('[erp/on-behalf] impersonate không dùng được, chuyển sang đổi owner:', e.message);
    }
    if (cookie) {
      try {
        const doc = await createTicket(fields, makeCookieCtx(email, cookie));
        return { doc, method: 'impersonate', warning: null };
      } catch (e) {
        // Lỗi ở bước tạo (thiếu quyền Create của người đó, dữ liệu sai...) -> báo thẳng, KHÔNG tạo lại bằng tài khoản khác.
        e.message = `Tạo ticket thay "${email}" thất bại: ${e.message}`;
        throw e;
      } finally {
        logoutCookie(cookie);
      }
    }
  }
  const { doc, applied } = await createThenSetOwner(fields, email);
  return {
    doc, method: 'set-owner',
    warning: applied ? null : `Ticket đã tạo bằng tài khoản chung (${ERP_USER}); ERP không cho đổi người tạo sang "${email}". Hãy ghi người báo ở trường Raised By (Email).`,
  };
}

/* ===================== BỘ NHỚ ĐỆM TRÊN ĐĨA =====================
   Cấu trúc form Ticket và "Customer của Project" ít thay đổi, nên lưu lại (mặc định 12 giờ, ERP_CACHE_HOURS=0 để tắt).
   Nhờ vậy chỉ MỞ trang Tạo Ticket không cần gọi ERP, tức là không phải đăng nhập ERP (đăng nhập có thể làm tài khoản
   ERP của người dùng bị đăng xuất nếu ERP chỉ cho 1 phiên/người dùng). Chỉ khi tạo ticket / tìm gợi ý mới gọi ERP. */
const CACHE_MS = Number(process.env.ERP_CACHE_HOURS === undefined ? 12 : process.env.ERP_CACHE_HOURS) * 3600 * 1000;
const CACHE_FILE = require('path').join(__dirname, 'data', 'erp-cache.json');
function persistCache() {
  if (CACHE_MS <= 0) return;
  try {
    const fsx = require('fs');
    fsx.mkdirSync(require('path').dirname(CACHE_FILE), { recursive: true });
    fsx.writeFileSync(CACHE_FILE, JSON.stringify({ meta: metaCache, linked: [...linkedCache] }));
  } catch (e) { /* không ghi được thì bỏ qua, chỉ mất lợi ích đệm */ }
}
/** Xoá bộ nhớ đệm và tải lại cấu trúc form từ ERP (dùng khi ERP đổi trường). */
async function refreshCache() {
  metaCache = { at: 0, data: null }; offlineUntil = 0;
  masterCache = { at: 0, data: null };
  linkedCache.clear();
  userGroupCache.clear();
  try { require('fs').unlinkSync(CACHE_FILE); } catch (_) { /* chưa có file */ }
  return getTicketMeta();
}
(function loadPersistedCache() {
  if (CACHE_MS <= 0) return;
  try {
    const j = JSON.parse(require('fs').readFileSync(CACHE_FILE, 'utf8'));
    if (j.meta && j.meta.data && Date.now() - j.meta.at < CACHE_MS) metaCache = j.meta;
    for (const [k, v] of j.linked || []) if (v && Date.now() - v.at < CACHE_MS) linkedCache.set(k, v);
    console.log(`[erp] Nạp bộ nhớ đệm: cấu trúc form ${metaCache.data ? 'có' : 'chưa có'}, ${linkedCache.size} giá trị liên kết (hiệu lực ${CACHE_MS / 3600000} giờ)`);
  } catch (e) { /* chưa có file đệm */ }
})();

module.exports = {
  fetchVersionsViaDocinfo,
  fetchTickets,
  fetchProjects,
  fetchTimesheetReport,
  fetchVersions,
  fetchTicketsByNames,
  fetchTodoAssignees,
  fetchTodos,
  callMethod: (name, params) => erpPost(`/api/method/${name}`, params || {}), // gọi hàm whitelisted bất kỳ (SynergyHub...) bằng tài khoản ERP đã cấu hình
  getTicketMeta,
  searchLink,
  createTicket,
  getLinkedValue,
  getMasterLists,
  refreshCache,
  suggestContacts,
  userExists,
  assignTicket,
  setAssignStatus,
  listUserGroups,
  getUserGroupMembers,
  getUserNames,
  uploadAttachment,
  uploadFileTo,
  getDoctypeMeta,
  getDoc,
  listDocs,
  getAssignments,
  addChildRow,
  getLoggedUser,
  createDoc,
  updateDoc,
  submitDoc,
  embedImagesInDescription,
  createTicketOnBehalf,
  makeCookieCtx,
  getBaseUrl: () => ERP_BASE_URL,
  getUser: () => ERP_USER,
  isConfigured: () => Boolean(ERP_BASE_URL && (TOKEN_AUTH || HAS_LOGIN)),
  authMode: () => (TOKEN_AUTH ? 'api-token' : 'session'),
};
