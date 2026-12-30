const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');
const express = require('express');
const { cookieSession } = require('./cookieSession');
const multer = require('multer');
const erp = require('./erpClient');
const BUILD = '2026-11-04.1'; // đối chiếu với trang Tạo Ticket để phát hiện deploy thiếu file
console.log(`[build] Ops Console ${BUILD}`);
const { applyTicketDefaults } = require('./ticketDefaults');
const weekly = require('./weeklyReport');
const { buildCustomerReport, slaDueAt, parseNaive, fmtNaive } = require('./customerReport');
const kpiSla = require('./kpiSla');
const slaAnalysis = require('./slaAnalysis');
const kpiComplaint = require('./kpiComplaint');
const sqlEnv = require('./sqlEnv');
const screenTables = require('./screenTablesStore');
const effortReport = require('./effortReport');
const kpiDefect = require('./kpiDefect');
const kpiCr = require('./kpiCr');
const kpiAi = require('./kpiAi');
const kpiCert = require('./kpiCert');
const kpiCrPlan = require('./kpiCrPlan');
const synergyhub = require('./synergyhub');
const { buildMonthlyCustomerReport, monthStartOf, monthEndOf, addMonths, isMonthKey } = require('./customerReportMonthly');
const jira = require('./jiraClient');
const supportCases = require('./supportCasesStore');
const weeklyErp = require('./weeklyErpReport');
const { hqEncrypt, hqDecrypt } = require('./hqPasswordCrypto');

const app = express();
const PORT = process.env.PORT || 4000;
const SESSION_SECRET = process.env.SESSION_SECRET || 'hqsoft-dev-secret-change-me';

// Tài khoản dùng chung cho cả team — cấu hình qua biến môi trường.
// Không lưu trạng thái động nào ở đây, nên không có gì để "mất" khi server restart.
const TEAM_USER = process.env.ADMIN_USER || 'admin';
const TEAM_PASS = process.env.ADMIN_PASS || 'admin123@';

app.use(express.json({ limit: '10mb' })); // 10mb: trang Báo Cáo Tuần ERP gửi kèm ảnh biểu đồ (base64)
// Phiên đăng nhập lưu trong cookie có chữ ký (cookieSession.js) — không mất khi restart / deploy lại / Render ngủ dậy.
app.use(cookieSession({
  name: 'hq_ops_sid',
  secret: SESSION_SECRET,
  secure: process.env.COOKIE_SECURE === '1', // bật khi đã chạy sau HTTPS
  maxAgeMs: 1000 * 60 * 60 * 24 * 7, // 7 ngày, tự gia hạn khi đang dùng
}));

app.post('/api/login', (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) return res.status(400).json({ error: 'Thiếu tài khoản hoặc mật khẩu' });
  if (username !== TEAM_USER || password !== TEAM_PASS) {
    return res.status(401).json({ error: 'Sai tài khoản hoặc mật khẩu' });
  }
  req.session.username = username;
  res.json({ ok: true, username });
});

app.post('/api/logout', (req, res) => {
  req.session.destroy(() => res.json({ ok: true }));
});

app.get('/api/me', (req, res) => {
  if (!req.session.username) return res.status(401).json({ error: 'Chưa đăng nhập' });
  res.json({ username: req.session.username });
});

/* ---------- trang con cần đăng nhập (module theo dự án) ----------
   Đặt trong thư mục protected/ (không nằm trong public/), nên không ai
   truy cập trực tiếp được nếu chưa đăng nhập — khác với public/ vốn phục
   vụ tĩnh không cần qua kiểm tra.
   Nếu phiên đã hết (ví dụ server Render "ngủ" rồi khởi động lại mất phiên),
   chuyển về trang đăng nhập KÈM đường dẫn đang xem (?next=...), để đăng
   nhập xong tự quay lại đúng chỗ thay vì phải bấm menu lại từ đầu. */
function requirePageAuth(req, res, next) {
  if (!req.session.username) {
    return res.redirect('/?next=' + encodeURIComponent(req.originalUrl));
  }
  next();
}
function requireAuth(req, res, next) {
  if (!req.session.username) return res.status(401).json({ error: 'Chưa đăng nhập' });
  next();
}

/* Trung chuyển ERP qua máy có VPN (erpRelay.js) — chỉ hoạt động khi đặt ERP_RELAY_KEY */
require('./erpRelay').mount(app, requireAuth);

/* Nơi lưu dữ liệu (PostgreSQL/Supabase, SQL Server, GitHub hoặc local) — trang Cài đặt → 🗄 Lưu trữ dữ liệu */
app.get('/api/store/status', requireAuth, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try { res.json(await require('./listStore').storeStatus()); } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/store/migrate', requireAuth, async (req, res) => { // chuyển ngay mọi dữ liệu cũ (GitHub/./data) sang database
  try { const r = await require('./listStore').migrateAll(); console.log(`[store] ${req.session.username} chuyển dữ liệu: ${r.filter((x) => x.ok).length}/${r.length} OK`); res.json({ ok: r.every((x) => x.ok), results: r }); }
  catch (e) { res.status(400).json({ error: e.message }); }
});
app.get('/cai-dat/luu-tru', requirePageAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'protected', 'cai-dat-luu-tru.html'));
});

/* ---------- Thư viện AI: Prompt / Skill / Hướng dẫn dự án (aiLibrary.js, lưu data/ai-library.json → Supabase) ----------
   GET  /api/ai-library            → { items, members, projects }
   POST /api/ai-library            (có id = sửa) → { item }
   DELETE /api/ai-library/:id      ·  POST /api/ai-library/:id/used (đếm lượt copy/tải) */
const aiLibrary = require('./aiLibrary');
app.get('/ai/thu-vien', requirePageAuth, (req, res) => { res.set('Cache-Control', 'no-store'); res.sendFile(path.join(__dirname, 'protected', 'ai-thu-vien.html')); });
app.get('/api/ai-library', requireAuth, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try { res.json({ items: await aiLibrary.list(), members: loadProjectCreators().creators, projects: loadInstructionProjects().map((p) => ({ code: p.code, name: p.name || p.label || p.code })) }); }
  catch (e) { res.status(502).json({ error: e.message }); }
});
app.post('/api/ai-library', requireAuth, async (req, res) => {
  try { res.json({ ok: true, ...(await aiLibrary.upsert(req.body || {}, req.session.username)) }); }
  catch (e) { res.status(400).json({ error: e.message }); }
});
app.delete('/api/ai-library/:id', requireAuth, async (req, res) => {
  try { res.json(await aiLibrary.remove(String(req.params.id))); } catch (e) { res.status(400).json({ error: e.message }); }
});
app.post('/api/ai-library/:id/used', requireAuth, async (req, res) => {
  try { res.json(await aiLibrary.markUsed(String(req.params.id))); } catch (e) { res.status(400).json({ error: e.message }); }
});

app.get('/cai-dat', requirePageAuth, (req, res) => { // Cài đặt: gom cấu hình gửi tự động (nhúng các trang cấu hình với ?cfg=)
  res.set('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'protected', 'cai-dat.html'));
});

app.get('/abi/dashboard-ticket', requirePageAuth, (req, res) => {
  res.sendFile(path.join(__dirname, 'protected', 'abi-dashboard-ticket.html'));
});

app.get('/anvy/ticket-slide', requirePageAuth, (req, res) => {
  res.sendFile(path.join(__dirname, 'protected', 'anvy-ticket-slide.html'));
});

app.get('/anvy/uat-runbook', requirePageAuth, (req, res) => {
  res.sendFile(path.join(__dirname, 'protected', 'anvy-uat-runbook.html'));
});

app.get('/merap/uat-runbook', requirePageAuth, (req, res) => {
  res.sendFile(path.join(__dirname, 'protected', 'merap-uat-runbook.html'));
});

app.get('/api/build', requireAuth, (req, res) => res.json({ build: BUILD }));

app.get('/duan/support-tuan', requirePageAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'protected', 'duan-support-tuan.html'));
});

app.get('/duan/bao-cao-khach-hang', requirePageAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'protected', 'duan-bao-cao-khach-hang.html'));
});

app.get('/duan/bao-cao-thang-khach-hang', requirePageAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'protected', 'duan-bao-cao-thang-khach-hang.html'));
});

app.get('/tickets/tao-moi', requirePageAuth, (req, res) => {
  res.set('Cache-Control', 'no-store'); // luôn lấy bản trang mới nhất, không để trình duyệt giữ bản cũ
  res.sendFile(path.join(__dirname, 'protected', 'tickets-tao-moi.html'));
});
app.get('/tickets/tra-cuu-erp', requirePageAuth, (req, res) => {
  res.sendFile(path.join(__dirname, 'protected', 'tickets-tra-cuu-erp.html'));
});

app.get(['/tickets/sla-first-response', '/tickets/sla-resolution'], requirePageAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'protected', 'tickets-sla-tong-quan.html')); // 1 trang dùng chung, tự nhận Phản hồi đầu / Hoàn tất theo đường dẫn
});

app.get('/tickets/sla-jira-abi', requirePageAuth, (req, res) => {
  res.sendFile(path.join(__dirname, 'protected', 'tickets-sla-jira-abi.html'));
});

app.get('/tickets/support-cases', requirePageAuth, (req, res) => {
  res.sendFile(path.join(__dirname, 'protected', 'support-cases.html'));
});

app.get('/hotfix/gop-sql', requirePageAuth, (req, res) => {
  res.sendFile(path.join(__dirname, 'protected', 'hotfix-gop-sql.html'));
});

app.get('/hotfix/gom-build', requirePageAuth, (req, res) => {
  res.sendFile(path.join(__dirname, 'protected', 'hotfix-gom-build.html'));
});

app.get('/hotfix/backup-build', requirePageAuth, (req, res) => {
  res.sendFile(path.join(__dirname, 'protected', 'hotfix-backup-build.html'));
});

app.get('/duan/table-man-hinh', requirePageAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'protected', 'duan-table-man-hinh.html'));
});

/* ---------- Dự án: Table Dự Án (danh sách table của từng màn hình theo dự án — để nhân viên SELECT đúng table khi kiểm tra) ----------
   GET    /api/screen-tables                  → { items:[{id, project, code, name, module, note, tables:[{name, role, desc, where}], updatedAt, updatedBy}], modules, roles, githubBacked }
   POST   /api/screen-tables                  (có id = sửa, không id = thêm; (project, code) là duy nhất) → { screen, commitUrl }
   POST   /api/screen-tables/import           { project, rows:[{code,name,module,table,role,desc,where}] } → { added, updated, tables, commitUrl } (1 commit)
   DELETE /api/screen-tables/:id
   Lưu qua listStore (GitHub nếu đã cấu hình GITHUB_TOKEN/GITHUB_REPO — mỗi lần lưu là 1 commit — ngược lại ./data/screen-tables.json). */
app.get('/api/screen-tables', requireAuth, async (req, res) => {
  try { res.set('Cache-Control', 'no-store'); res.json({ items: await screenTables.list(), modules: screenTables.MODULES, roles: screenTables.ROLES, githubBacked: screenTables.store.isGithubBacked() }); }
  catch (e) { console.error('[screen-tables:get] lỗi:', e.message); res.status(502).json({ error: e.message }); }
});
app.post('/api/screen-tables/import', requireAuth, async (req, res) => {
  try { const b = req.body || {}; res.json({ ok: true, ...(await screenTables.importRows(b.project, b.rows, req.session.username)) }); }
  catch (e) { console.error('[screen-tables:import] lỗi:', e.message); res.status(400).json({ error: e.message }); }
});
app.post('/api/screen-tables', requireAuth, async (req, res) => {
  try { res.json({ ok: true, ...(await screenTables.upsert(req.body || {}, req.session.username)) }); }
  catch (e) { console.error('[screen-tables:post] lỗi:', e.message); res.status(400).json({ error: e.message }); }
});
app.delete('/api/screen-tables/:id', requireAuth, async (req, res) => {
  try { res.json({ ok: true, ...(await screenTables.remove(req.params.id)) }); }
  catch (e) { console.error('[screen-tables:delete] lỗi:', e.message); res.status(400).json({ error: e.message }); }
});

app.get('/hotfix/moi-truong', requirePageAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'protected', 'hotfix-moi-truong.html'));
});

/* ---------- Hotfix: Môi trường SQL Build (thông tin DB / BackOffice / SFA / API / Hangfire của từng server dự án) ----------
   GET    /api/sql-env        → { items:[{id, project, name, kind, note, rows:[{type,key,value,link}], updatedAt, updatedBy}], kinds, githubBacked }
   POST   /api/sql-env        (cùng dữ liệu, không có id)  → thêm
   PUT    /api/sql-env/:id    (cùng dữ liệu)               → sửa
   DELETE /api/sql-env/:id                                 → xoá
   Mỗi dòng: {type:'group'|'item', key (tiêu đề), value (nội dung), link (link/đính kèm)}; mật khẩu do từng thành viên tự quản lý nên không che/mã hoá (dữ liệu cũ dạng enc: vẫn đọc được — xem sqlEnv.js).
   Lưu qua listStore: có GITHUB_TOKEN/GITHUB_REPO thì mỗi lần thêm/sửa/xoá là 1 commit (trả về commitUrl), ngược lại ghi ./data/sql-environments.json. */
app.get('/api/sql-env', requireAuth, async (req, res) => {
  try { res.set('Cache-Control', 'no-store'); res.json({ items: await sqlEnv.list(), kinds: sqlEnv.KINDS, githubBacked: sqlEnv.store.isGithubBacked() }); }
  catch (e) { console.error('[sql-env:get] lỗi:', e.message); res.status(502).json({ error: e.message }); }
});
/* File đính kèm của dòng (APK, zip…): POST /api/sql-env/upload (multipart, field "file") → meta để gắn vào dòng rồi Lưu;
   GET /api/sql-env/:id/file/:fileId → tải về; DELETE /api/sql-env/upload/:assetId → bỏ file vừa tải lên nhưng chưa lưu. Lưu ở GitHub Releases (xem envFiles.js). */
const envFiles = require('./envFiles');
const envUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: envFiles.MAX_BYTES, files: 1 } }).single('file');
app.post('/api/sql-env/upload', requireAuth, (req, res) => {
  envUpload(req, res, async (err) => {
    if (err) return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'File lớn hơn 100MB — hãy dán link (Drive/SharePoint…) vào cột Link / Đính kèm.' : err.message });
    if (!req.file) return res.status(400).json({ error: 'Chưa chọn file.' });
    try {
      const name = Buffer.from(req.file.originalname, 'latin1').toString('utf8'); // multer đọc tên theo latin1 → đổi lại UTF-8 để giữ tiếng Việt
      res.json({ ok: true, file: await envFiles.save(req.file.buffer, name, req.session.username) });
    } catch (e) { console.error('[sql-env:upload] lỗi:', e.message); res.status(400).json({ error: e.message }); }
  });
});
app.delete('/api/sql-env/upload/:assetId', requireAuth, async (req, res) => {
  try { res.json({ ok: true, ...(await sqlEnv.discardUpload(req.params.assetId)) }); }
  catch (e) { console.error('[sql-env:discard] lỗi:', e.message); res.status(400).json({ error: e.message }); }
});
app.get('/api/sql-env/:id/file/:fileId', requireAuth, async (req, res) => {
  try {
    const f = await sqlEnv.findFile(req.params.id, req.params.fileId);
    if (!f) return res.status(404).json({ error: 'Không tìm thấy file (có thể đã bị xoá).' });
    const { stream, size } = await envFiles.open(f.assetId);
    res.set('Content-Type', 'application/octet-stream');
    res.set('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(f.name));
    if (size) res.set('Content-Length', String(size));
    stream.on('error', (e) => { console.error('[sql-env:file] lỗi stream:', e.message); res.destroy(e); });
    stream.pipe(res);
  } catch (e) { console.error('[sql-env:file] lỗi:', e.message); if (!res.headersSent) res.status(502).json({ error: e.message }); }
});
app.post('/api/sql-env', requireAuth, async (req, res) => {
  try { res.json({ ok: true, ...(await sqlEnv.add(req.body || {}, req.session.username)) }); }
  catch (e) { console.error('[sql-env:post] lỗi:', e.message); res.status(400).json({ error: e.message }); }
});
app.put('/api/sql-env/:id', requireAuth, async (req, res) => {
  try { res.json({ ok: true, ...(await sqlEnv.update(req.params.id, req.body || {}, req.session.username)) }); }
  catch (e) { console.error('[sql-env:put] lỗi:', e.message); res.status(400).json({ error: e.message }); }
});
app.delete('/api/sql-env/:id', requireAuth, async (req, res) => {
  try { res.json({ ok: true, ...(await sqlEnv.remove(req.params.id)) }); }
  catch (e) { console.error('[sql-env:delete] lỗi:', e.message); res.status(400).json({ error: e.message }); }
});

app.get('/khac/ma-hoa-password-window', requirePageAuth, (req, res) => {
  res.sendFile(path.join(__dirname, 'protected', 'khac-ma-hoa-password.html'));
});

app.get('/khac/ma-hoa-password-macos', requirePageAuth, (req, res) => {
  res.sendFile(path.join(__dirname, 'protected', 'khac-ma-hoa-password-macos.html'));
});

app.get(['/tickets/timesheet', '/tickets/timesheet-tuan'], requirePageAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'protected', 'tickets-timesheet-tuan.html'));
});

app.get('/kpiteam/loi-nhuan-thang', requirePageAuth, (req, res) => {
  res.sendFile(path.join(__dirname, 'protected', 'kpiteam-loi-nhuan-thang.html'));
});

app.get(['/kpiteam/sla-phan-hoi', '/kpiteam/sla-hoan-tat'], requirePageAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'protected', 'kpiteam-sla-danh-gia.html')); // 1 trang dùng chung, tự nhận CS01/CS02 theo đường dẫn
});

app.get('/kpiteam/loi-lot-review', requirePageAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'protected', 'kpiteam-defect.html'));
});

app.get('/kpiteam/cr-phan-tich', requirePageAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'protected', 'kpiteam-cr.html'));
});

app.get('/kpiteam/ai-workflow', requirePageAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'protected', 'kpiteam-ai.html'));
});

app.get('/kpiteam/chung-nhan-san-pham', requirePageAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'protected', 'kpiteam-cert.html'));
});

app.get('/kpiteam/quan-ly-cr', requirePageAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'protected', 'kpiteam-crplan.html'));
});

app.get('/cai-dat/kpi-thang', requirePageAuth, (req, res) => { // nhúng trong Cài đặt (#kpi-setup, #kpi-chot)
  res.set('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'protected', 'kpiteam-ket-qua-thang.html'));
});
app.get('/kpiteam/ket-qua-thang', requirePageAuth, (req, res) => res.redirect('/cai-dat#kpi-chot'));

app.get('/kpiteam/complaint', requirePageAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'protected', 'kpiteam-complaint.html'));
});

app.get('/bao-cao/tuan-erp', requirePageAuth, (req, res) => {
  res.sendFile(path.join(__dirname, 'protected', 'kpiteam-bao-cao-tuan.html'));
});
/* ---------- Báo cáo Penalty L2 – ABI theo quý (abiPenalty.js, skill abi-penalty-l2-tracking) ----------
   GET  /api/bao-cao/penalty-abi?quarter=YYYY-Qn&project=ABI_eSales_Support|ABI_PG_Support   → ticket Jira HQ P1–P4 của dự án (abiProject.js) + tính Resolution / System Stability / tiền phạt + tracking theo ngày
   POST /api/bao-cao/penalty-abi {quarter, project, fee, feeSource, quarterIndex, cap, tickets:{key:{excl,exclReason,p1Flag,crCode,crDate,csNote}}, stability:[...]} */
const abiPenalty = require('./abiPenalty');
app.get('/bao-cao/penalty-abi', requirePageAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'protected', 'bao-cao-penalty-abi.html'));
});
const penaltyCache = new Map(); // quý → { at, issues } (5 phút) để lưu / chỉnh không phải gọi Jira lại
app.get('/api/bao-cao/penalty-abi', requireAuth, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const key = abiPenalty.quarterOf(req.query.quarter) ? String(req.query.quarter) : abiPenalty.currentQuarterKey();
  const qq = abiPenalty.quarterOf(key);
  const abiPrj = req.query.project ? String(req.query.project) : abiProject.DMS;
  if (!abiProject.isAbiJira(abiPrj)) return res.status(400).json({ error: 'Dự án không hợp lệ.' });
  if (!jira.isConfigured()) return res.status(501).json({ error: 'Server chưa cấu hình kết nối Jira (JIRA_BASE_URL / JIRA_EMAIL / JIRA_API_TOKEN).' });
  try {
    let hit = penaltyCache.get(key);
    if (!hit || req.query.refresh || Date.now() - hit.at > 5 * 60 * 1000) {
      const t0 = Date.now();
      // lùi 3 tháng trước đầu quý (giống skill): bắt ticket tồn đóng trong quý + tra lỗi lặp 90 ngày
      const from = (() => { const d = new Date(`${qq.start}T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() - 3); return d.toISOString().slice(0, 10); })();
      const causeId = jira.findCauseFieldId ? await jira.findCauseFieldId().catch(() => null) : null;
      const project = process.env.ABI_JIRA_PROJECT || 'HQ';
      const fields = ['summary', 'status', 'created', 'resolutiondate', 'assignee', 'comment', 'customfield_10120', 'customfield_11227', 'customfield_11228', 'customfield_11230', 'customfield_11233', causeId].filter(Boolean);
      const { issues } = await jira.searchIssuesWithTicketPriority({ jql: `project = "${project}" AND created >= "${from} 00:00" AND created <= "${qq.end} 23:59" ORDER BY created DESC`, maxTotal: 3000, fields });
      let rows = issues.map((i) => abiPenalty.rowFromIssue(i, { causeField: causeId }));
      issues.length = 0; // giải phóng bộ nhớ dữ liệu thô
      console.log(`[penalty-abi] ${key}: ${rows.length} ticket Jira trong ${Math.round((Date.now() - t0) / 1000)}s`);
      // Jira không trả field SLA trong kết quả tìm kiếm → đọc SLA "Time to resolution" từng ticket
      const need = rows.filter((r) => !r.hasSla && /^P[1-4]$/.test(r.prio) && (!r.resolved || r.resolved.slice(0, 10) >= qq.start)).map((r) => r.key);
      if (need.length) {
        const { results } = await jira.getIssuesSlaBulk(need);
        rows = rows.map((r) => {
          const def = (results[r.key] || []).find((v) => /resolution/i.test(String(v.name || '')));
          if (!def) return r;
          const cc = def.completedCycles || []; const on = def.ongoingCycle;
          const goal = ((on || cc[0] || {}).goalDuration || {}).millis;
          const el = cc.reduce((a, c) => a + ((c.elapsedTime || {}).millis || 0), 0) + ((on && on.elapsedTime && on.elapsedTime.millis) || 0);
          return { ...r, goalH: goal == null ? r.goalH : goal / 3600000, elH: el / 3600000 };
        });
      }
      hit = { at: Date.now(), rows }; penaltyCache.set(key, hit);
    }
    const valid = (r) => r.project === abiPrj && /^P[1-4]$/.test(r.prio) && !/cancel|won.?t do/i.test(r.status); // chỉ P1–P4 (điều khoản phạt không có S), bỏ ticket Canceled
    const inScope = hit.rows.filter((r) => valid(r) && (!r.resolved || r.resolved.slice(0, 10) >= qq.start));
    const history = hit.rows.filter((r) => valid(r) && r.resolved && r.resolved.slice(0, 10) < qq.start);
    const saved = await abiPenalty.getSaved(key, abiPrj, Object.fromEntries(hit.rows.map((r) => [r.key, r.project])));
    const out = abiPenalty.computeQuarter(inScope, history, saved, qq);
    res.json({ ...out, project: abiPrj, projectLabel: abiProject.labelOf(abiPrj), edits: saved.tickets || {}, dismissed: saved.dismissed || [], saved: { savedAt: saved.savedAt || null, savedBy: saved.savedBy || '', hasStability: Array.isArray(saved.stability) }, jiraBase: String(process.env.JIRA_BASE_URL || '').replace(/\/+$/, ''), fetchedAt: new Date(hit.at).toISOString() });
  } catch (e) { console.error('[penalty-abi] lỗi:', e.message); res.status(502).json({ error: 'Không lấy được dữ liệu Jira: ' + e.message }); }
});
app.post('/api/bao-cao/penalty-abi', requireAuth, async (req, res) => {
  try { const b = req.body || {}; const doc = await abiPenalty.save(String(b.quarter || ''), b, req.session.username); res.json({ ok: true, savedAt: doc.savedAt }); }
  catch (e) { res.status(400).json({ error: e.message }); }
});

/* ---------- Báo Cáo Health-Check tuần theo dự án (healthCheck.js, COM-05) ----------
   GET  /api/bao-cao/health-check?project=&week=YYYY-MM-DD   → số liệu ERP tuần + bản đã lưu + lịch sử 8 tuần
   POST /api/bao-cao/health-check {project, weekStart, manual, metrics} → lưu bản tuần (mục Đỏ bắt buộc owner + action) */
const healthCheck = require('./healthCheck');
const abiProject = require('./abiProject'); // ticket Jira HQ: [BPA] trong tiêu đề = ABI PG, còn lại = ABI DMS
app.get('/bao-cao/health-check', requirePageAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'protected', 'bao-cao-health-check.html'));
});
/** Ticket Jira HQ (ABI) cho Health-Check: tạo từ fromDay hoặc còn mở, kèm SLA "Time to first response" + "Time to resolution". Cache 5 phút. */
const healthJiraCache = new Map();
async function healthJiraRows(fromDay, refresh, updatedFrom) { // updatedFrom: lấy thêm ticket cũ vừa cập nhật (Dashboard cần ticket cũ mới đóng)
  const cacheKey = `${fromDay}|${updatedFrom || ''}`;
  const hit = healthJiraCache.get(cacheKey);
  if (hit && !refresh && Date.now() - hit.at < 5 * 60 * 1000) return hit.rows;
  const t0 = Date.now();
  const project = process.env.ABI_JIRA_PROJECT || 'HQ';
  const resId = 'customfield_10120';
  const frtId = await jira.resolveFieldId('Time to first response').catch(() => null);
  const fields = ['summary', 'status', 'created', 'updated', 'resolutiondate', 'assignee', 'priority', resId, frtId].filter(Boolean);
  const { issues } = await jira.searchIssuesWithTicketPriority({ jql: `project = "${project}" AND (created >= "${fromDay} 00:00" OR statusCategory != Done${updatedFrom ? ` OR updated >= "${updatedFrom} 00:00"` : ''}) ORDER BY created DESC`, maxTotal: 3000, fields });
  const sla = {}; const need = [];
  for (const i of issues) {
    const f = i.fields || {};
    const s = { res: f[resId] && typeof f[resId] === 'object' ? f[resId] : undefined, frt: frtId && f[frtId] && typeof f[frtId] === 'object' ? f[frtId] : undefined };
    sla[i.key] = s;
    if ((!s.res || (frtId && !s.frt) || !frtId) && !/cancel|won.?t do/i.test(String((f.status && f.status.name) || ''))) need.push(i.key);
  }
  // Jira có thể không trả field SLA trong kết quả tìm kiếm → đọc SLA từng ticket (tối đa 600)
  let missing = 0;
  if (need.length) {
    const { results, errors } = await jira.getIssuesSlaBulk(need.slice(0, 600));
    missing = Object.keys(errors).length + Math.max(0, need.length - 600);
    Object.entries(results).forEach(([k, vals]) => {
      const res = (vals || []).find((v) => /resolution/i.test(String(v.name || '')));
      const frt = (vals || []).find((v) => /first response/i.test(String(v.name || '')));
      sla[k] = { res: sla[k].res || res, frt: sla[k].frt || frt };
    });
  }
  const rows = healthCheck.rowsFromJira(issues, sla);
  rows.__slaMissing = missing;
  console.log(`[health-check] Jira ${project}: ${rows.length} ticket (đọc SLA riêng ${need.length}) trong ${Math.round((Date.now() - t0) / 1000)}s`);
  healthJiraCache.set(cacheKey, { at: Date.now(), rows });
  return rows;
}
/* Dashboard: ticket ABI lấy từ Jira HQ, cùng nguồn và cách tính với Health-Check.
   GET /api/dashboard/abi-jira?from=YYYY-MM-DD[&updated_from=YYYY-MM-DD] → { projects, rows, warning }; mỗi dòng đã ghi đúng dự án ABI DMS / ABI PG (abiProject.js) */
app.get('/api/dashboard/abi-jira', requireAuth, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!jira.isConfigured()) return res.status(501).json({ error: 'Server chưa cấu hình kết nối Jira.' });
  const day = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : '');
  const from = day(req.query.from);
  if (!from) return res.status(400).json({ error: 'Thiếu ngày bắt đầu (from).' });
  try {
    const rows = await healthJiraRows(from, false, day(req.query.updated_from));
    const jiraBase = String(process.env.JIRA_BASE_URL || '').replace(/\/+$/, '');
    res.json({ projects: [abiProject.DMS, abiProject.PG], ticketUrl: jiraBase ? jiraBase + '/browse/' : '', warning: [rows.length >= 3000 ? 'chạm giới hạn 3000 ticket' : '', rows.__slaMissing ? `${rows.__slaMissing} ticket không đọc được SLA` : ''].filter(Boolean).join(', '),
      rows: rows.map((t) => ({ name: t.name, subject: t.subject, project: abiProject.projectOf(t.subject), priority: t.priority, status: t.status, opening_date: t.opening_date, resolution_date: t.resolution_date, first_responded_on: t.first_responded_on, jira: { open: t._open, res: t._res, frt: t._frt } })) });
  } catch (e) { console.error('[dashboard/abi-jira] lỗi:', e.message); res.status(502).json({ error: e.message }); }
});
app.get('/api/bao-cao/health-check', requireAuth, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const projects = loadInstructionProjects().map((p) => ({ code: p.code, name: p.name || p.label || p.code }));
  const project = String(req.query.project || 'MerapLion_eSales');
  if (!projects.some((p) => p.code === project)) return res.status(400).json({ error: 'Dự án không hợp lệ.' });
  // ABI DMS và ABI PG: ticket lấy từ Jira HQ (SLA đúng theo Jira); các dự án khác lấy từ ERP
  const useJira = abiProject.isAbiJira(project) && jira.isConfigured();
  if (!useJira && !erp.isConfigured()) return res.status(501).json({ error: 'Server chưa cấu hình kết nối ERP.', projects });
  const nowVN = new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);
  const week = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.week || '')) ? String(req.query.week) : nowVN;
  const { mondayOf, addDays } = require('./weeklyReport');
  const ws = mondayOf(week); const we = addDays(ws, 6);
  const fromDay = [addDays(ws, -60), (() => { const d = new Date(`${ws.slice(0, 7)}-01T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() - 2); return d.toISOString().slice(0, 10); })()].sort()[0];
  const cs03Of = async () => {
    const cs03 = (await kpiComplaint.store.readAll().catch(() => [])) || [];
    return (Array.isArray(cs03) ? cs03 : []).filter((e) => e.project === project && e.date >= ws && e.date <= we)
      .map((e) => ({ date: e.date, channel: e.channel || '', content: e.note || e.issue || '', ticket: e.issue || '', serious: false, status: '', source: 'CS03', member: e.member }));
  };
  if (useJira) {
    try {
      const allRows = await healthJiraRows(fromDay, Boolean(req.query.refresh));
      const rows = allRows.filter((t) => abiProject.projectOf(t.subject) === project);
      const cs03Week = await cs03Of();
      const metrics = healthCheck.compute(rows, { weekStart: ws, complaints: cs03Week, source: 'jira' });
      const compact = rows.map((t) => ({ name: t.name, subject: t.subject, status: t.status, priority: t.priority, opening: t.opening_date }));
      const jiraBase = String(process.env.JIRA_BASE_URL || '').replace(/\/+$/, '');
      return res.json({ project, projects, weekStart: ws, weekEnd: we, metrics, cs03: cs03Week, saved: await healthCheck.getSaved(project, ws), history: await healthCheck.history(project), compact,
        source: 'jira', ticketUrl: jiraBase ? jiraBase + '/browse/' : '', erpUrl: '',
        warnings: [allRows.length >= 3000 ? 'Chạm giới hạn 3000 ticket Jira — số liệu có thể thiếu.' : '', allRows.__slaMissing ? `${allRows.__slaMissing} ticket không đọc được SLA Jira.` : ''].filter(Boolean) });
    } catch (e) { console.error('[health-check] lỗi Jira:', e.message); return res.status(502).json({ error: 'Không lấy được dữ liệu Jira: ' + e.message, projects }); }
  }
  try {
    const [openR, recentR] = await Promise.all([
      erp.fetchTickets({ projects: [project], statuses: healthCheck.BACKLOG_STATUSES, limit: 3000 }),
      erp.fetchTickets({ projects: [project], openingFrom: fromDay, openingTo: we, limit: 5000 }),
    ]);
    const openRows = openR.data || openR || []; const recent = recentR.data || recentR || [];
    // người xử lý: _assign + ToDo đang mở; ticket mở mà không có ToDo Open → người được giao gần nhất
    const names = openRows.map((t) => t.name);
    const todo = names.length ? await erp.fetchTodoAssignees(names, { activeOnly: true }) : {};
    const curOf = (t) => { try { const a = JSON.parse(t._assign || '[]'); return Array.isArray(a) ? a.filter(Boolean) : []; } catch (_) { return []; } };
    const noOne = openRows.filter((t) => !curOf(t).length && !(todo[t.name] || []).length).map((t) => t.name);
    const last = noOne.length ? await erp.fetchTodoAssignees(noOne, { lastOnly: true }) : {};
    const assignees = {}; names.forEach((n) => { assignees[n] = [...(todo[n] || []), ...(last[n] || [])]; });
    const saved = await healthCheck.getSaved(project, ws);
    // complain ghi nhận ở KPI CS03 trong tuần của dự án
    const cs03Week = await cs03Of();
    const metrics = healthCheck.compute([...openRows, ...recent], { weekStart: ws, assignees, complaints: cs03Week });
    // danh sách gọn để trang tự đếm lại "lỗi sau release" khi nhập release mới
    const compact = [...new Map([...openRows, ...recent].map((t) => [t.name, { name: t.name, subject: t.subject || '', status: t.status || '', priority: t.priority || '', opening: t.opening_date || t.creation || '' }])).values()];
    res.json({ project, projects, weekStart: ws, weekEnd: we, metrics, cs03: cs03Week, saved, history: await healthCheck.history(project), compact, erpUrl: erp.getBaseUrl(),
      source: 'erp', ticketUrl: erp.getBaseUrl() ? erp.getBaseUrl().replace(/\/+$/, '') + '/app/ticket/' : '',
      warnings: [openRows.length >= 3000 || recent.length >= 5000 ? 'Chạm giới hạn số ticket truy vấn — số liệu có thể thiếu.' : ''].filter(Boolean) });
  } catch (e) { console.error('[health-check] lỗi:', e.message); res.status(502).json({ error: 'Không lấy được dữ liệu ERP: ' + e.message, projects }); }
});
app.post('/api/bao-cao/health-check', requireAuth, async (req, res) => {
  try { const b = req.body || {}; res.json({ ok: true, saved: await healthCheck.save({ project: b.project, weekStart: b.weekStart, manual: b.manual, metrics: b.metrics }, req.session.username) }); }
  catch (e) { res.status(400).json({ error: e.message }); }
});

/* ---------- Báo Cáo Ma Trận Dự Án: CS chính + backup, Dev chính + backup (projectMatrix.js) ----------
   GET  /api/bao-cao/ma-tran-du-an       → bản mới nhất (chưa có: phân bổ ở project-matrix-default.json) + danh sách thành viên
   GET  /api/bao-cao/ma-tran-du-an/erp?projects=[mã]   → số ticket mở theo dự án + gợi ý dev từ người đang assign (ticket mở + mở trong 60 ngày), đệm 10 phút
   POST /api/bao-cao/ma-tran-du-an {projects, rows, names, effectiveDate, baseSavedAt} → lưu phiên bản mới */
const projectMatrix = require('./projectMatrix');
const readCreatorsCfg = () => { try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'ticket-creators.json'), 'utf8')) || {}; } catch (_) { return {}; } };
async function matrixDevs(warnings) { // CHỈ thành viên User Group "Team DEV- CS2" (ô Assign To User Group trên ERP)
  if (!erp.isConfigured()) return [];
  const { group, members } = await effortDecMembers(warnings);
  if (!members.length && !warnings.length) warnings.push(`User Group "${group}" trên ERP chưa có thành viên.`);
  return [...new Set(members.map((x) => String(x).trim().toLowerCase()).filter(Boolean))];
}
app.get('/bao-cao/ma-tran-du-an', requirePageAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'protected', 'bao-cao-ma-tran-du-an.html'));
});
app.get('/api/bao-cao/ma-tran-du-an', requireAuth, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const warnings = []; const cfg = readCreatorsCfg();
    const [versions, dev] = await Promise.all([projectMatrix.readVersions(), matrixDevs(warnings)]);
    const cur = versions[0] || null; const { projects, rows, draft } = projectMatrix.current(cur);
    const toolProjects = loadInstructionProjects().map((p) => ({ code: p.code, name: p.name || p.label || p.code })); // để thêm lại dự án chưa có trong ma trận
    const cs = [...new Set([...(cfg.creators || []), ...rows.flatMap((r) => [r.csMain, ...r.csBackup])].map((x) => String(x || '').trim().toLowerCase()).filter((x) => x.includes('@')))];
    const erpNames = erp.isConfigured() ? await erp.getUserNames([...cs, ...dev]) : {};
    res.json({ projects, toolProjects, rows, draft, cs, dev, erpNames, names: (cur && cur.names) || {}, saved: cur ? { savedAt: cur.savedAt, savedBy: cur.savedBy, effectiveDate: cur.effectiveDate } : null,
      history: versions.slice(0, 10).map((v) => ({ savedAt: v.savedAt, savedBy: v.savedBy, effectiveDate: v.effectiveDate })), persisted: projectMatrix.store.isGithubBacked(), erp: erp.isConfigured(), warnings });
  } catch (e) { console.error('[ma-tran-du-an] lỗi:', e.message); res.status(500).json({ error: e.message }); }
});
let matrixErpCache = null;
app.get('/api/bao-cao/ma-tran-du-an/erp', requireAuth, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!erp.isConfigured()) return res.status(501).json({ error: 'Server chưa cấu hình kết nối ERP.' });
  const projects = [...new Set(parseJsonArrayParam(req.query.projects).map((x) => String(x).trim()).filter(Boolean))].sort().slice(0, 60);
  if (!projects.length) return res.status(400).json({ error: 'Ma trận chưa có dự án nào.' });
  const key = projects.join('|');
  if (matrixErpCache && matrixErpCache.key === key && Date.now() - matrixErpCache.at < 10 * 60 * 1000) return res.json(matrixErpCache.data);
  try {
    const warnings = [];
    const from = new Date(Date.now() + 7 * 3600 * 1000 - 60 * 86400000).toISOString().slice(0, 10);
    const [openR, recentR, dev] = await Promise.all([
      erp.fetchTickets({ projects, statuses: healthCheck.BACKLOG_STATUSES, limit: 3000 }), erp.fetchTickets({ projects, openingFrom: from, limit: 3000 }), matrixDevs(warnings)]);
    const openRows = openR.data || openR || []; const openSet = new Set(openRows.map((t) => t.name));
    const recent = (recentR.data || recentR || []).filter((t) => !openSet.has(t.name)).sort((a, b) => String(b.opening_date || '').localeCompare(String(a.opening_date || '')));
    const all = [...openRows, ...recent]; const MAX = 400; const scan = all.slice(0, MAX); let failed = 0;
    const assign = {};
    for (let i = 0; i < scan.length; i += 8) {
      await Promise.all(scan.slice(i, i + 8).map(async (t) => {
        const hit = assignCache.get(t.name);
        if (hit && Date.now() - hit.at < 10 * 60 * 1000) { assign[t.name] = hit.list; return; }
        try { assign[t.name] = await erp.getAssignments('Ticket', t.name); assignCache.set(t.name, { at: Date.now(), list: assign[t.name] }); } catch (_) { failed++; }
      }));
    }
    if (failed) warnings.push(`${failed} ticket không đọc được người assign.`);
    const out = projectMatrix.analyze(all.map((t) => ({ project: t.project, open: openSet.has(t.name), assign: assign[t.name] || [] })), dev);
    const data = { ...out, scanned: scan.length, total: all.length, from, warnings };
    if (!failed && dev.length) matrixErpCache = { key, at: Date.now(), data };
    res.json(data);
  } catch (e) { console.error('[ma-tran-du-an/erp] lỗi:', e.message); res.status(502).json({ error: 'Không lấy được dữ liệu ERP: ' + e.message }); }
});
app.post('/api/bao-cao/ma-tran-du-an', requireAuth, async (req, res) => {
  try { const d = await projectMatrix.save(req.body || {}, req.session.username); res.json({ ok: true, saved: { savedAt: d.savedAt, savedBy: d.savedBy, effectiveDate: d.effectiveDate } }); }
  catch (e) { res.status(e.status || 400).json({ error: e.message }); }
});

app.get('/bao-cao/effort', requirePageAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'protected', 'baocao-effort.html'));
});
app.get('/bao-cao/cs-am', requirePageAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'protected', 'baocao-cs-am.html'));
});
// URL cũ (trước khi chuyển sang chức năng "Báo Cáo") — giữ để các đường dẫn đã lưu vẫn dùng được
app.get('/kpiteam/bao-cao-tuan', requirePageAuth, (req, res) => res.redirect(301, '/bao-cao/tuan-erp'));

/* ---------- API: mã hóa/giải mã password Windows (key hệ thống giữ ở server) ---------- */
app.post('/api/khac/mahoa-password', requireAuth, (req, res) => {
  try {
    const { mode, text } = req.body || {};
    if (!text || typeof text !== 'string') {
      return res.status(400).json({ error: 'Thiếu nội dung cần xử lý.' });
    }
    let result;
    if (mode === 'decrypt') {
      result = hqDecrypt(text);
    } else {
      result = hqEncrypt(text);
    }
    res.json({ ok: true, result });
  } catch (e) {
    console.error('[khac/mahoa-password] lỗi:', e.message);
    res.status(400).json({ error: 'Không xử lý được — kiểm tra lại nội dung (đúng chuỗi Base64 nếu đang Giải mã).' });
  }
});

app.get('/crs/loi-nhuan-du-an', requirePageAuth, (req, res) => {
  res.sendFile(path.join(__dirname, 'protected', 'crs-loi-nhuan-du-an.html'));
});

app.get('/crs/pakd-bao-gia', requirePageAuth, (req, res) => {
  res.sendFile(path.join(__dirname, 'protected', 'crs-pakd-bao-gia.html'));
});

/* PAKD & Báo giá Crs: mỗi dự án 1 file mẫu trong crs-templates/, cấu hình mặc định ở crs-projects.json.
   Trình duyệt tải mẫu về, điền est rồi tự xuất file — server không lưu gì. */
function crsProjects() {
  try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'crs-projects.json'), 'utf8')).projects || []; }
  catch (e) { console.error('[crs/pakd] không đọc được crs-projects.json:', e.message); return []; }
}
app.get('/api/crs/pakd/projects', requireAuth, (req, res) => {
  res.json({ projects: crsProjects().map(({ template, ...p }) => ({ ...p, hasTemplate: Boolean(template) })) });
});
app.get('/api/crs/pakd/template/:code', requireAuth, (req, res) => {
  const p = crsProjects().find((x) => x.code === req.params.code);
  if (!p || !p.template) return res.status(404).json({ error: 'Dự án chưa có file mẫu PAKD.' });
  const file = path.join(__dirname, 'crs-templates', path.basename(p.template));
  if (!fs.existsSync(file)) return res.status(404).json({ error: `Thiếu file mẫu crs-templates/${path.basename(p.template)}.` });
  res.set('Cache-Control', 'no-store');
  res.sendFile(file);
});
// PAKD đã lưu: danh sách / chi tiết (để mở lại) / file xlsx / lưu / xoá
const crsPakd = require('./crsPakdStore');
/** Tên file tải về có dấu tiếng Việt: filename* UTF-8 + bản không dấu cho trình duyệt cũ. */
const dlName = (name) => `attachment; filename="${name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D').replace(/[^\x20-\x7e]|"/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`;
const pakdErr = (res, e) => { if (!e.status) console.error('[crs-pakd]', e.message); res.status(e.status || 400).json({ error: e.message }); };
app.get('/api/crs/pakd/saved', requireAuth, async (req, res) => {
  try { res.json({ items: await crsPakd.list(), persistent: crsPakd.isPersistent() }); } catch (e) { pakdErr(res, e); }
});
app.get('/api/crs/pakd/saved/:id', requireAuth, async (req, res) => {
  try { const { fileB64, ...r } = await crsPakd.get(req.params.id); res.set('Cache-Control', 'no-store'); res.json(r); } catch (e) { pakdErr(res, e); }
});
app.get('/api/crs/pakd/saved/:id/file', requireAuth, async (req, res) => {
  try {
    const r = await crsPakd.get(req.params.id);
    res.set('Cache-Control', 'no-store');
    res.set('Content-Disposition', dlName(r.fileName || 'PAKD.xlsx')).type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').send(Buffer.from(r.fileB64, 'base64'));
  } catch (e) { pakdErr(res, e); }
});
app.post('/api/crs/pakd/saved', requireAuth, async (req, res) => {
  try { const item = await crsPakd.save(req.body || {}, req.session.username); console.log(`[crs-pakd] ${req.session.username} lưu ${item.id}`); res.json({ item }); } catch (e) { pakdErr(res, e); }
});
app.delete('/api/crs/pakd/saved/:id', requireAuth, async (req, res) => {
  try { await crsPakd.remove(req.params.id); console.log(`[crs-pakd] ${req.session.username} xoá ${req.params.id}`); res.json({ ok: true }); } catch (e) { pakdErr(res, e); }
});
// Mẫu file Crs trống gửi dev est (dùng chung mọi dự án), tên file theo khách hàng + tháng hiện tại
app.get('/api/crs/pakd/crs-template', requireAuth, (req, res) => {
  const file = path.join(__dirname, 'crs-templates', 'Crs_Template.xlsx');
  if (!fs.existsSync(file)) return res.status(404).json({ error: 'Thiếu file crs-templates/Crs_Template.xlsx.' });
  const p = crsProjects().find((x) => x.code === req.query.project) || {};
  const now = new Date(Date.now() + 7 * 3600 * 1000); // giờ VN
  const who = String(p.customer || p.name || req.query.customer || '').replace(/[\\/:*?"<>|]/g, '').trim() || 'Du an';
  res.set('Cache-Control', 'no-store');
  res.set('Content-Disposition', dlName(`Crs ${who}_Tháng ${now.getUTCMonth() + 1}.${now.getUTCFullYear()}.xlsx`));
  res.sendFile(file);
});

/* ---------- API: lấy ticket từ ERPNext (đăng nhập bằng email/mật khẩu) ----------
   projects / statuses: gửi dạng JSON array trong query string, ví dụ
   ?projects=["ABI_eSales_Support","Sabeco_PG"]&statuses=["Open","Working"] */
app.get('/api/erp/tickets', requireAuth, async (req, res) => {
  if (!erp.isConfigured()) {
    return res.status(501).json({
      error: 'Server chưa cấu hình kết nối ERP (thiếu ERP_BASE_URL và ERP_API_KEY/ERP_API_SECRET hoặc ERP_USER/ERP_PASS).',
    });
  }
  try {
    const projects = parseJsonArrayParam(req.query.projects);
    const statuses = parseJsonArrayParam(req.query.statuses);
    const openingFrom = req.query.opening_from || undefined;
    const openingTo = req.query.opening_to || undefined;
    const modifiedFrom = req.query.modified_from || undefined;
    const modifiedTo = req.query.modified_to || undefined;
    const limit = req.query.limit ? Number(req.query.limit) : undefined;
    const data = await erp.fetchTickets({ projects, statuses, openingFrom, openingTo, modifiedFrom, modifiedTo, limit });
    const base = String(erp.getBaseUrl() || '').replace(/\/+$/, '');
    res.json({ ...data, ticketUrl: base ? base + '/app/ticket/' : '' });
  } catch (e) {
    console.error('[erp/tickets] lỗi:', e.message);
    res.status(502).json({ error: e.message });
  }
});

/* ---------- Bảng đơn giá nhân công master (rate-master.json) cho trang Lợi Nhuận Crs — dùng chung cho nguồn ERP, SynergyHub và upload file ---------- */
app.get('/api/crs/rate-master', requireAuth, (req, res) => {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(__dirname, 'rate-master.json'), 'utf8'));
    const rates = (Array.isArray(j.rates) ? j.rates : [])
      .map((r) => ({ designation: String(r.designation || '').trim(), perHour: Number(r.perHour), perDay: Number(r.perDay) || null, perMonth: Number(r.perMonth) || null }))
      .filter((r) => r.designation && Number.isFinite(r.perHour) && r.perHour > 0);
    if (!rates.length) return res.status(500).json({ error: 'rate-master.json không có dòng đơn giá hợp lệ (cần designation và perHour > 0).' });
    res.json({ rates });
  } catch (e) {
    console.error('[crs/rate-master] lỗi:', e.message);
    res.status(500).json({ error: 'Không đọc được rate-master.json: ' + e.message });
  }
});

/* ---------- SynergyHub: danh sách dự án + giờ công (cho trang Lợi nhuận Crs) ----------
   Cùng máy chủ ERP nên dùng tài khoản ERP đã cấu hình. Cấu trúc phản hồi được tự dò (synergyhub.js) và trả kèm `diagnostics`.
   GET /api/synergyhub/projects[?raw=1]
   GET /api/synergyhub/time-logs?project=<tên dự án>&from_date=YYYY-MM-DD&to_date=YYYY-MM-DD[&approval_status=][&raw=1] */
function shError(res, what, e) {
  console.error(`[synergyhub/${what}] lỗi:`, e.message);
  res.status(502).json({ error: `SynergyHub (${what}): ${e.message}` });
}
app.get('/api/synergyhub/projects', requireAuth, async (req, res) => {
  if (!erp.isConfigured()) return res.status(501).json({ error: 'Server chưa cấu hình kết nối ERP.' });
  try {
    // không gửi bộ lọc rỗng (có thể bị hiểu là "lọc theo chuỗi rỗng"); chỉ gửi tham số phân trang
    const call = async (params) => { const b = await erp.callMethod(synergyhub.METHODS.projects, params); return b.message !== undefined ? b.message : b; };
    const { message, info } = await synergyhub.fetchAllPages(call, {}, { pageSize: 1000 });
    const out = synergyhub.normalizeProjects(message);
    out.diagnostics.paging = info;
    const body = message;
    if (req.query.raw) out.raw = body;
    res.json(out);
  } catch (e) { shError(res, 'projects', e); }
});
app.get('/api/synergyhub/time-logs', requireAuth, async (req, res) => {
  if (!erp.isConfigured()) return res.status(501).json({ error: 'Server chưa cấu hình kết nối ERP.' });
  const project = String(req.query.project || '').trim();
  const from_date = String(req.query.from_date || ''); const to_date = String(req.query.to_date || '');
  const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  if (!project || project.length > 300 || !DATE_RE.test(from_date) || !DATE_RE.test(to_date)) {
    return res.status(400).json({ error: 'Thiếu hoặc sai tham số project / from_date / to_date (YYYY-MM-DD).' });
  }
  try {
    // đúng bộ tham số mà giao diện SynergyHub gửi (các ô để trống thì gửi chuỗi rỗng) + tham số phân trang; lấy HẾT các trang
    const base = { from_date, to_date, employee: '', department: '', project, activity_type: '', approval_status: String(req.query.approval_status || '') };
    const call = async (params) => { const b = await erp.callMethod(synergyhub.METHODS.timeLogs, params); return b.message !== undefined ? b.message : b; };
    const { message, info } = await synergyhub.fetchAllPages(call, base, { pageSize: 500 });
    const out = synergyhub.normalizeTimeLogs(message, { from_date, to_date });
    out.diagnostics.paging = info;
    const body = message;
    if (req.query.raw) out.raw = body;
    res.json(out);
  } catch (e) { shError(res, 'time-logs', e); }
});

/* ---------- SynergyHub Tasks (CS25 cách 2): task được giao cho thành viên, hạn dự kiến vs ngày hoàn thành ----------
   Hàm API Tasks: synergyhub.api.dynamic_permissions.get_filtered_tasks_with_context (ghi đè bằng biến SYNERGYHUB_TASKS_METHOD hoặc ?method=).
   GET /api/synergyhub/tasks[?method=&refresh=1]  → số task, cột nhận được, mẫu (chẩn đoán)
   GET /api/kpi/crplan-auto?member=<email>&level=&month=<YYYY-MM>[&projects=[tên dự án SynergyHub đã chọn]]  → Actual = task đúng hạn ÷ task được giao (hạn trong tháng) */
let synergyTasksCache = null;
/** Lấy HẾT task: gọi đúng bộ tham số mà trang Tasks gửi (filters rỗng, không lọc dự án, báo cáo toàn bộ), phân trang bằng limit_start / limit_page_length. */
async function loadSynergyTasks({ method, refresh } = {}) {
  const m = method && /^synergyhub\.api\.[a-z0-9_.]+$/i.test(method) ? method : (process.env.SYNERGYHUB_TASKS_METHOD || synergyhub.METHODS.tasks);
  if (!refresh && synergyTasksCache && synergyTasksCache.method === m && Date.now() - synergyTasksCache.at < 3 * 60 * 1000) return synergyTasksCache.data;
  const PAGE = 5000; const MAX = 100000; const all = []; let rowsRaw = []; let pages = 0; let firstMsg = null; let sig = null;
  try {
    for (let start = 0; start < MAX; start += PAGE) {
      const b = await erp.callMethod(m, { filters: '{}', project: '', limit_start: String(start), limit_page_length: String(PAGE), context: 'report_view', my_tasks_only: 'false' });
      const msg = b.message !== undefined ? b.message : b;
      if (firstMsg === null) firstMsg = msg;
      const found = synergyhub.findRows(msg); const rows = found ? found.rows : [];
      if (!rows.length) break;
      const s2 = `${rows.length}|${JSON.stringify(rows[0])}`; if (s2 === sig) break; sig = s2; // hàm bỏ qua limit_start → tránh lặp vô hạn
      all.push(...rows); pages++;
      if (rows.length < PAGE) break;
    }
  } catch (e) {
    const err = new Error(`Không gọi được hàm Tasks của SynergyHub (${m}): ${e.message}`); err.tried = [{ method: m, error: String(e.message).slice(0, 220) }]; throw err;
  }
  const out = synergyhub.normalizeTasks(all.length ? { data: all } : firstMsg);
  out.method = m; out.diagnostics.paging = { pages, fetched: all.length, pageSize: PAGE };
  synergyTasksCache = { at: Date.now(), method: m, data: out };
  return out;
}
app.get('/api/synergyhub/tasks', requireAuth, async (req, res) => {
  if (!erp.isConfigured()) return res.status(501).json({ error: 'Server chưa cấu hình kết nối ERP.' });
  try {
    const out = await loadSynergyTasks({ method: String(req.query.method || ''), refresh: Boolean(req.query.refresh) });
    res.json({ method: out.method, total: out.tasks.length, diagnostics: out.diagnostics, sample: out.tasks.slice(0, 5) });
  } catch (e) { res.status(502).json({ error: e.message, tried: e.tried || [] }); }
});
/* ---------- SynergyHub: tạo task (tab "Task SynergyHub" ở trang Tạo Ticket) ----------
   Dùng đúng các hàm mà trang SynergyHub gọi, bằng tài khoản ERP của server (task ghi người tạo = tài khoản đó):
   GET  /api/synergyhub/task-form?project=<ID dự án hoặc link #/projects/ID> → dự án, thành viên, loại task, epic, sprint
   POST /api/synergyhub/task {project, subject, description, sh_task_type, priority, status, exp_start_date, exp_end_date,
        assignees[], sh_epic, sh_sprint, story_points, expected_time (giờ), dry_run, force} → synergyhub.api.tasks.save_task(task_dict)
        Tạo xong đọc lại task; SynergyHub chưa lưu ngày / Expected Time thì ghi bổ sung, vẫn không được thì trả `warnings`.
   POST /api/synergyhub/attachments (multipart: task, files[]) → đính kèm ảnh vào task vừa tạo và chèn vào mô tả */
const SH_PRIORITIES = ['Low', 'Medium', 'High', 'Critical'];
// SH Task Type trên SynergyHub (chụp 12/2026), chỉ dùng khi không kết nối được ERP
const SH_TYPES_OFFLINE = ['Bug', 'Development', 'Enhancement', 'Epic', 'Feature', 'Preparation', 'Research', 'Research & Spike', 'Review', 'Spike', 'Support'];
const SH_NEW_STATUSES = ['Open', 'Working']; // trang SynergyHub chỉ cho 2 trạng thái này khi tạo task mới
const shMsg = (b) => (b && b.message !== undefined ? b.message : b);
const shRecent = new Map(); // chống bấm tạo trùng: project|subject -> thời điểm
const shCreated = new Map(); // mã task vừa tạo từ tool -> { at, subject } (chỉ cho đính kèm ảnh vào các task này)
const shNorm = (x) => String(x || '').replace(/\s+/g, ' ').trim().toLowerCase();
/** Đọc task thật trên ERP. SynergyHub có 2 nguồn task (SH Task của SynergyHub, Task của ERPNext); chỉ nhận bản ghi đúng tiêu đề vừa tạo. */
async function shReadTask(name, subject) {
  let err = null;
  for (const doctype of ['SH Task', 'Task']) {
    try { const doc = await erp.getDoc(doctype, name); if (doc && shNorm(doc.subject) === shNorm(subject)) return { doctype, doc }; }
    catch (e) { if (!err || err.status === 404) err = e; }
  }
  throw new Error(err ? err.message : 'không tìm thấy task vừa tạo');
}
const shDay = (v) => String(v || '').slice(0, 10);
/** Đối chiếu ngày và Expected Time đã chọn với task vừa lưu; thiếu/sai thì ghi bổ sung rồi đọc lại. Trả về danh sách cảnh báo (rỗng = đã đủ). */
async function shEnsureSaved(name, subject, want) {
  const need = Object.entries(want).filter(([, v]) => v);
  if (!need.length) return [];
  const vn = { exp_start_date: 'ngày bắt đầu', exp_end_date: 'ngày kết thúc', expected_time: 'Expected Time' };
  const miss = (doc) => need.filter(([k, v]) => (typeof v === 'number' ? Math.abs(Number(doc[k] || 0) - v) > 0.01 : shDay(doc[k]) !== v));
  const names = (l) => l.map(([k]) => vn[k]).join(', ');
  let cur;
  try { cur = await shReadTask(name, subject); } catch (e) { return [`Chưa kiểm tra được ngày, Expected Time trên SynergyHub (${e.message}). Mở task để xem lại.`]; }
  let left = miss(cur.doc);
  if (!left.length) return [];
  let why = '';
  try { await erp.updateDoc(cur.doctype, name, Object.fromEntries(left)); } catch (e) { why = e.message; }
  try { left = miss((await shReadTask(name, subject)).doc); } catch (e) { why = why || e.message; }
  return left.length ? [`SynergyHub chưa lưu ${names(left)}${why ? `: ${why}` : ''}. Mở task để điền tay.`] : [];
}
function shProjectId(v) {
  let s = String(v || '').trim();
  const m = s.match(/#\/projects\/([^/?#\s]+)/); if (m) { try { s = decodeURIComponent(m[1]); } catch (_) { s = m[1]; } }
  return /^[^<>"'`\\/#?]{2,140}$/.test(s) ? s : '';
}
async function shTaskForm(project) {
  const list = (doctype, fields, filters) => erp.callMethod('frappe.client.get_list', { doctype, fields, filters, limit_page_length: 0 }).then(shMsg);
  const [proj, members, types, epics, sprints] = await Promise.all([
    list('Project', ['name', 'project_name', 'status', 'project_type'], { name: project }),
    erp.callMethod('synergyhub.api.projects.get_project_team_members', { project_id: project }).then(shMsg),
    list('SH Task Type', ['name', 'type_name'], {}),
    list('SH Epic', ['name', 'title', 'status'], { project, status: ['!=', 'Completed'] }),
    list('SH Sprint', ['name', 'title', 'sh_epic', 'status', 'start_date', 'end_date'], { project, status: ['!=', 'Completed'] }),
  ]);
  const arr = (x) => (Array.isArray(x) ? x : (x && (x.data || x.members || x.team_members)) || []);
  const p = arr(proj)[0] || (arr(members).length ? { name: project } : null); // không đọc được Project nhưng có thành viên → vẫn dùng
  if (!p) return null;
  const seen = new Set();
  return {
    project: { id: p.name, name: p.project_name || p.name, status: p.status || '', type: p.project_type || '' },
    members: arr(members).map((m) => ({ user: String(m.user || m.email || '').toLowerCase(), name: m.full_name || m.user || '', role: m.role || '' }))
      .filter((m) => m.user && !seen.has(m.user) && seen.add(m.user)),
    types: arr(types).map((t) => t.name).filter(Boolean),
    epics: arr(epics).map((e) => ({ id: e.name, title: e.title || e.name, status: e.status || '' })),
    sprints: arr(sprints).map((s) => ({ id: s.name, title: s.title || s.name, epic: s.sh_epic || '', status: s.status || '', start: s.start_date || '', end: s.end_date || '' })),
    priorities: SH_PRIORITIES, statuses: SH_NEW_STATUSES,
  };
}
app.get('/api/synergyhub/task-form', requireAuth, async (req, res) => {
  if (!erp.isConfigured()) return res.status(501).json({ error: 'Server chưa cấu hình kết nối ERP.' });
  const project = shProjectId(req.query.project);
  if (!project) return res.status(400).json({ error: 'Nhập ID dự án SynergyHub hoặc dán link dạng …/synergyhub#/projects/<ID>.' });
  const erpUrl = erp.getBaseUrl();
  let timer;
  try {
    const form = await Promise.race([shTaskForm(project), new Promise((_, no) => { timer = setTimeout(() => no(new Error('ERP không trả lời sau 15 giây.')), 15000); })]);
    if (!form) return res.status(404).json({ error: `Không thấy dự án "${project}" trên SynergyHub (hoặc tài khoản ERP của server không xem được).` });
    res.json({ ...form, erpUrl });
  } catch (e) {
    // Không vào được ERP: vẫn cho soạn task rồi mở form SH Task điền sẵn trên ERP (epic, sprint, thành viên chọn tay ở đó)
    console.error('[synergyhub/task-form] dùng form tối thiểu vì:', e.message);
    res.json({ project: { id: project, name: project, status: '', type: '' }, members: [], types: SH_TYPES_OFFLINE, epics: [], sprints: [],
      priorities: SH_PRIORITIES, statuses: SH_NEW_STATUSES, erpUrl, offline: true, offlineReason: e.message });
  } finally { clearTimeout(timer); }
});
/** Mô tả task (chữ thường hoặc markdown đơn giản do AI sinh: ### tiêu đề, - / 1. danh sách, **đậm**, `code`) → HTML cho ô soạn thảo SynergyHub. */
function shTextToHtml(t) {
  const escH = (x) => x.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const inline = (x) => escH(x).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/`([^`]+)`/g, '<code>$1</code>');
  const out = []; let list = null; let para = [];
  const flushP = () => { if (para.length) { out.push(`<p>${para.map(inline).join('<br>')}</p>`); para = []; } };
  const closeL = () => { if (list) { out.push(`</${list}>`); list = null; } };
  for (const raw of String(t || '').replace(/\r\n?/g, '\n').trim().split('\n')) {
    const l = raw.replace(/\s+$/, '');
    let m;
    if ((m = l.match(/^\s*[-*•]\s+(.*)$/)) || (m = l.match(/^\s*\d+[.)]\s+(.*)$/))) {
      flushP(); const kind = /^\s*\d/.test(l) ? 'ol' : 'ul';
      if (list !== kind) { closeL(); out.push(`<${kind}>`); list = kind; }
      out.push(`<li>${inline(m[1])}</li>`); continue;
    }
    closeL();
    if ((m = l.match(/^#{1,6}\s+(.*)$/))) { flushP(); out.push(`<h4>${inline(m[1])}</h4>`); continue; }
    if (!l.trim()) { flushP(); continue; }
    para.push(l);
  }
  flushP(); closeL();
  return out.join('');
}
app.post('/api/synergyhub/task', requireAuth, async (req, res) => {
  if (!erp.isConfigured()) return res.status(501).json({ error: 'Server chưa cấu hình kết nối ERP.' });
  const b = req.body || {};
  const project = shProjectId(b.project);
  if (!project) return res.status(400).json({ error: 'Thiếu hoặc sai dự án SynergyHub.' });
  const subject = String(b.subject || '').replace(/\s+/g, ' ').trim();
  if (!subject) return res.status(400).json({ error: 'Nhập tiêu đề task (Subject).' });
  if (subject.length > 140) return res.status(400).json({ error: 'Tiêu đề tối đa 140 ký tự.' });
  const description = String(b.description || '');
  if (description.length > 20000) return res.status(400).json({ error: 'Mô tả quá dài (tối đa 20.000 ký tự).' });
  const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  const start = String(b.exp_start_date || ''); const end = String(b.exp_end_date || '');
  if ((start && !DATE_RE.test(start)) || (end && !DATE_RE.test(end))) return res.status(400).json({ error: 'Ngày phải theo dạng YYYY-MM-DD.' });
  if (start && end && end < start) return res.status(400).json({ error: 'Ngày kết thúc dự kiến phải sau ngày bắt đầu.' });
  const priority = String(b.priority || 'Medium'); const status = String(b.status || 'Open');
  if (!SH_PRIORITIES.includes(priority)) return res.status(400).json({ error: 'Priority không hợp lệ.' });
  if (!SH_NEW_STATUSES.includes(status)) return res.status(400).json({ error: 'Status khi tạo chỉ được Open hoặc Working.' });
  const sp = b.story_points === undefined || b.story_points === '' ? 0 : Number(b.story_points);
  if (!Number.isFinite(sp) || sp < 0 || sp > 1000) return res.status(400).json({ error: 'Story points không hợp lệ.' });
  const hours = String(b.expected_time ?? '').trim() === '' ? null : Number(b.expected_time);
  if (hours !== null && (!Number.isFinite(hours) || hours < 0 || hours > 10000)) return res.status(400).json({ error: 'Expected Time (giờ) không hợp lệ.' });
  try {
    const form = await shTaskForm(project);
    if (!form) return res.status(404).json({ error: `Không thấy dự án "${project}" trên SynergyHub.` });
    const type = String(b.sh_task_type || '');
    if (type && !form.types.includes(type)) return res.status(400).json({ error: `Loại task "${type}" không có trên SynergyHub.` });
    const epic = String(b.sh_epic || ''); const sprint = String(b.sh_sprint || '');
    if (epic && !form.epics.some((e) => e.id === epic)) return res.status(400).json({ error: 'Epic không thuộc dự án này (hoặc đã Completed).' });
    const sp0 = sprint ? form.sprints.find((s) => s.id === sprint) : null;
    if (sprint && !sp0) return res.status(400).json({ error: 'Sprint không thuộc dự án này (hoặc đã Completed).' });
    if (sp0 && epic && sp0.epic && sp0.epic !== epic) return res.status(400).json({ error: 'Sprint đã chọn thuộc epic khác.' });
    const raw = Array.isArray(b.assignees) ? b.assignees : String(b.assignees || '').split(/[,;\s]+/);
    const assignees = [...new Set(raw.map((x) => String(x || '').trim().toLowerCase()).filter(Boolean))];
    if (assignees.length > 10) return res.status(400).json({ error: 'Tối đa 10 người được giao.' });
    const members = new Set(form.members.map((m) => m.user));
    const notMember = assignees.filter((a) => !members.has(a));
    if (notMember.length) return res.status(400).json({ error: `Không phải thành viên dự án: ${notMember.join(', ')}` });

    const task = {
      isNew: true, tempId: `temp_${Date.now()}`, subject, project, description: shTextToHtml(description),
      sh_task_type: type, priority, status, exp_start_date: start, exp_end_date: end,
      assigned_to: assignees[0] || '', assigned_to_multiple: assignees, _assign: assignees, story_points: sp, expected_time: hours || null,
      sh_epic: epic || (sp0 && sp0.epic) || '', sh_sprint: sprint, sh_backlog: !sprint, depends_on_tasks: [],
    };
    if (b.dry_run) return res.json({ dry_run: true, task, project: form.project });

    const key = `${project}|${subject.toLowerCase()}`;
    const last = shRecent.get(key);
    if (last && Date.now() - last < 2 * 60 * 1000 && !b.force) return res.status(409).json({ error: 'Task cùng dự án + tiêu đề vừa được tạo cách đây dưới 2 phút (nghi tạo trùng).', duplicate: true });

    const msg = shMsg(await erp.callMethod('synergyhub.api.tasks.save_task', { task_dict: JSON.stringify(task) }));
    if (msg && msg.success === false) return res.status(502).json({ error: `SynergyHub từ chối: ${msg.error || msg.message || 'không rõ lý do'}` });
    const doc = (msg && (msg.task || msg.data)) || msg || {};
    const name = String(doc.name || '');
    if (!name) return res.status(502).json({ error: 'SynergyHub không trả về mã task — mở SynergyHub kiểm tra trước khi tạo lại.', response: msg });
    shRecent.set(key, Date.now());
    const saved = String(doc.subject || subject);
    shCreated.set(name, { at: Date.now(), subject: saved });
    const warnings = await shEnsureSaved(name, saved, { exp_start_date: start, exp_end_date: end, expected_time: hours });
    if (warnings.length) console.error(`[synergyhub/task] ${name}: ${warnings.join(' | ')}`);
    console.log(`[synergyhub/task] ${req.session && req.session.username ? req.session.username : 'user'} đã tạo ${name} (${project})${assignees.length ? ', giao ' + assignees.join(', ') : ''}`);
    res.json({ ok: true, name, subject: saved, project, warnings, url: `${erp.getBaseUrl()}/synergyhub#/tasks/${encodeURIComponent(name)}/popup`, projectUrl: `${erp.getBaseUrl()}/synergyhub#/projects/${encodeURIComponent(project)}` });
  } catch (e) { shError(res, 'task', e); }
});

app.get('/api/kpi/crplan-auto', requireAuth, async (req, res) => {
  if (!erp.isConfigured()) return res.status(501).json({ error: 'Server chưa cấu hình kết nối ERP.' });
  try {
    const config = kpiSla.loadConfig(); const c = config.crplan;
    const member = String(req.query.member || '').trim().toLowerCase();
    if (!loadProjectCreators().creators.includes(member)) return res.status(400).json({ error: 'Thành viên không nằm trong danh sách người tạo ticket.' });
    const level = String(req.query.level || '');
    if (!config.levels.includes(level)) return res.status(400).json({ error: 'Level không hợp lệ.' });
    const month = kpiSla.isMonthKey(req.query.month) ? String(req.query.month) : new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 7);
    const chosen = parseJsonArrayParam(req.query.projects).map((x) => String(x).trim().toLowerCase()).filter(Boolean); // dự án SynergyHub đã chọn trong danh sách (tên hoặc mã); rỗng = tất cả
    const data = await loadSynergyTasks({ refresh: Boolean(req.query.refresh) });
    const local = member.split('@')[0];
    const today = new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);
    const mine = data.tasks.filter((t) => t.assignees.includes(member) || t.assignees.includes(local));
    const projectsOfMember = [...new Set(mine.map((t) => t.project).filter(Boolean))].sort();
    const inProj = mine.filter((t) => !chosen.length || chosen.includes(t.project.trim().toLowerCase()));
    const rows = inProj.filter((t) => t.planned && t.planned.slice(0, 7) === month).map((t) => {
      let status; let pass = false; let decided = true;
      if (t.done) { if (t.done <= t.planned) { status = 'Đạt (đúng hạn)'; pass = true; } else status = 'Trễ hạn'; }
      else if (t.completedByStatus) { status = 'Hoàn thành (không có ngày hoàn thành)'; pass = true; }
      else if (t.planned < today) status = 'Quá hạn chưa xong';
      else { status = 'Đang thực hiện'; decided = false; }
      return { ...t, resultStatus: status, pass, decided };
    }).sort((a, b) => a.planned.localeCompare(b.planned));
    const decided = rows.filter((r) => r.decided); const pass = decided.filter((r) => r.pass).length;
    const actual = decided.length ? (pass / decided.length) * 100 : null;
    const th = c.thresholds[level]; const weight = c.weights[level]; const applicable = Boolean(th) && weight != null;
    const p = applicable ? require('./kpiSla').progressOf(actual, th) : null;
    res.json({
      month, member, level, method: data.method, projects: chosen,
      kpi: { code: c.code, applicable, thresholds: th || null, weight: applicable ? weight : null },
      result: { total: rows.length, decided: decided.length, pass, fail: decided.length - pass, pending: rows.length - decided.length, actual: actual == null ? null : Math.round(actual * 1e4) / 1e4,
        progress: p ? Math.round(p.progress * 1e4) / 1e4 : null, tier: p ? p.tier : null, band: p ? p.band : '', points: p && applicable ? Math.round(p.progress * weight * 1e2) / 1e4 : null },
      tasks: rows, projectsOfMember,
      diagnostics: { ...data.diagnostics, tasksInSynergyHub: data.tasks.length, assignedToMember: mine.length, afterProjectFilter: inProj.length, noPlannedForMember: inProj.filter((t) => !t.planned).length },
    });
  } catch (e) { console.error('[kpi/crplan-auto] lỗi:', e.message); res.status(502).json({ error: e.message, tried: e.tried || [] }); }
});

/* ---------- Báo Cáo Effort: effort từng thành viên = SỐ LƯỢNG ticket (ERP) + task (SynergyHub) được assign ----------
   GET /api/bao-cao/effort?from=YYYY-MM-DD&to=YYYY-MM-DD[&projects=[mã dự án ERP]][&mode=opened|assigned][&sources=ticket,task]
     Trang dùng mode=opened: ticket có Opening On trong khoảng; Nhóm CS (owner dự án) được tính toàn bộ ticket của dự án mình, Nhóm DEC tính ticket được assign.
     mode=assigned (mặc định): ticket được GIAO trong khoảng (ToDo tạo trong khoảng) · mode=opened: ticket có Opening On trong khoảng (người xử lý = _assign + lịch sử ToDo, kể cả ticket đã đóng)
     task SynergyHub: tính theo hạn dự kiến (planned) nằm trong khoảng; không lọc theo dự án ERP.
   Trả thêm groups {support:[email] = nhóm CS (Project Owner), handler:[email] = nhóm DEC (User Group DEC_USER_GROUP)} để lọc theo nhóm; thành viên của 2 nhóm luôn có mặt (0 nếu chưa được assign). Cách gộp/đếm: effortReport.js */
const DEC_USER_GROUP = process.env.DEC_USER_GROUP || 'Team DEV- CS2';
/* Owner 1 dự án có thể nhiều người: ô Project Owner + mọi trường *owner* / *manager* khác chứa email (trường tuỳ chỉnh)
   + bảng con Users của Project (dòng có cột "user", chỉ lấy email nội bộ @hqsoft). Đệm 10 phút. */
const projectOwnerCache = new Map(); // dự án → { at, owners }
const OWNER_EMAIL_DOMAIN = (process.env.CS_OWNER_DOMAIN || 'hqsoft.com.vn').toLowerCase();
async function ownersOfProject(code) {
  const hit = projectOwnerCache.get(code);
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.owners;
  const doc = await erp.getDoc('Project', code);
  const isMail = (v) => typeof v === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.trim());
  const set = new Set();
  for (const [k, v] of Object.entries(doc || {})) {
    if (/owner|manager/i.test(k) && k !== 'owner' && isMail(v)) set.add(v.trim().toLowerCase()); // "owner" = người tạo bản ghi, không tính
    if (Array.isArray(v)) v.forEach((row) => { if (row && isMail(row.user) && row.user.toLowerCase().endsWith('@' + OWNER_EMAIL_DOMAIN)) set.add(row.user.trim().toLowerCase()); });
  }
  const owners = [...set];
  projectOwnerCache.set(code, { at: Date.now(), owners });
  return owners;
}
function loadCsOwners() { // cs-owners.json: { owners: { "<mã dự án>": ["email", ...] } } — ưu tiên hơn dữ liệu ERP
  try {
    const j = JSON.parse(fs.readFileSync(path.join(__dirname, 'cs-owners.json'), 'utf8')) || {};
    const out = {};
    Object.entries(j.owners || {}).forEach(([k, v]) => { const list = (Array.isArray(v) ? v : [v]).map((x) => String(x || '').trim().toLowerCase()).filter(Boolean); if (list.length) out[k] = list; });
    return out;
  } catch (e) { return {}; }
}
async function effortCsOwners(projects, warnings, byProject) {
  const all = new Set(); const fixed = loadCsOwners();
  await Promise.all(projects.map(async (code) => {
    try { const o = fixed[code] || await ownersOfProject(code); byProject[code] = o; o.forEach((x) => all.add(x)); }
    catch (e) { byProject[code] = []; warnings.push(`Không đọc được owner dự án ${code} (nhóm CS): ${e.message}`); }
  }));
  return [...all];
}
async function effortDecMembers(warnings) {
  const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  try {
    let group = DEC_USER_GROUP;
    let m = await erp.getUserGroupMembers(group).catch((e) => (e.status === 404 || /404|not found/i.test(e.message) ? null : Promise.reject(e)));
    if (!m) { // tên trên ERP có thể khác khoảng trắng/gạch nối → tìm gần đúng
      const all = await erp.listUserGroups('CS2');
      group = all.find((g) => norm(g) === norm(DEC_USER_GROUP)) || all.find((g) => norm(g).includes('dev') && norm(g).includes('cs2'));
      if (!group) { warnings.push(`Không tìm thấy User Group "${DEC_USER_GROUP}" trên ERP (nhóm DEC).`); return { group: DEC_USER_GROUP, members: [] }; }
      m = await erp.getUserGroupMembers(group);
    }
    return { group, members: m.members.map((x) => x.email) };
  } catch (e) { warnings.push(`Không đọc được User Group "${DEC_USER_GROUP}" (nhóm DEC): ` + e.message); return { group: DEC_USER_GROUP, members: [] }; }
}
/* ---------- Ticket → Timesheet tháng: ai đã / chưa log timesheet các ngày T2–T6 trong tháng (ERP, chỉ đọc). Tính ở timesheetWeek.js ----------
   Thành viên = team Support: danh sách "creators" trong ticket-creators.json (giống KPI CS01/CS02).
   GET /api/ticket/timesheet?month=YYYY-MM&members=email1,email2 (bỏ trống = cả team) */
const tsWeekCache = new Map();
app.get('/api/ticket/timesheet', requireAuth, async (req, res) => {
  if (!erp.isConfigured()) return res.status(501).json({ error: 'Server chưa cấu hình kết nối ERP.' });
  const tsw = require('./timesheetWeek');
  const month = tsw.isMonth(req.query.month) ? String(req.query.month) : tsw.todayVN().slice(0, 7);
  const team = loadProjectCreators().creators;
  if (!team.length) return res.status(400).json({ error: 'Chưa có danh sách thành viên Support (ticket-creators.json → creators).' });
  const pick = String(req.query.members || '').split(',').map((x) => x.trim().toLowerCase()).filter((x) => team.includes(x));
  const emails = pick.length ? pick : team;
  const key = month + '|' + emails.slice().sort().join(','); const hit = tsWeekCache.get(key);
  if (hit && req.query.refresh !== '1' && Date.now() - hit.at < 5 * 60000) return res.json({ ...hit.data, cached: true });
  try {
    const names = await erp.getUserNames(team);
    const members = emails.map((email) => ({ email, name: names[email] || '' }));
    const data = { group: 'Team Support', allMembers: team.map((email) => ({ email, name: names[email] || '' })), ...(await tsw.fetchMonth(erp, { month, members })) };
    data.erpUrl = erp.getBaseUrl() || '';
    tsWeekCache.set(key, { at: Date.now(), data });
    res.json(data);
  } catch (e) {
    console.error('[timesheet] lỗi:', e.message);
    res.status(502).json({ error: e.message });
  }
});

app.get('/api/bao-cao/effort', requireAuth, async (req, res) => {
  if (!erp.isConfigured()) return res.status(501).json({ error: 'Server chưa cấu hình kết nối ERP.' });
  const isDay = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));
  const from = String(req.query.from || ''); const to = String(req.query.to || '');
  if (!isDay(from) || !isDay(to) || from > to) return res.status(400).json({ error: 'Khoảng ngày không hợp lệ (Từ ngày ≤ Đến ngày).' });
  if ((new Date(`${to}T00:00:00Z`) - new Date(`${from}T00:00:00Z`)) / 86400000 > 400) return res.status(400).json({ error: 'Khoảng ngày tối đa 400 ngày.' });
  const mode = req.query.mode === 'assigned' ? 'assigned' : 'opened'; // mặc định: theo ngày TẠO ticket (Opening On)
  const sources = String(req.query.sources || 'ticket,task').split(',').map((x) => x.trim());
  const all = loadInstructionProjects().map((p) => p.code);
  const asked = parseJsonArrayParam(req.query.projects).filter((p) => all.includes(p));
  const projects = asked.length ? asked : all;
  const warnings = []; const limit = 5000;
  const ticketPairs = []; const taskPairs = [];
  const diagnostics = { mode, projects: projects.length };
  // Nhóm CS = owner dự án (cs-owners.json, thiếu thì đọc ERP) · Nhóm DEC = User Group ERP "Team DEV- CS2"
  const ownersByProject = {};
  const [csOwners, dec] = await Promise.all([effortCsOwners(projects, warnings, ownersByProject), effortDecMembers(warnings)]);
  try {
    if (sources.includes('ticket')) {
      if (mode === 'assigned') {
        const todos = await erp.fetchTodos({ from, to });
        const names = [...new Set(todos.map((x) => x.reference_name).filter(Boolean))];
        const tickets = names.length ? await erp.fetchTicketsByNames(names) : [];
        const byName = new Map(tickets.filter((x) => projects.includes(x.project)).map((x) => [x.name, x]));
        diagnostics.todos = todos.length; diagnostics.ticketsFound = tickets.length; diagnostics.ticketsInProjects = byName.size;
        const seen = new Map(); // (ticket, người) → ngày giao sớm nhất trong khoảng
        for (const td of todos) {
          const tk = byName.get(td.reference_name); const who = String(td.allocated_to || '').trim().toLowerCase();
          if (!tk || !who) continue;
          const k = `${tk.name}|${who}`; const d = String(td.creation || '').slice(0, 10);
          if (!seen.has(k) || d < seen.get(k).date) seen.set(k, { tk, who, date: d });
        }
        for (const { tk, who, date } of seen.values()) ticketPairs.push({ name: tk.name, subject: tk.subject, project: tk.project, status: tk.status, priority: tk.priority, assignee: who, date, openedAt: tk.opening_date || tk.creation, resolvedAt: tk.resolution_date || (tk.status === 'Closed' ? tk.modified : '') });
      } else {
        const r = await erp.fetchTickets({ projects, openingFrom: from, openingTo: to, limit });
        const rows = r.data || r; diagnostics.tickets = rows.length;
        if (rows.length >= limit) warnings.push(`Chạm giới hạn ${limit} ticket — số liệu có thể thiếu.`);
        const hist = rows.length ? await erp.fetchTodoAssignees(rows.map((x) => x.name)) : {};
        for (const tk of rows) {
          let cur = []; try { const a = JSON.parse(tk._assign || '[]'); if (Array.isArray(a)) cur = a; } catch (_) { /* _assign rỗng */ }
          // DEC/người xử lý: người đang + từng được assign · CS: owner của dự án được tính MỌI ticket của dự án (kể cả ticket đã assign cho DEC)
          const who = new Set([...cur, ...(hist[tk.name] || []), ...(ownersByProject[tk.project] || [])].map((x) => String(x).trim().toLowerCase()).filter(Boolean));
          for (const w of who) ticketPairs.push({ name: tk.name, subject: tk.subject, project: tk.project, status: tk.status, priority: tk.priority, assignee: w, date: String(tk.opening_date || tk.creation || '').slice(0, 10), openedAt: tk.opening_date || tk.creation, resolvedAt: tk.resolution_date || (tk.status === 'Closed' ? tk.modified : '') });
        }
      }
    }
  } catch (e) { console.error('[bao-cao/effort] ticket lỗi:', e.message); return res.status(502).json({ error: 'Không lấy được ticket / giao việc từ ERP: ' + e.message }); }
  if (sources.includes('task')) {
    try {
      const data = await loadSynergyTasks({});
      diagnostics.synergyTasks = data.tasks.length;
      for (const tk of data.tasks) {
        if (!tk.planned || tk.planned < from || tk.planned > to) continue;
        for (const who of tk.assignees) taskPairs.push({ id: tk.id, name: tk.name, project: tk.project, status: tk.status, done: tk.done, completedByStatus: tk.completedByStatus, planned: tk.planned, assignee: who });
      }
      diagnostics.taskPairs = taskPairs.length;
      if (!data.tasks.length) warnings.push('SynergyHub không trả về task nào.');
    } catch (e) { warnings.push('Không lấy được task SynergyHub: ' + e.message + ' — báo cáo chỉ gồm ticket.'); }
  }
  // Nhóm CS = Project Owner (ERP) của các dự án đang chọn · Nhóm DEC = thành viên User Group ERP "Team DEV- CS2" (ô Assign To User Group ở trang Tạo Ticket)
  const groups = { support: csOwners, handler: dec.members, decGroup: dec.group, ownersByProject };
  const out = effortReport.build({ ticketPairs, taskPairs, from, to, extraMembers: [...csOwners, ...dec.members] });
  res.json({ from, to, mode, sources, projects, ...out, groups, warnings, diagnostics });
});

/* ---------- Task SynergyHub còn tồn (cho tab ④ "Tồn đọng theo người xử lý" ở trang Báo Cáo Effort) ----------
   GET /api/bao-cao/effort/open-tasks[?refresh=1] → task chưa hoàn thành / chưa hủy, kèm người được giao, tên dự án SynergyHub và hạn dự kiến.
   Việc khớp tên dự án SynergyHub với mã dự án ERP làm ở trình duyệt (cùng danh sách dự án của bộ lọc). */
app.get('/api/bao-cao/effort/open-tasks', requireAuth, async (req, res) => {
  if (!erp.isConfigured()) return res.status(501).json({ error: 'Server chưa cấu hình kết nối ERP.' });
  try {
    const data = await loadSynergyTasks({ refresh: Boolean(req.query.refresh) });
    const cancelled = /cancel|huy|hủy|reject|drop/i;
    const open = data.tasks.filter((t) => !t.done && !t.completedByStatus && !cancelled.test(String(t.status || '')))
      .map((t) => ({ id: t.id, name: t.name, project: t.project, status: t.status, planned: t.planned, assignees: t.assignees.map((x) => String(x).trim().toLowerCase()).filter(Boolean) }));
    res.json({ total: data.tasks.length, tasks: open });
  } catch (e) { console.error('[bao-cao/effort/open-tasks] lỗi:', e.message); res.status(502).json({ error: 'Không lấy được task SynergyHub: ' + e.message }); }
});

/* ---------- Dashboard Support Tuần của từng dự án ----------
   GET /api/projects/weekly?project=<mã project ERP>&week=<YYYY-MM-DD bất kỳ trong tuần>&weeks=<số tuần xu hướng, mặc định 8>
   Lấy ticket của dự án từ ERP (mở trong cửa sổ xu hướng, có cập nhật trong cửa sổ, và toàn bộ ticket còn tồn), rồi tính bằng weeklyReport.js. */
const weeklyCache = new Map(); // key -> { at, data }
app.get('/api/projects/weekly', requireAuth, async (req, res) => {
  if (!erp.isConfigured()) return res.status(501).json({ error: 'Server chưa cấu hình kết nối ERP.' });
  const project = String(req.query.project || '');
  const known = loadInstructionProjects().find((p) => p.code === project);
  if (!known) return res.status(400).json({ error: 'Dự án không hợp lệ.' });
  const weekParam = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.week || '')) ? String(req.query.week) : new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);
  const weeks = Math.min(26, Math.max(2, Number(req.query.weeks) || 8));
  const weekStart = weekly.mondayOf(weekParam);
  const key = `${project}|${weekStart}|${weeks}`;
  const hit = weeklyCache.get(key);
  if (hit && Date.now() - hit.at < 3 * 60 * 1000 && !req.query.refresh) return res.json(hit.data);
  try {
    const trendStart = weekly.addDays(weekStart, -7 * (weeks - 1));
    const weekEnd = weekly.addDays(weekStart, 6);
    const limit = 5000;
    // 3 truy vấn tuần tự (dùng chung 1 phiên ERP): mở trong cửa sổ · có cập nhật trong cửa sổ (gồm ticket cũ mới đóng) · toàn bộ ticket còn tồn
    const a = await erp.fetchTickets({ projects: [project], openingFrom: trendStart, openingTo: weekEnd, limit });
    const b = await erp.fetchTickets({ projects: [project], modifiedFrom: trendStart, limit });
    const c = await erp.fetchTickets({ projects: [project], statuses: weekly.BACKLOG_STATUSES, limit });
    const rows = [...(a.data || a), ...(b.data || b), ...(c.data || c)];
    const data = weekly.buildWeeklyReport(rows, { project, weekStart, weeks });
    data.projectName = known.name;
    data.erpUrl = erp.getBaseUrl();
    if ([a, b, c].some((x) => (x.data || x).length >= limit)) data.meta.warnings.push(`Một truy vấn chạm giới hạn ${limit} ticket — số liệu có thể thiếu.`);
    weeklyCache.set(key, { at: Date.now(), data });
    res.json(data);
  } catch (e) {
    console.error('[projects/weekly] lỗi:', e.message);
    res.status(502).json({ error: e.message });
  }
});

/* ---------- Báo cáo khách hàng theo dự án (slide tổng hợp + tồn đọng, xuất PNG/Excel/PPTX) ----------
   GET /api/projects/customer-report?project=<mã project ERP>&week=<YYYY-MM-DD>&weeks=<số tuần xu hướng, mặc định 8>
   Cùng nguồn dữ liệu và định nghĩa với /api/projects/weekly, nhưng trả đủ danh sách ticket sau từng con số (customerReport.js). */
const customerCache = new Map();
app.get('/api/projects/customer-report', requireAuth, async (req, res) => {
  if (!erp.isConfigured()) return res.status(501).json({ error: 'Server chưa cấu hình kết nối ERP.' });
  const project = String(req.query.project || '');
  const known = loadInstructionProjects().find((p) => p.code === project);
  if (!known) return res.status(400).json({ error: 'Dự án không hợp lệ.' });
  const weekParam = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.week || '')) ? String(req.query.week) : new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);
  const weeks = Math.min(26, Math.max(2, Number(req.query.weeks) || 8));
  const weekStart = weekly.mondayOf(weekParam);
  const key = `${project}|${weekStart}|${weeks}`;
  const hit = customerCache.get(key);
  if (hit && Date.now() - hit.at < 3 * 60 * 1000 && !req.query.refresh) return res.json(hit.data);
  try {
    const trendStart = weekly.addDays(weekStart, -7 * (weeks - 1));
    const weekEnd = weekly.addDays(weekStart, 6);
    const limit = 5000;
    const a = await erp.fetchTickets({ projects: [project], openingFrom: trendStart, openingTo: weekEnd, limit });
    const b = await erp.fetchTickets({ projects: [project], modifiedFrom: trendStart, limit });
    const c = await erp.fetchTickets({ projects: [project], statuses: weekly.BACKLOG_STATUSES, limit });
    const rows = [...(a.data || a), ...(b.data || b), ...(c.data || c)];
    const data = buildCustomerReport(rows, { project, weekStart, weeks });
    data.projectName = known.name;
    data.erpUrl = erp.getBaseUrl();
    if ([a, b, c].some((x) => (x.data || x).length >= limit)) data.meta.warnings.push(`Một truy vấn chạm giới hạn ${limit} ticket — số liệu có thể thiếu.`);
    customerCache.set(key, { at: Date.now(), data });
    res.json(data);
  } catch (e) {
    console.error('[projects/customer-report] lỗi:', e.message);
    res.status(502).json({ error: e.message });
  }
});

/* ---------- Báo cáo THÁNG khách hàng theo dự án (cùng thông số với báo cáo tuần, kỳ = tháng; xuất PNG/Excel/PPTX) ----------
   GET /api/projects/customer-report-monthly?project=<mã project ERP>&month=<YYYY-MM>&months=<số tháng xu hướng, mặc định 6>
   Cùng nguồn dữ liệu và định nghĩa với /api/projects/customer-report, chỉ đổi kỳ từ tuần sang tháng (customerReportMonthly.js). */
const customerMonthlyCache = new Map();
app.get('/api/projects/customer-report-monthly', requireAuth, async (req, res) => {
  if (!erp.isConfigured()) return res.status(501).json({ error: 'Server chưa cấu hình kết nối ERP.' });
  const project = String(req.query.project || '');
  const known = loadInstructionProjects().find((p) => p.code === project);
  if (!known) return res.status(400).json({ error: 'Dự án không hợp lệ.' });
  const month = isMonthKey(req.query.month) ? String(req.query.month) : new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 7);
  const months = Math.min(24, Math.max(2, Number(req.query.months) || 6));
  const key = `${project}|${month}|${months}`;
  const hit = customerMonthlyCache.get(key);
  if (hit && Date.now() - hit.at < 3 * 60 * 1000 && !req.query.refresh) return res.json(hit.data);
  try {
    const trendStart = monthStartOf(addMonths(month, -(months - 1)));
    const monthEnd = monthEndOf(month);
    const limit = 5000;
    const a = await erp.fetchTickets({ projects: [project], openingFrom: trendStart, openingTo: monthEnd, limit });
    const b = await erp.fetchTickets({ projects: [project], modifiedFrom: trendStart, limit });
    const c = await erp.fetchTickets({ projects: [project], statuses: weekly.BACKLOG_STATUSES, limit });
    const rows = [...(a.data || a), ...(b.data || b), ...(c.data || c)];
    const data = buildMonthlyCustomerReport(rows, { project, month, months });
    data.projectName = known.name;
    data.erpUrl = erp.getBaseUrl();
    if ([a, b, c].some((x) => (x.data || x).length >= limit)) data.meta.warnings.push(`Một truy vấn chạm giới hạn ${limit} ticket — số liệu có thể thiếu.`);
    customerMonthlyCache.set(key, { at: Date.now(), data });
    res.json(data);
  } catch (e) {
    console.error('[projects/customer-report-monthly] lỗi:', e.message);
    res.status(502).json({ error: e.message });
  }
});

/* ---------- KPI Team: CS01 "SLA Phản Hồi" / CS02 "SLA Hoàn Tất" — đánh giá THEO THÁNG cho 1 thành viên ----------
   GET /api/kpi/sla-member?kpi=firstResponse|resolution&member=<email>&level=<Fresher|Junior|Middle|Senior>&month=<YYYY-MM>
       &projects=["ANVY_eSale_Support","MerapLion_eSales"]&by=assign|owner|projectOwner
   (projectOwner = owner dự án: lấy hết ticket của các dự án đã chọn, không lọc theo người tạo/xử lý)
   Thành viên phải nằm trong danh sách người tạo ticket (ticket-creators.json). Tính ở kpiSla.js, ngưỡng/trọng số ở kpi-sla-config.json. */
const kpiSlaCache = new Map(); // dữ liệu ERP thô theo dự án+tháng, để đổi thành viên/level không phải gọi ERP lại
/** Danh sách Ticket qua API thường trả _assign rỗng (nhất là ticket đã đóng) → CS01/CS02 "Được giao" ra 0 ticket.
    Bổ sung người xử lý từ lịch sử giao việc (ToDo, bỏ ToDo đã huỷ) — giống cách CS05 tra người xử lý. */
async function fillAssignFromTodo(rows) {
  const curOf = (t) => { try { const a = JSON.parse(t._assign || '[]'); return Array.isArray(a) ? a.filter(Boolean) : []; } catch (_) { return []; } };
  const need = rows.filter((t) => t && t.name && !curOf(t).length).map((t) => t.name);
  if (!need.length) return { asked: 0, found: 0 };
  const todo = await erp.fetchTodoAssignees(need);
  rows.forEach((t) => { const a = todo[t.name]; if (a && a.length && !curOf(t).length) t._assign = JSON.stringify(a); });
  return { asked: need.length, found: Object.keys(todo).length };
}
app.get('/api/kpi/sla-member', requireAuth, async (req, res) => {
  if (!erp.isConfigured()) return res.status(501).json({ error: 'Server chưa cấu hình kết nối ERP.' });
  let config;
  try { config = kpiSla.loadConfig(); } catch (e) { return res.status(500).json({ error: 'Không đọc được kpi-sla-config.json: ' + e.message }); }
  const kpiKey = String(req.query.kpi || '');
  if (!config.kpis[kpiKey]) return res.status(400).json({ error: 'KPI không hợp lệ.' });
  const member = String(req.query.member || '').trim().toLowerCase();
  if (!loadProjectCreators().creators.includes(member)) return res.status(400).json({ error: 'Thành viên không nằm trong danh sách người tạo ticket.' });
  const level = String(req.query.level || '');
  if (!config.levels.includes(level)) return res.status(400).json({ error: 'Level không hợp lệ.' });
  const valid = new Set(loadInstructionProjects().map((p) => p.code));
  const requested = parseJsonArrayParam(req.query.projects);
  const projects = (requested.length ? requested : config.defaultProjects).filter((c) => valid.has(c));
  if (!projects.length) return res.status(400).json({ error: 'Chưa chọn dự án hợp lệ.' });
  const month = kpiSla.isMonthKey(req.query.month) ? String(req.query.month) : new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 7);
  const by = ['owner', 'projectOwner'].includes(req.query.by) ? req.query.by : 'assign';
  const key = `${[...projects].sort().join(',')}|${month}`;
  try {
    let hit = kpiSlaCache.get(key);
    if (!hit || Date.now() - hit.at > 3 * 60 * 1000 || req.query.refresh) {
      const limit = 5000;
      const r = await erp.fetchTickets({ projects, openingFrom: monthStartOf(month), openingTo: monthEndOf(month), limit });
      const rows = r.data || r;
      let todoErr = '';
      try { await fillAssignFromTodo(rows); } catch (e) { todoErr = e.message; }
      hit = { at: Date.now(), rows, truncated: rows.length >= limit, limit, todoErr };
      kpiSlaCache.set(key, hit);
    }
    const data = kpiSla.evaluateMember(hit.rows, { month, projects, member, by, level, kpiKey, config });
    data.warnings = hit.truncated ? [`Truy vấn chạm giới hạn ${hit.limit} ticket — số liệu có thể thiếu.`] : [];
    if (hit.todoErr) data.warnings.push('Không tra được người xử lý từ ToDo: ' + hit.todoErr);
    const abiNote = kpiSla.abiNote(projects, config, kpiKey); // dự án ABI: ngưỡng theo bảng SLA Jira (P1–S3)
    if (abiNote) data.warnings.push(abiNote);
    const prioNote = kpiSla.priorityNote(projects, config, kpiKey); // ngưỡng theo Priority của các dự án khác ABI
    if (prioNote) data.warnings.push(prioNote);
    data.config = { levels: config.levels, defaultProjects: config.defaultProjects, thresholds: config.kpis[kpiKey].thresholds, weights: config.kpis[kpiKey].weights, name: config.kpis[kpiKey].matrixName, progressCap: config.kpis[kpiKey].progressCap || null };
    res.json(data);
  } catch (e) {
    console.error('[kpi/sla-member] lỗi:', e.message);
    res.status(502).json({ error: e.message });
  }
});

/* ---------- Tổng quan SLA nhiều tháng + phân tích nguyên nhân trượt (trang /tickets/sla-first-response, /tickets/sla-resolution) ----------
   GET /api/sla/analysis?kind=frt|res&from=YYYY-MM&to=YYYY-MM&projects=[...]&refresh=1
   Đúng/trượt tính giống KPI CS01/CS02 (kpiSla.js + kpi-sla-config.json, ABI theo abiSla.js). Tính ở slaAnalysis.js. */
const slaAnalysisCache = new Map();
app.get('/api/sla/analysis', requireAuth, async (req, res) => {
  if (!erp.isConfigured()) return res.status(501).json({ error: 'Server chưa cấu hình kết nối ERP.' });
  let config;
  try { config = kpiSla.loadConfig(); } catch (e) { return res.status(500).json({ error: 'Không đọc được kpi-sla-config.json: ' + e.message }); }
  const kind = req.query.kind === 'res' ? 'res' : 'frt';
  const all = loadInstructionProjects();
  const valid = new Set(all.map((p) => p.code));
  const requested = parseJsonArrayParam(req.query.projects).filter((c) => valid.has(c));
  const projects = requested.length ? requested : [...valid];
  const nowMonth = new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 7);
  const to = kpiSla.isMonthKey(req.query.to) ? String(req.query.to) : nowMonth;
  let from = kpiSla.isMonthKey(req.query.from) ? String(req.query.from) : addMonths(to, -5); // mặc định 6 tháng gần nhất
  if (from > to) from = to;
  const months = slaAnalysis.monthRange(from, to);
  const key = `${[...projects].sort().join(',')}|${months[0]}|${months[months.length - 1]}`;
  try {
    let hit = slaAnalysisCache.get(key);
    if (!hit || Date.now() - hit.at > 5 * 60 * 1000 || req.query.refresh) {
      const limit = 20000;
      const r = await erp.fetchTickets({ projects, openingFrom: monthStartOf(months[0]), openingTo: monthEndOf(months[months.length - 1]), limit });
      const rows = r.data || r;
      hit = { at: Date.now(), rows, truncated: rows.length >= limit, limit, assignees: {} };
      slaAnalysisCache.set(key, hit);
      if (slaAnalysisCache.size > 30) slaAnalysisCache.delete(slaAnalysisCache.keys().next().value);
    }
    let data = slaAnalysis.analyze(hit.rows, { kind, months, projects, config, assignees: hit.assignees });
    // Người xử lý (ToDo được giao gần nhất) — chỉ lấy cho ticket trượt, để biết ai đang trễ mà không phải tải hết lịch sử giao việc
    const need = data.tickets.map((t) => t.name).filter((n) => !(n in hit.assignees));
    if (need.length) {
      try { const got = await erp.fetchTodoAssignees(need, { lastOnly: true }); need.forEach((n) => { hit.assignees[n] = got[n] || []; }); }
      catch (e) { console.error('[sla/analysis] không lấy được người xử lý:', e.message); }
      data = slaAnalysis.analyze(hit.rows, { kind, months, projects, config, assignees: hit.assignees });
    }
    data.warnings = hit.truncated ? [`Truy vấn chạm giới hạn ${hit.limit} ticket — số liệu có thể thiếu, hãy thu hẹp khoảng tháng.`] : [];
    const kpiKey = kind === 'frt' ? 'firstResponse' : 'resolution';
    const notes = [kpiSla.priorityNote(projects, config, kpiKey), kpiSla.abiNote(projects, config, kpiKey)].filter(Boolean);
    const base = String(erp.getBaseUrl() || '').replace(/\/+$/, '');
    res.json({ ...data, notes, allProjects: all.map((p) => ({ code: p.code, name: p.name || p.code })), kpiName: config.kpis[kpiKey].matrixName, ticketUrl: base ? base + '/app/ticket/' : '' });
  } catch (e) {
    console.error('[sla/analysis] lỗi:', e.message);
    res.status(502).json({ error: e.message });
  }
});

/* ---------- KPI Team: CS03 Complaint khách hàng — ghi nhận tay theo tháng, chấm KPI theo thành viên + level + dự án ----------
   GET    /api/kpi/complaint-score?member=<email>&level=&month=<YYYY-MM>&projects=[...]  → Actual/Progress/KPI Completion + complaint của thành viên + tổng hợp cả team trong tháng
   POST   /api/kpi/complaints        {date, member, project, type: progress|repeat, issue, channel, note}   → thêm
   PUT    /api/kpi/complaints/:id    (cùng dữ liệu)                                                         → sửa
   DELETE /api/kpi/complaints/:id                                                                          → xoá
   Dữ liệu lưu qua listStore.js (GitHub nếu đã cấu hình, ngược lại ./data/kpi-complaints.json). Cách tính: kpiComplaint.js + kpi-sla-config.json ("complaint"). */
function complaintCtx() { return { config: kpiSla.loadConfig(), allowedMembers: loadProjectCreators().creators, allowedProjects: loadInstructionProjects().map((p) => p.code) }; }
app.get('/api/kpi/complaint-score', requireAuth, async (req, res) => {
  try {
    const config = kpiSla.loadConfig(); const c = config.complaint;
    const member = String(req.query.member || '').trim().toLowerCase();
    if (!loadProjectCreators().creators.includes(member)) return res.status(400).json({ error: 'Thành viên không nằm trong danh sách người tạo ticket.' });
    const level = String(req.query.level || '');
    if (!config.levels.includes(level)) return res.status(400).json({ error: 'Level không hợp lệ.' });
    const month = kpiSla.isMonthKey(req.query.month) ? String(req.query.month) : new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 7);
    const requested = parseJsonArrayParam(req.query.projects);
    const allProjects = loadInstructionProjects().map((p) => p.code);
    const projects = (requested.length ? requested : allProjects).filter((p) => allProjects.includes(p));
    if (!projects.length) return res.status(400).json({ error: 'Chưa chọn dự án hợp lệ.' });
    // gồm cả complaint nhập tay và complaint hệ thống tự ghi lúc chốt KPI tháng (có trường auto)
    const all = await kpiComplaint.store.readAll();
    const out = kpiComplaint.scoreMember(all, { month, member, level, projects, config });
    out.overview = kpiComplaint.overview(all, { month, projects, config });
    out.config = { levels: config.levels, projects: allProjects, channels: c.channels, types: kpiComplaint.TYPES, thresholds: c.thresholds, weights: c.weights, progressComplaintPenalty: c.progressComplaintPenalty, repeatPenaltyByCount: c.repeatPenaltyByCount, name: c.matrixName };
    out.githubBacked = kpiComplaint.store.isGithubBacked();
    res.json(out);
  } catch (e) { console.error('[kpi/complaint-score] lỗi:', e.message); res.status(502).json({ error: e.message }); }
});
app.post('/api/kpi/complaints', requireAuth, async (req, res) => {
  try { res.json({ ok: true, ...(await kpiComplaint.add(req.body || {}, complaintCtx())) }); }
  catch (e) { console.error('[kpi/complaints:post] lỗi:', e.message); res.status(400).json({ error: e.message }); }
});
app.put('/api/kpi/complaints/:id', requireAuth, async (req, res) => {
  try { res.json({ ok: true, ...(await kpiComplaint.update(req.params.id, req.body || {}, complaintCtx())) }); }
  catch (e) { console.error('[kpi/complaints:put] lỗi:', e.message); res.status(400).json({ error: e.message }); }
});
app.delete('/api/kpi/complaints/:id', requireAuth, async (req, res) => {
  try {
    const entry = (await kpiComplaint.store.readAll()).find((e) => e.id === req.params.id);
    const out = await kpiComplaint.remove(req.params.id);
    // xoá complaint tự động → đánh dấu gợi ý gốc "Bỏ qua" (gỡ cả các dòng cùng gợi ý) để lần chốt sau không ghi lại
    if (entry && entry.auto) { try { await kpiComplaintAuto.decide(entry.auto, { decision: 'reject', user: 'Xoá ở trang CS03' + (req.session && req.session.username ? ' (' + req.session.username + ')' : '') }, complaintCtx()); } catch (e) { console.warn('[kpi/complaints:delete] không cập nhật được gợi ý:', e.message); } }
    res.json({ ok: true, ...out });
  }
  catch (e) { console.error('[kpi/complaints:delete] lỗi:', e.message); res.status(400).json({ error: e.message }); }
});

/* ---------- KPI Team: CS05 Functional defect escape sau review — dò từ ticket ERP của tháng (mở lại / ticket mới liên quan-lặp lại ticket cũ) ----------
   GET  /api/kpi/defect-escape?member=<email>&level=&month=<YYYY-MM>&projects=[...]   → ứng viên lỗi lọt của thành viên + Actual/Progress/KPI Completion (kpiDefect.js)
   POST /api/kpi/defect-decision {id, decision: include|exclude|clear, note}           → QA xác nhận tính / không tính 1 ứng viên (lưu qua listStore) */
const defectCache = new Map();
const defectInflight = new Map(); // key → Promise: nhiều thành viên cùng bộ dự án chỉ gọi ERP 1 lần
async function loadDefectData(projects, month, config, refresh) {
  const key = `${[...projects].sort().join(',')}|${month}`;
  const hit = defectCache.get(key);
  if (hit && !refresh && Date.now() - hit.at < 3 * 60 * 1000) return hit.data;
  if (defectInflight.has(key)) return defectInflight.get(key);
  const p = loadDefectDataRaw(projects, month, config);
  defectInflight.set(key, p);
  try { return await p; } finally { defectInflight.delete(key); }
}
async function loadDefectDataRaw(projects, month, config) {
  const key = `${[...projects].sort().join(',')}|${month}`;
  const dc = config.defect;
  const from = monthStartOf(addMonths(month, -dc.lookbackMonths)); const to = monthEndOf(month);
  const limit = 5000;
  const r = await erp.fetchTickets({ projects, openingFrom: from, openingTo: to, limit });
  let rows = r.data || r;
  const warnings = rows.length >= limit ? [`Truy vấn chạm giới hạn ${limit} ticket — có thể thiếu ticket cũ để đối chiếu.`] : [];
  let linkFields = []; let metaError = '';
  try {
    const meta = await erp.getTicketMeta();
    linkFields = meta.fields.filter((f) => f.fieldtype === 'Link' && f.options === 'Ticket' && f.fieldname !== 'name').map((f) => f.fieldname);
  } catch (e) { metaError = e.message; }
  let versions = null; let versionsError = '';
  try { versions = await erp.fetchVersions({ from: monthStartOf(month), to }); }
  catch (e) {
    versionsError = e.status === 403 ? 'Tài khoản API chưa có quyền đọc log Version của ERP' : String(e.message || e).replace(/:\s*\{[\s\S]*$/, '').slice(0, 160);
    // dự phòng: đọc lịch sử từng ticket có cập nhật trong tháng qua form Ticket (chỉ cần quyền đọc Ticket)
    try {
      const ms = monthStartOf(month);
      const touched = rows.filter((x) => String(x.modified || '') >= `${ms} 00:00:00`);
      const r = await erp.fetchVersionsViaDocinfo(touched, { from: ms });
      versions = r.versions.filter((v) => String(v.creation || '') <= `${to} 23:59:59`);
      if (r.failed) warnings.push(`Không đọc được lịch sử ${r.failed}/${r.checked} ticket — có thể thiếu vài ticket mở lại.`);
      versionsError = '';
    } catch (e2) { versionsError += ' (thử đọc lịch sử từng ticket cũng không được: ' + String(e2.message || e2).replace(/:\s*\{[\s\S]*$/, '').slice(0, 120) + ')'; }
  }
  if (versions) { // ticket mở lại có thể mở từ trước khoảng lookback → lấy bổ sung theo mã
    const have = new Set(rows.map((x) => x.name));
    const need = kpiDefect.reopenEventsFromVersions(versions, dc.closedStatuses).map((e) => e.ticket).filter((n) => !have.has(n));
    if (need.length) { try { rows = rows.concat(await erp.fetchTicketsByNames(need)); } catch (e) { warnings.push('Không lấy được ticket mở lại ngoài khoảng đối chiếu: ' + e.message); } }
  }
  let built = kpiDefect.buildCandidates({ rows, versions, versionsError, linkFields, month, projects, config });
  if (built.needHandlers.length) { // ticket cũ đã đóng thường mất _assign → tra lịch sử giao việc (ToDo)
    const asked = built.needHandlers.length;
    try {
      const todo = await erp.fetchTodoAssignees(built.needHandlers);
      built = kpiDefect.buildCandidates({ rows, versions, versionsError, linkFields, todoAssignees: todo, month, projects, config });
      built.diagnostics.todoLookup = { askedTickets: asked, foundTickets: Object.keys(todo).length, stillUnattributed: built.diagnostics.unattributed };
    } catch (e) { built.diagnostics.todoError = e.message; }
  }
  if (metaError) built.diagnostics.metaError = metaError;
  built.warnings = warnings;
  defectCache.set(key, { at: Date.now(), data: built });
  return built;
}
app.get('/api/kpi/defect-escape', requireAuth, async (req, res) => {
  if (!erp.isConfigured()) return res.status(501).json({ error: 'Server chưa cấu hình kết nối ERP.' });
  try {
    const config = kpiSla.loadConfig(); const dc = config.defect;
    const member = String(req.query.member || '').trim().toLowerCase();
    if (!loadProjectCreators().creators.includes(member)) return res.status(400).json({ error: 'Thành viên không nằm trong danh sách người tạo ticket.' });
    const level = String(req.query.level || '');
    if (!config.levels.includes(level)) return res.status(400).json({ error: 'Level không hợp lệ.' });
    const allProjects = loadInstructionProjects().map((p) => p.code);
    const requested = parseJsonArrayParam(req.query.projects);
    const projects = (requested.length ? requested : allProjects).filter((p) => allProjects.includes(p));
    if (!projects.length) return res.status(400).json({ error: 'Chưa chọn dự án hợp lệ.' });
    const month = kpiSla.isMonthKey(req.query.month) ? String(req.query.month) : new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 7);
    const built = await loadDefectData(projects, month, config, Boolean(req.query.refresh));
    const decisions = await kpiDefect.store.readAll();
    const out = kpiDefect.scoreMember(built.candidates, decisions, { member, level, config });
    out.month = { key: month }; out.projects = projects; out.diagnostics = built.diagnostics; out.warnings = built.warnings;
    out.erpUrl = erp.getBaseUrl();
    out.teamUnattributed = built.candidates.filter((c) => !c.handlers.length);
    out.config = { levels: config.levels, thresholds: dc.thresholds, weights: dc.weights, lookbackMonths: dc.lookbackMonths, similarityThreshold: dc.similarityThreshold, name: dc.name };
    res.json(out);
  } catch (e) { console.error('[kpi/defect-escape] lỗi:', e.message); res.status(502).json({ error: e.message }); }
});
app.post('/api/kpi/defect-decision', requireAuth, async (req, res) => {
  try { const b = req.body || {}; res.json({ ok: true, ...(await kpiDefect.setDecision({ id: b.id, decision: b.decision, note: b.note, by: req.session.username })) }); }
  catch (e) { console.error('[kpi/defect-decision] lỗi:', e.message); res.status(400).json({ error: e.message }); }
});

/* ---------- Chẩn đoán người xử lý của 1 ticket (vì sao tab Tồn đọng không thấy người được assign) ----------
   GET /api/debug/ticket-assign?name=TKT-...  → _assign từ danh sách ERP, từ bản ghi Ticket, và các ToDo tài khoản API nhìn thấy */
app.get('/api/debug/ticket-assign', requireAuth, async (req, res) => {
  const name = String(req.query.name || '').trim();
  if (!/^[\w.-]{3,40}$/.test(name)) return res.status(400).json({ error: 'Thiếu / sai mã ticket.' });
  const out = { name, build: BUILD, assignFix: '2026-12-03b (đọc Assigned To qua docinfo)' };
  try { const r = await erp.fetchTicketsByNames([name]); const t = r[0] || null; out.list = t ? { status: t.status, project: t.project, _assign: t._assign == null ? '(không có trường _assign)' : t._assign } : '(danh sách không trả ticket này)'; } catch (e) { out.list = 'lỗi: ' + e.message; }
  try { const d = await erp.getDoc('Ticket', name); out.doc = { status: d.status, _assign: d._assign == null ? '(không có trường _assign)' : d._assign }; } catch (e) { out.doc = 'lỗi: ' + e.message; }
  try { const all = await erp.fetchTodoAssignees([name], {}); const open = await erp.fetchTodoAssignees([name], { activeOnly: true }); out.todoNotCancelled = all[name] || []; out.todoOpen = open[name] || []; } catch (e) { out.todo = 'lỗi: ' + e.message; }
  try { const a = await erp.getAssignments('Ticket', name); out.docinfoAssignments = [...a]; } catch (e) { out.docinfoAssignments = 'lỗi: ' + e.message; }
  out.erpUser = process.env.ERP_USER ? process.env.ERP_USER.replace(/(.{3}).*(@.*)/, '$1***$2') : (process.env.ERP_API_KEY ? 'API key' : '(chưa cấu hình)');
  res.json(out);
});

/* ---------- Báo Cáo CS & AM: ticket của các dự án kèm HẠN SLA tính từ Opening On theo Priority (dự phòng khi ticket chưa có Estimated Deadline) ----------
   GET /api/bao-cao/cs-am/tickets?projects=[...]&statuses=[...]&limit=
   Mỗi ticket thêm trường _sla_due = Opening On + ngưỡng SLA xử lý theo Priority (Critical 1h, Urgent 4h liên tục; High 8h, Medium 72h, Low 120h giờ làm việc, trừ ngày lễ). */
const assignCache = new Map(); // ticket → { at, list } người đang assign (docinfo)
app.get('/api/bao-cao/cs-am/tickets', requireAuth, async (req, res) => {
  if (!erp.isConfigured()) return res.status(501).json({ error: 'Server chưa cấu hình kết nối ERP.' });
  try {
    const projects = parseJsonArrayParam(req.query.projects);
    const statuses = parseJsonArrayParam(req.query.statuses);
    const limit = Math.min(5000, Math.max(1, Number(req.query.limit) || 2000));
    const r = await erp.fetchTickets({ projects, statuses, limit });
    let rows = (r.data || r).map((t) => {
      const opening = parseNaive(t.opening_date || t.creation);
      return { ...t, _sla_due: opening ? fmtNaive(slaDueAt(t.priority, opening)) : '' };
    });
    // assign=todo: bổ sung người xử lý từ ToDo (Assign To) — danh sách ticket qua API có thể trả _assign rỗng
    if (req.query.assign === 'todo' && rows.length) {
      const todo = await erp.fetchTodoAssignees(rows.map((t) => t.name), { activeOnly: true });
      const curOf = (t) => { try { const a = JSON.parse(t._assign || '[]'); return Array.isArray(a) ? a.filter(Boolean) : []; } catch (_) { return []; } };
      // ticket còn mở nhưng không có ToDo Open (người nhận đã bấm hoàn thành ToDo trên ERP) → lấy người được giao GẦN NHẤT
      const noOne = rows.filter((t) => !curOf(t).length && !(todo[t.name] || []).length).map((t) => t.name);
      const last = noOne.length ? await erp.fetchTodoAssignees(noOne, { lastOnly: true }) : {};
      rows = rows.map((t) => {
        const all = [...new Set([...curOf(t), ...(todo[t.name] || []), ...(last[t.name] || [])].map((x) => String(x).trim().toLowerCase()).filter(Boolean))];
        return { ...t, _assign: JSON.stringify(all), ...(last[t.name] ? { _assign_last: true } : {}) };
      });
      // Người đang assign đọc qua docinfo của từng ticket (giống ô "Assigned To" trên ERP) — danh sách ERP không trả _assign
      // và tài khoản API chỉ xem được ToDo của chính mình nên 2 cách trên có thể thiếu. Đệm 5 phút.
      const need = rows.filter((t) => !/closed|cancel/i.test(String(t.status || ''))).slice(0, 400);
      for (let i = 0; i < need.length; i += 8) {
        await Promise.all(need.slice(i, i + 8).map(async (t) => {
          const hit = assignCache.get(t.name);
          let a = hit && Date.now() - hit.at < 5 * 60 * 1000 ? hit.list : null;
          if (!a) { try { a = await erp.getAssignments('Ticket', t.name); assignCache.set(t.name, { at: Date.now(), list: a }); } catch (_) { a = null; } }
          if (a && a.length) t._assign = JSON.stringify([...new Set(a)]); // danh sách người đang assign hiện tại
        }));
      }
    }
    res.json({ data: rows, erpUrl: erp.getBaseUrl() });
  } catch (e) { console.error('[bao-cao/cs-am/tickets] lỗi:', e.message); res.status(502).json({ error: e.message }); }
});

/* ---------- KPI Team: CS07 CR phân tích đúng hạn & đạt chất lượng — ghi nhận CR được giao phân tích theo tháng, chấm KPI theo thành viên + level + dự án ----------
   GET    /api/kpi/cr-score?member=<email>&level=&month=<YYYY-MM>&projects=[...]   → Actual/Progress/KPI Completion + CR của thành viên + tổng hợp cả team trong tháng
   POST   /api/kpi/cr-entries   {cr, member, project, assignedDate, dueDate, doneDate, returnCount, returnReason, note}
   PUT    /api/kpi/cr-entries/:id   ·   DELETE /api/kpi/cr-entries/:id
   Lưu qua listStore.js; cách tính: kpiCr.js + kpi-sla-config.json ("cr"). */
function crCtx() { return { allowedMembers: loadProjectCreators().creators, allowedProjects: loadInstructionProjects().map((p) => p.code) }; }
app.get('/api/kpi/cr-score', requireAuth, async (req, res) => {
  try {
    const config = kpiSla.loadConfig(); const c = config.cr;
    const member = String(req.query.member || '').trim().toLowerCase();
    if (!loadProjectCreators().creators.includes(member)) return res.status(400).json({ error: 'Thành viên không nằm trong danh sách người tạo ticket.' });
    const level = String(req.query.level || '');
    if (!config.levels.includes(level)) return res.status(400).json({ error: 'Level không hợp lệ.' });
    const allProjects = loadInstructionProjects().map((p) => p.code);
    const requested = parseJsonArrayParam(req.query.projects);
    const projects = (requested.length ? requested : c.defaultProjects).filter((p) => allProjects.includes(p));
    if (!projects.length) return res.status(400).json({ error: 'Chưa chọn dự án hợp lệ.' });
    const month = kpiSla.isMonthKey(req.query.month) ? String(req.query.month) : new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 7);
    const all = await kpiCr.store.readAll();
    const out = kpiCr.scoreMember(all, { month, member, level, projects, config });
    out.overview = kpiCr.overview(all, { month, projects });
    out.config = { levels: config.levels, thresholds: c.thresholds, weights: c.weights, defaultProjects: c.defaultProjects, name: c.name };
    out.githubBacked = kpiCr.store.isGithubBacked();
    res.json(out);
  } catch (e) { console.error('[kpi/cr-score] lỗi:', e.message); res.status(502).json({ error: e.message }); }
});
app.post('/api/kpi/cr-entries', requireAuth, async (req, res) => {
  try { res.json({ ok: true, ...(await kpiCr.add(req.body || {}, crCtx())) }); } catch (e) { res.status(400).json({ error: e.message }); }
});
app.put('/api/kpi/cr-entries/:id', requireAuth, async (req, res) => {
  try { res.json({ ok: true, ...(await kpiCr.update(req.params.id, req.body || {}, crCtx())) }); } catch (e) { res.status(400).json({ error: e.message }); }
});
app.delete('/api/kpi/cr-entries/:id', requireAuth, async (req, res) => {
  try { res.json({ ok: true, ...(await kpiCr.remove(req.params.id)) }); } catch (e) { res.status(400).json({ error: e.message }); }
});

/* ---------- KPI Team: CS21 AI adoption cá nhân — ghi nhận bằng chứng AI workflow theo tháng, chấm KPI theo thành viên + level ----------
   GET    /api/kpi/ai-score?member=<email>&level=&month=<YYYY-MM>
   POST   /api/kpi/ai-submit {member, date, evidence, note, workflow:{…,rubric:[key…]}, time, reports:[…], violation:{has, description}}  (nhân viên ghi nhận + tự đánh giá cả 3 tiêu chí 1 lần)
   POST   /api/kpi/ai-entries {kind: time|workflow|report|violation, member, ...}   ·   POST /api/kpi/ai-grade {id, rubric:[key…], note, clear}  (người chấm tick checklist rubric cho 1 workflow)   ·   PUT /api/kpi/ai-entries/:id   ·   DELETE /api/kpi/ai-entries/:id
   POST   /api/kpi/ai-assess  {member, month, c1, c2, c3, note, clear}      → điểm điều chỉnh của L&D (tuỳ chọn) cho từng tiêu chí
   Lưu qua listStore.js (data/kpi-ai.json); cách tính: kpiAi.js + kpi-sla-config.json ("ai"). */
function aiCtx() { return { config: kpiSla.loadConfig(), allowedMembers: loadProjectCreators().creators }; }
app.get('/api/kpi/ai-score', requireAuth, async (req, res) => {
  try {
    const config = kpiSla.loadConfig(); const c = config.ai;
    const member = String(req.query.member || '').trim().toLowerCase();
    if (!loadProjectCreators().creators.includes(member)) return res.status(400).json({ error: 'Thành viên không nằm trong danh sách người tạo ticket.' });
    const level = String(req.query.level || '');
    if (!config.levels.includes(level)) return res.status(400).json({ error: 'Level không hợp lệ.' });
    const month = kpiSla.isMonthKey(req.query.month) ? String(req.query.month) : new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 7);
    const all = await kpiAi.store.readAll();
    const out = kpiAi.scoreMember(all, { month, member, level, config });
    out.config = { levels: config.levels, thresholds: c.thresholds, weights: c.weights, criteria: c.criteria, rubric: c.rubric, reportKinds: c.reportKinds, timeKinds: c.timeKinds, name: c.name };
    out.githubBacked = kpiAi.store.isGithubBacked();
    res.json(out);
  } catch (e) { console.error('[kpi/ai-score] lỗi:', e.message); res.status(502).json({ error: e.message }); }
});
app.post('/api/kpi/ai-submit', requireAuth, async (req, res) => {
  try { res.json({ ok: true, ...(await kpiAi.submit(req.body || {}, aiCtx())) }); } catch (e) { res.status(400).json({ error: e.message }); }
});
app.post('/api/kpi/ai-entries', requireAuth, async (req, res) => {
  try { res.json({ ok: true, ...(await kpiAi.add(req.body || {}, aiCtx())) }); } catch (e) { res.status(400).json({ error: e.message }); }
});
app.put('/api/kpi/ai-entries/:id', requireAuth, async (req, res) => {
  try { res.json({ ok: true, ...(await kpiAi.update(req.params.id, req.body || {}, aiCtx())) }); } catch (e) { res.status(400).json({ error: e.message }); }
});
app.delete('/api/kpi/ai-entries/:id', requireAuth, async (req, res) => {
  try { res.json({ ok: true, ...(await kpiAi.remove(req.params.id)) }); } catch (e) { res.status(400).json({ error: e.message }); }
});
app.post('/api/kpi/ai-grade', requireAuth, async (req, res) => {
  try { const b = req.body || {}; res.json({ ok: true, ...(await kpiAi.gradeWorkflow({ id: b.id, rubric: b.rubric, note: b.note, clear: b.clear, by: req.session.username }, aiCtx())) }); } catch (e) { res.status(400).json({ error: e.message }); }
});
app.post('/api/kpi/ai-assess', requireAuth, async (req, res) => {
  try { res.json({ ok: true, ...(await kpiAi.setAssess({ ...(req.body || {}), by: req.session.username }, aiCtx())) }); } catch (e) { res.status(400).json({ error: e.message }); }
});

/* ---------- KPI Team: CS23 Hoàn thành chứng nhận sản phẩm — lộ trình module của kỳ (tháng), chấm theo thành viên + level ----------
   GET    /api/kpi/cert-score?member=<email>&level=&month=<YYYY-MM>
   POST   /api/kpi/cert-modules       {module, member, month, weight, dueDate, doneDate, evidence, note}
   GET    /api/kpi/cert-roadmaps?month=&member=    → các lộ trình đã lập theo tháng (mỗi nhân viên: module, trọng số %, % hoàn thành)
   POST   /api/kpi/cert-roadmap {members:[…], month, modules:[{module, weight%}]}   → QUẢN LÝ lập lộ trình (tổng trọng số = 100%)
   POST   /api/kpi/cert-submit  {member, month, items:[{id, completion%, evidence, note}]}   → NHÂN VIÊN gửi bằng chứng + % hoàn thành (1 commit)
   POST   /api/kpi/cert-modules/bulk  {member, month, items:[{module, weight?, dueDate?}]}   (cũ: thêm cả lộ trình 1 lần, 1 commit)
   PUT    /api/kpi/cert-modules/:id   ·   DELETE /api/kpi/cert-modules/:id
   Lưu qua listStore.js (data/kpi-cert.json); cách tính: kpiCert.js + kpi-sla-config.json ("cert"). */
function certCtx() { return { allowedMembers: loadProjectCreators().creators }; }
app.get('/api/kpi/cert-score', requireAuth, async (req, res) => {
  try {
    const config = kpiSla.loadConfig(); const c = config.cert;
    const member = String(req.query.member || '').trim().toLowerCase();
    if (!loadProjectCreators().creators.includes(member)) return res.status(400).json({ error: 'Thành viên không nằm trong danh sách người tạo ticket.' });
    const level = String(req.query.level || '');
    if (!config.levels.includes(level)) return res.status(400).json({ error: 'Level không hợp lệ.' });
    const month = kpiSla.isMonthKey(req.query.month) ? String(req.query.month) : new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 7);
    const all = await kpiCert.store.readAll();
    const out = kpiCert.scoreMember(all, { month, member, level, config });
    out.config = { levels: config.levels, thresholds: c.thresholds, weights: c.weights, name: c.name };
    out.githubBacked = kpiCert.store.isGithubBacked();
    res.json(out);
  } catch (e) { console.error('[kpi/cert-score] lỗi:', e.message); res.status(502).json({ error: e.message }); }
});
app.get('/api/kpi/cert-roadmaps', requireAuth, async (req, res) => {
  try {
    const month = kpiSla.isMonthKey(req.query.month) ? String(req.query.month) : new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 7);
    const member = String(req.query.member || '').trim().toLowerCase();
    const all = await kpiCert.store.readAll();
    res.json({ month, member, roadmaps: kpiCert.roadmaps(all, { month, member }) });
  } catch (e) { res.status(502).json({ error: e.message }); }
});
app.post('/api/kpi/cert-roadmap', requireAuth, async (req, res) => {
  try { const b = req.body || {}; res.json({ ok: true, ...(await kpiCert.setRoadmap({ members: b.members, month: b.month, modules: b.modules }, certCtx())) }); } catch (e) { res.status(400).json({ error: e.message }); }
});
app.post('/api/kpi/cert-submit', requireAuth, async (req, res) => {
  try { const b = req.body || {}; res.json({ ok: true, ...(await kpiCert.submit({ member: b.member, month: b.month, items: b.items }, certCtx())) }); } catch (e) { res.status(400).json({ error: e.message }); }
});
app.post('/api/kpi/cert-modules/bulk', requireAuth, async (req, res) => {
  try { const b = req.body || {}; res.json({ ok: true, ...(await kpiCert.addMany({ member: b.member, month: b.month }, b.items, certCtx())) }); } catch (e) { res.status(400).json({ error: e.message }); }
});
app.post('/api/kpi/cert-modules', requireAuth, async (req, res) => {
  try { res.json({ ok: true, ...(await kpiCert.add(req.body || {}, certCtx())) }); } catch (e) { res.status(400).json({ error: e.message }); }
});
app.put('/api/kpi/cert-modules/:id', requireAuth, async (req, res) => {
  try { res.json({ ok: true, ...(await kpiCert.update(req.params.id, req.body || {}, certCtx())) }); } catch (e) { res.status(400).json({ error: e.message }); }
});
app.delete('/api/kpi/cert-modules/:id', requireAuth, async (req, res) => {
  try { res.json({ ok: true, ...(await kpiCert.remove(req.params.id)) }); } catch (e) { res.status(400).json({ error: e.message }); }
});

/* ---------- KPI Team: CS25 Quản lý CR — giữ đúng plan CR đã cam kết với khách. Cách 1: quản lý lập lộ trình tháng (mục + trọng số % tổng 100% + hạn cam kết), nhân viên nhập ngày thực tế + bằng chứng.
   GET  /api/kpi/crplan-score?member=<email>&level=&month=<YYYY-MM>
   GET  /api/kpi/crplan-roadmaps?month=&member=
   POST /api/kpi/crplan-roadmap {members:[…], month, modules:[{module, weight%, plannedDate}]}      → QUẢN LÝ lập lộ trình (tổng trọng số = 100%)
   POST /api/kpi/crplan-submit  {member, month, items:[{id, actualDate, hasError, evidence, note}]}   → NHÂN VIÊN gửi ngày thực tế + bằng chứng (1 commit)
   Lưu qua listStore.js (data/kpi-crplan-roadmap.json); cách tính: kpiCrPlan.js + kpi-sla-config.json ("crplan"). Cách 2 (tự động từ SynergyHub) ở bên dưới. */
function crPlanCtx() { return { allowedMembers: loadProjectCreators().creators }; }
/* ---------- Cài đặt → KPI tháng: setup role/KPI đầu tháng, ngày 5 tháng sau chốt kết quả tháng trước (kpiMonthly.js) ----------
   Mỗi KPI dùng đúng hàm tính của trang KPI tương ứng, với role (level) + KPI áp dụng + dự án theo SETUP CỦA THÁNG ĐÓ.
   GET  /api/kpi/monthly?month=YYYY-MM                  → kết quả đã chốt + danh sách tháng đã chốt
   GET  /api/kpi/monthly/setup?month=YYYY-MM            → setup tháng (đã lưu / kế thừa tháng trước / mặc định)
   GET  /api/kpi/monthly/setups                         → danh sách tháng đã tạo setup (+ đã chốt = khoá)
   PUT  /api/kpi/monthly/setup { month, members:[], mode:'create'|'edit' } → lưu setup tháng (tháng đã chốt → 423)
   POST /api/kpi/monthly/setup/copy { from, to }        → sao chép setup sang tháng chưa tạo
   POST /api/kpi/monthly/run { month }                  → chốt (lại) ngay 1 tháng
   POST /api/cron/kpi-monthly[?async=1&month=]   header X-Cron-Key → 12:00 ngày 5 hằng tháng chốt KPI THÁNG TRƯỚC */
const kpiMonthly = require('./kpiMonthly');
/** Chi tiết để hiện khi bấm vào ô KPI ở bảng chốt (giống phần công thức của trang CSxx) — chỉ giữ số liệu + danh sách gọn. */
const KPI_STAT_LABEL = { total: 'Tổng', pass: 'Đạt', fail: 'Trượt', missingLog: 'Chưa có mốc (tính Trượt)', decided: 'Đã có kết quả', progressCount: 'Complaint tiến độ', progressPenalty: 'Điểm trừ tiến độ (%)',
  repeatFeedbacks: 'Phản hồi lặp lại', repeatPenalty: 'Điểm trừ lặp lại (%)', penalty: 'Tổng điểm trừ (%)', candidates: 'Ứng viên lỗi', auto: 'Tự tính (độ tin cậy cao)', confirmed: 'Leader xác nhận tính', excluded: 'Leader loại',
  late: 'Trễ hạn', returned: 'Bị trả lại', pending: 'Chưa có kết quả', maxTotal: 'Điểm tối đa', done: 'Hoàn thành', totalWeight: 'Tổng trọng số (%)' };
function kpiDetail(code, out) {
  const k = out.kpi || {}; const r = out.result || {};
  const stats = Object.entries(r).filter(([key, v]) => KPI_STAT_LABEL[key] && (typeof v === 'number' || typeof v === 'boolean')).map(([key, v]) => [KPI_STAT_LABEL[key], typeof v === 'boolean' ? (v ? 'Có' : 'Không') : v]);
  const short = (x, n = 120) => String(x == null ? '' : x).slice(0, n);
  let items = []; let itemsTitle = '';
  if (Array.isArray(out.tickets)) { itemsTitle = 'Ticket trượt SLA'; items = out.tickets.filter((t) => t.result === 'Trượt').map((t) => [t.name, t.project, short(t.subject), t.priority || '', t.missingLog ? 'chưa có mốc' : 'trễ']); }
  else if (code === 'CS03' && Array.isArray(out.entries)) { itemsTitle = 'Complaint'; items = out.entries.map((e) => [String(e.date || '').slice(0, 10), e.project, e.type === 'progress' ? 'Tiến độ' : 'Lặp lại', short(e.issue, 60), e.auto ? 'Tự động' : 'Nhập tay']); }
  else if (Array.isArray(out.candidates)) { itemsTitle = 'Lỗi được tính'; items = out.candidates.filter((c) => c.counted).map((c) => [c.ticket && c.ticket.name, c.ticket && c.ticket.project, short(c.ticket && c.ticket.subject), c.kind === 'reopen' ? 'Mở lại' : 'Lặp lại', c.decision ? 'leader xác nhận' : 'tự động']); }
  else if (Array.isArray(out.entries)) { itemsTitle = 'Bản ghi'; items = out.entries.map((e) => [e.cr || e.module || e.name || e.title || e.id, short(e.title || e.subject || e.note || ''), e.status || (e.pass === true ? 'Đạt' : e.pass === false ? 'Trượt' : ''), e.completion != null ? e.completion + '%' : '']); }
  return { thresholds: k.thresholds || null, progressCap: k.progressCap || null, low: code === 'CS05', unit: code === 'CS05' ? 'lỗi' : '%', stats, itemsTitle, items: items.slice(0, 150), itemsTotal: items.length };
}
function kpiPack(code, out, err) {
  if (err) return { code, applicable: true, weight: null, actual: null, progress: null, points: 0, band: '', error: String(err.message || err).slice(0, 200) };
  const k = out.kpi || {}; const r = out.result || {};
  const applicable = Boolean(k.applicable);
  const noData = applicable && (r.actual == null || r.progress == null);
  const byTxt = { assign: 'được giao', owner: 'người tạo', projectOwner: 'owner dự án' }[out.by] || '';
  if (noData && out.by === 'projectOwner') return { code, applicable, weight: k.weight, actual: null, progress: null, points: 0, band: '', noData,
    note: !(out.projects || []).length ? 'Chưa tích dự án phụ trách trong setup tháng (CS01/CS02 tính theo Owner dự án)'
      : `Dự án phụ trách (${out.projects.join(', ')}) không có ticket mở trong tháng${r.total ? ` đủ mốc tính SLA (có ${r.total} ticket)` : ''}` };
  const note = !noData ? '' : out.meta && out.by // CS01/CS02: nói rõ đã quét bao nhiêu ticket, lấy theo cách nào
    ? `Không có ticket ${byTxt ? 'theo "' + byTxt + '" ' : ''}trong tháng (đã quét ${out.meta.rows} ticket của ${(out.projects || []).length} dự án${r.total ? `; có ${r.total} ticket nhưng chưa ticket nào đủ mốc tính SLA` : ''})`
    : 'Chưa có dữ liệu nhập cho tháng này';
  let detail = null; try { detail = kpiDetail(code, out); } catch (_) { /* thiếu chi tiết không ảnh hưởng điểm */ }
  return { code, applicable, weight: applicable ? k.weight : null, actual: r.actual ?? null, progress: r.progress ?? null, points: applicable ? (r.points == null ? 0 : r.points) : null, band: r.band || '', noData, note, detail };
}
/** Lúc chốt: quét ERP lần cuối rồi tự "Tính" mọi gợi ý complaint CS03 còn chờ duyệt của tháng (đủ người + dự án + mã issue).
    Gợi ý leader đã Bỏ qua giữ nguyên; gợi ý thiếu thông tin vẫn để chờ và được báo lại trên bảng chốt. */
async function autoAcceptComplaints(month) {
  const out = { scanned: false, accepted: 0, skipped: [], warnings: [] };
  if (erp.isConfigured()) {
    try { const r = await runComplaintScan(month); out.scanned = true; out.warnings.push(...(r.warnings || [])); }
    catch (e) { out.warnings.push('Không quét được ERP trước khi chốt: ' + e.message); }
  }
  const ctx = complaintCtx();
  for (const sg of (await kpiComplaintAuto.list(month)).filter((x) => x.status === 'pending')) {
    const why = !(sg.members || []).length ? 'chưa có người bị tính' : !sg.project ? 'chưa xác định dự án' : sg.type === 'repeat' && !sg.issue ? 'chưa có mã ticket/issue' : '';
    if (why) { out.skipped.push({ id: sg.id, subject: sg.subject || sg.issue || '', why }); continue; }
    try { await kpiComplaintAuto.decide(sg.id, { decision: 'accept', user: 'Tự động khi chốt KPI' }, ctx); out.accepted++; }
    catch (e) { out.skipped.push({ id: sg.id, subject: sg.subject || sg.issue || '', why: e.message }); }
  }
  return out;
}
async function computeKpiMonth(month, trigger) {
  let cs03Auto = null;
  // quét ERP + tự Tính gợi ý CS03 chạy song song với CS01/02/05…; riêng CS03 chờ bước này xong mới chấm
  const cs03Ready = autoAcceptComplaints(month).then((r) => { cs03Auto = r; }, (e) => { cs03Auto = { accepted: 0, skipped: [], warnings: ['Lỗi tự tính gợi ý CS03: ' + e.message] }; });
  const config = kpiSla.loadConfig();
  const creatorsCfg = loadProjectCreators();
  const setup = await kpiMonthly.setupFor(month, creatorsCfg);
  const profiles = setup.members.filter((m) => m.active);
  const allProjects = loadInstructionProjects().map((p) => p.code);
  const pick = (list, fallback) => { const x = (list || []).filter((p) => allProjects.includes(p)); return x.length ? x : fallback.filter((p) => allProjects.includes(p)); };
  const ticketCache = new Map();
  const ticketsOf = async (projects) => {
    const key = [...projects].sort().join(',');
    if (!ticketCache.has(key)) ticketCache.set(key, erp.fetchTickets({ projects, openingFrom: monthStartOf(month), openingTo: monthEndOf(month), limit: 5000 }).then(async (r) => {
      const rows = r.data || r;
      try { await fillAssignFromTodo(rows); } catch (e) { console.warn('[kpi-monthly] không tra được ToDo:', e.message); }
      return rows;
    }));
    return ticketCache.get(key);
  };
  const [crs, ais, certs, crplans, decisions] = await Promise.all([kpiCr.store.readAll(), kpiAi.store.readAll(), kpiCert.store.readAll(), kpiCrPlan.store.readAll(), kpiDefect.store.readAll()]);
  const cs03Data = cs03Ready.then(async () => {
    let pending = {}; try { pending = await require('./kpiComplaintAuto').pendingByMember(month); } catch (_) { /* bỏ qua */ }
    return { complaints: await kpiComplaint.store.readAll(), pending };
  });
  const members = [];
  await Promise.all(profiles.map(async (m) => {
    const row = { email: m.email, level: m.level, projects: m.projects, by: 'projectOwner', kpis: {} };
    if (!config.levels.includes(m.level)) { row.skipped = 'Chưa chọn level'; members.push(row); return; }
    const level = m.level; const member = m.email;
    const run = async (key, code, fn) => {
      if (m.off.includes(key)) { row.kpis[key] = { code, applicable: false, off: true, weight: null, actual: null, progress: null, points: null, band: 'Tắt trong setup tháng' }; return; }
      try { row.kpis[key] = kpiPack(code, await fn()); } catch (e) { row.kpis[key] = kpiPack(code, null, e); }
    };
    // CS01/CS02 theo "Owner dự án": toàn bộ ticket của các dự án thành viên phụ trách (tích ở setup tháng), không xét ai tạo / ai xử lý.
    const slaProjects = (m.projects || []).filter((p) => allProjects.includes(p));
    // chưa tích dự án → không lấy ticket nào (tuyệt đối không gọi ERP không lọc dự án), ô hiện "chưa có dữ liệu" kèm lý do
    const sla = (key, code, kpiKey) => run(key, code, async () => kpiSla.evaluateMember(slaProjects.length ? await ticketsOf(slaProjects) : [], { month, projects: slaProjects, member, by: 'projectOwner', level, kpiKey, config }));
    let cs03Pending = {};
    await Promise.all([
      sla('cs01', 'CS01', 'firstResponse'),
      sla('cs02', 'CS02', 'resolution'),
      run('cs03', 'CS03', async () => { const d = await cs03Data; cs03Pending = d.pending; return kpiComplaint.scoreMember(d.complaints, { month, member, level, projects: pick(m.projects, allProjects), config }); }),
      run('cs05', 'CS05', async () => { const built = await loadDefectData(pick(m.projects, allProjects), month, config, false); return kpiDefect.scoreMember(built.candidates, decisions, { member, level, config }); }),
      run('cs07', 'CS07', async () => kpiCr.scoreMember(crs, { month, member, level, projects: pick(m.projects, config.cr.defaultProjects || allProjects), config })),
      run('cs21', 'CS21', async () => kpiAi.scoreMember(ais, { month, member, level, config })),
      run('cs23', 'CS23', async () => kpiCert.scoreMember(certs, { month, member, level, config })),
      run('cs25', 'CS25', async () => kpiCrPlan.scoreMember(crplans, { month, member, level, config })),
    ]);
    if (row.kpis.cs03 && cs03Pending[member]) row.kpis.cs03.pending = cs03Pending[member]; // gợi ý complaint chưa duyệt — chưa trừ điểm
    const ordered = {}; for (const k of kpiMonthly.KPI_LIST.map((x) => x.key)) if (row.kpis[k]) ordered[k] = row.kpis[k];
    row.kpis = Object.assign(ordered, row.kpis);
    kpiMonthly.normalizeWeights(row.kpis, m.weights);
    row.total = kpiMonthly.totalOf(row.kpis);
    members.push(row);
  }));
  await cs03Ready;
  let names = {}; try { names = await erp.getUserNames(members.map((x) => x.email)); } catch (e) { /* không đọc được họ tên thì hiện email */ }
  members.forEach((x) => { x.name = names[x.email] || ''; });
  members.sort((a, b) => ((b.total && b.total.points) || -1) - ((a.total && a.total.points) || -1));
  return kpiMonthly.saveSnapshot({ month, computedAt: new Date().toISOString(), trigger, kpiList: kpiMonthly.KPI_LIST, setup: { source: setup.source, fromMonth: setup.fromMonth, savedAt: setup.savedAt, savedBy: setup.savedBy }, cs03Auto, members });
}
let kpiMonthlyRunning = null;
let kpiMonthlyLast = null; // { month, startedAt, finishedAt, error } — lượt chốt gần nhất (trang dùng để hỏi lại khi chạy nền)
async function runKpiMonth(month, trigger) {
  if (kpiMonthlyRunning) throw Object.assign(new Error(`Đang chốt KPI tháng ${kpiMonthlyRunning}, thử lại sau.`), { status: 409 });
  kpiMonthlyRunning = month;
  const t0 = Date.now(); kpiMonthlyLast = { month, startedAt: new Date(t0).toISOString(), finishedAt: null, error: null };
  try { const r = await computeKpiMonth(month, trigger); kpiMonthlyLast.finishedAt = new Date().toISOString(); console.log(`[kpi-monthly] chốt ${month} xong sau ${Math.round((Date.now() - t0) / 1000)}s`); return r; }
  catch (e) { kpiMonthlyLast.finishedAt = new Date().toISOString(); kpiMonthlyLast.error = e.message; throw e; }
  finally { kpiMonthlyRunning = null; }
}
app.get('/api/kpi/monthly', requireAuth, async (req, res) => {
  try {
    const config = kpiSla.loadConfig();
    const snapshots = await kpiMonthly.listSnapshots();
    const month = kpiMonthly.isMonth(req.query.month) ? String(req.query.month) : (snapshots[0] ? snapshots[0].month : kpiMonthly.previousMonth());
    res.json({ month, snapshot: await kpiMonthly.getSnapshot(month), snapshots, levels: config.levels, kpiList: kpiMonthly.KPI_LIST, running: kpiMonthlyRunning, last: kpiMonthlyLast, previousMonth: kpiMonthly.previousMonth(), currentMonth: kpiMonthly.currentMonth() });
  } catch (e) { console.error('[kpi/monthly] lỗi:', e.message); res.status(502).json({ error: e.message }); }
});
app.get('/api/kpi/monthly/setup', requireAuth, async (req, res) => {
  try {
    const config = kpiSla.loadConfig();
    const month = kpiMonthly.isMonth(req.query.month) ? String(req.query.month) : kpiMonthly.currentMonth();
    const setup = await kpiMonthly.setupFor(month, loadProjectCreators());
    let names = {}; try { names = await erp.getUserNames(setup.members.map((x) => x.email)); } catch (e) { /* bỏ qua */ }
    setup.members.forEach((x) => { x.name = names[x.email] || ''; });
    // KPI nào áp dụng cho level nào + trọng số (theo kpi-sla-config.json), để trang setup hiện N/A và tổng trọng số
    const sec = { cs01: config.kpis.firstResponse, cs02: config.kpis.resolution, cs03: config.complaint, cs05: config.defect, cs07: config.cr, cs21: config.ai, cs23: config.cert, cs25: config.crplan };
    const weights = {}; config.levels.forEach((l) => { weights[l] = {}; Object.entries(sec).forEach(([k, c]) => { const w = c && c.weights ? c.weights[l] : null; if (w != null && c.thresholds && c.thresholds[l]) weights[l][k] = w; }); });
    const snap = await kpiMonthly.getSnapshot(month);
    res.json({ ...setup, locked: Boolean(snap), lockedAt: snap ? snap.computedAt : null, levels: config.levels, weights, kpiList: kpiMonthly.KPI_LIST, projects: loadInstructionProjects().map((p) => ({ code: p.code, name: p.name || p.code })), currentMonth: kpiMonthly.currentMonth() });
  } catch (e) { console.error('[kpi/monthly/setup] lỗi:', e.message); res.status(502).json({ error: e.message }); }
});
// Tháng đã chốt KPI thì setup bị khoá (chỉ xem).
async function assertSetupOpen(month) {
  const snap = kpiMonthly.isMonth(month) ? await kpiMonthly.getSnapshot(month) : null;
  if (snap) throw Object.assign(new Error(`Tháng ${month} đã chốt KPI lúc ${new Date(snap.computedAt).toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' })} — không sửa setup được.`), { status: 423 });
}
app.get('/api/kpi/monthly/setups', requireAuth, async (req, res) => {
  try {
    const [list, snaps] = await Promise.all([kpiMonthly.listSetups(), kpiMonthly.listSnapshots()]);
    const locked = new Map(snaps.map((x) => [x.month, x.computedAt]));
    res.json({ setups: list.map((x) => ({ ...x, locked: locked.has(x.month), lockedAt: locked.get(x.month) || null })), currentMonth: kpiMonthly.currentMonth(), lockedMonths: [...locked.keys()] });
  } catch (e) { console.error('[kpi/monthly/setups] lỗi:', e.message); res.status(502).json({ error: e.message }); }
});
app.put('/api/kpi/monthly/setup', requireAuth, async (req, res) => {
  try {
    const b = req.body || {}; const month = String(b.month || '');
    await assertSetupOpen(month);
    res.json({ saved: await kpiMonthly.saveSetup(month, b.members, kpiSla.loadConfig().levels, req.session && req.session.username, { mustNotExist: b.mode === 'create' }) });
  } catch (e) { console.error('[kpi/monthly/setup] lỗi:', e.message); res.status(e.status || 400).json({ error: e.message }); }
});
app.post('/api/kpi/monthly/setup/copy', requireAuth, async (req, res) => {
  try {
    const b = req.body || {}; const to = String(b.to || '');
    await assertSetupOpen(to);
    res.json({ saved: await kpiMonthly.copySetup(String(b.from || ''), to, req.session && req.session.username) });
  } catch (e) { console.error('[kpi/monthly/setup/copy] lỗi:', e.message); res.status(e.status || 400).json({ error: e.message }); }
});
app.post('/api/kpi/monthly/run', requireAuth, async (req, res) => {
  const month = String((req.body || {}).month || '');
  if (!kpiMonthly.isMonth(month)) return res.status(400).json({ error: 'Tháng không hợp lệ (YYYY-MM).' });
  if (!erp.isConfigured()) return res.status(501).json({ error: 'Server chưa cấu hình kết nối ERP.' });
  if ((req.body || {}).async) { // chạy nền, trả về ngay — trang tự hỏi lại tới khi xong (tránh chờ 1 request quá lâu)
    if (kpiMonthlyRunning) return res.status(409).json({ error: `Đang chốt KPI tháng ${kpiMonthlyRunning}, thử lại sau.` });
    runKpiMonth(month, 'manual').catch((e) => console.error('[kpi/monthly/run] lỗi:', e.message));
    return res.status(202).json({ started: true, month });
  }
  try { res.json(await runKpiMonth(month, 'manual')); }
  catch (e) { console.error('[kpi/monthly/run] lỗi:', e.message); res.status(e.status || 502).json({ error: e.message }); }
});
app.post('/api/cron/kpi-monthly', async (req, res) => {
  if (!cronKeyOk(req)) return res.status(process.env.CRON_SECRET ? 403 : 501).json({ error: process.env.CRON_SECRET ? 'Sai X-Cron-Key.' : 'Server chưa cấu hình CRON_SECRET (tối thiểu 16 ký tự).' });
  const month = kpiMonthly.isMonth(req.query.month) ? String(req.query.month) : kpiMonthly.previousMonth();
  const job = runKpiMonth(month, 'cron');
  if (req.query.async === '1') {
    job.then((s) => console.log(`[cron/kpi-monthly] đã chốt KPI tháng ${s.month}: ${s.members.length} thành viên`)).catch((e) => console.error('[cron/kpi-monthly] lỗi:', e.message));
    return res.status(202).json({ accepted: true, month, note: 'Đã nhận — đang chốt KPI nền, xem kết quả ở Cài đặt → Chốt KPI tháng.' });
  }
  try { const s = await job; res.json({ ok: true, month: s.month, members: s.members.length }); }
  catch (e) { res.status(e.status || 502).json({ error: e.message }); }
});

/* ---------- KPI Team → CS03: GỢI Ý complaint tự động từ ERP + mail (kpiComplaintAuto.js) — leader bấm Tính mới ghi vào CS03 ----------
   GET  /api/kpi/complaint-suggest?month=YYYY-MM          → gợi ý của tháng + thành viên/dự án để chọn
   POST /api/kpi/complaint-suggest/scan { month }          → quét ERP (khách nhắc lại, ticket mở lại, ticket lặp lại ticket cũ)
   POST /api/kpi/complaint-suggest/mail { text }           → dán 1 mail để tạo gợi ý
   POST /api/kpi/complaint-suggest/:id/decide { decision: accept|reject|pending, members, type, project, issue }
   POST /api/kpi/complaint-inbox   header X-Cron-Key       → Power Automate đẩy mail mới { from, subject, body, receivedAt, messageId }
   POST /api/cron/complaint-scan[?async=1&month=]          → cron hằng ngày quét ERP tháng này (5 ngày đầu tháng quét cả tháng trước) */
const kpiComplaintAuto = require('./kpiComplaintAuto');
/** owner dự án theo Setup KPI tháng: project → [email] */
async function projectOwnersFor(month) {
  const setup = await kpiMonthly.setupFor(month, loadProjectCreators());
  const map = {};
  setup.members.filter((m) => m.active).forEach((m) => (m.projects || []).forEach((p) => { (map[p] = map[p] || []).push(m.email); }));
  return map;
}
async function scanComplaintErp(month) {
  const config = kpiSla.loadConfig();
  const owners = await projectOwnersFor(month);
  const valid = new Set(loadInstructionProjects().map((p) => p.code));
  const projects = Object.keys(owners).filter((p) => valid.has(p));
  const warnings = []; const found = [];
  if (!projects.length) return { found: 0, warnings: ['Setup KPI tháng chưa tích dự án phụ trách cho ai — không có dự án để quét.'] };
  const day = (s) => String(s || '').slice(0, 10) || `${month}-01`;
  // Chỉ xét ticket có Opening Date trong tháng (01 → cuối tháng), sự kiện cũng phải nằm trong tháng — không lấy phát sinh sau tháng (vd tới ngày chốt).
  const inMonth = (s) => String(s || '').slice(0, 7) === month;
  // 1+2) mở lại / lặp lại ticket cũ — cùng dữ liệu CS05
  try {
    const built = await loadDefectData(projects, month, config, true);
    for (const c of built.candidates) {
      if (!inMonth(c.ticket.opening) || (c.at && !inMonth(c.at))) continue;
      // "lặp lại ticket cũ" chỉ dựa trên tiêu đề giống nhau (độ tin cậy thấp) thường là yêu cầu hỗ trợ định kỳ (batch, kiểm tra điểm bán…), không phải complaint → bỏ.
      // Chỉ giữ khi ticket mới có liên kết / nhắc mã ticket cũ (high), giống cách CS05 mặc định tính.
      if (c.kind === 'related' && c.confidence !== 'high') continue;
      const issue = c.kind === 'reopen' ? c.ticket.name : (c.olds[0] && c.olds[0].name) || c.ticket.name;
      const project = c.ticket.project;
      found.push({ key: `erp-${c.kind}|${c.ticket.name}|${month}`, source: c.kind === 'reopen' ? 'erp-reopen' : 'erp-related', month, date: day(c.at), project, issue, ticket: c.ticket.name,
        subject: c.ticket.subject || '', type: 'repeat', count: 1, members: owners[project] || [], confidence: c.confidence, evidence: (c.evidence || []).slice(0, 4).concat(c.olds.length ? [`Ticket cũ: ${c.olds.map((o) => o.name).join(', ')}`] : []) });
    }
  } catch (e) { warnings.push('Không dò được ticket mở lại / lặp lại: ' + e.message); }
  // 3) khách nhắc lại trên cùng ticket (ticket mở trong tháng; chỉ đếm email nhận trong tháng)
  try {
    const r = await erp.fetchTickets({ projects, openingFrom: monthStartOf(month), openingTo: monthEndOf(month), limit: 5000 });
    const rows = (r.data || r).filter((t) => valid.has(t.project) && inMonth(t.opening_date));
    const tickets = new Map(rows.map((t) => [t.name, t]));
    const names = [...tickets.keys()]; const comms = [];
    const chunks = []; for (let i = 0; i < names.length; i += 80) chunks.push(names.slice(i, i + 80));
    for (let i = 0; i < chunks.length; i += 4) { // 4 lô song song
      const parts = await Promise.all(chunks.slice(i, i + 4).map((c) => erp.listDocs('Communication', { filters: [['reference_doctype', '=', 'Ticket'], ['reference_name', 'in', c], ['communication_type', '=', 'Communication']],
        fields: ['name', 'reference_name', 'sent_or_received', 'communication_date', 'creation', 'sender', 'subject'], limit: 5000, orderBy: 'communication_date asc' })));
      parts.forEach((x) => comms.push(...x));
    }
    if (names.length && !comms.length) warnings.push(`Không đọc được email nào trên ${names.length} ticket — có thể tài khoản API chưa được xem Communication; phần "khách nhắc lại" bỏ qua.`);
    for (const f of kpiComplaintAuto.followUps(comms, tickets, month)) {
      found.push({ key: `erp-followup|${f.ticket.name}|${month}`, source: 'erp-followup', month, date: day(f.last), project: f.ticket.project, issue: f.ticket.name, ticket: f.ticket.name,
        subject: f.ticket.subject || '', type: 'repeat', count: f.count, members: owners[f.ticket.project] || [], confidence: 'medium', evidence: f.evidence });
    }
  } catch (e) { warnings.push('Không đọc được email trên ticket (khách nhắc lại): ' + e.message); }
  const r = await kpiComplaintAuto.saveScan(month, found);
  return { ...r, warnings, at: new Date().toISOString() };
}
const complaintScanInfo = new Map(); // month → kết quả lần quét gần nhất (hiện trên trang)
let complaintScanRunning = false;
async function runComplaintScan(month) {
  if (complaintScanRunning) throw Object.assign(new Error('Đang có 1 lượt quét, thử lại sau.'), { status: 409 });
  complaintScanRunning = true;
  try { const r = await scanComplaintErp(month); complaintScanInfo.set(month, r); return r; } finally { complaintScanRunning = false; }
}
/** Mail → gợi ý: dò mã ticket có thật trên ERP để biết dự án, đoán loại theo từ khoá. */
async function mailToSuggestion({ from, subject, body, receivedAt, messageId, via }) {
  const text = `${subject || ''}\n${kpiComplaintAuto.stripHtml(body || '')}`;
  const date = kpiComplaintAuto.toDay(receivedAt, new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10));
  const month = date.slice(0, 7);
  const cls = kpiComplaintAuto.classifyMail({ subject, body });
  let ticket = null;
  const tokens = kpiComplaintAuto.ticketTokens(text);
  if (tokens.length && erp.isConfigured()) { try { const found = await erp.fetchTicketsByNames(tokens); ticket = found[0] || null; } catch (_) { /* không tra được thì để leader chọn */ } }
  const owners = await projectOwnersFor(month);
  const project = ticket ? ticket.project : '';
  return {
    key: messageId ? `mail|${String(messageId).slice(0, 200)}` : `mail|${lc0(from)}|${date}|${String(subject || '').slice(0, 120)}`,
    source: 'mail', month, date, project, issue: ticket ? ticket.name : '', ticket: ticket ? ticket.name : '', subject: String(subject || '').slice(0, 300),
    type: cls.type, count: 1, members: project ? owners[project] || [] : [], confidence: ticket ? 'medium' : 'low',
    mail: { from: String(from || '').slice(0, 200), preview: kpiComplaintAuto.stripHtml(body || '').slice(0, 600), via: via || 'power-automate' },
    evidence: [`Từ khoá: tiến độ ${cls.progressHits} · lặp lại ${cls.repeatHits}`, ticket ? `Mã ticket trong mail: ${ticket.name} (${ticket.project})` : (tokens.length ? `Mã trong mail không khớp ticket ERP: ${tokens.slice(0, 5).join(', ')}` : 'Không thấy mã ticket trong mail — chọn dự án/ticket khi bấm Tính')],
  };
}
const lc0 = (s) => String(s || '').trim().toLowerCase();
app.get('/api/kpi/complaint-suggest', requireAuth, async (req, res) => {
  try {
    const month = kpiComplaintAuto.isMonth(req.query.month) ? String(req.query.month) : kpiMonthly.currentMonth();
    res.json({ month, items: await kpiComplaintAuto.list(month), sources: kpiComplaintAuto.SOURCES, owners: await projectOwnersFor(month), members: loadProjectCreators().creators.filter((e) => !kpiMonthly.EXCLUDE.has(lc0(e))), projects: loadInstructionProjects().map((p) => p.code), lastScan: complaintScanInfo.get(month) || null, running: complaintScanRunning });
  } catch (e) { console.error('[complaint-suggest] lỗi:', e.message); res.status(502).json({ error: e.message }); }
});
app.post('/api/kpi/complaint-suggest/scan', requireAuth, async (req, res) => {
  const month = String((req.body || {}).month || '');
  if (!kpiComplaintAuto.isMonth(month)) return res.status(400).json({ error: 'Tháng không hợp lệ (YYYY-MM).' });
  if (!erp.isConfigured()) return res.status(501).json({ error: 'Server chưa cấu hình kết nối ERP.' });
  try { res.json(await runComplaintScan(month)); } catch (e) { console.error('[complaint-suggest/scan] lỗi:', e.message); res.status(e.status || 502).json({ error: e.message }); }
});
app.post('/api/kpi/complaint-suggest/mail', requireAuth, async (req, res) => {
  try {
    const p = kpiComplaintAuto.parsePasted((req.body || {}).text);
    if (!p.body && !p.subject) return res.status(400).json({ error: 'Chưa dán nội dung mail.' });
    const r = await kpiComplaintAuto.addMail(await mailToSuggestion({ ...p, receivedAt: p.date, via: 'paste' }));
    res.json(r);
  } catch (e) { console.error('[complaint-suggest/mail] lỗi:', e.message); res.status(400).json({ error: e.message }); }
});
app.post('/api/kpi/complaint-suggest/:id/decide', requireAuth, async (req, res) => {
  try { res.json({ ok: true, item: await kpiComplaintAuto.decide(String(req.params.id), { ...(req.body || {}), user: req.session && req.session.username }, complaintCtx()) }); }
  catch (e) { console.error('[complaint-suggest/decide] lỗi:', e.message); res.status(e.status || 400).json({ error: e.message }); }
});
app.post('/api/kpi/complaint-inbox', async (req, res) => {
  if (!cronKeyOk(req)) return res.status(process.env.CRON_SECRET ? 403 : 501).json({ error: process.env.CRON_SECRET ? 'Sai X-Cron-Key.' : 'Server chưa cấu hình CRON_SECRET (tối thiểu 16 ký tự).' });
  try {
    const b = req.body || {};
    const from = typeof b.from === 'object' && b.from ? b.from.emailAddress ? b.from.emailAddress.address : JSON.stringify(b.from) : b.from;
    if (!b.subject && !b.body && !b.bodyPreview) return res.status(400).json({ error: 'Thiếu subject/body.' });
    const r = await kpiComplaintAuto.addMail(await mailToSuggestion({ from, subject: b.subject, body: b.body || b.bodyPreview, receivedAt: b.receivedAt || b.receivedDateTime || b.date, messageId: b.messageId || b.id || b.internetMessageId }));
    res.json({ ok: true, duplicate: Boolean(r.duplicate), id: r.item ? r.item.id : null, type: r.item ? r.item.type : null, project: r.item ? r.item.project : null });
  } catch (e) { console.error('[complaint-inbox] lỗi:', e.message); res.status(400).json({ error: e.message }); }
});
app.post('/api/cron/complaint-scan', async (req, res) => {
  if (!cronKeyOk(req)) return res.status(process.env.CRON_SECRET ? 403 : 501).json({ error: process.env.CRON_SECRET ? 'Sai X-Cron-Key.' : 'Server chưa cấu hình CRON_SECRET (tối thiểu 16 ký tự).' });
  const months = kpiComplaintAuto.isMonth(req.query.month) ? [String(req.query.month)]
    : Number(new Date(Date.now() + 7 * 3600000).toISOString().slice(8, 10)) <= 5 ? [kpiMonthly.previousMonth(), kpiMonthly.currentMonth()] : [kpiMonthly.currentMonth()];
  const job = (async () => { const out = []; for (const m of months) out.push({ month: m, ...(await runComplaintScan(m)) }); return out; })();
  if (req.query.async === '1') {
    job.then((r) => console.log('[cron/complaint-scan]', r.map((x) => `${x.month}: ${x.total} gợi ý (+${x.added})`).join(' · '))).catch((e) => console.error('[cron/complaint-scan] lỗi:', e.message));
    return res.status(202).json({ accepted: true, months });
  }
  try { res.json({ ok: true, results: await job }); } catch (e) { res.status(e.status || 502).json({ error: e.message }); }
});

app.get('/api/kpi/crplan-score', requireAuth, async (req, res) => {
  try {
    const config = kpiSla.loadConfig(); const c = config.crplan;
    const member = String(req.query.member || '').trim().toLowerCase();
    if (!loadProjectCreators().creators.includes(member)) return res.status(400).json({ error: 'Thành viên không nằm trong danh sách người tạo ticket.' });
    const level = String(req.query.level || '');
    if (!config.levels.includes(level)) return res.status(400).json({ error: 'Level không hợp lệ.' });
    const month = kpiSla.isMonthKey(req.query.month) ? String(req.query.month) : new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 7);
    const all = await kpiCrPlan.store.readAll();
    const out = kpiCrPlan.scoreMember(all, { month, member, level, config });
    out.config = { levels: config.levels, thresholds: c.thresholds, weights: c.weights, criteria: c.criteria, name: c.name };
    res.json(out);
  } catch (e) { console.error('[kpi/crplan-score] lỗi:', e.message); res.status(502).json({ error: e.message }); }
});
app.get('/api/kpi/crplan-roadmaps', requireAuth, async (req, res) => {
  try {
    const month = kpiSla.isMonthKey(req.query.month) ? String(req.query.month) : new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 7);
    const member = String(req.query.member || '').trim().toLowerCase();
    res.json({ month, member, roadmaps: kpiCrPlan.roadmaps(await kpiCrPlan.store.readAll(), { month, member, config: kpiSla.loadConfig() }) });
  } catch (e) { res.status(502).json({ error: e.message }); }
});
app.post('/api/kpi/crplan-roadmap', requireAuth, async (req, res) => {
  try { const b = req.body || {}; res.json({ ok: true, ...(await kpiCrPlan.setRoadmap({ members: b.members, month: b.month, modules: b.modules }, crPlanCtx())) }); } catch (e) { res.status(400).json({ error: e.message }); }
});
app.post('/api/kpi/crplan-submit', requireAuth, async (req, res) => {
  try { const b = req.body || {}; res.json({ ok: true, ...(await kpiCrPlan.submit({ member: b.member, month: b.month, items: b.items }, crPlanCtx())) }); } catch (e) { res.status(400).json({ error: e.message }); }
});

/* ---------- File hướng dẫn AI (.md) cho từng dự án: nhân viên tải về để tạo Project/Skill gen ticket ----------
   Nguồn: ticket-instructions/projects.json + Project-Instructions-<DỰ ÁN>.md (sinh bằng scripts/gen-ticket-instructions.js). */
const INSTR_DIR = path.join(__dirname, 'ticket-instructions');
function loadInstructionProjects() {
  try {
    return JSON.parse(fs.readFileSync(path.join(INSTR_DIR, 'projects.json'), 'utf8'));
  } catch (e) {
    console.error('[ticket-instructions] không đọc được projects.json:', e.message);
    return [];
  }
}

function buildMasterBlock(m) {
  const order = [['request_type', 'Request Type'], ['internal_request_type', 'Internal Request Type'], ['region', 'Region'], ['contact_role', 'Contact Role'], ['products', 'Products']];
  const parts = order.filter(([k]) => m[k] && m[k].length).map(([k, label]) => `- ${label}:\n${m[k].map((v) => `  - ${v}`).join('\n')}`);
  if (!parts.length) return '';
  const stamp = new Intl.DateTimeFormat('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', dateStyle: 'short', timeStyle: 'short' }).format(new Date());
  return `<!-- Danh sách lấy trực tiếp từ ERP lúc tải file (${stamp}) -->\n${parts.join('\n')}`;
}

app.get('/api/ticket-instructions', requireAuth, (req, res) => {
  res.json(loadInstructionProjects().map(({ code, label, name, file }) => ({ code, label, name, file })));
});

/** Nội dung file hướng dẫn của dự án, đã thay khối master bằng danh sách lấy trực tiếp từ ERP (nếu kết nối được). */
async function renderInstruction(p) {
  const full = path.join(INSTR_DIR, p.file);
  let text = fs.readFileSync(full, 'utf8');
  let source = 'static';
  if (erp.isConfigured()) {
    try {
      const m = await erp.getMasterLists();
      const block = buildMasterBlock(m);
      const a = text.indexOf('<!-- MASTER:BEGIN -->');
      const b = text.indexOf('<!-- MASTER:END -->');
      if (block && a >= 0 && b > a) {
        text = text.slice(0, a) + block + text.slice(b + '<!-- MASTER:END -->'.length);
        source = 'live';
      }
    } catch (e) { console.error('[ticket-instructions] không lấy được master từ ERP:', e.message); }
  }
  if (source === 'static') text = text.replace(/<!-- MASTER:(BEGIN|END) -->\n?/g, '');
  return { text, source };
}

function findInstructionProject(code) {
  const p = loadInstructionProjects().find((x) => x.code === code);
  if (!p || path.basename(p.file) !== p.file) return null;
  return fs.existsSync(path.join(INSTR_DIR, p.file)) ? p : null;
}

app.get('/api/ticket-instructions/:code', requireAuth, async (req, res) => {
  const p = findInstructionProject(req.params.code);
  if (!p) return res.status(404).json({ error: 'Không có file hướng dẫn cho dự án này (nếu chưa tạo: node scripts/gen-ticket-instructions.js).' });
  const { text, source } = await renderInstruction(p);
  res.setHeader('X-Masters', source);
  res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${p.file}"`);
  res.send(text);
});

/* ---------- Gen ticket/task bằng AI ngay trên trang (ticketAi.js, key ANTHROPIC_API_KEY trong env) ----------
   GET  /api/ticket-ai/status → { enabled, reason, model }
   POST /api/ticket-ai { kind:'erp', project } hoặc { kind:'shub', instructions } + messages:[{role,text,images}]
        files:true = gen từ file test/log (mỗi mục 1 ticket, có thêm khoá source/images)
        → trả từng dòng JSON: {t:'chữ'} … {done:true,text,truncated} hoặc {error}. AI không tạo ticket, chỉ trả nội dung. */
const ticketAi = require('./ticketAi');
app.get('/api/ticket-ai/status', requireAuth, (req, res) => { res.set('Cache-Control', 'no-store'); res.json(ticketAi.status()); });
app.post('/api/ticket-ai', requireAuth, async (req, res) => {
  const b = req.body || {};
  const kind = b.kind === 'shub' ? 'shub' : 'erp';
  let instructions = '';
  if (kind === 'erp') {
    const p = findInstructionProject(String(b.project || ''));
    if (!p) return res.status(400).json({ error: 'Chọn dự án có file hướng dẫn trước khi gen.' });
    instructions = (await renderInstruction(p)).text;
  } else {
    instructions = String(b.instructions || '');
    if (!instructions.trim() || instructions.length > 200000) return res.status(400).json({ error: 'Mở dự án SynergyHub trước khi gen.' });
  }
  const ctl = new AbortController();
  res.on('close', () => { if (!res.writableEnded) ctl.abort(); }); // người dùng bấm Dừng / đóng trang
  const send = (o) => {
    if (res.writableEnded || res.destroyed) return;
    if (!res.headersSent) res.set({ 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
    res.write(JSON.stringify(o) + '\n');
  };
  try {
    const r = await ticketAi.generate({ kind, instructions, messages: b.messages, files: b.files === true, user: req.session.username, signal: ctl.signal, onText: (t) => send({ t }) });
    send({ done: true, ...r });
    res.end();
  } catch (e) {
    if (res.destroyed) return;
    if (!res.headersSent) return res.status(e.status || 500).json({ error: e.message });
    send({ error: e.message });
    res.end();
  }
});

/* ---------- API: TẠO TICKET trên ERP (ghi dữ liệu thật) ----------
   - GET  /api/erp/ticket-meta              : cấu trúc trường của DocType Ticket (để dựng form đúng tên trường)
   - GET  /api/erp/link-search?doctype=&txt= : gợi ý giá trị cho trường Link (chỉ cho các DocType có trong form Ticket)
   - POST /api/erp/tickets {fields, dry_run} : dry_run=true chỉ kiểm tra, không gửi sang ERP */
const BLOCKED_WRITE_FIELDS = new Set(['name', 'owner', 'creation', 'modified', 'modified_by', 'docstatus', 'idx', 'doctype']);
const recentCreates = new Map(); // chống bấm tạo trùng: project|subject -> thời điểm
const createdTickets = new Map(); // mã ticket vừa tạo từ tool -> thời điểm (chỉ cho phép đính kèm vào các ticket này)

app.post('/api/erp/refresh-cache', requireAuth, async (req, res) => {
  if (!erp.isConfigured()) return res.status(501).json({ error: 'Server chưa cấu hình kết nối ERP.' });
  try {
    const m = await erp.refreshCache();
    if (m.offline) return res.status(502).json({ error: m.offlineReason });
    res.json({ ok: true, fields: m.fields.length });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

app.get('/api/erp/ticket-meta', requireAuth, async (req, res) => {
  if (!erp.isConfigured()) return res.status(501).json({ error: 'Server chưa cấu hình kết nối ERP.' });
  try {
    res.json({ ...(await erp.getTicketMeta()), erpUrl: String(erp.getBaseUrl() || '').replace(/\/+$/, '') });
  } catch (e) {
    console.error('[erp/ticket-meta] lỗi:', e.message);
    res.status(502).json({ error: e.message });
  }
});

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/* Người tạo ticket: CHỈ chọn trong danh sách email cấu hình (ticket-creators.json hoặc biến ERP_PROJECT_CREATORS cùng định dạng):
   {"serviceAccount":"nhatha@hqsoft.com.vn",
    "creators":["phuctm@hqsoft.com.vn", ...],
    "defaults":{"MerapLion_eSales":"phuctm@hqsoft.com.vn", ...}}
   - creators  : danh sách hiển thị ở MỌI dự án để chọn.
   - defaults  : email mặc định theo từng dự án.
   - serviceAccount: tài khoản đăng nhập ERP đã cấu hình trên Render (ERP_USER) — chọn email này thì tạo trực tiếp, không thay mặt.
   - assignees: nhóm NGƯỜI XỬ LÝ — chọn thêm người trong nhóm này (khác người tạo) thì ticket mới chuyển Status Assign.
   - Người xử lý mặc định là người tạo ticket; có thể chọn thêm email trong creators + assignees, nhưng chỉ người thuộc assignees mới làm đổi Status. */
function loadProjectCreators() {
  let raw = process.env.ERP_PROJECT_CREATORS;
  try {
    if (!raw) raw = fs.readFileSync(path.join(__dirname, 'ticket-creators.json'), 'utf8');
    const j = JSON.parse(raw) || {};
    const norm = (x) => String(x || '').trim().toLowerCase();
    const serviceAccount = norm(j.serviceAccount);
    const creators = [...new Set([...(Array.isArray(j.creators) ? j.creators : []).map(norm), serviceAccount].filter((x) => EMAIL_RE.test(x)))];
    // defaults: dự án → 1 email, hoặc MẢNG email. Phần tử đầu = người tạo mặc định ở trang Tạo Ticket;
    // cả mảng = các thành viên "phụ trách" dự án (dùng để tích sẵn dự án ở các trang KPI CS01/CS02/CS03).
    const defaults = {}; const defaultMembers = {};
    for (const [code, v] of Object.entries(j.defaults || {})) {
      const list = [...new Set((Array.isArray(v) ? v : [v]).map(norm).filter((e) => creators.includes(e)))];
      if (list.length) { defaults[code] = list[0]; defaultMembers[code] = list; }
    }
    const assignees = [...new Set((Array.isArray(j.assignees) ? j.assignees : []).map(norm).filter((x) => EMAIL_RE.test(x)))];
    const assignable = [...new Set([...assignees, ...creators])]; // danh sách được phép chọn làm người xử lý
    return { serviceAccount: EMAIL_RE.test(serviceAccount) ? serviceAccount : '', creators, defaults, defaultMembers, assignees, assignable };
  } catch (e) {
    console.error('[ticket-creators] không đọc được cấu hình:', e.message);
    return { serviceAccount: '', creators: [], defaults: {}, defaultMembers: {}, assignees: [], assignable: [] };
  }
}
{
  const c = loadProjectCreators();
  const u = String(erp.getUser() || '').trim().toLowerCase();
  console.log(`[ticket-creators] ${c.creators.length} email người tạo; tài khoản Render (ERP_USER) = ${u || 'chưa cấu hình'}`);
  if (c.serviceAccount && u && u !== c.serviceAccount) {
    console.warn(`[ticket-creators] CẢNH BÁO: ERP_USER (${u}) khác serviceAccount (${c.serviceAccount}) — chọn "${c.serviceAccount}" sẽ tạo bằng ${u}.`);
  }
}

/* ---------- Nhóm người dùng ERP (User Group) — như ô "Assign To User Group" trong hộp thoại Assign To của ERP ----------
   GET /api/erp/user-groups?txt=           → ["Tên nhóm", ...]
   GET /api/erp/user-group-members?group=  → { group, members: [{ email, name }] } */
app.get('/api/erp/user-groups', requireAuth, async (req, res) => {
  if (!erp.isConfigured()) return res.status(501).json({ error: 'Server chưa cấu hình kết nối ERP.' });
  try {
    res.json(await erp.listUserGroups(String(req.query.txt || '')));
  } catch (e) {
    console.error('[erp/user-groups] lỗi:', e.message);
    res.status(502).json({ error: e.message });
  }
});
app.get('/api/erp/user-group-members', requireAuth, async (req, res) => {
  if (!erp.isConfigured()) return res.status(501).json({ error: 'Server chưa cấu hình kết nối ERP.' });
  const group = String(req.query.group || '').trim();
  if (!group) return res.status(400).json({ error: 'Thiếu tên nhóm (group).' });
  try {
    res.json(await erp.getUserGroupMembers(group));
  } catch (e) {
    console.error('[erp/user-group-members] lỗi:', e.message);
    res.status(e.status === 404 ? 404 : 502).json({ error: e.status === 404 ? `Không tìm thấy nhóm "${group}" trên ERP.` : e.message });
  }
});

app.get('/api/erp/ticket-creators', requireAuth, (req, res) => {
  res.json(loadProjectCreators());
});

app.get('/api/erp/link-search', requireAuth, async (req, res) => {
  if (!erp.isConfigured()) return res.status(501).json({ error: 'Server chưa cấu hình kết nối ERP.' });
  try {
    const doctype = String(req.query.doctype || '');
    const meta = await erp.getTicketMeta();
    const allowed = new Set();
    meta.fields.forEach((f) => { if (f.fieldtype === 'Link' && f.options) allowed.add(f.options); });
    Object.values(meta.children).forEach((fs) => fs.forEach((f) => { if (f.fieldtype === 'Link' && f.options) allowed.add(f.options); }));
    if (!allowed.has(doctype)) return res.status(400).json({ error: 'DocType không nằm trong form Ticket.' });
    res.json(await erp.searchLink(doctype, String(req.query.txt || '')));
  } catch (e) {
    console.error('[erp/link-search] lỗi:', e.message);
    res.status(502).json({ error: e.message });
  }
});

function sanitizeTicketFields(input, meta) {
  const byName = new Map(meta.fields.map((f) => [f.fieldname, f]));
  const payload = {};
  const rejected = [];
  for (const [k, v] of Object.entries(input)) {
    const f = byName.get(k);
    if (!f || BLOCKED_WRITE_FIELDS.has(k) || f.read_only) { rejected.push(k); continue; }
    if (v === '' || v === null || v === undefined || (Array.isArray(v) && !v.length)) continue;
    payload[k] = v;
  }
  return { payload, rejected };
}

/* Xem trước các trường sẽ được tự điền (để form hiển thị trước khi tạo). Không ghi gì vào ERP. */
app.post('/api/erp/ticket-defaults', requireAuth, async (req, res) => {
  if (!erp.isConfigured()) return res.status(501).json({ error: 'Server chưa cấu hình kết nối ERP.' });
  try {
    const input = req.body && req.body.fields;
    if (!input || typeof input !== 'object' || Array.isArray(input)) return res.status(400).json({ error: 'Thiếu dữ liệu fields.' });
    const meta = await erp.getTicketMeta();
    const { payload } = sanitizeTicketFields(input, meta);
    res.json({ autofilled: await applyTicketDefaults(payload, meta, erp) });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

/* Đính kèm ảnh/file vào ticket VỪA TẠO từ tool (tối đa 8 file, mỗi file 8 MB). Chỉ nhận mã ticket do tool tạo trong 2 giờ gần nhất. */
const ATTACH_OK = /^(image\/(png|jpe?g|gif|webp|bmp)|application\/pdf|text\/(plain|csv)|application\/(msword|vnd\.openxmlformats-officedocument\.[a-z.]+|vnd\.ms-excel|zip))$/i;
const attachUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024, files: 8 },
  fileFilter: (req, file, cb) => cb(null, ATTACH_OK.test(file.mimetype || '')),
});
/* Video bằng chứng test: gửi từng file một (?video=1), tối đa 25 MB; ERP có thể giới hạn nhỏ hơn. */
const videoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => cb(null, /^video\/(webm|mp4|quicktime)$/i.test(file.mimetype || '')),
});
/** Tải lần lượt các file lên 1 bản ghi ERP. Trả về kết quả từng file và link các ảnh đã lên. */
async function uploadAllTo(doctype, docname, files) {
  const results = []; const imageUrls = [];
  for (const f of files) {
    // multer đọc tên file theo latin1 -> đổi lại UTF-8 để giữ tiếng Việt
    const name = Buffer.from(f.originalname, 'latin1').toString('utf8').replace(/[\\/:*?"<>|\r\n]/g, '_').slice(0, 120) || 'file';
    try {
      const r = await erp.uploadFileTo(doctype, docname, name, f.mimetype, f.buffer);
      results.push({ name, ok: true, url: r.file_url || null });
      if (r.file_url && /^image\//i.test(f.mimetype || '')) imageUrls.push(r.file_url);
    } catch (e) {
      console.error('[attachments] lỗi:', e.message);
      results.push({ name, ok: false, error: e.message });
    }
  }
  return { results, imageUrls };
}
/* Đính kèm ảnh vào task SynergyHub VỪA TẠO từ tool (2 giờ gần nhất) và chèn vào mô tả, giống cách trang SynergyHub hiển thị ảnh. */
app.post('/api/synergyhub/attachments', requireAuth, (req, res) => {
  attachUpload.array('files', 8)(req, res, async (err) => {
    if (err) return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'Ảnh quá lớn (tối đa 8 MB mỗi ảnh).' : `Lỗi nhận ảnh: ${err.message}` });
    if (!erp.isConfigured()) return res.status(501).json({ error: 'Server chưa cấu hình kết nối ERP.' });
    const name = String((req.body && req.body.task) || '').trim();
    const made = shCreated.get(name);
    if (!made || Date.now() - made.at > 2 * 60 * 60 * 1000) return res.status(403).json({ error: 'Chỉ đính kèm được vào task vừa tạo từ tool (trong 2 giờ).' });
    const files = (req.files || []).filter((f) => /^image\//i.test(f.mimetype || ''));
    if (!files.length) return res.status(400).json({ error: 'Không có ảnh hợp lệ (PNG, JPG, GIF, WEBP, BMP; tối đa 8 MB).' });
    try {
      const { doctype } = await shReadTask(name, made.subject);
      const { results, imageUrls } = await uploadAllTo(doctype, name, files);
      let embedded = 0; let embedWarning = null;
      if (imageUrls.length) {
        try {
          const cur = String((await erp.getDoc(doctype, name)).description || ''); // đọc lại ngay trước khi ghi để không đè nội dung mới
          const attr = (u) => String(u).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
          await erp.updateDoc(doctype, name, { description: `${cur}<h4>Ảnh đính kèm</h4>${imageUrls.map((u) => `<p><img src="${attr(u)}"></p>`).join('')}` });
          embedded = imageUrls.length;
        } catch (e) { console.error('[synergyhub/attachments] không chèn được ảnh vào mô tả:', e.message); embedWarning = `Ảnh đã lên ERP nhưng chưa chèn được vào mô tả: ${e.message}`; }
      }
      console.log(`[synergyhub/attachments] ${name}: ${imageUrls.length}/${files.length} ảnh, chèn mô tả ${embedded}`);
      res.json({ results, embedded, embed_warning: embedWarning });
    } catch (e) { shError(res, 'attachments', e); }
  });
});
app.post('/api/erp/attachments', requireAuth, (req, res) => {
  const video = req.query.video === '1';
  (video ? videoUpload : attachUpload).array('files', video ? 1 : 8)(req, res, async (err) => {
    if (err) return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? `File quá lớn (tối đa ${video ? 25 : 8} MB mỗi file).` : `Lỗi nhận file: ${err.message}` });
    if (!erp.isConfigured()) return res.status(501).json({ error: 'Server chưa cấu hình kết nối ERP.' });
    const ticket = String((req.body && req.body.ticket) || '').trim();
    if (!/^[A-Za-z0-9._-]+$/.test(ticket)) return res.status(400).json({ error: 'Mã ticket không hợp lệ.' });
    const at = createdTickets.get(ticket);
    if (!at || Date.now() - at > 2 * 60 * 60 * 1000) return res.status(403).json({ error: 'Chỉ đính kèm được vào ticket vừa tạo từ tool (trong 2 giờ).' });
    const files = req.files || [];
    if (!files.length) return res.status(400).json({ error: 'Không có file hợp lệ (chỉ nhận ảnh, PDF, văn bản, Office, zip; tối đa 8 MB).' });
    const { results, imageUrls } = await uploadAllTo('Ticket', ticket, files);
    // Tuỳ chọn: chèn ảnh vào mô tả ticket để hiện ngay trong nội dung (không chỉ ở mục Attachments)
    let embedded = 0, embedWarning = null;
    if (String((req.body && req.body.embed) || '') === '1' && imageUrls.length) {
      try { embedded = await erp.embedImagesInDescription(ticket, imageUrls); }
      catch (e) { console.error('[erp/attachments] không chèn được ảnh vào mô tả:', e.message); embedWarning = `Ảnh đã đính kèm nhưng chưa chèn được vào mô tả: ${e.message}`; }
    }
    console.log(`[erp/attachments] ${ticket}: ${results.filter((x) => x.ok).length}/${results.length} file, chèn mô tả ${embedded}`);
    res.json({ results, embedded, embed_warning: embedWarning });
  });
});

/* Gợi ý người liên hệ (Contact) theo email / tên lấy từ mục "Người liên hệ" của ticket. */
app.post('/api/erp/contact-suggest', requireAuth, async (req, res) => {
  if (!erp.isConfigured()) return res.status(501).json({ error: 'Server chưa cấu hình kết nối ERP.' });
  try {
    const meta = await erp.getTicketMeta();
    const cf = meta.fields.find((f) => f.fieldtype === 'Link' && f.label.trim().toLowerCase() === 'contact');
    if (!cf) return res.json([]);
    const email = String((req.body && req.body.email) || '').trim();
    const name = String((req.body && req.body.name) || '').trim();
    if (!email && !name) return res.json([]);
    res.json(await erp.suggestContacts({ doctype: cf.options, email, name }));
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

app.post('/api/erp/tickets', requireAuth, async (req, res) => {
  if (!erp.isConfigured()) return res.status(501).json({ error: 'Server chưa cấu hình kết nối ERP.' });
  try {
    const input = req.body && req.body.fields;
    const dryRun = Boolean(req.body && req.body.dry_run);
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return res.status(400).json({ error: 'Thiếu dữ liệu fields.' });
    }
    const meta = await erp.getTicketMeta();
    // Chỉ nhận trường có trong DocType Ticket, không phải trường hệ thống / chỉ-đọc.
    const { payload, rejected } = sanitizeTicketFields(input, meta);

    // Tự điền trường cố định (Customer theo Project, mặc định cấu hình, Deadline theo Priority) trước khi kiểm tra bắt buộc.
    let autofilled = [];
    try { autofilled = await applyTicketDefaults(payload, meta, erp); }
    catch (e) { console.error('[erp/tickets] tự điền lỗi (bỏ qua):', e.message); }

    const missing = meta.fields
      .filter((f) => f.reqd && !f.read_only && !f.hidden && payload[f.fieldname] === undefined && !f.default)
      .map((f) => f.label || f.fieldname);
    if (missing.length) {
      return res.status(400).json({ error: 'Thiếu trường bắt buộc: ' + missing.join(', '), missing });
    }

    // Người tạo: CHỈ nhận email nằm trong danh sách cấu hình (ticket-creators.json), không nhận cách nào khác.
    const cfg = loadProjectCreators();
    const creatorEmail = String((req.body && req.body.creator_email) || '').trim().toLowerCase();
    if (!creatorEmail) return res.status(400).json({ error: 'Chọn người tạo ticket.' });
    if (!cfg.creators.includes(creatorEmail)) return res.status(400).json({ error: 'Người tạo không nằm trong danh sách cho phép.' });
    const direct = creatorEmail === cfg.serviceAccount; // tài khoản đăng nhập Render: tạo trực tiếp
    if (!direct && !(await erp.userExists(creatorEmail))) {
      return res.status(400).json({ error: `"${creatorEmail}" không phải người dùng đang hoạt động trên ERP.` });
    }

    // Người xử lý (Assign): danh sách email (mặc định = người tạo), chỉ nhận email trong danh sách cho phép
    // hoặc là thành viên của nhóm ERP (User Group) đã chọn ở ô "Assign To User Group".
    const assignGroup = String((req.body && req.body.assign_group) || '').trim();
    let groupMembers = [];
    if (assignGroup) {
      try { groupMembers = (await erp.getUserGroupMembers(assignGroup)).members.map((m) => m.email); }
      catch (e) { return res.status(400).json({ error: `Không đọc được nhóm "${assignGroup}" trên ERP: ${e.message}` }); }
    }
    const allowedAssign = new Set([...cfg.assignable, ...groupMembers]);
    const rawAssign = req.body && req.body.assign_to;
    const assignList = [...new Set((Array.isArray(rawAssign) ? rawAssign : String(rawAssign || '').split(/[,;\s]+/)).map((x) => String(x || '').trim().toLowerCase()).filter(Boolean))];
    if (assignList.length > 10) return res.status(400).json({ error: 'Tối đa 10 người xử lý.' });
    for (const e of assignList) {
      if (!allowedAssign.has(e)) return res.status(400).json({ error: `Người xử lý "${e}" không nằm trong danh sách cho phép${assignGroup ? ` hay nhóm "${assignGroup}"` : ''}.` });
      if (!(await erp.userExists(e))) return res.status(400).json({ error: `"${e}" không phải người dùng đang hoạt động trên ERP.` });
    }
    // Chỉ khi chọn thêm người thuộc NHÓM NGƯỜI XỬ LÝ (assignees, khác người tạo) — hoặc thành viên nhóm ERP đã chọn mà không phải
    // người tạo ticket (creators) — thì chuyển Status sang Assign; chỉ người tạo / người tạo khác / không giao ai thì giữ Open.
    const isHandler = (e) => cfg.assignees.includes(e) || (groupMembers.includes(e) && !cfg.creators.includes(e));
    const hasOtherAssignee = assignList.some((e) => e !== creatorEmail && isHandler(e));

    if (dryRun) return res.json({ dry_run: true, payload, rejected, autofilled, creator: creatorEmail, method: direct ? 'direct' : 'on-behalf', assign_to: assignList, assign_group: assignGroup || null, will_set_status_assign: hasOtherAssignee });

    const key = `${creatorEmail}|${payload.project || ''}|${String(payload.subject || '').trim().toLowerCase()}`;
    const last = recentCreates.get(key);
    if (last && Date.now() - last < 2 * 60 * 1000 && !(req.body && req.body.force)) {
      return res.status(409).json({ error: 'Ticket cùng Project + Subject vừa được tạo cách đây dưới 2 phút (nghi tạo trùng).', duplicate: true });
    }

    let doc, method, warning = null;
    if (direct) {
      doc = await erp.createTicket(payload);
      method = 'direct';
    } else {
      ({ doc, method, warning } = await erp.createTicketOnBehalf(payload, creatorEmail));
    }
    recentCreates.set(key, Date.now());
    createdTickets.set(doc.name, Date.now());
    let assignInfo = null, assignWarning = null, statusSet = null;
    if (assignList.length) {
      try {
        assignInfo = await erp.assignTicket(doc.name, assignList, String(payload.subject || ''));
        if (hasOtherAssignee) statusSet = await erp.setAssignStatus(doc.name);
      } catch (e) {
        console.error('[erp/assign] lỗi:', e.message);
        assignWarning = `Ticket đã tạo nhưng chưa giao được cho ${assignList.join(', ')}: ${e.message}`;
      }
    }
    console.log(`[erp/tickets] ${req.session && req.session.username ? req.session.username : 'user'} đã tạo ${doc.name} (${payload.project}), người tạo ${creatorEmail} (${method})${assignList.length ? ', giao ' + assignList.join(', ') + (statusSet ? ' (Status ' + statusSet + ')' : '') : ''}`);
    res.json({ ok: true, name: doc.name, url: `${erp.getBaseUrl()}/app/ticket/${encodeURIComponent(doc.name)}`, doc, creator: creatorEmail, method, warning, autofilled, assigned_to: assignInfo ? assignList : [], status_set: statusSet, assign_warning: assignWarning });
  } catch (e) {
    console.error('[erp/tickets POST] lỗi:', e.message);
    res.status(502).json({ error: e.message });
  }
});

/* ---------- API: lấy danh sách dự án từ ERPNext (dùng cho combobox lọc) ----------
   ?project_type=Change Request  -> lọc theo loại dự án (vd dùng cho màn Crs) */
app.get('/api/erp/projects', requireAuth, async (req, res) => {
  if (!erp.isConfigured()) {
    return res.status(501).json({
      error: 'Server chưa cấu hình kết nối ERP (thiếu ERP_BASE_URL và ERP_API_KEY/ERP_API_SECRET hoặc ERP_USER/ERP_PASS).',
    });
  }
  try {
    const project_type = req.query.project_type || undefined;
    const project_owner = parseJsonArrayParam(req.query.project_owner);
    const data = await erp.fetchProjects({ project_type, project_owner });
    res.json(data);
  } catch (e) {
    console.error('[erp/projects] lỗi:', e.message);
    res.status(502).json({ error: e.message });
  }
});

/* ---------- API: lấy Detail Timesheet Report trực tiếp từ ERPNext ----------
   ?project=...&from_date=YYYY-MM-DD&to_date=YYYY-MM-DD (cả 3 đều bắt buộc) */
app.get('/api/erp/timesheet', requireAuth, async (req, res) => {
  if (!erp.isConfigured()) {
    return res.status(501).json({
      error: 'Server chưa cấu hình kết nối ERP (thiếu ERP_BASE_URL và ERP_API_KEY/ERP_API_SECRET hoặc ERP_USER/ERP_PASS).',
    });
  }
  const { from_date, to_date, project } = req.query;
  if (!from_date || !to_date || !project) {
    return res.status(400).json({ error: 'Thiếu tham số from_date / to_date / project.' });
  }
  try {
    const data = await erp.fetchTimesheetReport({ from_date, to_date, project });
    res.json(data);
  } catch (e) {
    console.error('[erp/timesheet] lỗi:', e.message);
    res.status(502).json({ error: e.message });
  }
});

/* ---------- API: lấy issue từ Jira (Jira Cloud / Jira Service Management) ----------
   ?project=HQ&created_from=YYYY-MM-DD&created_to=YYYY-MM-DD (project mặc định "HQ") */
app.get('/api/jira/issues', requireAuth, async (req, res) => {
  if (!jira.isConfigured()) {
    return res.status(501).json({
      error: 'Server chưa cấu hình kết nối Jira (thiếu JIRA_BASE_URL / JIRA_EMAIL / JIRA_API_TOKEN).',
    });
  }
  try {
    const project = req.query.project || 'HQ';
    const createdFrom = req.query.created_from;
    const createdTo = req.query.created_to;
    const jqlParts = [`project = "${project}"`];
    if (createdFrom) jqlParts.push(`created >= "${createdFrom} 00:00"`);
    if (createdTo) jqlParts.push(`created <= "${createdTo} 23:59"`);
    const jql = jqlParts.join(' AND ') + ' ORDER BY created DESC';
    const { issues, ticketPriorityFieldId, hqTicketIdFieldId } = await jira.searchIssuesWithTicketPriority({ jql });
    res.json({ issues, jql, baseUrl: process.env.JIRA_BASE_URL || '', ticketPriorityFieldId, hqTicketIdFieldId });
  } catch (e) {
    console.error('[jira/issues] lỗi:', e.message);
    res.status(502).json({ error: e.message });
  }
});

/* ---------- API: lấy dữ liệu SLA (Time to first response / Time to resolution...) cho
   nhiều issue Jira cùng lúc — body: { issueKeys: ["HQ-1","HQ-2",...] } ---------- */
app.post('/api/jira/sla-bulk', requireAuth, async (req, res) => {
  if (!jira.isConfigured()) {
    return res.status(501).json({
      error: 'Server chưa cấu hình kết nối Jira (thiếu JIRA_BASE_URL / JIRA_EMAIL / JIRA_API_TOKEN).',
    });
  }
  try {
    const issueKeys = Array.isArray(req.body && req.body.issueKeys) ? req.body.issueKeys : [];
    if (!issueKeys.length) return res.json({ results: {}, errors: {} });
    const { results, errors } = await jira.getIssuesSlaBulk(issueKeys);
    res.json({ results, errors });
  } catch (e) {
    console.error('[jira/sla-bulk] lỗi:', e.message);
    res.status(502).json({ error: e.message });
  }
});

/* ---------- API: Case Hỗ Trợ (thư viện case thường gặp: mô tả sự cố, nguyên nhân, câu lệnh SQL / kiểm tra PROC, cách xử lý, hình ảnh) ----------
   GET    /api/support-cases                       → { cases:[{id, project, title, symptom, cause, solution, module (API|BO|APP|Manager|Report), sql/tags (case cũ), images:[{id,name,size,assetId,...}], ...}], modules, githubBacked }
   POST   /api/support-cases                       (có id = sửa, không id = thêm) → { case, commitUrl }
   DELETE /api/support-cases/:id
   POST   /api/support-cases/upload                (multipart, field "file") → { file } để gắn vào case rồi Lưu; DELETE /api/support-cases/upload/:assetId → bỏ ảnh chưa lưu
   GET    /api/support-cases/:id/file/:fileId      → xem/tải ảnh (cần đăng nhập)
   Dữ liệu ghi qua listStore (GitHub nếu đã cấu hình GITHUB_TOKEN/GITHUB_REPO — mỗi lần lưu là 1 commit — ngược lại ./data/support-cases.json); ảnh lưu ở GitHub Releases (xem supportCasesStore.js / envFiles.js). */
app.get('/api/support-cases', requireAuth, async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    const cases = await supportCases.readAll();
    res.json({ cases, modules: supportCases.MODULES, githubBacked: supportCases.isGithubBacked(), fileTypes: [...supportCases.images.ALLOWED], maxFileBytes: supportCases.images.MAX_BYTES });
  } catch (e) {
    console.error('[support-cases:get] lỗi:', e.message);
    res.status(502).json({ error: e.message });
  }
});

app.post('/api/support-cases', requireAuth, async (req, res) => {
  try {
    const result = await supportCases.upsert(req.body || {}, req.session.username);
    res.json({ ok: true, ...result });
  } catch (e) {
    console.error('[support-cases:post] lỗi:', e.message);
    res.status(400).json({ error: e.message });
  }
});

const caseUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: supportCases.images.MAX_BYTES, files: 1 } }).single('file');
app.post('/api/support-cases/upload', requireAuth, (req, res) => {
  caseUpload(req, res, async (err) => {
    if (err) return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? `File lớn hơn ${supportCases.images.maxLabel} — hãy nén/giảm dung lượng hoặc dán link (Drive/SharePoint…).` : err.message });
    if (!req.file) return res.status(400).json({ error: 'Chưa chọn file.' });
    try {
      const name = Buffer.from(req.file.originalname, 'latin1').toString('utf8'); // multer đọc tên theo latin1 → đổi lại UTF-8
      res.json({ ok: true, file: await supportCases.images.save(req.file.buffer, name, req.session.username) });
    } catch (e) { console.error('[support-cases:upload] lỗi:', e.message); res.status(400).json({ error: e.message }); }
  });
});
app.delete('/api/support-cases/upload/:assetId', requireAuth, async (req, res) => {
  try { res.json({ ok: true, ...(await supportCases.discardUpload(req.params.assetId)) }); }
  catch (e) { console.error('[support-cases:discard] lỗi:', e.message); res.status(400).json({ error: e.message }); }
});
app.get('/api/support-cases/:id/file/:fileId', requireAuth, async (req, res) => {
  try {
    const f = await supportCases.findImage(req.params.id, req.params.fileId);
    if (!f) return res.status(404).json({ error: 'Không tìm thấy file (có thể đã bị xoá).' });
    await require('./envFiles').sendFile(supportCases.images, res, f);
  } catch (e) { console.error('[support-cases:file] lỗi:', e.message); if (!res.headersSent) res.status(502).json({ error: e.message }); }
});

app.delete('/api/support-cases/:id', requireAuth, async (req, res) => {
  try {
    const result = await supportCases.remove(req.params.id);
    res.json({ ok: true, ...result });
  } catch (e) {
    console.error('[support-cases:delete] lỗi:', e.message);
    res.status(400).json({ error: e.message });
  }
});

/* ---------- API: Báo Cáo Tuần ERP tự động (weeklyErpReport.js) ----------
   GET  /api/weekly-erp/config            → { config, runs (30 lần gần nhất), lastWeek, cronReady, githubBacked }
   POST /api/weekly-erp/config            → lưu cấu hình (DocType, ghép trường, dự án, gửi luôn/Submit…)
   GET  /api/weekly-erp/doctype?doctype=  → các trường của DocType báo cáo + gợi ý ghép trường
   POST /api/weekly-erp/run               { project, from?, to?, dryRun?, force?, html?, pngBase64? } → chạy 1 dự án (html = bản đã sửa tay trên trang)
   POST /api/weekly-erp/run-all           { from?, to?, force? } → chạy tất cả dự án trong cấu hình (như lịch)
   POST /api/cron/weekly-erp              header X-Cron-Key: <CRON_SECRET> → lịch sáng thứ 2 gọi vào (không cần đăng nhập) */
app.get('/api/weekly-erp/config', requireAuth, async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    const [config, runs] = await Promise.all([weeklyErp.getConfig(), weeklyErp.readRuns()]);
    res.json({ config, runs: runs.slice(0, 30), lastWeek: weeklyErp.lastWeekVN(Date.now(), config.weekEnd), cronReady: Boolean(process.env.CRON_SECRET), githubBacked: weeklyErp.isGithubBacked(), erpBase: erp.getBaseUrl() });
  } catch (e) { console.error('[weekly-erp:config] lỗi:', e.message); res.status(502).json({ error: e.message }); }
});
app.post('/api/weekly-erp/config', requireAuth, async (req, res) => {
  try { res.json({ ok: true, config: await weeklyErp.saveConfig(req.body || {}, req.session.username) }); }
  catch (e) { res.status(400).json({ error: e.message }); }
});
app.get('/api/weekly-erp/doctype', requireAuth, async (req, res) => {
  const dt = String(req.query.doctype || '').trim();
  if (!dt) return res.status(400).json({ error: 'Thiếu tên DocType.' });
  try { res.json(await weeklyErp.doctypeInfo(dt)); }
  catch (e) { res.status(e.status === 404 ? 404 : 502).json({ error: e.message }); }
});
app.post('/api/weekly-erp/run', requireAuth, async (req, res) => {
  const b = req.body || {};
  const project = String(b.project || '').trim();
  if (!project) return res.status(400).json({ error: 'Thiếu dự án.' });
  if (!erp.isConfigured()) return res.status(501).json({ error: 'Server chưa cấu hình kết nối ERP.' });
  let png;
  if (b.pngBase64) { try { png = Buffer.from(String(b.pngBase64).replace(/^data:image\/png;base64,/, ''), 'base64'); } catch (e) { png = undefined; } }
  const r = await weeklyErp.runOne({ project, from: b.from, to: b.to, by: req.session.username, force: Boolean(b.force), dryRun: Boolean(b.dryRun), html: b.html ? String(b.html) : undefined, png });
  res.status(r.ok ? 200 : 502).json(r.ok ? r : { ...r, error: r.error });
});
app.post('/api/weekly-erp/run-all', requireAuth, async (req, res) => {
  if (!erp.isConfigured()) return res.status(501).json({ error: 'Server chưa cấu hình kết nối ERP.' });
  const b = req.body || {};
  try { res.json(await weeklyErp.runAll({ from: b.from, to: b.to, force: Boolean(b.force), by: req.session.username })); }
  catch (e) { res.status(502).json({ error: e.message }); }
});
let cronRunning = false;
app.post('/api/cron/weekly-erp', async (req, res) => {
  const secret = String(process.env.CRON_SECRET || '');
  const got = String(req.get('x-cron-key') || '');
  const ok = secret.length >= 16 && got.length === secret.length && require('crypto').timingSafeEqual(Buffer.from(got), Buffer.from(secret));
  if (!ok) return res.status(secret ? 403 : 501).json({ error: secret ? 'Sai X-Cron-Key.' : 'Server chưa cấu hình CRON_SECRET (tối thiểu 16 ký tự).' });
  if (!erp.isConfigured()) return res.status(501).json({ error: 'Server chưa cấu hình kết nối ERP.' });
  // ?async=1: trả lời ngay (202) rồi chạy nền — cho dịch vụ lịch có timeout ngắn (cron-job.org free: 30s). Kết quả xem ở "Lịch sử chạy" trên trang.
  if (/^(1|true|yes)$/i.test(String(req.query.async || ''))) {
    if (cronRunning) return res.status(202).json({ accepted: true, note: 'Đang có 1 lượt chạy — bỏ qua lượt trùng.' });
    cronRunning = true;
    res.status(202).json({ accepted: true, note: 'Đã nhận — đang chạy nền, xem kết quả ở Lịch sử chạy trên trang Báo Cáo Tuần ERP.' });
    weeklyErp.runAll({ from: req.query.from, to: req.query.to })
      .then((out) => console.log(`[weekly-erp:cron-async] ${out.skipped ? 'bỏ qua: ' + out.reason : `${out.results.length} dự án, lỗi ${out.results.filter((r) => !r.ok).length}`}`))
      .catch((e) => console.error('[weekly-erp:cron-async] lỗi:', e.message))
      .finally(() => { cronRunning = false; });
    return;
  }
  try {
    const out = await weeklyErp.runAll({ from: req.query.from, to: req.query.to });
    const failed = (out.results || []).filter((r) => !r.ok);
    console.log(`[weekly-erp:cron] ${out.skipped ? 'bỏ qua: ' + out.reason : `${out.results.length} dự án, lỗi ${failed.length}`}`);
    res.status(failed.length ? 502 : 200).json({ ...out, results: (out.results || []).map(({ project, from, to, ok, skipped, doc, url, error, note }) => ({ project, from, to, ok, skipped, doc, url, error, note })) });
  } catch (e) { console.error('[weekly-erp:cron] lỗi:', e.message); res.status(502).json({ error: e.message }); }
});

/* ---------- Nhắc ticket trễ SLA đầu tuần (slaReminder.js) — gửi mail qua Power Automate (REMINDER_WEBHOOK_URL) ----------
   GET  /api/sla-reminder/config  ·  POST /api/sla-reminder/config
   POST /api/sla-reminder/preview                 → nội dung mail sẽ gửi (không gửi)
   POST /api/sla-reminder/send  {testTo?}         → gửi thật (testTo: gửi hết về 1 địa chỉ để thử)
   POST /api/cron/sla-reminder[?async=1]          header X-Cron-Key: <CRON_SECRET> */
const slaReminder = require('./slaReminder');
app.get('/api/sla-reminder/config', requireAuth, async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    const [config, runs] = await Promise.all([slaReminder.getConfig(), slaReminder.readRuns()]);
    res.json({ config, projects: await slaReminder.projectsOf(config), projectOptions: await slaReminder.projectOptions(config), projectsOwn: Boolean(config.projects && config.projects.length), runs: runs.slice(0, 20), statuses: slaReminder.ALL_OPEN_STATUSES, webhookReady: slaReminder.webhookReady(), cronReady: Boolean(process.env.CRON_SECRET), githubBacked: slaReminder.isGithubBacked() });
  } catch (e) { res.status(502).json({ error: e.message }); }
});
app.post('/api/sla-reminder/config', requireAuth, async (req, res) => {
  try { res.json({ ok: true, config: await slaReminder.saveConfig(req.body || {}, req.session.username) }); }
  catch (e) { res.status(400).json({ error: e.message }); }
});
app.post('/api/sla-reminder/preview', requireAuth, async (req, res) => {
  if (!erp.isConfigured()) return res.status(501).json({ error: 'Server chưa cấu hình kết nối ERP.' });
  try { res.json(await slaReminder.run({ dryRun: true })); } catch (e) { res.status(502).json({ error: e.message }); }
});
app.post('/api/sla-reminder/send', requireAuth, async (req, res) => {
  if (!erp.isConfigured()) return res.status(501).json({ error: 'Server chưa cấu hình kết nối ERP.' });
  try { const r = await slaReminder.run({ testTo: (req.body || {}).testTo || '', by: req.session.username }); res.status(r.ok || r.skipped ? 200 : 502).json(r); }
  catch (e) { res.status(502).json({ error: e.message }); }
});
let slaCronRunning = false;
app.post('/api/cron/sla-reminder', async (req, res) => {
  const secret = String(process.env.CRON_SECRET || '');
  const got = String(req.get('x-cron-key') || '');
  const ok = secret.length >= 16 && got.length === secret.length && require('crypto').timingSafeEqual(Buffer.from(got), Buffer.from(secret));
  if (!ok) return res.status(secret ? 403 : 501).json({ error: secret ? 'Sai X-Cron-Key.' : 'Server chưa cấu hình CRON_SECRET (tối thiểu 16 ký tự).' });
  if (!erp.isConfigured()) return res.status(501).json({ error: 'Server chưa cấu hình kết nối ERP.' });
  if (!slaReminder.webhookReady()) return res.status(501).json({ error: 'Server chưa cấu hình REMINDER_WEBHOOK_URL hoặc MAIL_FEED_KEY.' });
  const go = () => slaReminder.run({});
  if (/^(1|true|yes)$/i.test(String(req.query.async || ''))) {
    if (slaCronRunning) return res.status(202).json({ accepted: true, note: 'Đang có 1 lượt chạy — bỏ qua lượt trùng.' });
    slaCronRunning = true;
    res.status(202).json({ accepted: true, note: 'Đã nhận — đang gửi nền, xem kết quả ở tab Nhắc SLA.' });
    go().then((r) => console.log(`[sla-reminder:cron] ${r.skipped ? 'bỏ qua: ' + r.reason : `${r.sent} mail, lỗi ${r.failed}`}`))
      .catch((e) => console.error('[sla-reminder:cron] lỗi:', e.message)).finally(() => { slaCronRunning = false; });
    return;
  }
  try { const r = await go(); res.status(r.ok || r.skipped ? 200 : 502).json(r); }
  catch (e) { console.error('[sla-reminder:cron] lỗi:', e.message); res.status(502).json({ error: e.message }); }
});

/* ---------- Cảnh báo ticket Jira ABI sắp trễ First Response (jiraFrtAlert.js) — mail qua Power Automate (REMINDER_WEBHOOK_URL) ----------
   GET  /api/jira-frt-alert/config  ·  POST /api/jira-frt-alert/config
   POST /api/jira-frt-alert/preview               → ticket đang sắp trễ + nội dung mail (không gửi)
   POST /api/jira-frt-alert/send  {testTo?}       → gửi ngay (testTo: gửi về 1 địa chỉ, không đánh dấu đã báo)
   POST /api/cron/jira-frt-alert[?async=1]        header X-Cron-Key: <CRON_SECRET> — cron-job.org mỗi 5 phút */
const jiraFrtAlert = require('./jiraFrtAlert');
const zaloBot = require('./zaloBot');
app.post('/api/jira-frt-alert/zalo/pull', requireAuth, async (req, res) => {
  try { const me = await zaloBot.getMe().catch(() => null); res.json({ ...(await zaloBot.pullChats()), bot: me }); }
  catch (e) { res.status(502).json({ error: e.message }); }
});
app.post('/api/jira-frt-alert/zalo/rename', requireAuth, async (req, res) => {
  try { const b = req.body || {}; res.json({ chats: await zaloBot.renameChat(b.id, b.name) }); }
  catch (e) { res.status(400).json({ error: e.message }); }
});
app.post('/api/jira-frt-alert/zalo/test', requireAuth, async (req, res) => {
  try { res.json(await jiraFrtAlert.zaloTest({ chatIds: (req.body || {}).chatIds })); }
  catch (e) { res.status(400).json({ error: e.message }); }
});
function cronKeyOk(req) {
  const secret = String(process.env.CRON_SECRET || ''); const got = String(req.get('x-cron-key') || '');
  return secret.length >= 16 && got.length === secret.length && require('crypto').timingSafeEqual(Buffer.from(got), Buffer.from(secret));
}
app.get('/api/jira-frt-alert/config', requireAuth, async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    const [config, runs] = await Promise.all([jiraFrtAlert.getConfig(), jiraFrtAlert.readRuns()]);
    res.json({ config, defaultJql: jiraFrtAlert.DEFAULT_JQL, runs: runs.slice(0, 20), zaloReady: zaloBot.ready(), zaloChats: await zaloBot.listChats().catch(() => []), jiraReady: jira.isConfigured(), webhookReady: slaReminder.webhookReady(), mailMode: slaReminder.mailMode(), cronReady: Boolean(process.env.CRON_SECRET) });
  } catch (e) { res.status(502).json({ error: e.message }); }
});
app.post('/api/jira-frt-alert/config', requireAuth, async (req, res) => {
  try { res.json({ ok: true, config: await jiraFrtAlert.saveConfig(req.body || {}, req.session.username) }); }
  catch (e) { res.status(400).json({ error: e.message }); }
});
app.post('/api/jira-frt-alert/preview', requireAuth, async (req, res) => {
  try { res.json(await jiraFrtAlert.run({ dryRun: true })); } catch (e) { res.status(502).json({ error: e.message }); }
});
app.post('/api/jira-frt-alert/send', requireAuth, async (req, res) => {
  try { const r = await jiraFrtAlert.run({ testTo: (req.body || {}).testTo || '', by: req.session.username }); res.status(r.ok || r.skipped ? 200 : 502).json(r); }
  catch (e) { res.status(502).json({ error: e.message }); }
});
/* Bản tin Zalo trạng thái ticket ABI, mặc định 09:00 thứ 3 + thứ 6 (abiStatusDigest.js) — chạy nhờ cron 5 phút bên dưới */
const abiStatus = require('./abiStatusDigest');
app.get('/api/abi-status/config', requireAuth, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try { const [config, runs] = await Promise.all([abiStatus.getConfig(), abiStatus.readRuns()]); res.json({ config, runs: runs.slice(0, 10), cronSeenAt: abiStatus.cronSeenAt() }); }
  catch (e) { res.status(502).json({ error: e.message }); }
});
app.post('/api/abi-status/config', requireAuth, async (req, res) => {
  try { res.json({ ok: true, config: await abiStatus.saveConfig(req.body, req.session.username) }); } catch (e) { res.status(400).json({ error: e.message }); }
});
app.post('/api/abi-status/preview', requireAuth, async (req, res) => {
  try { res.json(await abiStatus.preview()); } catch (e) { res.status(502).json({ error: e.message }); }
});
app.post('/api/abi-status/send', requireAuth, async (req, res) => {
  const r = await abiStatus.sendNow({ chatIds: (req.body || {}).chatIds, by: req.session.username });
  res.status(r.ok ? 200 : 502).json(r);
});
let frtCronRunning = false;
app.post('/api/cron/jira-frt-alert', async (req, res) => {
  if (!cronKeyOk(req)) return res.status(process.env.CRON_SECRET ? 403 : 501).json({ error: process.env.CRON_SECRET ? 'Sai X-Cron-Key.' : 'Server chưa cấu hình CRON_SECRET (tối thiểu 16 ký tự).' });
  if (!jira.isConfigured()) return res.status(501).json({ error: 'Server chưa cấu hình kết nối Jira.' });
  abiStatus.tick().catch((e) => console.error('[abi-status] lỗi:', e.message)); // chỉ dùng Zalo nên không phụ thuộc cấu hình mail
  if (!slaReminder.webhookReady()) return res.status(501).json({ error: 'Server chưa cấu hình REMINDER_WEBHOOK_URL hoặc MAIL_FEED_KEY.' });
  const go = () => jiraFrtAlert.run({});
  if (/^(1|true|yes)$/i.test(String(req.query.async || ''))) {
    if (frtCronRunning) return res.status(202).json({ accepted: true, note: 'Đang có 1 lượt chạy — bỏ qua lượt trùng.' });
    frtCronRunning = true;
    res.status(202).json({ accepted: true });
    go().then((r) => { if (r.count || r.error) console.log(`[jira-frt-alert:cron] ${r.ok ? 'đã gửi' : 'lỗi'} ${r.count || 0} ticket ${r.error || ''}`); })
      .catch((e) => console.error('[jira-frt-alert:cron] lỗi:', e.message)).finally(() => { frtCronRunning = false; });
    return;
  }
  try { const r = await go(); res.status(r.ok || r.skipped ? 200 : 502).json(r); }
  catch (e) { console.error('[jira-frt-alert:cron] lỗi:', e.message); res.status(502).json({ error: e.message }); }
});

/* ---------- Nguồn RSS hộp thư chờ (mailOutbox.js) — Power Automate đọc rồi gửi mail Outlook ----------
   GET /feed/mail/<MAIL_FEED_KEY>   (không cần đăng nhập; sai key → 404) */
const mailOutbox = require('./mailOutbox');
app.get('/feed/mail/:key', async (req, res) => {
  if (!mailOutbox.keyOk(req.params.key)) return res.status(404).send('Not found');
  try {
    const self = `${req.protocol}://${req.get('host')}/feed/mail/...`;
    const pop = /^(1|true)$/i.test(String(req.query.pop || '')); // ?pop=1: chỉ mail chưa lấy, lấy xong đánh dấu (flow "Lặp lại")
    res.set('Cache-Control', 'no-store').type('application/rss+xml; charset=utf-8').send(await mailOutbox.rss(self, { pop }));
  } catch (e) { res.status(502).send(e.message); }
});

function parseJsonArrayParam(raw) {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (e) {
    return [];
  }
}

/* ---------- API: build file "Lợi nhuận Crs" (2 sheet: PAKD + Chi tiết theo tháng) ----------
   Nhận file PAKD gốc (multipart) + payload JSON (tiersUsed/rateTable/monthRows đã tính ở
   trình duyệt từ Timesheet). Việc "ghi" file thật sự giao cho script Python (openpyxl) vì
   SheetJS ở trình duyệt không ghi lại được màu sắc/định dạng khi xuất file mới — chỉ
   openpyxl mới giữ nguyên style gốc của sheet PAKD. */
const exportUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, os.tmpdir()),
    filename: (req, file, cb) => {
      const ext = path.extname(file.originalname) || '.xlsx';
      cb(null, `crs-export-${Date.now()}-${Math.round(Math.random() * 1e9)}${ext}`);
    },
  }),
  limits: { fileSize: 25 * 1024 * 1024 },
});

app.post('/api/crs/loi-nhuan/export', requireAuth, exportUpload.single('pakdFile'), async (req, res) => {
  const uploadedPath = req.file && req.file.path;
  const cleanup = (...paths) => paths.forEach((p) => { if (p) fs.unlink(p, () => {}); });

  if (!uploadedPath) {
    return res.status(400).json({ error: 'Thiếu file PAKD (pakdFile).' });
  }

  let payload;
  try {
    payload = JSON.parse(req.body.payload || '{}');
  } catch (e) {
    cleanup(uploadedPath);
    return res.status(400).json({ error: 'payload không phải JSON hợp lệ: ' + e.message });
  }
  if (!Array.isArray(payload.tiersUsed) || !payload.rateTable || !Array.isArray(payload.monthRows)) {
    cleanup(uploadedPath);
    return res.status(400).json({ error: 'Thiếu tiersUsed / rateTable / monthRows trong payload.' });
  }

  const payloadPath = `${uploadedPath}.payload.json`;
  const outputPath = `${uploadedPath}.output.xlsx`;

  try {
    fs.writeFileSync(payloadPath, JSON.stringify(payload), 'utf8');
  } catch (e) {
    cleanup(uploadedPath, payloadPath);
    return res.status(500).json({ error: 'Không ghi được payload tạm: ' + e.message });
  }

  const scriptPath = path.join(__dirname, 'scripts', 'build_loi_nhuan_report.py');
  const py = spawn('python3', [scriptPath, uploadedPath, payloadPath, outputPath]);

  let stdout = '';
  let stderr = '';
  py.stdout.on('data', (d) => { stdout += d.toString(); });
  py.stderr.on('data', (d) => { stderr += d.toString(); });

  py.on('error', (err) => {
    console.error('[export loi-nhuan] không chạy được python3:', err.message);
    cleanup(uploadedPath, payloadPath, outputPath);
    if (!res.headersSent) res.status(500).json({ error: 'Không chạy được python3 trên server: ' + err.message });
  });

  py.on('close', (code) => {
    if (res.headersSent) return;
    let result = null;
    try {
      const lastLine = stdout.trim().split('\n').filter(Boolean).pop();
      result = lastLine ? JSON.parse(lastLine) : null;
    } catch (e) {
      // giữ result = null, dùng thông báo lỗi mặc định bên dưới
    }

    if (code !== 0 || !result || result.ok !== true) {
      console.error('[export loi-nhuan] lỗi python:', stderr || stdout);
      cleanup(uploadedPath, payloadPath, outputPath);
      return res.status(500).json({ error: (result && result.error) || 'Lỗi khi build file (xem log server để biết chi tiết).' });
    }

    const rawName = (req.body.outName || 'LoiNhuan_Crs.xlsx').toString();
    const downloadName = rawName.replace(/[\\/:*?"<>|]+/g, '_');
    res.download(outputPath, downloadName, (err) => {
      if (err) console.error('[export loi-nhuan] lỗi gửi file:', err.message);
      cleanup(uploadedPath, payloadPath, outputPath);
    });
  });
});

/* ---------- static frontend ---------- */
app.use(express.static(path.join(__dirname, 'public')));
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => {
  console.log(`HQSOFT Ops Console server đang chạy tại http://localhost:${PORT}`);
  console.log(`Tài khoản dùng chung: ${TEAM_USER} / ${TEAM_PASS}`);
});
