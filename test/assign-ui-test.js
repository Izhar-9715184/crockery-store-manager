'use strict';
/** Settings > Google backup card: every state, with a scripted stand-in for the program's cloud functions.
 *   node test/cloud-ui-test.js [screenshot-folder] */
const path = require('path');
const fs = require('fs');
const os = require('os');
const assert = require('node:assert/strict');
const { chromium } = require(process.env.PLAYWRIGHT_PATH || '/home/claude/.npm-global/lib/node_modules/playwright');
const { Store } = require('../src/core/db');
const { createService } = require('../src/core/service');

const shots = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'shots-'));
fs.mkdirSync(shots, { recursive: true });

(async () => {
  const store = new Store(fs.mkdtempSync(path.join(os.tmpdir(), 'crockery-cu-')));
  const svc = createService(store);
  const sup = svc.addSupplierKarz({ name: 'Alif Khan Imran Thermos', amount: 38450 });
  const assigned = [];
  const shot = (n) => page.screenshot({ path: path.join(shots, n + '.png') });
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1300, height: 1500 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.exposeFunction('__rpc', (name, args) => { try { return { ok: true, data: svc[name](...args) }; } catch (e) { return { ok: false, error: e.message }; } });
  await page.exposeFunction('__sysInfo', () => ({ version: '1.2.3', packaged: false, update: { status: 'idle' }, db: svc.dbInfo() }));
  await page.exposeFunction('__assign', (n, id) => { assigned.push([n, id]); return {}; });
  await page.addInitScript(() => {
    window.api = { call: async (n, ...a) => { const r = await window.__rpc(n, a); if (!r.ok) throw new Error(r.error); return r.data; } };
    window.sys = { info: () => window.__sysInfo(), checkUpdate: async () => ({ status: 'dev' }), installUpdate: async () => true, onUpdateStatus: () => {},
      mobileStatus: async () => ({ config: { enabled: false, port: 8765, hasPin: false }, running: false }),
      stockSyncAssign: (n, id) => window.__assign(n, id),
      stockSyncStatus: async () => ({ state: 'error', lastOk: '2026-12-17T10:00:00', lastError: '', link: 'https://x/#sync=a.b&key=c', products: 3, waiting: 0, udhar: true, tokenExpires: null, tokenDaysLeft: null,
        billErrors: [{ name: 'sp-sp-lost01.json', kind: 'sp', id: 'sp-lost01', error: 'Wholesaler "Alif old spelling" was not found', customer: 'Alif old spelling (paid to wholesaler)', total: 7000 },
                     { name: 'bill-x.json', kind: 'bill', id: 'x', error: 'not enough stock', customer: 'Ali', total: 100 }] }),
      folderStatus: async () => ({ state: 'off' }), cloudStatus: async () => ({ configured: false, state: 'unconfigured' }) };
  });
  await page.goto('file://' + path.resolve(__dirname, '../src/renderer/index.html'));
  await page.waitForFunction(() => window.__appReady === true);
  await page.click('#nav .nav-item:has-text("Settings")');
  await page.waitForSelector('select[data-who]');
  assert.equal(await page.locator('select[data-who] option').count(), 2, 'the wholesaler list is filled');
  assert.equal(await page.locator('select[data-who]').count(), 1, 'a bill error has no assign box');
  await page.click('[data-assign]');
  assert.match(await page.textContent('#toasts'), /Choose the person first/);
  await page.selectOption('select[data-who]', { label: 'Alif Khan Imran Thermos' });
  await page.click('[data-assign]');
  await page.waitForTimeout(300);
  assert.equal(assigned.length, 1); assert.equal(assigned[0][0], 'sp-sp-lost01.json'); assert.equal(Number(assigned[0][1]), sup.id);
  await shot('s1-assign');
  await browser.close();
  assert.deepEqual(errors.filter((e) => !/Failed to load resource/.test(e)), []);
  console.log('ASSIGN UI TEST OK');
})().catch((e) => { console.error(e); process.exit(1); });
