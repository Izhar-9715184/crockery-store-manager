'use strict';
/**
 * Business logic: products, stock, customers, sales, udhar (credit) ledger, reports.
 * Every function that changes data runs inside one database transaction, so a
 * sale is either saved completely (stock + ledger + invoice) or not at all.
 */
const crypto = require('crypto');
const { dateStr } = require('./db');
const Packing = require('../../docs/packing.js'); // same code the phone page uses

const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const RE_DATE = /^\d{4}-\d{2}-\d{2}$/;

function fail(msg) {
  throw new Error(msg);
}
function num(v, label, { min = null, allowEmpty = false } = {}) {
  if ((v === '' || v === null || v === undefined) && allowEmpty) return 0;
  const n = Number(v);
  if (!Number.isFinite(n)) fail(`${label} must be a number`);
  if (min !== null && n < min) fail(`${label} cannot be less than ${min}`);
  return n;
}
function date(v, label = 'Date') {
  const d = v || dateStr();
  if (!RE_DATE.test(d)) fail(`${label} is invalid`);
  return d;
}
const clean = (s) => (s === undefined || s === null ? '' : String(s).trim());

function createService(store) {
  const S = {};

  // ------------------------------------------------------------ settings
  // keys starting with "secret_" (e.g. the mobile PIN hash) are never sent to any screen
  S.getSettings = () =>
    Object.fromEntries(
      store.all('SELECT key, value FROM settings')
        .filter((r) => !r.key.startsWith('secret_'))
        .map((r) => [r.key, r.value])
    );

  const ALLOWED_SETTINGS = [
    'shop_name', 'shop_address', 'shop_phone', 'invoice_prefix',
    'allow_negative_stock', 'print_format', 'invoice_footer',
  ];
  S.saveSettings = (obj) =>
    store.tx(() => {
      for (const k of ALLOWED_SETTINGS) {
        if (obj && obj[k] !== undefined) {
          store.run(
            'INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
            k, String(obj[k])
          );
        }
      }
      return S.getSettings();
    });

  // ------------------------------------------------------------ products
  S.listProducts = ({ q = '', filter = '', limit = 3000 } = {}) => {
    const where = ['active = 1'];
    const params = [];
    if (clean(q)) {
      where.push('(name LIKE ? OR code LIKE ? OR category LIKE ?)');
      const like = `%${clean(q)}%`;
      params.push(like, like, like);
    }
    if (filter === 'low') where.push('min_stock > 0 AND stock <= min_stock AND stock > 0');
    if (filter === 'out') where.push('stock <= 0');
    return store.all(
      `SELECT * FROM products WHERE ${where.join(' AND ')} ORDER BY name COLLATE NOCASE LIMIT ${Number(limit) | 0}`,
      ...params
    );
  };

  S.listCategories = () =>
    store.all("SELECT DISTINCT category FROM products WHERE active=1 AND category <> '' ORDER BY category")
      .map((r) => r.category);

  /** Categories with how many products use each (for the "Edit / delete categories" window). */
  S.listCategoriesDetailed = () =>
    store.all("SELECT category AS name, COUNT(*) AS count FROM products WHERE active=1 AND category <> '' GROUP BY category ORDER BY category COLLATE NOCASE");
  /** Rename a category: every product in it moves to the new name (joins an existing category with that name). */
  S.renameCategory = ({ from, to }) =>
    store.tx(() => {
      from = clean(from); to = clean(to);
      if (!from) fail('Choose a category');
      if (!to) fail('Write the new name');
      if (to.length > 60) fail('Category name is too long');
      const r = store.run('UPDATE products SET category = ? WHERE category = ?', to, from);
      return { changed: r.changes || 0 };
    });
  /** Delete a category: its products stay, they just have no category any more. */
  S.deleteCategory = (name) =>
    store.tx(() => {
      name = clean(name);
      if (!name) fail('Choose a category');
      const r = store.run("UPDATE products SET category = '' WHERE category = ?", name);
      return { changed: r.changes || 0 };
    });

  S.saveProduct = (p) =>
    store.tx(() => {
      const name = clean(p.name);
      if (!name) fail('Product name is required');
      const code = clean(p.code) || null;
      const row = {
        code,
        name,
        category: clean(p.category),
        unit: clean(p.unit) || 'pcs',
        cost_price: r2(num(p.cost_price, 'Cost price', { min: 0, allowEmpty: true })),
        sale_price: r2(num(p.sale_price, 'Sale price', { min: 0, allowEmpty: true })),
        min_stock: num(p.min_stock, 'Minimum stock', { min: 0, allowEmpty: true }),
      };
      if (code) {
        const dup = store.get('SELECT id FROM products WHERE code = ? AND active = 1 AND id <> ?', code, p.id || 0);
        if (dup) fail(`Product code "${code}" is already used by another product`);
      }
      if (p.id) {
        store.run(
          `UPDATE products SET code=?, name=?, category=?, unit=?, cost_price=?, sale_price=?, min_stock=? WHERE id=?`,
          row.code, row.name, row.category, row.unit, row.cost_price, row.sale_price, row.min_stock, p.id
        );
        return store.get('SELECT * FROM products WHERE id=?', p.id);
      }
      const opening = num(p.stock, 'Opening stock', { min: 0, allowEmpty: true });
      const r = store.run(
        `INSERT INTO products(code,name,category,unit,cost_price,sale_price,stock,min_stock) VALUES(?,?,?,?,?,?,?,?)`,
        row.code, row.name, row.category, row.unit, row.cost_price, row.sale_price, opening, row.min_stock
      );
      if (opening > 0) {
        store.run(
          `INSERT INTO stock_moves(product_id,date,type,qty,cost_price,note) VALUES(?,?,?,?,?,?)`,
          r.id, dateStr(), 'opening', opening, row.cost_price, 'Opening stock'
        );
      }
      return store.get('SELECT * FROM products WHERE id=?', r.id);
    });

  /** Hides the product (history is kept so old invoices stay correct). */
  S.deleteProduct = (id) => {
    store.run('UPDATE products SET active = 0 WHERE id = ?', id);
    return true;
  };

  // ------------------------------------------------------------ wholesaler karz (what we owe suppliers)
  const SUP_BAL = `(SELECT COALESCE(SUM(debit)-SUM(credit),0) FROM supplier_ledger l WHERE l.supplier_id = s.id)`;
  const getSupplier = (id) => {
    const s = store.get(`SELECT s.*, ${SUP_BAL} AS balance FROM suppliers s WHERE s.id=?`, id);
    if (s) s.balance = r2(s.balance);
    return s;
  };
  /** Finds a supplier by name (any letter case) or creates it. */
  function ensureSupplier(name, phone) {
    const n = clean(name).slice(0, 100);
    if (!n) fail('Please choose or type the wholesaler name');
    const f = store.get('SELECT id, active FROM suppliers WHERE name = ? COLLATE NOCASE', n);
    if (f) {
      if (!f.active) store.run('UPDATE suppliers SET active=1 WHERE id=?', f.id);
      return f.id;
    }
    return store.run('INSERT INTO suppliers(name,phone) VALUES(?,?)', n, clean(phone)).id;
  }

  S.listSuppliers = ({ q = '', onlyDue = false } = {}) => {
    const where = ['s.active = 1'];
    const params = [];
    if (clean(q)) { where.push('(s.name LIKE ? OR s.phone LIKE ?)'); params.push(`%${clean(q)}%`, `%${clean(q)}%`); }
    let sql = `SELECT s.*, ${SUP_BAL} AS balance,
      (SELECT MAX(date) FROM supplier_ledger l WHERE l.supplier_id = s.id) AS last_date FROM suppliers s WHERE ${where.join(' AND ')}`;
    if (onlyDue) sql = `SELECT * FROM (${sql}) WHERE balance > 0.004`;
    sql += onlyDue ? ' ORDER BY balance DESC' : ' ORDER BY name COLLATE NOCASE';
    return store.all(sql, ...params).map((s) => ({ ...s, balance: r2(s.balance) }));
  };
  S.getSupplier = getSupplier;

  S.saveSupplier = (p) =>
    store.tx(() => {
      const name = clean(p.name);
      if (!name) fail('Wholesaler name is required');
      const same = store.get('SELECT id FROM suppliers WHERE name = ? COLLATE NOCASE', name);
      if (p.id) {
        if (same && same.id !== Number(p.id)) fail('Another wholesaler already has this name');
        store.run('UPDATE suppliers SET name=?, phone=?, notes=? WHERE id=?', name, clean(p.phone), clean(p.notes), p.id);
        return getSupplier(p.id);
      }
      if (same) fail('This wholesaler is already in the list');
      const id = store.run('INSERT INTO suppliers(name,phone,notes) VALUES(?,?,?)', name, clean(p.phone), clean(p.notes)).id;
      const opening = r2(num(p.opening_balance, 'Old karz', { min: 0, allowEmpty: true }));
      if (opening > 0) store.run('INSERT INTO supplier_ledger(supplier_id,date,type,debit,note) VALUES(?,?,?,?,?)', id, dateStr(), 'opening', opening, 'Old karz');
      return getSupplier(id);
    });

  S.deleteSupplier = (id) =>
    store.tx(() => {
      const s = getSupplier(id) || fail('Wholesaler not found');
      if (Math.abs(s.balance) > 0.004) fail('You still owe this wholesaler (or he owes you). Clear the karz first.');
      store.run('UPDATE suppliers SET active=0 WHERE id=?', id);
      return true;
    });

  S.supplierLedger = (id) => {
    const rows = store.all(
      `SELECT l.*, p.name AS product, m.qty AS m_qty, m.cost_price AS m_cost FROM supplier_ledger l
       LEFT JOIN stock_moves m ON m.id = l.move_id LEFT JOIN products p ON p.id = m.product_id
       WHERE l.supplier_id = ? ORDER BY l.date ASC, l.id ASC`, id);
    let bal = 0;
    for (const r of rows) { bal = r2(bal + r.debit - r.credit); r.balance = bal; }
    return { supplier: getSupplier(id), entries: rows.reverse() };
  };

  /** We pay some karz back to a wholesaler. */
  S.paySupplier = (p) =>
    store.tx(() => {
      const s = getSupplier(p.supplier_id) || fail('Wholesaler not found');
      const amount = r2(num(p.amount, 'Amount', { min: 0 }));
      if (amount <= 0) fail('Amount must be greater than zero');
      store.run('INSERT INTO supplier_ledger(supplier_id,date,type,credit,method,note) VALUES(?,?,?,?,?,?)',
        s.id, date(p.date), 'payment', amount, clean(p.method) || 'cash', clean(p.note));
      return getSupplier(s.id);
    });

  /** Old karz from before (paper register). Picks the wholesaler by id or by name (new names are created). */
  S.addSupplierKarz = (p) =>
    store.tx(() => {
      const id = p.supplier_id ? (getSupplier(p.supplier_id) || fail('Wholesaler not found')).id : ensureSupplier(p.name, p.phone);
      const amount = r2(num(p.amount, 'Karz', { min: 0 }));
      if (amount <= 0) fail('Karz must be greater than zero');
      const note = clean(p.note) ? `Old karz · ${clean(p.note)}` : 'Old karz';
      store.run('INSERT INTO supplier_ledger(supplier_id,date,type,debit,note) VALUES(?,?,?,?,?)', id, date(p.date), 'opening', amount, note);
      return getSupplier(id);
    });

  /** Fix a payment / old karz entry (purchases follow their stock-in entry, so fix those in Stock history). */
  S.updateSupplierEntry = (p) =>
    store.tx(() => {
      const e = store.get('SELECT * FROM supplier_ledger WHERE id=?', p.id) || fail('Entry not found');
      if (e.type === 'purchase') fail('This karz comes from a stock-in entry. Fix the quantity or cost in Products > Stock history.');
      const amount = r2(num(p.amount, 'Amount', { min: 0 }));
      if (amount <= 0) fail('Amount must be greater than zero');
      const d = date(p.date || e.date);
      const debit = e.type === 'payment' ? 0 : amount;
      const credit = e.type === 'payment' ? amount : 0;
      store.run(`UPDATE supplier_ledger SET date=?, debit=?, credit=?, method=?, note=?, edited_at=datetime('now','localtime') WHERE id=?`,
        d, debit, credit, p.method === undefined ? e.method : clean(p.method), p.note === undefined ? e.note : clean(p.note), e.id);
      logEdit('supplier_ledger', e.id, e.type, { date: e.date, debit: e.debit, credit: e.credit, note: e.note }, { date: d, debit, credit, note: p.note === undefined ? e.note : clean(p.note) });
      return getSupplier(e.supplier_id);
    });

  S.deleteSupplierEntry = (id) =>
    store.tx(() => {
      const e = store.get('SELECT * FROM supplier_ledger WHERE id=?', id) || fail('Entry not found');
      if (e.type === 'purchase') fail('This karz belongs to a stock-in entry. It cannot be deleted here.');
      store.run('DELETE FROM supplier_ledger WHERE id=?', id);
      logEdit('supplier_ledger_deleted', id, e.type, { date: e.date, debit: e.debit, credit: e.credit, note: e.note }, {});
      return getSupplier(e.supplier_id);
    });

  /** Records that maal worth `amount` was bought from `name` (karz), and `paid` of it was paid at once. */
  function trackPurchase(name, moveIds, amounts, paid, dateStr_, note) {
    const sid = ensureSupplier(name);
    moveIds.forEach((mid, k) => {
      if (amounts[k] > 0) store.run('INSERT INTO supplier_ledger(supplier_id,date,type,debit,move_id,note) VALUES(?,?,?,?,?,?)', sid, dateStr_, 'purchase', amounts[k], mid, null);
    });
    const total = r2(amounts.reduce((a, b) => a + b, 0));
    const pay = Math.min(r2(paid), total);
    if (pay > 0) store.run('INSERT INTO supplier_ledger(supplier_id,date,type,credit,method,note) VALUES(?,?,?,?,?,?)', sid, dateStr_, 'payment', pay, 'cash', note || 'Paid at purchase');
    return sid;
  }

  /** Add purchased stock (maal aaya). With a supplier name and `paid` given, the unpaid part becomes karz to that supplier. */
  function doStockIn(i) {
    const prod = store.get('SELECT * FROM products WHERE id=? AND active=1', i.product_id) || fail('Product not found');
    const qty = num(i.qty, 'Quantity', { min: 0 });
    if (qty <= 0) fail('Quantity must be greater than zero');
    const cost = r2(num(i.cost_price, 'Cost price', { min: 0, allowEmpty: true }));
    const d = date(i.date);
    const useCost = cost || prod.cost_price;
    const mv = store.run(
      `INSERT INTO stock_moves(product_id,date,type,qty,cost_price,supplier,note) VALUES(?,?,?,?,?,?,?)`,
      prod.id, d, 'purchase', qty, useCost, clean(i.supplier), clean(i.note)
    );
    store.run('UPDATE products SET stock = stock + ?, cost_price = CASE WHEN ? > 0 THEN ? ELSE cost_price END WHERE id = ?',
      qty, cost, cost, prod.id);
    return { prod: store.get('SELECT * FROM products WHERE id=?', prod.id), moveId: mv.id, amount: r2(qty * useCost), date: d };
  }
  S.stockIn = (i) =>
    store.tx(() => {
      const r = doStockIn(i);
      if (clean(i.supplier) && i.paid !== undefined && i.paid !== null && i.paid !== '') {
        const paid = r2(num(i.paid, 'Paid now', { min: 0, allowEmpty: true }));
        trackPurchase(i.supplier, [r.moveId], [r.amount], paid, r.date, '');
      }
      return r.prod;
    });

  /** kind: 'breakage' (qty removed) or 'correction' (qty = the real counted stock). */
  S.adjustStock = (i) =>
    store.tx(() => {
      const prod = store.get('SELECT * FROM products WHERE id=? AND active=1', i.product_id) || fail('Product not found');
      const qty = num(i.qty, 'Quantity', { min: 0 });
      let delta;
      if (i.kind === 'breakage') {
        if (qty <= 0) fail('Quantity must be greater than zero');
        delta = -qty;
      } else if (i.kind === 'correction') {
        delta = qty - prod.stock;
        if (delta === 0) return prod;
      } else fail('Unknown adjustment type');
      store.run(
        `INSERT INTO stock_moves(product_id,date,type,qty,cost_price,note) VALUES(?,?,?,?,?,?)`,
        prod.id, date(i.date), i.kind, delta, prod.cost_price, clean(i.note)
      );
      store.run('UPDATE products SET stock = stock + ? WHERE id = ?', delta, prod.id);
      return store.get('SELECT * FROM products WHERE id=?', prod.id);
    });

  S.stockHistory = (product_id) =>
    store.all('SELECT * FROM stock_moves WHERE product_id=? ORDER BY date DESC, id DESC LIMIT 300', product_id);

  // ------------------------------------------------------------ customers
  const BALANCE_SQL = `(SELECT COALESCE(SUM(debit)-SUM(credit),0) FROM ledger l WHERE l.customer_id = c.id)`;

  S.listCustomers = ({ q = '', onlyDue = false } = {}) => {
    const where = ['c.active = 1'];
    const params = [];
    if (clean(q)) {
      where.push('(c.name LIKE ? OR c.phone LIKE ? OR c.address LIKE ?)');
      const like = `%${clean(q)}%`;
      params.push(like, like, like);
    }
    let sql = `SELECT c.*, ${BALANCE_SQL} AS balance FROM customers c WHERE ${where.join(' AND ')}`;
    if (onlyDue) sql = `SELECT * FROM (${sql}) WHERE balance > 0.004`;
    sql += onlyDue ? ' ORDER BY balance DESC' : ' ORDER BY name COLLATE NOCASE';
    return store.all(sql, ...params).map((c) => ({ ...c, balance: r2(c.balance) }));
  };

  S.getCustomer = (id) => {
    const c = store.get(`SELECT c.*, ${BALANCE_SQL} AS balance FROM customers c WHERE c.id=?`, id);
    if (c) c.balance = r2(c.balance);
    return c;
  };

  S.saveCustomer = (c) =>
    store.tx(() => {
      const name = clean(c.name);
      if (!name) fail('Customer name is required');
      if (c.id) {
        store.run('UPDATE customers SET name=?, phone=?, address=?, notes=? WHERE id=?',
          name, clean(c.phone), clean(c.address), clean(c.notes), c.id);
        return S.getCustomer(c.id);
      }
      const r = store.run('INSERT INTO customers(name,phone,address,notes) VALUES(?,?,?,?)',
        name, clean(c.phone), clean(c.address), clean(c.notes));
      const opening = r2(num(c.opening_balance, 'Opening udhar', { allowEmpty: true }));
      if (opening !== 0) {
        store.run(
          'INSERT INTO ledger(customer_id,date,type,debit,credit,note) VALUES(?,?,?,?,?,?)',
          r.id, dateStr(), 'opening', opening > 0 ? opening : 0, opening < 0 ? -opening : 0, 'Opening balance'
        );
      }
      return S.getCustomer(r.id);
    });

  S.deleteCustomer = (id) =>
    store.tx(() => {
      const c = S.getCustomer(id) || fail('Customer not found');
      if (Math.abs(c.balance) > 0.004) fail('This customer still has an udhar balance. Clear it first.');
      store.run('UPDATE customers SET active=0 WHERE id=?', id);
      return true;
    });

  S.customerLedger = (id) => {
    const rows = store.all(
      `SELECT l.*, s.invoice_no FROM ledger l LEFT JOIN sales s ON s.id = l.sale_id
       WHERE l.customer_id = ? ORDER BY l.date ASC, l.id ASC`, id);
    let bal = 0;
    for (const r of rows) {
      bal = r2(bal + r.debit - r.credit);
      r.balance = bal;
    }
    return { customer: S.getCustomer(id), entries: rows.reverse() };
  };

  /** Customer pays back some of his udhar. */
  S.receivePayment = (p) =>
    store.tx(() => {
      const cust = S.getCustomer(p.customer_id) || fail('Customer not found');
      const amount = r2(num(p.amount, 'Amount', { min: 0 }));
      if (amount <= 0) fail('Amount must be greater than zero');
      store.run(
        'INSERT INTO ledger(customer_id,date,type,credit,method,note) VALUES(?,?,?,?,?,?)',
        cust.id, date(p.date), 'payment', amount, clean(p.method) || 'cash', clean(p.note)
      );
      return S.getCustomer(cust.id);
    });

  /**
   * Old udhar from the paper register. Picks the customer by id or by name (a new customer is created
   * when the name is not known), and adds the amount to his udhar with the register page as a note.
   */
  S.addOldBalance = (p) =>
    store.tx(() => {
      let cust = null;
      let created = false;
      if (p.customer_id) {
        cust = S.getCustomer(p.customer_id) || fail('Customer not found');
      } else {
        const name = clean(p.name);
        if (!name) fail('Please choose or type the customer name');
        const found = store.get('SELECT id FROM customers WHERE active=1 AND name = ? COLLATE NOCASE ORDER BY id', name);
        if (found) cust = S.getCustomer(found.id);
        else {
          const r = store.run('INSERT INTO customers(name,phone,address,notes) VALUES(?,?,?,?)', name, clean(p.phone), '', '');
          cust = S.getCustomer(r.id);
          created = true;
        }
      }
      const amount = r2(num(p.amount, 'Old balance', { min: 0 }));
      if (amount <= 0) fail('Old balance must be greater than zero');
      const page = clean(p.page);
      const extra = clean(p.note);
      const note = 'Old balance' + (page ? ` · register page ${page}` : '') + (extra ? ` · ${extra}` : '');
      store.run(
        'INSERT INTO ledger(customer_id,date,type,debit,credit,note) VALUES(?,?,?,?,?,?)',
        cust.id, date(p.date), 'opening', amount, 0, note
      );
      return { customer: S.getCustomer(cust.id), created, amount };
    });

  /** Manual correction of a customer's balance (+ increases udhar, - reduces it). */
  S.adjustCustomer = (p) =>
    store.tx(() => {
      const cust = S.getCustomer(p.customer_id) || fail('Customer not found');
      const amount = r2(num(p.amount, 'Amount'));
      if (amount === 0) fail('Amount cannot be zero');
      if (!clean(p.note)) fail('Please write a reason for this correction');
      store.run(
        'INSERT INTO ledger(customer_id,date,type,debit,credit,note) VALUES(?,?,?,?,?,?)',
        cust.id, date(p.date), 'adjust', amount > 0 ? amount : 0, amount < 0 ? -amount : 0, clean(p.note)
      );
      return S.getCustomer(cust.id);
    });

  /**
   * Fix a wrongly typed udhar-register entry: a payment received, an old balance, or a manual correction.
   * (Entries that belong to a bill are fixed by editing the bill.)
   */
  S.updateLedgerEntry = (i) =>
    store.tx(() => {
      const e = store.get('SELECT * FROM ledger WHERE id=?', i.id) || fail('Entry not found');
      if (e.type === 'credit_sale' || e.type === 'sale_cancel') fail('This entry belongs to a bill. Open the bill and use "Edit bill".');
      const amount = r2(num(i.amount, 'Amount'));
      if (amount === 0) fail('Amount cannot be zero');
      let debit = 0, credit = 0;
      if (e.type === 'payment') {
        if (amount < 0) fail('Amount must be greater than zero');
        credit = amount;
      } else if (e.type === 'opening' || e.type === 'adjust') {
        if (e.type === 'adjust' && !clean(i.note)) fail('Please write a reason for this correction');
        if (amount > 0) debit = amount; else credit = -amount;
      } else fail('This entry cannot be edited');
      const d = date(i.date);
      const method = e.type === 'payment' ? (clean(i.method) || e.method || 'cash') : e.method;
      const note = i.note === undefined ? e.note : clean(i.note);
      store.run(`UPDATE ledger SET date=?, debit=?, credit=?, method=?, note=?, edited_at=datetime('now','localtime') WHERE id=?`,
        d, debit, credit, method, note, e.id);
      const pick = (x) => ({ date: x.date, debit: x.debit, credit: x.credit, method: x.method, note: x.note });
      logEdit('ledger', e.id, e.type, pick(e), pick(store.get('SELECT * FROM ledger WHERE id=?', e.id)));
      return S.getCustomer(e.customer_id);
    });

  /** Fix a wrongly entered "maal aaya" (stock in) record: quantity, cost, date, supplier. */
  S.updateStockIn = (i) =>
    store.tx(() => {
      const m = store.get('SELECT * FROM stock_moves WHERE id=?', i.id) || fail('Stock entry not found');
      if (m.type !== 'purchase' && m.type !== 'opening') fail('Only stock-in entries can be edited');
      const prod = store.get('SELECT * FROM products WHERE id=?', m.product_id) || fail('Product not found');
      const q = num(i.qty, 'Quantity', { min: 0 });
      if (q <= 0) fail('Quantity must be greater than zero');
      const cost = r2(num(i.cost_price, 'Cost price', { min: 0, allowEmpty: true }));
      const delta = q - m.qty;
      const settings = S.getSettings();
      if (settings.allow_negative_stock !== '1' && prod.stock + delta < 0) {
        fail(`Cannot reduce to ${q}: part of this stock is already sold. Lowest possible quantity is ${m.qty - prod.stock}`);
      }
      const newCost = cost > 0 ? cost : m.cost_price;
      store.run(`UPDATE stock_moves SET qty=?, cost_price=?, date=?, supplier=?, note=?, edited_at=datetime('now','localtime') WHERE id=?`,
        q, newCost, date(i.date || m.date), i.supplier === undefined ? m.supplier : clean(i.supplier),
        i.note === undefined ? m.note : clean(i.note), m.id);
      store.run('UPDATE products SET stock = stock + ? WHERE id=?', delta, prod.id);
      // if this maal was bought on karz, the karz follows the corrected quantity / cost / date / wholesaler
      const kl = store.get(`SELECT id FROM supplier_ledger WHERE move_id=? AND type='purchase'`, m.id);
      if (kl) {
        store.run(`UPDATE supplier_ledger SET debit=?, date=?, edited_at=datetime('now','localtime') WHERE id=?`, r2(q * newCost), date(i.date || m.date), kl.id);
        if (i.supplier !== undefined && clean(i.supplier) && clean(i.supplier).toLowerCase() !== clean(m.supplier).toLowerCase()) {
          store.run('UPDATE supplier_ledger SET supplier_id=? WHERE id=?', ensureSupplier(i.supplier), kl.id);
        }
      }
      // the product's cost price follows the newest stock-in
      const latest = store.get(
        `SELECT id, cost_price FROM stock_moves WHERE product_id=? AND type IN ('purchase','opening') ORDER BY (type='purchase') DESC, date DESC, id DESC LIMIT 1`,
        prod.id);
      if (latest && latest.id === m.id && newCost > 0) store.run('UPDATE products SET cost_price=? WHERE id=?', newCost, prod.id);
      const pick = (x) => ({ qty: x.qty, cost_price: x.cost_price, date: x.date, supplier: x.supplier, note: x.note });
      logEdit('stock_in', m.id, prod.name, pick(m), pick(store.get('SELECT * FROM stock_moves WHERE id=?', m.id)));
      return store.get('SELECT * FROM products WHERE id=?', prod.id);
    });

  /**
   * Delete a wrongly entered payment / old balance / correction. (A bill is deleted by cancelling the bill,
   * which also returns its stock.) The deleted entry is kept in the edit log.
   */
  S.deleteLedgerEntry = (id) =>
    store.tx(() => {
      const e = store.get('SELECT * FROM ledger WHERE id=?', id) || fail('Entry not found');
      if (e.type === 'credit_sale' || e.type === 'sale_cancel') fail('This entry belongs to a bill. Delete the bill instead.');
      store.run('DELETE FROM ledger WHERE id=?', id);
      logEdit('ledger_deleted', id, e.type, { date: e.date, debit: e.debit, credit: e.credit, method: e.method, note: e.note }, {});
      return S.getCustomer(e.customer_id);
    });

  // ------------------------------------------------------------ sales
  /**
   * Validates a bill and works out its totals (shared by "new sale" and "edit sale").
   * oldCost: product_id -> cost that was stored on the bill being edited (kept, so an edit never changes old profit).
   */
  function prepareSale(input, settings, oldCost = new Map()) {
    const items = Array.isArray(input.items) ? input.items : [];
    if (!items.length) fail('The cart is empty');
    const saleDate = date(input.date);

    let customer = null;
    if (input.customer_id) {
      customer = store.get('SELECT * FROM customers WHERE id=? AND active=1', input.customer_id) || fail('Customer not found');
    }

    // validate lines + stock (same product may appear on several lines)
    const lines = [];
    const need = new Map();
    for (const it of items) {
      const prod = store.get('SELECT * FROM products WHERE id=? AND active=1', it.product_id) || fail('A product in the cart no longer exists');
      const qty = num(it.qty, `Quantity of ${prod.name}`);
      if (qty <= 0) fail(`Quantity of ${prod.name} must be greater than zero`);
      const price = r2(num(it.price, `Price of ${prod.name}`, { min: 0 }));
      const ret = it.ret === undefined || it.ret === null || it.ret === '' ? 0 : num(it.ret, `Returned quantity of ${prod.name}`, { min: 0 });
      if (ret > qty + 1e-9) fail(`Returned quantity of ${prod.name} (${ret}) is more than the sold quantity (${qty})`);
      const net = Math.round((qty - ret) * 1e6) / 1e6;     // what the customer really kept
      lines.push({ prod, qty, ret, net, price, cost: oldCost.has(prod.id) ? oldCost.get(prod.id) : prod.cost_price });
      need.set(prod.id, (need.get(prod.id) || 0) + net);
    }
    if (settings.allow_negative_stock !== '1') {
      for (const [pid, q] of need) {
        const p = store.get('SELECT name, stock FROM products WHERE id=?', pid);
        if (p.stock < q) fail(`Not enough stock for "${p.name}" (available ${p.stock}, needed ${q})`);
      }
    }

    const subtotal = r2(lines.reduce((s, l) => s + r2(l.net * l.price), 0));
    const discount = r2(num(input.discount, 'Discount', { min: 0, allowEmpty: true }));
    if (discount > subtotal) fail('Discount cannot be more than the bill total');
    const total = r2(subtotal - discount);
    const paid = input.paid === undefined || input.paid === null || input.paid === ''
      ? total : r2(num(input.paid, 'Amount received', { min: 0 }));
    if (paid > total + 0.004) fail('Amount received cannot be more than the bill total');
    const due = r2(total - paid);
    if (due > 0 && !customer) fail('Please select a customer for an udhar (credit) sale');
    const cost = r2(lines.reduce((s, l) => s + l.net * l.cost, 0));
    const profit = r2(total - cost);
    return { saleDate, customer, lines, subtotal, discount, total, paid, due, profit, method: clean(input.method) || 'cash', note: clean(input.note) };
  }

  /** Writes items, stock moves and the udhar row of a bill. */
  function writeSaleBody(saleId, invoice_no, P) {
    for (const l of P.lines) {
      store.run(
        `INSERT INTO sale_items(sale_id,product_id,name,qty,price,cost,total,ret_qty) VALUES(?,?,?,?,?,?,?,?)`,
        saleId, l.prod.id, l.prod.name, l.qty, l.price, l.cost, r2(l.net * l.price), l.ret
      );
      if (l.net > 0) {
        store.run(
          `INSERT INTO stock_moves(product_id,date,type,qty,cost_price,ref_id,note) VALUES(?,?,?,?,?,?,?)`,
          l.prod.id, P.saleDate, 'sale', -l.net, l.cost, saleId, invoice_no + (l.ret > 0 ? ` (${l.ret} returned)` : '')
        );
        store.run('UPDATE products SET stock = stock - ? WHERE id = ?', l.net, l.prod.id);
      }
    }
    if (P.due > 0) {
      store.run(
        `INSERT INTO ledger(customer_id,date,type,debit,sale_id,note) VALUES(?,?,?,?,?,?)`,
        P.customer.id, P.saleDate, 'credit_sale', P.due, saleId, `Udhar on ${invoice_no}`
      );
    }
  }

  S.createSale = (input) =>
    store.tx(() => {
      const settings = S.getSettings();
      const P = prepareSale(input, settings);
      const n = Number(settings.next_invoice || 1);
      const invoice_no = `${settings.invoice_prefix || ''}${String(n).padStart(5, '0')}`;
      store.run(`UPDATE settings SET value=? WHERE key='next_invoice'`, String(n + 1));
      const sale = store.run(
        `INSERT INTO sales(invoice_no,date,customer_id,subtotal,discount,total,paid,due,profit,method,note,phone_id)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
        invoice_no, P.saleDate, P.customer ? P.customer.id : null, P.subtotal, P.discount, P.total, P.paid, P.due, P.profit,
        P.method, P.note, input.phone_id ? String(input.phone_id) : null
      );
      writeSaleBody(sale.id, invoice_no, P);
      return S.getSale(sale.id);
    });

  function logEdit(entity, entity_id, label, before, after) {
    store.run('INSERT INTO edit_log(entity,entity_id,label,before,after) VALUES(?,?,?,?,?)',
      entity, entity_id, label, JSON.stringify(before), JSON.stringify(after));
  }

  /**
   * Correct a saved bill (wrong quantity / price / customer / amount received...).
   * Old stock comes back, the new lines are checked and taken out again, and the udhar row is rebuilt.
   * The invoice number stays the same.
   */
  S.updateSale = (id, input) =>
    store.tx(() => {
      const old = S.getSale(id) || fail('Sale not found');
      if (old.status !== 'active') fail('A cancelled bill cannot be edited');
      const settings = S.getSettings();
      const oldCost = new Map();
      for (const it of old.items) if (!oldCost.has(it.product_id)) oldCost.set(it.product_id, it.cost);
      // give the old goods back first, so the stock check sees the true available stock
      for (const it of old.items) store.run('UPDATE products SET stock = stock + ? WHERE id = ?', it.qty - (it.ret_qty || 0), it.product_id);
      const P = prepareSale(input, settings, oldCost);
      store.run('DELETE FROM sale_items WHERE sale_id=?', id);
      store.run(`DELETE FROM stock_moves WHERE type='sale' AND ref_id=?`, id);
      store.run(`DELETE FROM ledger WHERE type='credit_sale' AND sale_id=?`, id);
      store.run(
        `UPDATE sales SET date=?, customer_id=?, subtotal=?, discount=?, total=?, paid=?, due=?, profit=?, method=?, note=?,
           edited_at=datetime('now','localtime') WHERE id=?`,
        P.saleDate, P.customer ? P.customer.id : null, P.subtotal, P.discount, P.total, P.paid, P.due, P.profit, P.method, P.note, id
      );
      writeSaleBody(id, old.invoice_no, P);
      const pick = (x) => ({ date: x.date, customer_id: x.customer_id, total: x.total, discount: x.discount, paid: x.paid, due: x.due,
        items: x.items.map((i) => ({ product_id: i.product_id, name: i.name, qty: i.qty, ret: i.ret_qty || 0, price: i.price })) });
      const now = S.getSale(id);
      logEdit('sale', id, old.invoice_no, pick(old), pick(now));
      return now;
    });

  S.getSale = (id) => {
    const sale = store.get(
      `SELECT s.*, c.name AS customer_name, c.phone AS customer_phone, c.address AS customer_address
       FROM sales s LEFT JOIN customers c ON c.id = s.customer_id WHERE s.id = ?`, id);
    if (!sale) return null;
    sale.items = store.all('SELECT si.*, p.unit AS unit FROM sale_items si LEFT JOIN products p ON p.id = si.product_id WHERE si.sale_id=? ORDER BY si.id', id);
    if (sale.customer_id) sale.customer_balance = S.getCustomer(sale.customer_id).balance;
    return sale;
  };

  S.listSales = ({ from, to, q = '', customer_id = null, status = '', limit = 500 } = {}) => {
    const where = ['1=1'];
    const params = [];
    if (from) { where.push('s.date >= ?'); params.push(date(from)); }
    if (to) { where.push('s.date <= ?'); params.push(date(to)); }
    if (customer_id) { where.push('s.customer_id = ?'); params.push(customer_id); }
    if (status) { where.push('s.status = ?'); params.push(status); }
    if (clean(q)) {
      where.push('(s.invoice_no LIKE ? OR c.name LIKE ?)');
      params.push(`%${clean(q)}%`, `%${clean(q)}%`);
    }
    return store.all(
      `SELECT s.*, c.name AS customer_name FROM sales s LEFT JOIN customers c ON c.id = s.customer_id
       WHERE ${where.join(' AND ')} ORDER BY s.date DESC, s.id DESC LIMIT ${Number(limit) | 0}`,
      ...params
    );
  };

  /** Cancel a wrongly entered sale: stock returns and udhar is reversed. */
  S.cancelSale = (id, reason) =>
    store.tx(() => {
      const sale = S.getSale(id) || fail('Sale not found');
      if (sale.status !== 'active') fail('This sale is already cancelled');
      if (!clean(reason)) fail('Please write a reason for cancelling');
      store.run(`UPDATE sales SET status='cancelled', cancelled_at=datetime('now','localtime'), cancel_reason=? WHERE id=?`,
        clean(reason), id);
      for (const it of sale.items) {
        const back = it.qty - (it.ret_qty || 0);          // returned goods are already back on the shelf
        if (back <= 0) continue;
        store.run(
          `INSERT INTO stock_moves(product_id,date,type,qty,cost_price,ref_id,note) VALUES(?,?,?,?,?,?,?)`,
          it.product_id, dateStr(), 'sale_cancel', back, it.cost, id, `Cancelled ${sale.invoice_no}`
        );
        store.run('UPDATE products SET stock = stock + ? WHERE id = ?', back, it.product_id);
      }
      if (sale.due > 0 && sale.customer_id) {
        store.run(
          `INSERT INTO ledger(customer_id,date,type,credit,sale_id,note) VALUES(?,?,?,?,?,?)`,
          sale.customer_id, dateStr(), 'sale_cancel', sale.due, id, `Cancelled ${sale.invoice_no}`
        );
      }
      return S.getSale(id);
    });

  // ------------------------------------------------------------ reports
  function range(from, to) {
    const f = date(from);
    const t = date(to || from);
    if (t < f) fail('"To" date is before "From" date');
    return [f, t];
  }

  S.summary = (from, to) => {
    const [f, t] = range(from, to);
    const tot = store.get(
      `SELECT COUNT(*) AS bills, COALESCE(SUM(subtotal),0) AS gross, COALESCE(SUM(discount),0) AS discount,
              COALESCE(SUM(total),0) AS sales, COALESCE(SUM(paid),0) AS paid_on_sale,
              COALESCE(SUM(due),0) AS udhar_given, COALESCE(SUM(profit),0) AS profit
       FROM sales WHERE status='active' AND date BETWEEN ? AND ?`, f, t);
    const rec = store.get(
      `SELECT COALESCE(SUM(credit),0) AS recovered, COUNT(*) AS n FROM ledger
       WHERE type='payment' AND date BETWEEN ? AND ?`, f, t);
    const cancelled = store.get(
      `SELECT COUNT(*) AS n FROM sales WHERE status='cancelled' AND date BETWEEN ? AND ?`, f, t).n;
    const items = store.get(
      `SELECT COALESCE(SUM(si.qty - si.ret_qty),0) AS qty FROM sale_items si JOIN sales s ON s.id = si.sale_id
       WHERE s.status='active' AND s.date BETWEEN ? AND ?`, f, t).qty;

    const perDay = store.all(
      `SELECT date, COUNT(*) AS bills, SUM(total) AS sales, SUM(paid) AS paid, SUM(due) AS udhar, SUM(profit) AS profit
       FROM sales WHERE status='active' AND date BETWEEN ? AND ? GROUP BY date ORDER BY date DESC`, f, t);
    const recPerDay = Object.fromEntries(
      store.all(`SELECT date, SUM(credit) AS amt FROM ledger WHERE type='payment' AND date BETWEEN ? AND ? GROUP BY date`, f, t)
        .map((r) => [r.date, r.amt]));
    for (const d of perDay) d.recovered = recPerDay[d.date] || 0;

    const topProducts = store.all(
      `SELECT si.name, SUM(si.qty - si.ret_qty) AS qty, SUM(si.total) AS revenue
       FROM sale_items si JOIN sales s ON s.id = si.sale_id
       WHERE s.status='active' AND s.date BETWEEN ? AND ?
       GROUP BY si.product_id ORDER BY revenue DESC LIMIT 10`, f, t);

    const payments = store.all(
      `SELECT l.*, c.name AS customer_name FROM ledger l JOIN customers c ON c.id = l.customer_id
       WHERE l.type='payment' AND l.date BETWEEN ? AND ? ORDER BY l.date DESC, l.id DESC`, f, t);

    return {
      from: f, to: t,
      bills: tot.bills, gross: r2(tot.gross), discount: r2(tot.discount), sales: r2(tot.sales),
      paid_on_sale: r2(tot.paid_on_sale), udhar_given: r2(tot.udhar_given), profit: r2(tot.profit),
      recovered: r2(rec.recovered), cash_in: r2(tot.paid_on_sale + rec.recovered),
      cancelled, items_qty: items, perDay, topProducts, payments,
    };
  };

  S.stockReport = () => {
    const rows = store.all(
      `SELECT id, code, name, category, unit, cost_price, sale_price, stock, min_stock,
              stock * cost_price AS value FROM products WHERE active = 1 ORDER BY name COLLATE NOCASE`);
    return {
      rows,
      totalValue: r2(rows.reduce((s, r) => s + (r.stock > 0 ? r.value : 0), 0)),
      totalQty: rows.reduce((s, r) => s + (r.stock > 0 ? r.stock : 0), 0),
    };
  };

  S.dashboard = () => {
    const today = dateStr();
    const todaySum = S.summary(today, today);
    const outstanding = r2(S.listCustomers({ onlyDue: true }).reduce((s, c) => s + c.balance, 0));
    const topDebtors = S.listCustomers({ onlyDue: true }).slice(0, 6);
    const lowStock = store.all(
      `SELECT id, name, stock, min_stock, unit FROM products
       WHERE active = 1 AND ((min_stock > 0 AND stock <= min_stock) OR stock <= 0)
       ORDER BY stock ASC, name LIMIT 50`);
    const stockValue = S.stockReport().totalValue;

    const days = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      days.push(dateStr(d));
    }
    const byDay = Object.fromEntries(
      store.all(`SELECT date, SUM(total) AS sales FROM sales WHERE status='active' AND date BETWEEN ? AND ? GROUP BY date`,
        days[0], days[6]).map((r) => [r.date, r.sales]));
    const last7 = days.map((d) => ({ date: d, sales: r2(byDay[d] || 0) }));

    return { today, todaySum, outstanding, topDebtors, lowStock, stockValue, last7 };
  };

  // ------------------------------------------------------------ backups
  S.listBackups = () => store.listBackups();
  S.createBackup = () => {
    const p = store.backup('manual');
    return { path: p };
  };
  // ------------------------------------------------------------ mobile access (PIN)
  const rawSetting = (k) => (store.get('SELECT value FROM settings WHERE key=?', k) || {}).value;
  const putSetting = (k, v) =>
    store.run('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', k, String(v));
  const scrypt = (pin, saltHex) => crypto.scryptSync(String(pin), Buffer.from(saltHex, 'hex'), 32);

  S.getMobileConfig = () => ({
    enabled: rawSetting('mobile_enabled') === '1',
    port: Number(rawSetting('mobile_port') || 8765),
    hasPin: !!rawSetting('secret_mobile_pin_hash'),
  });

  /** Turn mobile access on/off, change the port, or set a new PIN (min 6 characters). */
  S.setMobileAccess = ({ enabled, port, pin } = {}) =>
    store.tx(() => {
      if (port !== undefined && port !== '' && port !== null) {
        const p = Number(port);
        if (!Number.isInteger(p) || p < 1024 || p > 65535) fail('Port must be a number between 1024 and 65535');
        putSetting('mobile_port', p);
      }
      if (pin !== undefined && pin !== '' && pin !== null) {
        const pinStr = String(pin);
        if (pinStr.length < 6) fail('The PIN must be at least 6 characters');
        const salt = crypto.randomBytes(16).toString('hex');
        putSetting('secret_mobile_pin_salt', salt);
        putSetting('secret_mobile_pin_hash', scrypt(pinStr, salt).toString('hex'));
      }
      if (enabled !== undefined) {
        if (enabled && !rawSetting('secret_mobile_pin_hash')) fail('Set a PIN first');
        putSetting('mobile_enabled', enabled ? '1' : '0');
      }
      return S.getMobileConfig();
    });

  S.checkMobilePin = (pin) => {
    const salt = rawSetting('secret_mobile_pin_salt');
    const hash = rawSetting('secret_mobile_pin_hash');
    if (!salt || !hash) return false;
    return crypto.timingSafeEqual(scrypt(pin, salt), Buffer.from(hash, 'hex'));
  };
  /** Changes whenever the PIN changes -> old phone logins stop working. */
  S.mobilePinFingerprint = () => rawSetting('secret_mobile_pin_hash') || '';

  // ------------------------------------------------------------ purchases entered on the phone
  // The phone page works offline in the wholesale market and produces one text
  // message (see docs/packing.js). Here it is checked, matched to products and
  // turned into "stock in" entries.
  const PREFIX_MAAL = 'CROCKERY-MAAL';
  const PREFIX_PRODUCTS = 'CROCKERY-PRODUCTS';
  const normName = (s) => clean(s).toLowerCase().replace(/\s+/g, ' ');

  function readBatch(text) {
    const b = Packing.unpack(text, PREFIX_MAAL);
    if (!b || b.v !== 1 || !Array.isArray(b.lines)) fail('This is not a purchase list from the phone');
    if (typeof b.id !== 'string' || !/^[A-Za-z0-9_-]{4,64}$/.test(b.id)) fail('This list has no valid number');
    if (!RE_DATE.test(String(b.date || ''))) fail('The date in this list is invalid');
    if (b.lines.length < 1 || b.lines.length > 500) fail('A list must have between 1 and 500 lines');
    const lines = b.lines.map((l, i) => {
      const name = clean(l.n).slice(0, 200);
      const q = Number(l.q);
      const c = Number(l.c);
      const s = l.s === undefined || l.s === null || l.s === '' ? null : Number(l.s);
      if (!name) fail(`Line ${i + 1}: product name is missing`);
      if (!Number.isFinite(q) || q <= 0 || q > 1e6) fail(`Line ${i + 1} (${name}): quantity is invalid`);
      if (!Number.isFinite(c) || c < 0 || c > 1e9) fail(`Line ${i + 1} (${name}): cost price is invalid`);
      if (s !== null && (!Number.isFinite(s) || s < 0 || s > 1e9)) fail(`Line ${i + 1} (${name}): sale price is invalid`);
      const u = clean(l.u).toLowerCase().slice(0, 12);
      return { name, qty: q, cost: r2(c), sale_price: s === null ? null : r2(s), unit: u || 'pcs' };
    });
    // paid = money paid to the wholesaler at once (0 = everything on karz). Absent = karz is not tracked.
    const paid = b.paid === undefined || b.paid === null || b.paid === '' ? undefined : Number(b.paid);
    if (paid !== undefined && (!Number.isFinite(paid) || paid < 0 || paid > 1e10)) fail('The paid amount in this list is invalid');
    return { id: b.id, date: b.date, supplier: clean(b.supplier).slice(0, 100), paid: paid === undefined ? undefined : r2(paid), lines };
  }

  function findProduct(products, name) {
    const n = normName(name);
    return products.find((p) => normName(p.name) === n) || products.find((p) => p.code && normName(p.code) === n) || null;
  }

  /** Checks the message and shows what would happen. Changes nothing. */
  S.previewPurchaseImport = (text) => {
    const batch = readBatch(text);
    const products = store.all('SELECT id, code, name, stock, cost_price, sale_price FROM products WHERE active = 1 ORDER BY name COLLATE NOCASE');
    const done = store.get('SELECT * FROM purchase_imports WHERE id = ?', batch.id);
    const lines = batch.lines.map((l, index) => {
      const match = findProduct(products, l.name);
      const n = normName(l.name);
      const suggestions = match ? [] : products
        .filter((p) => n.length >= 3 && (normName(p.name).includes(n) || n.includes(normName(p.name))))
        .slice(0, 3).map((p) => ({ id: p.id, name: p.name }));
      return { index, ...l, match, suggestions };
    });
    return {
      id: batch.id, date: batch.date, supplier: batch.supplier, paid: batch.paid,
      alreadyImported: done ? { imported_at: done.imported_at } : null,
      lines,
      totalQty: lines.reduce((s, l) => s + l.qty, 0),
      totalAmount: r2(lines.reduce((s, l) => s + l.qty * l.cost, 0)),
    };
  };

  /**
   * decisions[i] = { action: 'match', product_id } | { action: 'new', sale_price? } | { action: 'skip' }
   * Everything happens in one transaction, and the list is remembered so it cannot be imported twice.
   */
  S.applyPurchaseImport = ({ text, decisions }) =>
    store.tx(() => {
      const batch = readBatch(text);
      const done = store.get('SELECT * FROM purchase_imports WHERE id = ?', batch.id);
      if (done) fail(`This list was already imported on ${done.imported_at.slice(0, 16)}. Nothing was added again.`);
      if (!Array.isArray(decisions) || decisions.length !== batch.lines.length) fail('Please review every line before importing');
      let created = 0;
      let skipped = 0;
      const moveIds = [];
      const moveAmts = [];
      let qtyAdded = 0;
      let amount = 0;
      batch.lines.forEach((l, i) => {
        const d = decisions[i] || {};
        if (d.action === 'skip') { skipped++; return; }
        let productId;
        if (d.action === 'match') {
          productId = Number(d.product_id);
          if (!store.get('SELECT id FROM products WHERE id = ? AND active = 1', productId)) fail(`Line ${i + 1}: the chosen product no longer exists`);
        } else if (d.action === 'new') {
          const sale = d.sale_price === undefined || d.sale_price === '' || d.sale_price === null ? l.sale_price : Number(d.sale_price);
          productId = S.saveProduct({ name: l.name, cost_price: l.cost, sale_price: sale === null || sale === undefined ? 0 : sale, stock: 0, unit: l.unit || 'pcs' }).id;
          created++;
        } else fail(`Line ${i + 1}: please choose what to do`);
        const r = doStockIn({ product_id: productId, qty: l.qty, cost_price: l.cost, supplier: batch.supplier, date: batch.date, note: `Phone list ${batch.id}` });
        moveIds.push(r.moveId); moveAmts.push(r.amount);
        qtyAdded += l.qty;
        amount += l.qty * l.cost;
      });
      if (skipped === batch.lines.length) fail('Every line was skipped, so there is nothing to import');
      if (batch.supplier && batch.paid !== undefined) trackPurchase(batch.supplier, moveIds, moveAmts, batch.paid, batch.date, `Paid at purchase (phone list ${batch.id})`);
      store.run(
        'INSERT INTO purchase_imports(id,batch_date,supplier,lines,total_qty,total_amount) VALUES(?,?,?,?,?,?)',
        batch.id, batch.date, batch.supplier, batch.lines.length - skipped, qtyAdded, r2(amount)
      );
      return { imported: batch.lines.length - skipped, skipped, created, totalQty: qtyAdded, totalAmount: r2(amount) };
    });

  /**
   * For lists that arrive by themselves (phone -> online -> laptop): imports at once ONLY when every line
   * matches a product exactly. Anything unclear (new or misspelt names) waits for the owner's review.
   */
  S.autoImportPurchase = (text) => {
    const prev = S.previewPurchaseImport(text);
    if (prev.alreadyImported) return { status: 'done', id: prev.id };
    if (prev.lines.some((l) => !l.match)) return { status: 'review', id: prev.id, date: prev.date, supplier: prev.supplier, lines: prev.lines.length };
    const r = S.applyPurchaseImport({ text, decisions: prev.lines.map((l) => ({ action: 'match', product_id: l.match.id })) });
    return { status: 'imported', id: prev.id, ...r };
  };
  S.phoneBillIds = () => store.all('SELECT phone_id FROM sales WHERE phone_id IS NOT NULL ORDER BY id DESC LIMIT 300').map((r) => r.phone_id);
  S.phonePaymentIds = () => store.all('SELECT phone_id FROM ledger WHERE phone_id IS NOT NULL ORDER BY id DESC LIMIT 300').map((r) => r.phone_id);

  /**
   * A payment the owner took on the phone while away from the shop: {v:1, id, date, cn, cid?, amount, method, note}.
   * Applied once (the phone id is unique), so a repeated upload never counts twice.
   */
  S.receivePaymentFromPhone = (b, forceId) =>
    store.tx(() => {
      if (!b || b.v !== 1 || typeof b.id !== 'string' || !/^[A-Za-z0-9_-]{4,64}$/.test(b.id)) fail('This is not a payment from the phone');
      if (store.get('SELECT id FROM ledger WHERE phone_id=?', b.id)) return { status: 'done', id: b.id };
      let cust = forceId ? store.get('SELECT id, name FROM customers WHERE id=? AND active=1', forceId) : b.cid ? store.get('SELECT id, name FROM customers WHERE id=? AND active=1', b.cid) : null;
      if (forceId && !cust) fail('Customer not found');
      if (!forceId && cust && clean(b.cn) && cust.name.toLowerCase() !== clean(b.cn).toLowerCase()) cust = null;   // id belongs to somebody else now
      if (!cust && !forceId) cust = store.get('SELECT id, name FROM customers WHERE active=1 AND name = ? COLLATE NOCASE ORDER BY id', clean(b.cn));
      if (!cust) fail(`Customer "${clean(b.cn)}" was not found`);
      const amount = r2(num(b.amount, 'Amount', { min: 0 }));
      if (amount <= 0) fail('Amount must be greater than zero');
      store.run('INSERT INTO ledger(customer_id,date,type,credit,method,note,phone_id) VALUES(?,?,?,?,?,?,?)',
        cust.id, date(b.date), 'payment', amount, clean(b.method) || 'cash', clean(b.note) ? `${clean(b.note)} (phone)` : 'Received on phone', b.id);
      return { status: 'created', id: b.id };
    });
  S.phoneSupplierPayIds = () => store.all('SELECT phone_id FROM supplier_ledger WHERE phone_id IS NOT NULL ORDER BY id DESC LIMIT 300').map((r) => r.phone_id);
  /** A payment to a wholesaler made on the phone: {v:1, id, date, sn, amount, method, note}. Applied once. */
  S.paySupplierFromPhone = (b, forceId) =>
    store.tx(() => {
      if (!b || b.v !== 1 || typeof b.id !== 'string' || !/^[A-Za-z0-9_-]{4,64}$/.test(b.id)) fail('This is not a payment from the phone');
      if (store.get('SELECT id FROM supplier_ledger WHERE phone_id=?', b.id)) return { status: 'done', id: b.id };
      // by number first (still right after the wholesaler was renamed), then by name; the owner can also pick the wholesaler by hand
      const byId = (id) => (id ? store.get('SELECT id FROM suppliers WHERE active=1 AND id=?', id) : null);
      const sup = forceId ? byId(forceId) : byId(b.si) || store.get('SELECT id FROM suppliers WHERE active=1 AND name = ? COLLATE NOCASE', clean(b.sn));
      if (!sup) fail(`Wholesaler "${clean(b.sn)}" was not found`);
      const amount = r2(num(b.amount, 'Amount', { min: 0 }));
      if (amount <= 0) fail('Amount must be greater than zero');
      store.run('INSERT INTO supplier_ledger(supplier_id,date,type,credit,method,note,phone_id) VALUES(?,?,?,?,?,?,?)',
        sup.id, date(b.date), 'payment', amount, clean(b.method) || 'cash', clean(b.note) ? `${clean(b.note)} (phone)` : 'Paid on phone', b.id);
      return { status: 'created', id: b.id };
    });
  S.importedBatchIds = () => store.all('SELECT id FROM purchase_imports ORDER BY imported_at DESC LIMIT 300').map((r) => r.id);

  S.listPurchaseImports = () => store.all('SELECT * FROM purchase_imports ORDER BY imported_at DESC LIMIT 50');

  /**
   * A bill written on the phone (customer chosen from the synced list, products from the synced stock).
   * Same safety as a bill typed at the laptop: stock is checked, and the same phone bill can never be made twice.
   */
  S.createSaleFromPhone = (b) => {
    if (!b || b.v !== 1 || typeof b.id !== 'string' || !/^[A-Za-z0-9_-]{4,64}$/.test(b.id)) fail('This is not a bill from the phone');
    if (store.get('SELECT id FROM sales WHERE phone_id=?', b.id)) return { status: 'done', id: b.id };
    if (!Array.isArray(b.lines) || !b.lines.length || b.lines.length > 200) fail('The bill has no items');
    const items = b.lines.map((l, i) => {
      let prod = l.p ? store.get('SELECT id FROM products WHERE id=? AND active=1', l.p) : null;
      if (!prod && l.n) prod = store.get('SELECT id FROM products WHERE active=1 AND name = ? COLLATE NOCASE', clean(l.n));
      if (!prod) fail(`Line ${i + 1}: product "${clean(l.n)}" was not found`);
      return { product_id: prod.id, qty: l.q, price: l.pr };
    });
    let customer_id = null;
    if (b.cid) {
      if (!store.get('SELECT id FROM customers WHERE id=? AND active=1', b.cid)) fail(`Customer "${clean(b.cn)}" no longer exists`);
      customer_id = b.cid;
    }
    const sale = S.createSale({ date: b.date, customer_id, items, discount: b.discount, paid: b.paid === undefined ? undefined : b.paid,
      method: b.method, note: clean(b.note) ? `${clean(b.note)} (from phone)` : 'From phone', phone_id: b.id });
    return { status: 'created', id: b.id, invoice_no: sale.invoice_no, total: sale.total, due: sale.due };
  };

  /** All customers (name, phone, udhar) for the phone's "New bill" screen. */
  S.exportCustomersForPhone = (withBalance = true) =>
    S.listCustomers({}).slice(0, 1500).map((c) => ({ i: c.id, n: c.name, p: c.phone || '', ...(withBalance ? { b: c.balance } : {}) }));

  /** Product names for the phone page's suggestion list. Returns one line of text. */
  S.exportProductsForPhone = () => {
    const items = store.all('SELECT id, name, code, cost_price, sale_price, stock, unit FROM products WHERE active = 1 ORDER BY name COLLATE NOCASE')
      .map((p) => ({ i: p.id, n: p.name, k: p.code || '', c: p.cost_price, s: p.sale_price, q: p.stock, u: p.unit || '' }));
    // "at" = the day this stock count was taken, so the phone can say how old the numbers are
    return { count: items.length, text: Packing.pack(PREFIX_PRODUCTS, { v: 1, at: dateStr(), items }) };
  };

  /** Customers who owe money: name, phone, amount, and their last few entries (for the phone's Udhar tab). */
  S.exportUdharForPhone = () => {
    const rows = S.listCustomers({ onlyDue: true }).filter((c) => c.balance > 0.004).slice(0, 400);
    return rows.map((c) => {
      const e = store.all('SELECT date, type, debit, credit, note FROM ledger WHERE customer_id=? ORDER BY date DESC, id DESC LIMIT 6', c.id)
        .map((x) => ({ d: x.date, t: x.type, db: x.debit, cr: x.credit, n: String(x.note || '').slice(0, 60) }));
      return { i: c.id, n: c.name, p: c.phone || '', b: c.balance, e };
    }).sort((a, b) => b.b - a.b);
  };

  /** Wholesalers we owe money to (and all wholesaler names) for the phone page. */
  S.exportKarzForPhone = () => {
    const rows = S.listSuppliers({ onlyDue: true }).slice(0, 300);
    return rows.map((s) => {
      const e = store.all(
        `SELECT l.date, l.type, l.debit, l.credit, l.note, p.name AS product, m.qty AS q FROM supplier_ledger l
         LEFT JOIN stock_moves m ON m.id=l.move_id LEFT JOIN products p ON p.id=m.product_id
         WHERE l.supplier_id=? ORDER BY l.date DESC, l.id DESC LIMIT 6`, s.id)
        .map((x) => ({ d: x.date, t: x.type, db: x.debit, cr: x.credit, n: String(x.product ? `${x.product} × ${x.q}` : x.note || '').slice(0, 60) }));
      return { i: s.id, n: s.name, p: s.phone || '', b: s.balance, e };
    });
  };
  S.exportSupplierNamesForPhone = () => store.all('SELECT name FROM suppliers WHERE active=1 ORDER BY name COLLATE NOCASE LIMIT 300').map((r) => r.name);

  S.dbInfo = () => ({
    file: store.file,
    folder: store.dir,
    backupsFolder: store.backupsDir,
    recovered: store.recovered,
    counts: {
      products: store.get('SELECT COUNT(*) AS n FROM products WHERE active=1').n,
      customers: store.get('SELECT COUNT(*) AS n FROM customers WHERE active=1').n,
      sales: store.get('SELECT COUNT(*) AS n FROM sales').n,
    },
  });

  return S;
}

module.exports = { createService };
