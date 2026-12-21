'use strict';
// AlecaLocal: decrypts AlecaFrame's local data and serves a GUI on 127.0.0.1.
// Usage: node server.js [--port 8787] [--dir <AlecaFrame folder>] [--data <folder>] [--no-open] [--no-market] [--no-wiki]
const http = require('http');
const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');
const { decryptFile } = require('./lib/decrypt');
const { loadDb } = require('./lib/db');
const { buildModel } = require('./lib/model');
const { Market } = require('./lib/market');
const sell = require('./lib/sell');
const { itemDetails } = require('./lib/details');
const { searchItems } = require('./lib/catalog');
const { Settings, SettingsError } = require('./lib/settings');
const detailCache = {};
const { Wiki, pageFor } = require('./lib/wiki');

const args = process.argv.slice(2);
const arg = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const PORT = Number(arg('--port', process.env.PORT || 8787));
const ALECA_DIR = arg('--dir', process.env.ALECA_DIR || path.join(process.env.LOCALAPPDATA || '', 'AlecaFrame'));
// Settings and the price and wiki caches
const DATA = path.resolve(arg('--data', process.env.ALECA_DATA || path.join(__dirname, 'data')));
const PUBLIC = path.join(__dirname, 'public');
const LAST = path.join(ALECA_DIR, 'lastData.dat');
const DELTAS = path.join(ALECA_DIR, 'deltas.dat');

let db = null;
let state = { model: null, error: null, raw: {} };
const clients = new Set();
const broadcast = msg => { for (const res of clients) res.write(`data: ${JSON.stringify(msg)}\n\n`); };

const wiki = new Wiki(DATA);
const settings = new Settings(path.join(DATA, 'settings.json'));

const NO_MARKET = args.includes('--no-market');
const market = new Market(DATA, status => broadcast({ type: 'market', status }));
let sellCands = [];
let marketReady = null;

async function refreshMarket(force) {
  if (NO_MARKET || !state.model) return;
  // Callers don't await this, so an error escaping here would crash the process
  try {
    marketReady = marketReady || market.loadIndex();
    if (!(await marketReady)) { marketReady = null; return; }
    sellCands = sell.candidates(state.model, market);
    market.want(sell.priceRequests(sellCands), force);
    broadcast({ type: 'market', status: market.status() });
  } catch (e) {
    marketReady = null;
    console.error('Market refresh failed:', e.message);
  }
}

function fileInfo(f) {
  try { const s = fs.statSync(f); return { path: f, size: s.size, modified: s.mtimeMs }; } catch { return { path: f, missing: true }; }
}

function reload(reason, freshDb) {
  const t0 = Date.now();
  try {
    // On failure loadDb throws before assigning, so the previous db stays usable
    if (!db || freshDb) db = loadDb(ALECA_DIR);
    const lastText = decryptFile(LAST);
    const last = JSON.parse(lastText);
    let deltasText = null, deltas = null;
    try { deltasText = decryptFile(DELTAS); deltas = JSON.parse(deltasText); } catch (e) { console.warn('deltas.dat:', e.message); }
    let username = null;
    try { username = fs.readFileSync(path.join(ALECA_DIR, 'lastUsername.txt'), 'utf8').trim(); } catch {}
    const model = buildModel(db, last, deltas, { username, files: { lastData: fileInfo(LAST), deltas: fileInfo(DELTAS) } });
    state = { model, error: null, raw: { lastData: lastText, deltas: deltasText } };
    console.log(`[${new Date().toLocaleTimeString()}] loaded (${reason}) in ${Date.now() - t0} ms`);
  } catch (e) {
    state = { ...state, error: e.message };
    console.error('Load failed:', e.message);
  }
  broadcast({ type: 'data', updated: Date.now(), error: state.error });
  refreshMarket(false);
}

// Watch for AlecaFrame rewriting its data (it does after each inventory sync)
let pending = null;
for (const f of [LAST, DELTAS]) {
  fs.watchFile(f, { interval: 2000 }, (cur, prev) => {
    if (cur.mtimeMs === prev.mtimeMs) return;
    clearTimeout(pending);
    pending = setTimeout(() => reload('file changed'), 1000);
  });
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml' };

function send(res, code, body, type = 'application/json; charset=utf-8', extra = {}) {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', ...extra });
  res.end(body);
}

// Blocks DNS rebinding: a web page whose domain resolves to 127.0.0.1 still sends its own Host header
const ALLOWED_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
const ALLOWED_ORIGINS = new Set([...ALLOWED_HOSTS].map(h => `http://${h}`));

// The Host check doesn't stop an ordinary form or fetch from another website: it reaches
// 127.0.0.1 with a valid Host. Browsers say where such a request came from, so requests that
// change anything must come from AlecaLocal's own page (or from no page at all, e.g. curl).
function sameOrigin(req) {
  const site = req.headers['sec-fetch-site'];
  if (site && site !== 'same-origin' && site !== 'none') return false;
  const origin = req.headers.origin;
  return !origin || ALLOWED_ORIGINS.has(origin);
}

// Checks a request that changes state; sends the refusal and returns false if it isn't allowed
function allowChange(req, res) {
  if (req.method !== 'POST') { send(res, 405, JSON.stringify({ error: 'use POST' }), undefined, { Allow: 'POST' }); return false; }
  if (!sameOrigin(req)) { send(res, 403, JSON.stringify({ error: 'cross-site request refused' })); return false; }
  return true;
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', c => {
      size += c.length;
      // Keep reading and dropping the rest, so the 413 reply still reaches the page
      if (size > limit) return reject(Object.assign(new Error('request too large'), { status: 413 }));
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function saveSettings(req, res) {
  // Requiring JSON also means another site's page can't send this without a CORS preflight, which is never granted
  if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) return send(res, 415, JSON.stringify({ error: 'expected application/json' }));
  let patch;
  try {
    patch = JSON.parse(await readBody(req, 512 * 1024));
  } catch (e) {
    return send(res, e.status || 400, JSON.stringify({ error: e.status ? e.message : 'invalid JSON' }));
  }
  try {
    send(res, 200, JSON.stringify(settings.update(patch)));
  } catch (e) {
    if (!(e instanceof SettingsError)) console.error('Saving settings failed:', e.message);
    send(res, e instanceof SettingsError ? 400 : 500, JSON.stringify({ error: e.message }));
  }
}

const server = http.createServer((req, res) => {
  if (!ALLOWED_HOSTS.has(req.headers.host)) return send(res, 403, 'forbidden', 'text/plain');
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;

  if (p === '/api/model') {
    if (!state.model) return send(res, 503, JSON.stringify({ error: state.error || 'not loaded' }));
    return send(res, 200, JSON.stringify(state.model));
  }
  if (p === '/api/settings') {
    if (req.method === 'GET') return send(res, 200, JSON.stringify(settings.all()));
    if (allowChange(req, res)) saveSettings(req, res);
    return;
  }
  if (p === '/api/reload') {
    if (!allowChange(req, res)) return;
    reload('manual', url.searchParams.has('db'));
    return send(res, 200, JSON.stringify({ ok: !state.error, error: state.error }));
  }
  if (p === '/api/item') {
    if (!state.model || !db) return send(res, 503, JSON.stringify({ error: 'not loaded' }));
    const un = (url.searchParams.get('un') || '').replace(/#set$/, '');
    const d = itemDetails(db, state.model, un, detailCache);
    return d ? send(res, 200, JSON.stringify(d)) : send(res, 404, JSON.stringify({ error: 'unknown item' }));
  }
  if (p === '/api/catalog') {
    if (!state.model || !db) return send(res, 503, JSON.stringify({ error: 'not loaded' }));
    return send(res, 200, JSON.stringify(searchItems(db, state.model, url.searchParams.get('q'))));
  }
  if (p === '/api/wiki') {
    if (args.includes('--no-wiki')) return send(res, 404, JSON.stringify({ error: 'wiki lookups disabled' }));
    if (!db) return send(res, 503, JSON.stringify({ error: 'not loaded' }));
    const page = pageFor(db, (url.searchParams.get('un') || '').replace(/#set$/, ''));
    if (!page) return send(res, 404, JSON.stringify({ error: 'no wiki page known' }));
    wiki.acquisition(page)
      .then(w => send(res, 200, JSON.stringify(w)))
      .catch(e => send(res, 502, JSON.stringify({ error: e.message })));
    return;
  }
  if (p === '/api/sell') {
    return send(res, 200, JSON.stringify({
      disabled: NO_MARKET, status: market.status(), rows: market.indexAt ? sell.recommend(sellCands, market) : [],
    }));
  }
  // Clearing marketReady lets loadIndex fetch a new item list once its 24 h cache is stale
  if (p === '/api/sell/refresh') {
    if (!allowChange(req, res)) return;
    marketReady = null;
    refreshMarket(true);
    return send(res, 200, '{"ok":true}');
  }
  if (p === '/api/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    res.write('retry: 3000\n\n');
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return;
  }
  if (p === '/api/export') {
    const which = url.searchParams.get('file') === 'deltas' ? 'deltas' : 'lastData';
    let text = state.raw[which];
    if (!text) return send(res, 404, JSON.stringify({ error: 'not available' }));
    const obj = JSON.parse(text);
    if (which === 'lastData' && typeof obj.InventoryJson === 'string') obj.InventoryJson = JSON.parse(obj.InventoryJson);
    return send(res, 200, JSON.stringify(obj, null, 2), 'application/json; charset=utf-8',
      { 'Content-Disposition': `attachment; filename="${which}.decrypted.json"` });
  }

  const imgMatch = p.match(/^\/aleca-img\/([\w-]+\.png)$/);
  const file = imgMatch
    ? path.join(ALECA_DIR, 'cachedData', 'custom', 'img', imgMatch[1])
    : path.normalize(path.join(PUBLIC, p === '/' ? 'index.html' : p));
  if (!imgMatch && !file.startsWith(PUBLIC)) return send(res, 403, 'forbidden', 'text/plain');
  fs.readFile(file, (err, buf) => {
    if (err) return send(res, 404, 'not found', 'text/plain');
    send(res, 200, buf, MIME[path.extname(file)] || 'application/octet-stream');
  });
});

console.log('AlecaFrame folder:', ALECA_DIR);
console.log('Settings and caches:', DATA);
reload('startup');
server.listen(PORT, '127.0.0.1', () => {
  const u = `http://127.0.0.1:${PORT}/`;
  console.log('AlecaLocal running at', u);
  if (!args.includes('--no-open')) exec(process.platform === 'win32' ? `start "" "${u}"` : `xdg-open ${u}`);
});
