'use strict';
// Run with: node --test
const test = require('node:test');
const assert = require('node:assert');
const { sanitize } = require('./lib/wiki');
const sell = require('./lib/sell');

test('sanitize drops scripts, event handlers and non-wiki links', () => {
  const out = sanitize('<img src=x onerror=alert(1)><script>alert(2)</script><a href="javascript:alert(3)">x</a>'
    + '<p onclick="alert(4)">ok</p><a href="/w/Gauss">Gauss</a>');
  assert.doesNotMatch(out, /onerror|onclick|<script|javascript:/i);
  assert.match(out, /<p>ok<\/p>/);
  assert.match(out, /<a href="https:\/\/wiki\.warframe\.com\/w\/Gauss" target="_blank" rel="noopener">Gauss<\/a>/);
});

// Minimal model and market: one prime part on the market, nothing else
const market = { lookup: un => (un.startsWith('P/') || un.startsWith('A/') ? { slug: un, name: un, tags: [], maxRank: 5 } : null) };
const model = prime => ({
  primes: [{ uniqueName: 'Prime', name: 'Prime', ownedItem: 0, mastered: false, ...prime,
    components: [{ tradeUniqueName: 'P/Barrel', name: 'Barrel', owned: 3, tradable: 3, need: 2, ducats: 15 }] }],
  mods: [], relics: [], mastery: [], inventory: [],
});
const part = cands => cands.find(c => c.uniqueName === 'P/Barrel');

test('keeps the parts needed to build an unbuilt prime', () => {
  const p = part(sell.candidates(model({}), market));
  assert.strictEqual(p.keep, 2);
  assert.strictEqual(p.excess, 1);
});

test('keeps no parts once the prime is mastered', () => {
  const p = part(sell.candidates(model({ mastered: true }), market));
  assert.strictEqual(p.keep, 0);
  assert.strictEqual(p.excess, 3);
});

test('keeps enough arcane copies for one max rank', () => {
  const m = { primes: [], relics: [], mastery: [], inventory: [],
    mods: [{ uniqueName: 'A/Energize', isArcane: true, maxRank: 5, unranked: 25, ranked: [] }] };
  const a = sell.candidates(m, market)[0];
  assert.strictEqual(a.keep, 21); // 1 + 2 + ... + 6 copies for rank 5
  assert.strictEqual(a.excess, 4);
});

test('item search finds unowned items and lists owned ones first', () => {
  const { searchItems } = require('./lib/catalog');
  const items = new Map([
    ['M/Moonflesh', { uniqueName: 'M/Moonflesh', _file: 'Misc' }],
    ['M/Moonstone', { uniqueName: 'M/Moonstone', _file: 'Resources' }],
    ['S/MoonSkin', { uniqueName: 'S/MoonSkin', _file: 'Skins' }],
  ]);
  const names = { 'M/Moonflesh': 'Moonflesh', 'M/Moonstone': 'Moonstone', 'S/MoonSkin': 'Moon Skin' };
  const db = { items, name: un => names[un], image: () => null };
  const m = { inventory: [{ uniqueName: 'M/Moonstone', name: 'Moonstone', count: 7, image: null }], relics: [] };
  const out = searchItems(db, m, 'MOON');
  assert.deepStrictEqual(out.map(x => [x.name, x.owned]), [['Moonstone', 7], ['Moonflesh', 0]]);
});

test('price run retries 429s and network errors without reporting a failure', async () => {
  const fs = require('fs'), os = require('os'), path = require('path');
  const { Market } = require('./lib/market');
  const m = new Market(fs.mkdtempSync(path.join(os.tmpdir(), 'wfm-')));
  const replies = [
    () => ({ ok: false, status: 429 }),
    () => { throw new TypeError('fetch failed'); },
    () => ({ ok: true, json: async () => ({ data: { sell: [{ platinum: 10 }], buy: [] } }) }),
    () => ({ ok: true, json: async () => ({ payload: {} }) }),
  ];
  const realFetch = global.fetch;
  global.fetch = async () => replies.shift()();
  try {
    m.queue.push({ k: 'x||', slug: 'x' });
    m.queued.add('x||');
    await m.run();
  } finally {
    global.fetch = realFetch;
  }
  assert.deepStrictEqual([m.done, m.failed, m.error], [1, 0, null]);
  assert.strictEqual(m.prices['x||'].sell, 10);
});

test('settings: starts empty, saves known keys, and rejects anything else', () => {
  const fs = require('fs'), os = require('os'), path = require('path');
  const { Settings, SettingsError } = require('./lib/settings');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'settings-')), 'sub', 'settings.json');
  const s = new Settings(file);
  assert.deepStrictEqual(s.all(), {});
  s.update({ widgets: [{ un: 'M/Moonflesh', name: 'Moonflesh', goal: 50 }], images: false });
  s.update({ filters: { relics: { era: 'Lith' } } });
  const saved = { widgets: [{ un: 'M/Moonflesh', name: 'Moonflesh', goal: 50 }], images: false, filters: { relics: { era: 'Lith' } } };
  assert.deepStrictEqual(new Settings(file).all(), saved); // read back from disk
  assert.throws(() => s.update({ theme: 'dark' }), SettingsError);
  assert.throws(() => s.update({ images: 'yes' }), SettingsError);
  assert.throws(() => s.update({ widgets: [{ name: 'no uniqueName' }] }), SettingsError);
  assert.throws(() => s.update([1, 2]), SettingsError);
  assert.deepStrictEqual(new Settings(file).all(), saved); // rejected updates change nothing
  assert.deepStrictEqual(fs.readdirSync(path.dirname(file)), ['settings.json']); // no temp files left behind
});

test('settings: a corrupt file is set aside, not overwritten', () => {
  const fs = require('fs'), os = require('os'), path = require('path');
  const { Settings } = require('./lib/settings');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'settings-'));
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, '{"widgets": [');
  const warn = console.warn;
  console.warn = () => {};
  try {
    assert.deepStrictEqual(new Settings(file).all(), {});
  } finally {
    console.warn = warn;
  }
  const backups = fs.readdirSync(dir).filter(f => f.startsWith('settings.corrupt-'));
  assert.strictEqual(backups.length, 1);
  assert.strictEqual(fs.readFileSync(path.join(dir, backups[0]), 'utf8'), '{"widgets": [');
});

test('server: settings endpoints, and refusal of cross-site changes', async t => {
  const fs = require('fs'), os = require('os'), path = require('path'), http = require('http'), net = require('net');
  const { spawn } = require('child_process');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'alecalocal-'));
  const dataDir = path.join(tmp, 'data');
  const port = await new Promise(resolve => {
    const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
  // An empty AlecaFrame folder: loading the inventory fails, which the settings don't depend on
  const child = spawn(process.execPath, [path.join(__dirname, 'server.js'), '--port', String(port), '--dir', path.join(tmp, 'aleca'),
    '--data', dataDir, '--no-open', '--no-market', '--no-wiki'], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => child.kill());
  await new Promise((resolve, reject) => {
    let out = '';
    child.stdout.on('data', d => { out += d; if (out.includes('AlecaLocal running at')) resolve(); });
    child.on('exit', code => reject(new Error(`server exited with code ${code}: ${out}`)));
    setTimeout(() => reject(new Error('server did not start: ' + out)), 15000);
  });

  const request = (method, p, { headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers: { Host: `127.0.0.1:${port}`, ...headers } }, res => {
      let text = '';
      res.on('data', d => { text += d; });
      res.on('end', () => resolve({ status: res.statusCode, body: text }));
    });
    req.on('error', reject);
    req.end(body);
  });
  const json = { 'Content-Type': 'application/json' };
  const own = { ...json, Origin: `http://127.0.0.1:${port}`, 'Sec-Fetch-Site': 'same-origin' };
  const settingsFile = path.join(dataDir, 'settings.json');

  assert.deepStrictEqual(JSON.parse((await request('GET', '/api/settings')).body), {});

  const saved = await request('POST', '/api/settings', { headers: own, body: JSON.stringify({ images: false }) });
  assert.strictEqual(saved.status, 200);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(settingsFile, 'utf8')), { images: false });
  // The same settings whichever address the page was opened on
  const viaLocalhost = await request('GET', '/api/settings', { headers: { Host: `localhost:${port}` } });
  assert.deepStrictEqual(JSON.parse(viaLocalhost.body), { images: false });

  const refused = [
    ['another site', { ...json, Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' }, 403],
    ['a cross-site request without Origin', { ...json, 'Sec-Fetch-Site': 'cross-site' }, 403],
    ['a plain form post', { 'Content-Type': 'text/plain' }, 415],
    ['an unknown setting', own, 400, JSON.stringify({ theme: 'dark' })],
    ['broken JSON', own, 400, '{'],
  ];
  for (const [what, headers, status, body = JSON.stringify({ images: true })] of refused) {
    assert.strictEqual((await request('POST', '/api/settings', { headers, body })).status, status, what);
  }
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(settingsFile, 'utf8')), { images: false }, 'refused requests change nothing');

  // The other endpoints that change something are POST-only and same-origin too
  for (const p of ['/api/reload', '/api/sell/refresh']) {
    assert.strictEqual((await request('GET', p)).status, 405, p);
    assert.strictEqual((await request('POST', p, { headers: { Origin: 'https://evil.example' } })).status, 403, p);
  }
  assert.strictEqual((await request('POST', '/api/sell/refresh', { headers: own })).status, 200);
  assert.strictEqual((await request('GET', '/api/settings', { headers: { Host: 'evil.example' } })).status, 403);
});
