'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const { Store } = require('../src/core/db');
const { createService } = require('../src/core/service');

const gp = (S, id) => S.listProducts({ limit: 999 }).find((p) => p.id === id);
const mk = () => createService(new Store(fs.mkdtempSync(path.join(os.tmpdir(), 'crockery-ret-'))));

test('return inside an edited bill: stock comes back, amount comes off, udhar shrinks, bill remembers it', () => {
  const S = mk();
  const glass = S.saveProduct({ name: 'Glass', cost_price: 120, sale_price: 200, stock: 10 });
  const jug = S.saveProduct({ name: 'Jug', cost_price: 200, sale_price: 300, stock: 10 });
  const ali = S.saveCustomer({ name: 'Ali' });
  const sale = S.createSale({ customer_id: ali.id, items: [{ product_id: glass.id, qty: 2, price: 200 }, { product_id: jug.id, qty: 4, price: 300 }], paid: 1000 });
  assert.equal(sale.total, 1600); assert.equal(sale.due, 600);
  assert.equal(gp(S, jug.id).stock, 6);
  // customer brings back 1 jug
  const e = S.updateSale(sale.id, { customer_id: ali.id, paid: 1000, items: [{ product_id: glass.id, qty: 2, price: 200 }, { product_id: jug.id, qty: 4, ret: 1, price: 300 }] });
  assert.equal(e.total, 1300); assert.equal(e.due, 300); assert.equal(e.paid, 1000);
  assert.equal(gp(S, jug.id).stock, 7, 'returned jug is back on the shelf');
  const it = e.items.find((x) => x.name === 'Jug');
  assert.equal(it.qty, 4); assert.equal(it.ret_qty, 1); assert.equal(it.total, 900);
  assert.equal(S.getCustomer(ali.id).balance, 300, 'udhar is smaller by the returned amount');
  // profit is of what was really kept: 2*(200-120) + 3*(300-200)
  assert.equal(e.profit, 160 + 300);
  // editing again keeps the return; stock stays right
  const e2 = S.updateSale(sale.id, { customer_id: ali.id, paid: 1000, items: [{ product_id: glass.id, qty: 2, price: 200 }, { product_id: jug.id, qty: 4, ret: 1, price: 300 }] });
  assert.equal(e2.total, 1300); assert.equal(gp(S, jug.id).stock, 7);
  // more returned than sold is refused
  assert.throws(() => S.updateSale(sale.id, { customer_id: ali.id, items: [{ product_id: jug.id, qty: 2, ret: 3, price: 300 }] }), /more than the sold/);
  // reports count the kept quantity only
  const r = S.summary(sale.date, sale.date);
  assert.equal(r.topProducts.find((x) => x.name === 'Jug').qty, 3);
  // deleting the bill gives back only what is still out (not the returned jug twice)
  S.cancelSale(sale.id, 'test');
  assert.equal(gp(S, jug.id).stock, 10); assert.equal(gp(S, glass.id).stock, 10);
  assert.equal(S.getCustomer(ali.id).balance, 0);
});

test('return that is more than the udhar: bill total drops, paid is lowered with it (cash goes back)', () => {
  const S = mk();
  const p = S.saveProduct({ name: 'Plate', cost_price: 50, sale_price: 100, stock: 5 });
  const sale = S.createSale({ items: [{ product_id: p.id, qty: 3, price: 100 }] });   // fully paid 300
  const e = S.updateSale(sale.id, { paid: 200, items: [{ product_id: p.id, qty: 3, ret: 1, price: 100 }] });
  assert.equal(e.total, 200); assert.equal(e.paid, 200); assert.equal(e.due, 0);
  assert.equal(gp(S, p.id).stock, 3);
});
