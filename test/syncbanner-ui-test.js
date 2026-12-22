'use strict';
const path = require('path'), fs = require('fs'), os = require('os'), assert = require('node:assert/strict');
const { chromium } = require(process.env.PLAYWRIGHT_PATH || '/home/claude/.npm-global/lib/node_modules/playwright');
const { Store } = require('../src/core/db'); const { createService } = require('../src/core/service');
(async () => {
  const svc = createService(new Store(fs.mkdtempSync(path.join(os.tmpdir(), 'sb-'))));
  const b = await chromium.launch(); const p = await b.newPage({ viewport: { width: 1332, height: 705 } });
  const errs = []; p.on('pageerror', (e) => errs.push(e.message));
  await p.exposeFunction('__rpc', (n, a) => { try { return { ok: true, data: svc[n](...a) }; } catch (e) { return { ok: false, error: e.message }; } });
  await p.addInitScript(() => {
    window.api = { call: async (n, ...a) => { const r = await window.__rpc(n, a); if (!r.ok) throw new Error(r.error); return r.data; } };
    window.sys = { info: async () => ({ version: '1.2.2', packaged: false, update: { status: 'idle' }, db: {} }), checkUpdate: async () => ({ status: 'dev' }), mobileStatus: async () => ({}), readStyles: async () => '', saveFile: async () => 'x', onUpdateStatus: () => {},
      stockSyncStatus: async () => window.__sync, folderStatus: async () => ({ state: 'off' }), cloudStatus: async () => ({ configured: false }), installUpdate: async () => true };
    window.__sync = { state: 'error', lastError: 'GitHub did not accept this token.', tokenDaysLeft: null };
  });
  await p.goto('file://' + path.resolve(__dirname, '../src/renderer/index.html'));
  await p.waitForFunction(() => window.__appReady === true);
  await p.waitForSelector('#banners .banner.warn');
  assert.match(await p.textContent('#banners'), /not getting new stock.*did not accept/);
  await p.screenshot({ path: '/tmp/sync-banner.png' });
  await p.click('#banners .banner button');
  await p.waitForTimeout(400);
  assert.equal(await p.evaluate(() => App.current), 'settings');
  // key about to end
  await p.evaluate(() => { window.__sync = { state: 'ok', tokenDaysLeft: 3 }; });
  await p.waitForFunction(() => /ends in/.test(document.getElementById('banners').textContent), null, { timeout: 35000 });
  await b.close(); assert.deepEqual(errs, []);
  console.log('SYNC BANNER TEST OK');
})().catch((e) => { console.error(e); process.exit(1); });
