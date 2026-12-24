'use strict';
// Stock online for the phone: locked copy in a (fake) GitHub Gist.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { Store } = require('../src/core/db');
const { createService } = require('../src/core/service');
const { StockSync } = require('../src/cloud/stocksync');
const StockCrypto = require('../docs/stockcrypto.js');

function fakeGithub() {
  const gists = {};
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const send = (code, o) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
      if (req.headers.authorization !== 'Bearer ghp_goodtoken_goodtoken_1234') return send(401, {});
      if (req.method === 'POST' && req.url === '/gists') { const id = 'a'.repeat(32); gists[id] = JSON.parse(body).files; return send(201, { id }); }
      const m = /^\/gists\/(\w+)$/.exec(req.url);
      if (req.method === 'GET' && m && gists[m[1]]) return send(200, { id: m[1], files: gists[m[1]] });
      if (req.method === 'PATCH' && m && gists[m[1]]) {
        for (const [k, v] of Object.entries(JSON.parse(body).files)) { if (v === null) delete gists[m[1]][k]; else gists[m[1]][k] = v; }
        srv.patches = (srv.patches || 0) + 1; return send(200, { id: m[1] });
      }
      send(404, {});
    });
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, gists, api: `http://127.0.0.1:${srv.address().port}` })));
}
const setup = (api) => {
  const store = new Store(fs.mkdtempSync(path.join(os.tmpdir(), 'crockery-ss-')));
  const service = createService(store);
  service.saveProduct({ name: 'Plate', cost_price: 100, sale_price: 150, stock: 7 });
  const ss = new StockSync({ service, store, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'crockery-ssd-')), api });
  return { store, service, ss };
};

test('crypto: round trip, wrong passphrase refused', async () => {
  const t = await StockCrypto.encrypt({ a: 'اردو', n: 5 }, 'secret1');
  assert.deepEqual(await StockCrypto.decrypt(t, 'secret1'), { a: 'اردو', n: 5 });
  await assert.rejects(StockCrypto.decrypt(t, 'secret2'), /Wrong passphrase/);
  assert.ok(!t.includes('اردو'));
});

test('connect makes a locked gist with stock only; changes are pushed; nothing changed = nothing sent', async () => {
  const { srv, gists, api } = await fakeGithub();
  const { store, service, ss } = setup(api);
  try {
    await assert.rejects(ss.connect('ghp_wrongtoken_wrongtoken_99'), /did not accept/);
    assert.equal(ss.status().state, 'off');
    const st = await ss.connect('ghp_goodtoken_goodtoken_1234');
    assert.equal(st.state, 'ok');
    assert.match(st.link, /#sync=a{32}\.[a-z2-9]{10}&key=/);
    const raw = gists['a'.repeat(32)]['stock.json'].content;
    assert.ok(!raw.includes('Plate'), 'online copy is locked');
    const pass = st.link.split('#sync=')[1].split('&')[0].split('.')[1];
    let obj = await StockCrypto.decrypt(raw, pass);
    assert.equal(obj.items[0].q, 7);
    assert.ok(obj.ts);
    await ss.push();                                    // unchanged
    assert.equal(srv.patches || 0, 0);
    const p = service.listProducts({})[0];
    service.stockIn({ product_id: p.id, qty: 3, cost_price: 100 });
    assert.equal(ss.dirty(), true);
    await ss.push();
    obj = await StockCrypto.decrypt(gists['a'.repeat(32)]['stock.json'].content, pass);
    assert.equal(obj.items[0].q, 10);
    assert.equal(ss.dirty(), false);
    // settings are remembered after a restart
    const again = new StockSync({ service, store, dir: path.dirname(ss.file), api });
    assert.equal(again.status().state, 'ok');
    assert.equal(ss.stop().state, 'off');
  } finally { srv.close(); store.close(); }
});

test('no internet: error is shown, program keeps working, retried later', async () => {
  const { srv, api } = await fakeGithub();
  const { store, service, ss } = setup(api);
  try {
    await ss.connect('ghp_goodtoken_goodtoken_1234');
    srv.close();
    const p = service.listProducts({})[0];
    service.stockIn({ product_id: p.id, qty: 1, cost_price: 100 });
    const st = await ss.push();
    assert.equal(st.state, 'error');
    assert.match(st.lastError, /internet/);
    assert.equal(ss.dirty(), true);                     // will be retried
  } finally { store.close(); }
});

test('phone purchase arrives online: exact names are added at once, odd names wait for review', async () => {
  const { srv, gists, api } = await fakeGithub();
  const { store, service, ss } = setup(api);
  try {
    const st = await ss.connect('ghp_goodtoken_goodtoken_1234');
    assert.match(st.link, /&key=ghp_goodtoken_goodtoken_1234$/);
    const pass = st.link.split('#sync=')[1].split('&')[0].split('.')[1];
    const gid = 'a'.repeat(32);
    gists[gid]['maal-b-good1.json'] = { content: await StockCrypto.encrypt({ v: 1, id: 'b-good1', date: '2026-10-28', supplier: 'Rafiq', lines: [{ n: 'plate', q: 5, c: 110 }] }, pass) };
    gists[gid]['maal-b-odd01.json'] = { content: await StockCrypto.encrypt({ v: 1, id: 'b-odd01', date: '2026-10-28', supplier: 'Rafiq', lines: [{ n: 'Plat typo', q: 2, c: 10 }] }, pass) };
    await ss.poll();
    assert.equal(service.listProducts({})[0].stock, 12);                  // 7 + 5
    assert.ok(!gists[gid]['maal-b-good1.json'], 'handled file removed');
    assert.ok(gists[gid]['maal-b-odd01.json'], 'unclear list stays');
    assert.equal(ss.status().waiting, 1);
    assert.equal(ss.waitingList()[0].id, 'b-odd01');
    // the snapshot tells the phone which lists are already counted, and has the new stock
    const obj = await StockCrypto.decrypt(gists[gid]['stock.json'].content, pass);
    assert.equal(obj.items[0].q, 12);
    assert.ok(obj.imported.includes('b-good1'));
    // same list sent twice -> never added twice
    gists[gid]['maal-b-good1.json'] = { content: await StockCrypto.encrypt({ v: 1, id: 'b-good1', date: '2026-10-28', lines: [{ n: 'plate', q: 5, c: 110 }] }, pass) };
    await ss.poll();
    assert.equal(service.listProducts({})[0].stock, 12);
    assert.ok(!gists[gid]['maal-b-good1.json']);
    // owner reviews the odd list at the laptop -> next poll clears it
    service.applyPurchaseImport({ text: ss.waitingList()[0].text, decisions: [{ action: 'new', sale_price: 20 }] });
    await ss.poll();
    assert.equal(ss.status().waiting, 0);
    assert.ok(!gists[gid]['maal-b-odd01.json']);
  } finally { srv.close(); store.close(); }
});

test('phone bill arrives online: made at once, never twice; a bill that cannot be made stays visible', async () => {
  const { srv, gists, api } = await fakeGithub();
  const { store, service, ss } = setup(api);
  try {
    const st = await ss.connect('ghp_goodtoken_goodtoken_1234');
    const pass = st.link.split('#sync=')[1].split('&')[0].split('.')[1];
    const gid = 'a'.repeat(32);
    const prod = service.listProducts({})[0];
    const cust = service.saveCustomer({ name: 'Ali' });
    const good = { v: 1, id: 'bill-b-good1', date: '2026-11-02', cid: cust.id, cn: 'Ali', paid: 0, lines: [{ p: prod.id, n: 'Plate', q: 3, pr: 150 }] };
    const bad = { v: 1, id: 'bill-b-bad01', date: '2026-11-02', cid: cust.id, cn: 'Ali', paid: 0, lines: [{ p: prod.id, n: 'Plate', q: 500, pr: 150 }] };
    gists[gid]['bill-b-good1.json'] = { content: await StockCrypto.encrypt(good, pass) };
    gists[gid]['bill-b-bad01.json'] = { content: await StockCrypto.encrypt(bad, pass) };
    await ss.poll();
    assert.equal(service.listProducts({})[0].stock, 4);                       // 7 - 3
    assert.equal(service.getCustomer(cust.id).balance, 450);
    assert.ok(!gists[gid]['bill-b-good1.json']);
    assert.ok(gists[gid]['bill-b-bad01.json']);
    assert.equal(ss.status().billErrors.length, 1);
    assert.match(ss.status().billErrors[0].error, /Not enough stock/);
    const snap = await StockCrypto.decrypt(gists[gid]['stock.json'].content, pass);
    assert.ok(snap.billsDone.includes('bill-b-good1'));
    assert.ok(snap.custAll.find((c) => c.n === 'Ali' && c.b === 450));
    assert.equal(snap.items[0].i, prod.id);
    await ss.poll();                                                          // retried, still not made, still only once
    assert.equal(service.listProducts({})[0].stock, 4);
    await ss.dismissBill('bill-b-bad01.json');
    assert.ok(!gists[gid]['bill-b-bad01.json']);
    assert.equal(ss.status().billErrors.length, 0);
  } finally { srv.close(); store.close(); }
});

test('payment taken on the phone: added to the ledger once, shown as counted, bad one stays visible', async () => {
  const { srv, gists, api } = await fakeGithub();
  const { store, service, ss } = setup(api);
  try {
    const st = await ss.connect('ghp_goodtoken_goodtoken_1234');
    const pass = st.link.split('#sync=')[1].split('&')[0].split('.')[1];
    const gid = 'a'.repeat(32);
    service.addOldBalance({ name: 'Ali', amount: 1000 });
    const ok = { v: 1, id: 'py-ok0001', date: '2026-11-05', cn: 'ali', amount: 400, method: 'cash', note: 'at the gate' };
    const bad = { v: 1, id: 'py-bad001', date: '2026-11-05', cn: 'Nobody', amount: 50, method: 'cash' };
    gists[gid]['pay-py-ok0001.json'] = { content: await StockCrypto.encrypt(ok, pass) };
    gists[gid]['pay-py-bad001.json'] = { content: await StockCrypto.encrypt(bad, pass) };
    await ss.poll();
    assert.equal(service.listCustomers({}).find((c) => c.name === 'Ali').balance, 600);
    assert.ok(!gists[gid]['pay-py-ok0001.json']);
    assert.ok(gists[gid]['pay-py-bad001.json']);
    assert.match(ss.status().billErrors[0].error, /not found/);
    const snap = await StockCrypto.decrypt(gists[gid]['stock.json'].content, pass);
    assert.ok(snap.paysDone.includes('py-ok0001'));
    assert.equal(snap.cust.find((c) => c.n === 'Ali').b, 600);
    gists[gid]['pay-py-ok0001.json'] = { content: await StockCrypto.encrypt(ok, pass) };   // sent twice
    await ss.poll();
    assert.equal(service.listCustomers({}).find((c) => c.name === 'Ali').balance, 600);
    await ss.dismissBill('pay-py-bad001.json');
    assert.equal(ss.status().billErrors.length, 0);
  } finally { srv.close(); store.close(); }
});

test('payment to a wholesaler made on the phone: counted once', async () => {
  const { srv, gists, api } = await fakeGithub();
  const { store, service, ss } = setup(api);
  try {
    const st = await ss.connect('ghp_goodtoken_goodtoken_1234');
    const pass = st.link.split('#sync=')[1].split('&')[0].split('.')[1];
    const gid = 'a'.repeat(32);
    service.addSupplierKarz({ name: 'Rafiq Traders', amount: 5000 });
    const ok = { v: 1, id: 'sp-ok0001', date: '2026-11-05', sn: 'rafiq traders', amount: 2000, method: 'cash', note: '' };
    gists[gid]['sp-sp-ok0001.json'] = { content: await StockCrypto.encrypt(ok, pass) };
    gists[gid]['sp-sp-bad001.json'] = { content: await StockCrypto.encrypt({ ...ok, id: 'sp-bad001', sn: 'Nobody' }, pass) };
    await ss.poll();
    assert.equal(service.listSuppliers({})[0].balance, 3000);
    assert.ok(!gists[gid]['sp-sp-ok0001.json']);
    assert.match(ss.status().billErrors[0].error, /not found/);
    const snap = await StockCrypto.decrypt(gists[gid]['stock.json'].content, pass);
    assert.ok(snap.spaysDone.includes('sp-ok0001'));
    assert.equal(snap.karz[0].b, 3000);
    gists[gid]['sp-sp-ok0001.json'] = { content: await StockCrypto.encrypt(ok, pass) };
    await ss.poll();
    assert.equal(service.listSuppliers({})[0].balance, 3000);
  } finally { srv.close(); store.close(); }
});

test('key: a failed connect never wipes a working connection; replaceToken keeps the link and the phone can read the new key', async () => {
  const { srv, gists, api } = await fakeGithub();
  const { ss } = setup(api);
  try {
    const st = await ss.connect('ghp_goodtoken_goodtoken_1234');
    const link = st.link;
    // trying a wrong token must leave everything as it was (even after a save to disk)
    await assert.rejects(ss.connect('ghp_wrongtoken_wrongtoken_99'));
    ss._save();
    assert.equal(ss.status().state, 'ok');
    assert.equal(ss.status().link, link);
    // renew: a bad token is refused and changes nothing
    await assert.rejects(ss.replaceToken('ghp_wrongtoken_wrongtoken_99'), /did not accept/);
    assert.equal(ss.s.token, 'ghp_goodtoken_goodtoken_1234');
    // the locked copy carries the current key, so a phone with an old link gets the new one by itself
    const pass = link.split('#sync=')[1].split('&')[0].split('.')[1];
    const snap = await StockCrypto.decrypt(gists['a'.repeat(32)]['stock.json'].content, pass);
    assert.equal(snap.key, 'ghp_goodtoken_goodtoken_1234');
    // the saved file keeps the connection across a restart
    const again = new (require('../src/cloud/stocksync').StockSync)({ service: ss.service, store: ss.store, dir: path.dirname(ss.file), api });
    assert.equal(again.status().link, link);
  } finally { srv.close(); }
});

test('key: expiry date from the GitHub header is reported', async () => {
  const { srv, api } = await fakeGithub();
  const { ss } = setup(api);
  try {
    await ss.connect('ghp_goodtoken_goodtoken_1234');
    ss.s.tokenExp = new Date(Date.now() + 5 * 86400000).toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
    const st = ss.status();
    assert.ok(st.tokenDaysLeft >= 4 && st.tokenDaysLeft <= 6, 'days left: ' + st.tokenDaysLeft);
  } finally { srv.close(); }
});

test('alive + problems: heartbeat refreshes the time, an ended key is shown even when nothing needs sending', async () => {
  const { srv, gists, api } = await fakeGithub();
  const { ss } = setup(api);
  try {
    await ss.connect('ghp_goodtoken_goodtoken_1234');
    const pass = ss.status().link.split('#sync=')[1].split('&')[0].split('.')[1];
    const tsOf = async () => (await StockCrypto.decrypt(gists['a'.repeat(32)]['stock.json'].content, pass)).ts;
    const t1 = await tsOf();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(ss.heartbeatDue(), false, 'not due right after sending');
    ss.heartbeatMs = 1;
    assert.equal(ss.heartbeatDue(), true);
    await ss.push({ force: ss.heartbeatDue() });          // nothing changed, but the time is renewed
    assert.notEqual(await tsOf(), t1);
    // the key ends while nothing is waiting to be sent
    ss.s.token = 'ghp_expiredtoken_expiredtoken_0';
    await ss.poll();
    assert.equal(ss.status().state, 'error');
    assert.match(ss.status().lastError, /did not accept/);
    // and it clears itself once a good key is in
    ss.s.token = 'ghp_goodtoken_goodtoken_1234';
    await ss.poll();
    assert.equal(ss.status().state, 'ok');
  } finally { srv.close(); }
});

test('wholesaler payment: found by number after a rename; a payment that cannot find its person can be given to the right one', async () => {
  const { srv, gists, api } = await fakeGithub();
  const { store, service, ss } = setup(api);
  try {
    const st = await ss.connect('ghp_goodtoken_goodtoken_1234');
    const pass = st.link.split('#sync=')[1].split('&')[0].split('.')[1];
    const gid = 'a'.repeat(32);
    const sup = service.addSupplierKarz({ name: 'Alif Imarn Thermos', amount: 38450, date: '2026-12-20' });
    await ss.push({ force: true });
    const snap = await StockCrypto.decrypt(gists[gid]['stock.json'].content, pass);
    assert.equal(snap.karz[0].i, sup.id, 'the phone list carries the wholesaler number');
    // the phone paid him while the laptop name was different (typo fixed later)
    service.saveSupplier({ id: sup.id, name: 'Alif Khan Imran Thermos', phone: '' });
    gists[gid]['sp-sp-byid01.json'] = { content: await StockCrypto.encrypt({ v: 1, id: 'sp-byid01', date: '2026-12-19', sn: 'Alif Imarn Thermos', si: sup.id, amount: 8000, method: 'cash' }, pass) };
    gists[gid]['sp-sp-lost01.json'] = { content: await StockCrypto.encrypt({ v: 1, id: 'sp-lost01', date: '2026-12-19', sn: 'Alif old spelling', amount: 7000, method: 'cash' }, pass) };
    await ss.poll();
    assert.equal(service.getSupplier(sup.id).balance, 30450, 'found by number');
    assert.ok(!gists[gid]['sp-sp-byid01.json']);
    const err = ss.status().billErrors.find((e) => e.kind === 'sp');
    assert.ok(err && /not found/.test(err.error), 'the other one is listed with the reason');
    // the owner picks the wholesaler
    await ss.assignPayment(err.name, sup.id);
    assert.equal(service.getSupplier(sup.id).balance, 23450);
    assert.equal(ss.status().billErrors.length, 0);
    assert.ok(!gists[gid]['sp-sp-lost01.json'], 'removed from the shared copy');
    await ss.assignPayment(err.name, sup.id).then(() => assert.fail('only once'), () => {});
    assert.equal(service.getSupplier(sup.id).balance, 23450, 'never counted twice');
  } finally { srv.close(); store.close(); }
});
