'use strict';
/**
 * Puts a LOCKED (encrypted) copy of the stock list online, so the phone can see the shop's stock
 * even when the laptop is switched off. Free: it uses a secret GitHub "Gist" of the shop owner.
 * - only products, stock and prices are sent (never customers, udhar or sales)
 * - the file is AES-encrypted with a random passphrase that only the laptop and the phone know
 * - the laptop sends a fresh copy a few seconds after any change, and when it is closed
 * Stock only changes while the software is running, so the last copy online is always the true stock.
 */
const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');
const StockCrypto = require('../../docs/stockcrypto.js');

const FILE = 'stock.json';
const PAGES = 'https://izhar-9715184.github.io/crockery-store-manager/';
const ALPHA = 'abcdefghjkmnpqrstuvwxyz23456789';   // no look-alike letters

function randomPass(n = 10) {
  const b = require('crypto').randomBytes(n);
  return Array.from(b, (x) => ALPHA[x % ALPHA.length]).join('');
}
function friendly(e) {
  if (e && e.status === 401) return 'GitHub did not accept this token. Make a new token (with only the "gist" permission) and try again.';
  if (e && e.status === 403) return 'GitHub refused (the token may lack the "gist" permission, or too many requests). Try again later.';
  if (e && e.status === 404) return 'The online copy was not found (the Gist was deleted?). Press Stop, then connect again.';
  if (e && e.code && /ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENETUNREACH/.test(e.code)) return 'No internet connection. It will try again by itself.';
  return (e && e.message) || String(e);
}

class StockSync {
  constructor({ service, store, dir, api = 'https://api.github.com', pagesUrl = PAGES, intervalMs = 3000, pollEvery = 4, onImported, log } = {}) {
    this.service = service; this.store = store; this.api = api; this.pagesUrl = pagesUrl; this.intervalMs = intervalMs;
    this.log = log || (() => {});
    this.pollEvery = pollEvery; this.onImported = onImported || (() => {});
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, 'stocksync.json');
    this.s = this._load();
    this.sentWrites = -1;
    this.busy = null;
    this.timer = null;
    this.waiting = [];     // phone purchases that need the owner's review
    this.errFiles = {};
    this.billErrors = [];  // phone bills that could not be made yet (e.g. not enough stock)
    this.tick = 0;
  }
  _load() { try { return JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch (_) { return {}; } }
  _save() { const t = this.file + '.tmp'; fs.writeFileSync(t, JSON.stringify(this.s, null, 1)); fs.renameSync(t, this.file); }

  _req(method, p, body, token) {
    const u = new URL(this.api + p);
    const lib = u.protocol === 'http:' ? http : https;
    return new Promise((resolve, reject) => {
      const data = body ? JSON.stringify(body) : null;
      const req = lib.request({
        method, hostname: u.hostname, port: u.port || undefined, path: u.pathname + u.search, timeout: 20000,
        headers: { 'User-Agent': 'crockery-store-manager', Accept: 'application/vnd.github+json', 'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}) },
      }, (res) => {
        let out = '';
        res.on('data', (c) => { out += c; });
        res.on('end', () => {
          const exp = res.headers && res.headers['github-authentication-token-expiration'];
          if (token && exp && token === (this.s && this.s.token)) { if (this.s.tokenExp !== String(exp)) { this.s.tokenExp = String(exp); try { this._save(); } catch (_) { /* later */ } } }
          if (res.statusCode >= 200 && res.statusCode < 300) { try { resolve(JSON.parse(out || '{}')); } catch (_) { resolve({}); } }
          else { const e = new Error(`GitHub answered ${res.statusCode}`); e.status = res.statusCode; reject(e); }
        });
      });
      req.on('timeout', () => { req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })); });
      req.on('error', reject);
      if (data) req.write(data);
      req.end();
    });
  }

  link() { return this.s.gistId ? `${this.pagesUrl}#sync=${this.s.gistId}.${this.s.pass}&key=${this.s.token}` : ''; }
  status() {
    return { state: !this.s.gistId ? 'off' : (this.s.lastError ? 'error' : 'ok'), lastOk: this.s.lastOk || null,
      lastError: this.s.lastError || '', link: this.link(), products: this.s.count || 0, waiting: this.waiting.length, billErrors: this.billErrors.map((b) => ({ name: b.name, kind: b.kind, id: b.id, error: b.error, customer: b.customer, total: b.total })), udhar: this.s.udhar !== false, ...this._expiry() };
  }
  /** GitHub tells us (in a header) when the token stops working. Shown so the owner can renew it before that. */
  _expiry() {
    if (!this.s.tokenExp) return { tokenExpires: null, tokenDaysLeft: null };
    const t = Date.parse(String(this.s.tokenExp).replace(' UTC', 'Z').replace(' ', 'T'));
    if (!Number.isFinite(t)) return { tokenExpires: null, tokenDaysLeft: null };
    return { tokenExpires: new Date(t).toISOString(), tokenDaysLeft: Math.ceil((t - Date.now()) / 86400000) };
  }

  async _payload() {
    const out = this.service.exportProductsForPhone();
    const { Packing } = { Packing: require('../../docs/packing.js') };
    const obj = Packing.unpack(out.text, 'CROCKERY-PRODUCTS');
    obj.ts = new Date().toISOString();
    try { obj.shop = String(this.service.getSettings().shop_name || '').slice(0, 60); } catch (_) { /* optional */ }
    if (this.s.udhar !== false) obj.cust = this.service.exportUdharForPhone();    // names + balances of customers who owe money
    if (this.s.udhar !== false) obj.karz = this.service.exportKarzForPhone();     // wholesalers we owe money to
    obj.sups = this.service.exportSupplierNamesForPhone();
    obj.custAll = this.service.exportCustomersForPhone(this.s.udhar !== false);   // for bills written on the phone
    obj.key = this.s.token;   // the phone picks up a renewed token from here, so the link never has to be sent again
    obj.imported = this.service.importedBatchIds();
    obj.spaysDone = this.service.phoneSupplierPayIds();
    obj.paysDone = this.service.phonePaymentIds();   // payments taken on the phone that the laptop has counted
    obj.billsDone = this.service.phoneBillIds();   // lets the phone know which of its lists are already counted
    return { content: await StockCrypto.encrypt(obj, this.s.pass), count: out.count };
  }

  /** First time: make the secret gist. token = GitHub token with only the "gist" permission. */
  async connect(token) {
    token = String(token || '').trim();
    if (token.length < 20) throw new Error('Paste the GitHub token first');
    const old = this.s;
    this.s = { token, pass: randomPass() };           // tried first; the old settings are put back if it fails
    try {
      const { content, count } = await this._payload();
      const g = await this._req('POST', '/gists', { description: 'Crockery shop stock (locked)', public: false, files: { [FILE]: { content } } }, token);
      this.s.gistId = g.id; this.s.count = count; this.s.lastOk = new Date().toISOString(); this.s.lastError = ''; this.lastPushAt = Date.now();
      this.sentWrites = this.store.writes;
      this._save();
      return this.status();
    } catch (e) { this.s = old; throw new Error(friendly(e)); }
  }

  /**
   * The GitHub token ran out (or the owner made a new one): put the new one in WITHOUT changing the link.
   * The phone gets the new token by itself from the locked copy, so nothing has to be done on the phone.
   */
  async replaceToken(token) {
    token = String(token || '').trim();
    if (!this.s.gistId) throw new Error('Online stock is not connected yet');
    if (token.length < 20) throw new Error('Paste the new GitHub token first');
    const old = this.s.token; const oldExp = this.s.tokenExp;
    this.s.token = token; this.s.tokenExp = '';
    try {
      const { content, count } = await this._payload();
      await this._req('PATCH', `/gists/${this.s.gistId}`, { files: { [FILE]: { content } } }, token);
      this.s.count = count; this.s.lastOk = new Date().toISOString(); this.s.lastError = '';
      this.sentWrites = this.store.writes;
      this._save();
      return this.status();
    } catch (e) { this.s.token = old; this.s.tokenExp = oldExp; throw new Error(friendly(e)); }
  }

  /** Sends the stock now (does nothing when nothing changed, unless force). */
  push({ force = false } = {}) {
    if (!this.s.gistId) return Promise.resolve(this.status());
    if (this.busy) return this.busy;
    if (!force && this.store.writes === this.sentWrites) return Promise.resolve(this.status());
    const w = this.store.writes;
    this.busy = (async () => {
      try {
        const { content, count } = await this._payload();
        await this._req('PATCH', `/gists/${this.s.gistId}`, { files: { [FILE]: { content } } }, this.s.token);
        this.sentWrites = w; this.s.count = count; this.s.lastOk = new Date().toISOString(); this.s.lastError = ''; this.lastPushAt = Date.now(); this.backoffUntil = 0;
      } catch (e) {
        this.s.lastError = friendly(e); this.log(`stock sync: ${this.s.lastError}`);
        if (e && (e.status === 403 || e.status === 429)) this.backoffUntil = Date.now() + 120000;   // GitHub asked us to slow down: wait 2 minutes
      }
      this._save();
      this.busy = null;
      return this.status();
    })();
    return this.busy;
  }
  /**
   * Purchases written on the phone arrive as small locked files (maal-*.json) in the same Gist.
   * Exact-match lists are added to the stock at once; the rest wait for review. Handled files are removed.
   */
  async poll() {
    if (!this.s.gistId) return;
    let g;
    try { g = await this._req('GET', `/gists/${this.s.gistId}`, null, this.s.token); }
    catch (e) {
      // a dead key / deleted copy must be seen by the owner even when there is nothing to send; plain "no internet" is not an error
      if (e && (e.status === 401 || e.status === 403 || e.status === 404)) { this.s.lastError = friendly(e); this._save(); }
      return;
    }
    if (this.s.lastError && /did not accept|refused|not found/.test(this.s.lastError)) { this.s.lastError = ''; this._save(); }
    const waiting = [];
    const billErrors = [];
    const remove = {};
    let imported = false;
    for (const [name, f] of Object.entries(g.files || {})) {
      if (/^sp-[\w-]+\.json$/.test(name) && f && !f.truncated) {
        let b = null;
        try {
          b = await StockCrypto.decrypt(f.content, this.s.pass);
          const r = this.service.paySupplierFromPhone(b);
          remove[name] = null;
          if (r.status === 'created') imported = true;
        } catch (e) {
          this.errFiles[name] = f.content;
          billErrors.push({ name, kind: 'sp', id: b && b.id, error: e.message, customer: `${b && b.sn ? b.sn : '?'} (paid to wholesaler)`, total: b && Number(b.amount) || 0 });
        }
        continue;
      }
      if (/^pay-[\w-]+\.json$/.test(name) && f && !f.truncated) {
        let b = null;
        try {
          b = await StockCrypto.decrypt(f.content, this.s.pass);
          const r = this.service.receivePaymentFromPhone(b);
          remove[name] = null;
          if (r.status === 'created') imported = true;
        } catch (e) {
          this.errFiles[name] = f.content;
          billErrors.push({ name, kind: 'pay', id: b && b.id, error: e.message, customer: `${b && b.cn ? b.cn : '?'} (payment received)`, total: b && Number(b.amount) || 0 });
        }
        continue;
      }
      if (/^bill-[\w-]+\.json$/.test(name) && f && !f.truncated) {
        let b = null;
        try {
          b = await StockCrypto.decrypt(f.content, this.s.pass);
          const r = this.service.createSaleFromPhone(b);
          remove[name] = null;
          if (r.status === 'created') imported = true;
        } catch (e) {
          billErrors.push({ name, kind: 'bill', id: b && b.id, error: e.message, customer: b && b.cn ? b.cn : 'Walk-in', total: b && b.lines ? b.lines.reduce((s, l) => s + (Number(l.q) || 0) * (Number(l.pr) || 0), 0) : 0 });
        }
        continue;
      }
      if (!/^maal-[\w-]+\.json$/.test(name) || !f || f.truncated) continue;
      try {
        const batch = await StockCrypto.decrypt(f.content, this.s.pass);
        const text = require('../../docs/packing.js').pack('CROCKERY-MAAL', batch);
        const r = this.service.autoImportPurchase(text);
        if (r.status === 'review') waiting.push({ name, id: r.id, date: r.date, supplier: r.supplier, lines: r.lines, text });
        else { remove[name] = null; if (r.status === 'imported') imported = true; }
      } catch (e) { this.log(`phone list ${name}: ${e.message}`); }
    }
    this.waiting = waiting;
    this.billErrors = billErrors;
    if (Object.keys(remove).length) {
      try { await this._req('PATCH', `/gists/${this.s.gistId}`, { files: remove }, this.s.token); } catch (e) { /* removed next time */ }
    }
    if (imported) { try { this.onImported(); } catch (_) { /* screen refresh only */ } await this.push({ force: true }); }
  }
  /** Remove a phone bill that cannot be made (the owner will write it again by hand if needed). */
  /** A payment from the phone that could not find its person (renamed, typo ...): the owner picks the right one. */
  async assignPayment(name, targetId) {
    if (!/^(sp|pay)-[\w-]+\.json$/.test(String(name))) throw new Error('Not a payment');
    const content = this.errFiles[name];
    if (!content) throw new Error('This payment is no longer waiting. Press "Send stock now" and look again.');
    const b = await StockCrypto.decrypt(content, this.s.pass);
    if (name.startsWith('sp-')) this.service.paySupplierFromPhone(b, Number(targetId)); else this.service.receivePaymentFromPhone(b, Number(targetId));
    delete this.errFiles[name];
    this.billErrors = this.billErrors.filter((x) => x.name !== name);
    try { await this._req('PATCH', `/gists/${this.s.gistId}`, { files: { [name]: null } }, this.s.token); } catch (e) { /* removed next time: it is counted only once */ }
    try { this.onImported(); } catch (_) { /* screen */ }
    await this.push({ force: true });
    return this.status();
  }
  async dismissBill(name) {
    if (!/^(bill|pay|sp)-[\w-]+\.json$/.test(name)) throw new Error('Not a phone bill');
    await this._req('PATCH', `/gists/${this.s.gistId}`, { files: { [name]: null } }, this.s.token);
    this.billErrors = this.billErrors.filter((b) => b.name !== name);
    return this.status();
  }
  waitingList() { return this.waiting.map((w) => ({ id: w.id, date: w.date, supplier: w.supplier, lines: w.lines, text: w.text })); }

  dirty() { return !!this.s.gistId && this.store.writes !== this.sentWrites; }
  /** Every few minutes the laptop says "I am alive" (a fresh time in the locked copy), so the phone can tell a closed laptop from a quiet shop. */
  heartbeatDue() { return !!this.s.gistId && Date.now() - (this.lastPushAt || 0) > (this.heartbeatMs || 5 * 60 * 1000); }

  /** Choose whether customers' udhar is also put online (locked) for the phone's Udhar tab. */
  async setUdhar(on) {
    this.s.udhar = !!on; this._save();
    return this.push({ force: true });
  }

  stop() {
    this.s = {}; this.sentWrites = -1; this._save();
    return this.status();
  }
  start() {
    if (this.timer) return;
    // every few seconds: send what changed (a quick local check, nothing is sent when nothing changed);
    // every 4th time also look for what the phone sent
    this.timer = setInterval(() => {
      this.tick++;
      if (this.ticking) return;
      this.ticking = true;
      (this.tick % this.pollEvery === 0 ? this.poll() : Promise.resolve()).catch(() => {}).then(() => (Date.now() < (this.backoffUntil || 0) ? null : this.push({ force: this.heartbeatDue() }))).catch(() => {})
        .then(() => { this.ticking = false; });
    }, this.intervalMs);
    if (this.timer.unref) this.timer.unref();
    setTimeout(() => { this.poll().catch(() => {}).then(() => this.push({ force: true })).catch(() => {}); }, 4000).unref();
  }
  /** Last copy when the program is closed (max ~6 s). */
  async pushOnExit() {
    if (!this.dirty()) return;
    await Promise.race([this.push().catch(() => {}), new Promise((r) => setTimeout(r, 6000))]);
  }
}

module.exports = { StockSync };
