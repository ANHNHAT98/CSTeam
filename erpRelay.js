/* Trung chuyển ERP: ERP chỉ vào được qua VPN công ty, nên tool trên Render gọi ERP qua một máy đang bật VPN.
   Máy đó chạy "trung-chuyen-erp.js", TỰ kết nối ra Render hỏi việc (không mở cổng nào trên máy), gọi đúng máy chủ ERP rồi trả kết quả.
     Bật : đặt ERP_RELAY_KEY (khoá riêng, ≥ 32 ký tự, giống file khoa.txt trên máy trung chuyển).
     Tắt : xoá ERP_RELAY_KEY, hoặc tắt chương trình trên máy trung chuyển.
   GET /api/erp-relay/poll → 204 (chưa có việc) | 200 + header x-relay-job + body
   POST /api/erp-relay/result/:id  header x-relay-meta + body  ·  GET /api/erp-relay/status (cần đăng nhập) */
const crypto = require('crypto');
const express = require('express');

const KEY = String(process.env.ERP_RELAY_KEY || '').trim();
const HOLD_MS = 25000;      // giữ kết nối hỏi việc tối đa
const ALIVE_MS = 40000;     // quá lâu không hỏi việc = máy trung chuyển đang tắt
const JOB_MS = 120000;      // chờ kết quả tối đa
const enabled = () => KEY.length >= 32;
if (KEY && !enabled()) console.warn('[erp-relay] ERP_RELAY_KEY ngắn hơn 32 ký tự nên KHÔNG bật trung chuyển.');
if (enabled()) console.log('[erp-relay] Gọi ERP qua máy trung chuyển có VPN.');

const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
const dec = (s) => JSON.parse(Buffer.from(String(s || ''), 'base64').toString('utf8'));
const jobs = new Map();     // id → { resolve, reject, timer }: đã giao hoặc đang chờ
let queue = [];             // việc chưa giao
let waiters = [];           // máy trung chuyển đang chờ việc
let lastPoll = 0, agentName = '', done = 0, failed = 0;

const fail = (msg) => { const e = new Error(msg); e.code = 'NETWORK_ERROR'; return e; };
const alive = () => waiters.length > 0 || Date.now() - lastPoll < ALIVE_MS;

function settle(id, fn) {
  const j = jobs.get(id); if (!j) return false;
  clearTimeout(j.timer); jobs.delete(id); queue = queue.filter((x) => x.id !== id); fn(j); return true;
}
function give(res, job) {
  res.set('x-relay-job', enc({ id: job.id, method: job.method, path: job.path, headers: job.headers }));
  res.set('Content-Type', 'application/octet-stream');
  res.status(200).send(job.body);
}

/** Thay cho fetch() khi gọi ERP. */
async function relayFetch(url, options = {}) {
  if (!alive()) throw fail('Không vào được ERP: máy trung chuyển đang tắt, đang ngủ hoặc mất mạng. Bật máy đó, bật VPN và mở lại chương trình trung chuyển.');
  const rq = new Request(url, options); // để Request tự dựng body/boundary khi gửi file
  const u = new URL(rq.url);
  const job = { id: crypto.randomUUID(), method: rq.method, path: u.pathname + u.search, headers: Object.fromEntries(rq.headers), body: Buffer.from(await rq.arrayBuffer()) };
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => settle(job.id, (j) => { failed++; j.reject(fail('ERP không trả lời qua máy trung chuyển (quá 2 phút). Nếu vừa tạo ticket, hãy kiểm tra trên ERP trước khi bấm lại.')); }), JOB_MS);
    jobs.set(job.id, { resolve, reject, timer });
    const w = waiters.shift();
    if (w) { clearTimeout(w.timer); give(w.res, job); } else queue.push(job);
  });
}

function keyOk(req) {
  const got = Buffer.from(String(req.get('authorization') || '').replace(/^Bearer\s+/i, '')), want = Buffer.from(KEY);
  return enabled() && got.length === want.length && crypto.timingSafeEqual(got, want);
}
const guard = (req, res, next) => (keyOk(req) ? next() : res.status(401).json({ error: 'Sai khoá trung chuyển' }));

function mount(app, requireAuth) {
  app.get('/api/erp-relay/poll', guard, (req, res) => {
    lastPoll = Date.now(); agentName = String(req.get('x-relay-name') || '').slice(0, 60);
    res.set('Cache-Control', 'no-store');
    if (req.query.hello) return res.status(204).end(); // lần đầu: trả lời ngay để máy trung chuyển biết đã nối được
    const job = queue.shift();
    if (job) return give(res, job);
    const w = { res, timer: setTimeout(() => { waiters = waiters.filter((x) => x !== w); res.status(204).end(); }, HOLD_MS) };
    waiters.push(w);
    res.on('close', () => { clearTimeout(w.timer); waiters = waiters.filter((x) => x !== w); });
  });
  app.post('/api/erp-relay/result/:id', guard, express.raw({ type: () => true, limit: '60mb' }), (req, res) => {
    lastPoll = Date.now();
    let meta; try { meta = dec(req.get('x-relay-meta')); } catch (_) { return res.status(400).json({ error: 'Thiếu x-relay-meta' }); }
    const ok = settle(req.params.id, (j) => {
      if (meta.error) { failed++; console.error(`[erp-relay] ${meta.error}`); return j.reject(fail(meta.error)); }
      const h = new Headers();
      for (const [k, v] of meta.headers || []) h.append(k, v);
      const empty = [204, 205, 304].includes(meta.status);
      done++; j.resolve(new Response(empty ? null : Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0), { status: meta.status, headers: h }));
    });
    res.json({ ok });
  });
  app.get('/api/erp-relay/status', requireAuth, (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ enabled: enabled(), online: enabled() && alive(), agent: agentName, lastSeen: lastPoll ? new Date(lastPoll).toISOString() : null, done, failed });
  });
}

module.exports = { enabled, relayFetch, mount };
