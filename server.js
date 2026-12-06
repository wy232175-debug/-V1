'use strict';
/**
 * 敘獎暨活動管理系統 - 伺服器(零外部套件,需 Node.js >= 22.13)
 * - 資料:SQLite(node:sqlite) + 照片檔案,放在 DATA_DIR
 * - 角色:後台(ADMIN_ACC / ADMIN_PW)、玩家(後台建立的帳密)、公開看板(後台開啟後免登入)
 * - LINE:Webhook 驗簽、玩家綁定、圖文選單回覆、主動推播通知
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const L = require('./lib');

const PORT = +process.env.PORT || 3000;
const DATA = process.env.DATA_DIR || path.join(__dirname, 'data');
const ADMIN_ACC = process.env.ADMIN_ACC || '120214';
const ADMIN_PW = process.env.ADMIN_PW || '120214';
const LINE_SECRET = process.env.LINE_CHANNEL_SECRET || '';
const LINE_TOKEN = process.env.LINE_CHANNEL_ACCESS_TOKEN || '';
const LINE_ID = process.env.LINE_BASIC_ID || '';
const PUBLIC = path.join(__dirname, 'public');
const SESSION_MS = 12 * 3600 * 1000;

fs.mkdirSync(path.join(DATA, 'photos'), { recursive: true });
const db = new DatabaseSync(path.join(DATA, 'app.db'));
db.exec(`
  create table if not exists kv(k text primary key, v text not null);
  create table if not exists sessions(token text primary key, role text not null, pid text, exp integer not null);
  create table if not exists photos(id text primary key, eid text not null, name text, t integer);
`);
const q = {
  getKV: db.prepare('select v from kv where k=?'),
  setKV: db.prepare('insert into kv(k,v) values(?,?) on conflict(k) do update set v=excluded.v'),
  addSess: db.prepare('insert into sessions(token,role,pid,exp) values(?,?,?,?)'),
  getSess: db.prepare('select role,pid,exp from sessions where token=?'),
  delSess: db.prepare('delete from sessions where token=?'),
  purge: db.prepare('delete from sessions where exp<?'),
  addPhoto: db.prepare('insert into photos(id,eid,name,t) values(?,?,?,?)'),
  listPhotos: db.prepare('select id,name,t from photos where eid=? order by t'),
  getPhoto: db.prepare('select id,eid from photos where id=?'),
  delPhoto: db.prepare('delete from photos where id=?')
};
const getKV = k => { const r = q.getKV.get(k); return r ? JSON.parse(r.v) : null; };
const setKV = (k, v) => q.setKV.run(k, JSON.stringify(v));

let state = getKV('state') || L.blank();
let meta = getKV('meta') || { rev: 0, lrev: 0 };
const persist = () => { setKV('state', state); setKV('meta', meta); };

const uid = () => crypto.randomBytes(6).toString('hex');
const genCode = () => String(100000 + crypto.randomInt(900000));
const safeEq = (a, b) => { const x = crypto.createHash('sha256').update(String(a)).digest(), y = crypto.createHash('sha256').update(String(b)).digest(); return crypto.timingSafeEqual(x, y); };

/* ---------- 工具 ---------- */
function send(res, code, obj, headers) {
  const body = typeof obj === 'string' ? obj : JSON.stringify(obj);
  res.writeHead(code, { 'content-type': typeof obj === 'string' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(body);
}
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []; let n = 0;
    req.on('data', c => { n += c.length; if (n > limit) { reject(Object.assign(new Error('檔案或資料太大'), { status: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
const parseJSON = buf => { try { return JSON.parse(buf.toString('utf8')); } catch (e) { throw Object.assign(new Error('格式錯誤'), { status: 400 }); } };
function cookies(req) { const o = {}; (req.headers.cookie || '').split(';').forEach(p => { const i = p.indexOf('='); if (i > 0) o[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); }); return o; }
function session(req) {
  const t = cookies(req).sid; if (!t) return null;
  const s = q.getSess.get(t);
  if (!s) return null;
  if (s.exp < Date.now()) { q.delSess.run(t); return null; }
  return { token: t, role: s.role, pid: s.pid };
}
function setCookie(req, token, maxAge) {
  const secure = (req.headers['x-forwarded-proto'] || '').includes('https') || req.socket.encrypted;
  return `sid=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}
// 登入失敗限流(每個 IP 10 分鐘內最多 10 次)
const fails = new Map();
function clientIp(req) { return (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '?'; }
function tooMany(ip) { const a = (fails.get(ip) || []).filter(t => Date.now() - t < 600000); fails.set(ip, a); return a.length >= 10; }

/* ---------- LINE ---------- */
const lineOn = () => !!(LINE_SECRET && LINE_TOKEN);
async function lineApi(endpoint, body) {
  const r = await fetch('https://api.line.me/v2/bot/message/' + endpoint, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + LINE_TOKEN }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`LINE ${endpoint} ${r.status} ${(await r.text()).slice(0, 200)}`);
}
const lineText = t => [{ type: 'text', text: String(t).slice(0, 4900) }];
async function linePush(to, text) { if (!lineOn()) return; try { await lineApi('push', { to, messages: lineText(text) }); } catch (e) { console.error('[LINE push]', e.message); } }
async function lineReply(token, text) { if (!lineOn()) return; try { await lineApi('reply', { replyToken: token, messages: lineText(text) }); } catch (e) { console.error('[LINE reply]', e.message); } }

async function handleLineEvents(events) {
  for (const ev of events || []) {
    const luid = ev.source && ev.source.userId; if (!luid) continue;
    if (ev.type === 'follow') { await lineReply(ev.replyToken, '歡迎加入!請輸入「綁定 + 6 位數綁定碼」完成綁定,例如:綁定 123456。綁定碼請向主辦單位索取,或登入系統後在「LINE 綁定」頁查看。'); continue; }
    if (ev.type !== 'message' || !ev.message || ev.message.type !== 'text') continue;
    const text = String(ev.message.text || '').trim();
    const p = state.players.find(x => x.line && x.line.uid === luid);
    let out;
    if (!p) {
      const m = text.match(/綁定\s*(\d{6})/);
      const cand = m && state.players.find(x => x.code === m[1] && !x.line);
      if (cand) {
        cand.line = { uid: luid, t: Date.now() }; meta.lrev++; persist();
        out = `綁定成功!${cand.name} 您好,之後您的加扣分、請款與得獎通知都會送到這裡(只會收到您自己的)。`;
      } else out = '尚未綁定,或綁定碼不正確。請輸入「綁定 + 6 位數綁定碼」。';
    } else out = L.botReply(state, p, text);
    await lineReply(ev.replyToken, out);
  }
}

/* ---------- API ---------- */
const needAdmin = s => { if (!s || s.role !== 'admin') throw Object.assign(new Error('需要後台權限'), { status: 401 }); };

async function api(req, res, url) {
  const s = session(req), m = req.method, p = url.pathname;
  if (m !== 'GET' && m !== 'HEAD' && req.headers['x-requested-with'] !== 'fetch') throw Object.assign(new Error('請求不合法'), { status: 403 });

  if (p === '/api/session' && m === 'GET') return send(res, 200, s ? { role: s.role, id: s.pid || null } : { role: null });

  if (p === '/api/login' && m === 'POST') {
    const ip = clientIp(req); if (tooMany(ip)) return send(res, 429, { error: '嘗試次數過多,請 10 分鐘後再試' });
    const b = parseJSON(await readBody(req, 4096)); const acc = String(b.acc || '').trim(), pw = String(b.pw || '');
    let role = null, pid = null;
    if (safeEq(acc, ADMIN_ACC) && safeEq(pw, ADMIN_PW)) role = 'admin';
    else { const pl = state.players.find(x => x.acc === acc && safeEq(x.pw, pw)); if (pl) { role = 'player'; pid = pl.id; } }
    if (!role) { (fails.get(ip) || fails.set(ip, []).get(ip)).push(Date.now()); return send(res, 401, { error: '帳號或密碼不正確' }); }
    q.purge.run(Date.now());
    const token = crypto.randomBytes(32).toString('hex');
    q.addSess.run(token, role, pid, Date.now() + SESSION_MS);
    return send(res, 200, { role, id: pid }, { 'set-cookie': setCookie(req, token, SESSION_MS / 1000) });
  }
  if (p === '/api/logout' && m === 'POST') { if (s) q.delSess.run(s.token); return send(res, 200, { ok: true }, { 'set-cookie': setCookie(req, '', 0) }); }

  if (p === '/api/me' && m === 'GET') {
    if (!s || s.role !== 'player') return send(res, 401, { error: '請先登入' });
    const v = L.playerView(state, s.pid, LINE_ID); if (!v) return send(res, 401, { error: '帳號已不存在' });
    return send(res, 200, v);
  }

  if (p === '/api/board' && m === 'GET') {
    const admin = s && s.role === 'admin';
    if (!state.boardOpen && !admin) return send(res, 200, { open: false });
    const v = L.boardView(state); v.open = !!state.boardOpen; return send(res, 200, v);
  }

  if (p === '/api/rev' && m === 'GET') { needAdmin(s); return send(res, 200, { rev: meta.rev, lrev: meta.lrev }); }
  if (p === '/api/status' && m === 'GET') {
    needAdmin(s);
    return send(res, 200, { line: { configured: lineOn(), lineId: LINE_ID }, bound: state.players.filter(x => x.line).length, players: state.players.length });
  }
  if (p === '/api/state' && m === 'GET') { needAdmin(s); return send(res, 200, { state, rev: meta.rev, lrev: meta.lrev }); }

  if (p === '/api/state' && m === 'PUT') {
    needAdmin(s);
    const b = parseJSON(await readBody(req, 12 * 1024 * 1024));
    const inc = b.state;
    if (!inc || !Array.isArray(inc.players) || !Array.isArray(inc.events) || !Array.isArray(inc.notices)) return send(res, 400, { error: '資料格式不正確' });
    if (b.base !== meta.rev) return send(res, 409, { error: '資料已被更新', state, rev: meta.rev, lrev: meta.lrev });
    // 伺服器掌握的欄位:LINE 綁定(只能由 Webhook 綁定或後台解除)、已送出訊息
    const old = state, oldPl = new Map(old.players.map(x => [x.id, x]));
    const codes = new Set();
    inc.players.forEach(pl => {
      const o = oldPl.get(pl.id);
      if (pl.unbind) { pl.line = null; pl.code = genCode(); delete pl.unbind; }
      else pl.line = o && o.line ? o.line : null;
      if (!pl.code || codes.has(pl.code)) pl.code = (o && o.code && !codes.has(o.code)) ? o.code : genCode();
      codes.add(pl.code);
    });
    const plMap = new Map(inc.players.map(x => [x.id, x]));
    const seen = new Set(old.msgs.map(x => x.id));
    const add = (Array.isArray(inc.msgs) ? inc.msgs : []).filter(x => x && x.id && !seen.has(x.id) && !x.me && x.kind !== 'bot' && x.kind !== 'me' && plMap.has(x.pid));
    add.forEach(x => { const pl = plMap.get(x.pid); x.ok = !!(pl.line && pl.line.uid); x.text = String(x.text || '').slice(0, 4900); });
    inc.msgs = old.msgs.concat(add).slice(-2000);
    delete inc.rev; delete inc.demo;
    state = inc; meta.rev++; persist();
    add.filter(x => x.ok).forEach(x => linePush(plMap.get(x.pid).line.uid, x.text));
    const lines = {}; state.players.forEach(x => { lines[x.id] = x.line || null; });
    const okmap = {}; add.forEach(x => { okmap[x.id] = x.ok; });
    return send(res, 200, { rev: meta.rev, lrev: meta.lrev, lines, okmap });
  }

  /* 照片(僅後台) */
  if (p === '/api/photos' && m === 'GET') {
    needAdmin(s); const eid = url.searchParams.get('eid') || '';
    return send(res, 200, q.listPhotos.all(eid).map(x => ({ id: x.id, name: x.name, t: x.t, url: '/api/photos/file/' + x.id })));
  }
  if (p === '/api/photos' && m === 'POST') {
    needAdmin(s); const eid = url.searchParams.get('eid') || '';
    if (!state.events.some(e => e.id === eid)) return send(res, 404, { error: '找不到活動' });
    const ct = String(req.headers['content-type'] || '');
    if (!/^image\/(jpeg|png|webp)$/.test(ct)) return send(res, 415, { error: '只接受 JPEG / PNG / WebP 圖片' });
    const buf = await readBody(req, 12 * 1024 * 1024); if (!buf.length) return send(res, 400, { error: '空檔案' });
    const id = uid(); fs.writeFileSync(path.join(DATA, 'photos', id), buf);
    q.addPhoto.run(id, eid, String(url.searchParams.get('name') || '').slice(0, 120), Date.now());
    return send(res, 200, { id });
  }
  let mm;
  if ((mm = p.match(/^\/api\/photos\/file\/([a-f0-9]+)$/)) && m === 'GET') {
    needAdmin(s); const r = q.getPhoto.get(mm[1]); if (!r) return send(res, 404, { error: 'not found' });
    const buf = fs.readFileSync(path.join(DATA, 'photos', r.id));
    res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'private, max-age=3600', 'x-content-type-options': 'nosniff' }); return res.end(buf);
  }
  if ((mm = p.match(/^\/api\/photos\/([a-f0-9]+)$/)) && m === 'DELETE') {
    needAdmin(s); const r = q.getPhoto.get(mm[1]); if (!r) return send(res, 404, { error: 'not found' });
    q.delPhoto.run(r.id); try { fs.unlinkSync(path.join(DATA, 'photos', r.id)); } catch (e) { /* 已不存在 */ }
    return send(res, 200, { ok: true });
  }
  return send(res, 404, { error: '找不到' });
}

/* ---------- 靜態檔 ---------- */
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
const CSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'";
function serveStatic(req, res, url) {
  let rel = decodeURIComponent(url.pathname); if (rel === '/') rel = '/index.html';
  const file = path.normalize(path.join(PUBLIC, rel));
  if (!file.startsWith(PUBLIC + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }); return res.end('找不到頁面'); }
  res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' });
  fs.createReadStream(file).pipe(res);
}

const server = http.createServer(async (req, res) => {
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('x-frame-options', 'DENY');
  res.setHeader('referrer-policy', 'same-origin');
  res.setHeader('content-security-policy', CSP);
  try {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/healthz') return send(res, 200, 'ok');
    if (url.pathname === '/line/webhook' && req.method === 'POST') {
      const raw = await readBody(req, 1024 * 1024);
      if (!LINE_SECRET) return send(res, 503, 'LINE not configured');
      const sig = crypto.createHmac('sha256', LINE_SECRET).update(raw).digest('base64');
      const given = String(req.headers['x-line-signature'] || '');
      if (sig.length !== given.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(given))) return send(res, 401, 'bad signature');
      send(res, 200, 'ok');
      handleLineEvents(parseJSON(raw).events).catch(e => console.error('[LINE webhook]', e.message));
      return;
    }
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res, url);
    send(res, 405, 'method not allowed');
  } catch (e) {
    if (!res.headersSent) send(res, e.status || 500, { error: e.status ? e.message : '伺服器錯誤' });
    if (!e.status) console.error(e);
  }
});
server.listen(PORT, () => {
  console.log(`敘獎系統已啟動:http://localhost:${PORT}`);
  console.log(`LINE 串接:${lineOn() ? '已設定' : '未設定(通知只會記錄,不會送出)'}`);
  if (ADMIN_PW === '120214') console.log('提醒:後台密碼仍是預設值 120214。對外上線前建議設定 ADMIN_PW 環境變數。');
});
