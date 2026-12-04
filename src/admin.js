/**
 * Local sticker labelling page, served by the bot itself so edits apply to
 * the live sticker stash immediately: http://localhost:3939 (ADMIN_PORT).
 *
 * Only reachable from this computer: bound to 127.0.0.1, requests whose Host
 * isn't localhost are refused (blocks DNS-rebinding tricks), and changes are
 * JSON POST/DELETE requests, which other websites can't send without a CORS
 * preflight this server never approves.
 */
import fs from 'node:fs';
import http from 'node:http';
import { config } from './config.js';
import { logger } from './logger.js';
import { listStickers, relabelSticker, removeSticker, stickerPath } from './stickers.js';

const ALLOWED_HOSTS = new Set(['localhost', '127.0.0.1']);
const ID = /^s\d{1,6}$/;

function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, {
    'content-type': type,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

function readJson(req, limit = 4096) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('too large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

export function handler(req, res) {
  const host = String(req.headers.host ?? '').replace(/:\d+$/, '').toLowerCase();
  if (!ALLOWED_HOSTS.has(host)) return send(res, 403, { error: 'forbidden' });

  const url = new URL(req.url, 'http://localhost');
  const path = url.pathname;

  if (req.method === 'GET' && path === '/') return send(res, 200, PAGE, 'text/html; charset=utf-8');
  if (req.method === 'GET' && path === '/api/stickers') return send(res, 200, { stickers: listStickers() });

  const img = path.match(/^\/img\/(s\d{1,6})\.webp$/);
  if (req.method === 'GET' && img) {
    const file = stickerPath(img[1]);
    if (!file || !fs.existsSync(file)) return send(res, 404, { error: 'not found' });
    return send(res, 200, fs.readFileSync(file), 'image/webp');
  }

  const one = path.match(/^\/api\/stickers\/([^/]+)$/);
  if (one && ID.test(one[1])) {
    const id = one[1];
    const isJson = /^application\/json\b/i.test(String(req.headers['content-type'] ?? ''));
    if (req.method === 'POST') {
      if (!isJson) return send(res, 415, { error: 'json only' });
      return readJson(req)
        .then((body) => {
          const item = relabelSticker(id, body.desc);
          send(res, item ? 200 : 400, item ? { ok: true, desc: item.desc } : { error: 'unknown sticker or empty label' });
        })
        .catch(() => send(res, 400, { error: 'bad request' }));
    }
    if (req.method === 'DELETE') {
      return send(res, removeSticker(id) ? 200 : 404, { ok: true });
    }
  }
  return send(res, 404, { error: 'not found' });
}

export function startAdminServer() {
  if (!config.adminPort) return null;
  const server = http.createServer(handler);
  server.on('error', (err) => logger.warn({ err: err.message, port: config.adminPort }, 'sticker page could not start'));
  server.listen(config.adminPort, '127.0.0.1', () => {
    logger.info({ url: `http://localhost:${config.adminPort}` }, 'sticker labelling page is up');
  });
  return server;
}

const PAGE = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Stickers · ${config.botName}</title>
<style>
  :root { --bg:#f4f3ef; --card:#fff; --ink:#1d1d1b; --muted:#76746d; --line:#e2e0d8; --accent:#1f6f4a; --danger:#b4362b; }
  * { box-sizing: border-box; }
  body { margin:0; font:15px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; background:var(--bg); color:var(--ink); }
  header { position:sticky; top:0; z-index:2; background:var(--bg); border-bottom:1px solid var(--line); padding:16px 24px; display:flex; flex-wrap:wrap; gap:12px 20px; align-items:center; }
  h1 { font-size:18px; margin:0; }
  .counts { color:var(--muted); font-size:13px; }
  header input[type=search] { flex:1; min-width:200px; max-width:360px; padding:8px 12px; border:1px solid var(--line); border-radius:8px; font:inherit; background:#fff; }
  label.toggle { font-size:13px; color:var(--muted); display:flex; gap:6px; align-items:center; cursor:pointer; }
  main { padding:20px 24px 60px; display:grid; grid-template-columns:repeat(auto-fill, minmax(230px, 1fr)); gap:16px; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:12px; display:flex; flex-direction:column; gap:8px; }
  .top { display:flex; justify-content:space-between; align-items:baseline; }
  .num { font-weight:700; font-size:20px; font-variant-numeric:tabular-nums; }
  .tags { font-size:11px; color:var(--muted); display:flex; gap:6px; }
  .tags span { border:1px solid var(--line); border-radius:999px; padding:1px 7px; }
  .tags .hand { color:var(--accent); border-color:var(--accent); }
  .pic { aspect-ratio:1; border-radius:8px; display:grid; place-items:center;
         background: repeating-conic-gradient(#f0efea 0 25%, #fafaf7 0 50%) 0 0 / 16px 16px; }
  .pic img { width:100%; height:100%; object-fit:contain; }
  textarea { width:100%; min-height:64px; resize:vertical; padding:8px 10px; border:1px solid var(--line); border-radius:8px; font:inherit; font-size:14px; }
  textarea:focus { outline:2px solid var(--accent); outline-offset:-1px; border-color:transparent; }
  .row { display:flex; gap:8px; align-items:center; }
  button { font:inherit; font-size:13px; padding:6px 12px; border-radius:8px; border:1px solid var(--line); background:#fff; cursor:pointer; }
  button.save { background:var(--accent); border-color:var(--accent); color:#fff; }
  button.save:disabled { background:#fff; color:var(--muted); border-color:var(--line); cursor:default; }
  button.del { margin-left:auto; color:var(--danger); }
  button.del.armed { background:var(--danger); color:#fff; border-color:var(--danger); }
  .status { font-size:12px; color:var(--muted); min-height:1em; }
  .status.ok { color:var(--accent); } .status.err { color:var(--danger); }
  .empty { color:var(--muted); padding:40px 0; }
</style>
</head>
<body>
<header>
  <h1>${config.botName} stickers</h1>
  <span class="counts" id="counts"></span>
  <input type="search" id="q" placeholder="Search number or label…" autocomplete="off">
  <label class="toggle"><input type="checkbox" id="notHand"> only ones I haven't labelled</label>
</header>
<main id="grid"></main>
<script>
const grid = document.getElementById('grid');
const q = document.getElementById('q');
const notHand = document.getElementById('notHand');
let stickers = [];

function render() {
  const term = q.value.trim().toLowerCase().replace(/^s(?=\\d)/, '');
  const shown = stickers.filter((s) =>
    (!notHand.checked || !s.labelledByHand) &&
    (!term || s.id.slice(1) === term || (s.desc || '').toLowerCase().includes(term)));
  const hand = stickers.filter((s) => s.labelledByHand).length;
  document.getElementById('counts').textContent =
    stickers.length + ' stickers · ' + hand + ' labelled by you · showing ' + shown.length;
  grid.replaceChildren(...shown.map(card));
  if (!shown.length) grid.innerHTML = '<p class="empty">Nothing matches.</p>';
}

function card(s) {
  const el = document.createElement('article');
  el.className = 'card';
  el.innerHTML =
    '<div class="top"><span class="num"></span><span class="tags"></span></div>' +
    '<div class="pic"><img loading="lazy" alt=""></div>' +
    '<textarea maxlength="160" placeholder="What it shows, and when to send it"></textarea>' +
    '<div class="row"><button class="save" disabled>Save</button><span class="status"></span>' +
    '<button class="del">Delete</button></div>';
  el.querySelector('.num').textContent = s.id;
  const tags = el.querySelector('.tags');
  if (s.animated) tags.insertAdjacentHTML('beforeend', '<span>animated</span>');
  if (s.uses) tags.insertAdjacentHTML('beforeend', '<span>used ' + s.uses + '×</span>');
  if (s.labelledByHand) tags.insertAdjacentHTML('beforeend', '<span class="hand">yours</span>');
  el.querySelector('img').src = '/img/' + s.id + '.webp';
  const ta = el.querySelector('textarea');
  const save = el.querySelector('.save');
  const status = el.querySelector('.status');
  const del = el.querySelector('.del');
  ta.value = s.desc || '';
  ta.addEventListener('input', () => { save.disabled = ta.value.trim() === (s.desc || '') || !ta.value.trim(); status.textContent = ''; });
  ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !save.disabled) save.click(); });
  save.addEventListener('click', async () => {
    save.disabled = true; status.className = 'status'; status.textContent = 'saving…';
    try {
      const r = await fetch('/api/stickers/' + s.id, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ desc: ta.value }) });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || r.status);
      s.desc = d.desc; s.labelledByHand = true; s.fromAdmin = true; ta.value = d.desc;
      status.className = 'status ok'; status.textContent = 'saved';
      if (!tags.querySelector('.hand')) tags.insertAdjacentHTML('beforeend', '<span class="hand">yours</span>');
      updateCounts();
    } catch (err) { status.className = 'status err'; status.textContent = 'failed: ' + err.message; save.disabled = false; }
  });
  let armTimer;
  del.addEventListener('click', async () => {
    if (!del.classList.contains('armed')) {
      del.classList.add('armed'); del.textContent = 'Sure?';
      armTimer = setTimeout(() => { del.classList.remove('armed'); del.textContent = 'Delete'; }, 3000);
      return;
    }
    clearTimeout(armTimer);
    const r = await fetch('/api/stickers/' + s.id, { method: 'DELETE' });
    if (r.ok) { stickers = stickers.filter((x) => x !== s); el.remove(); updateCounts(); }
    else { status.className = 'status err'; status.textContent = 'delete failed'; }
  });
  return el;
}

function updateCounts() {
  const hand = stickers.filter((s) => s.labelledByHand).length;
  document.getElementById('counts').textContent =
    stickers.length + ' stickers · ' + hand + ' labelled by you · showing ' + grid.querySelectorAll('.card').length;
}

q.addEventListener('input', render);
notHand.addEventListener('change', render);
fetch('/api/stickers').then((r) => r.json()).then((d) => {
  stickers = d.stickers.sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)));
  render();
});
</script>
</body>
</html>`;
