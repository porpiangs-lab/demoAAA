const cookieSession = require('cookie-session');
const express = require('express');
const rateLimit = require('express-rate-limit');
const helmet = require('helmet');
const { randomBytes, scrypt, timingSafeEqual } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { promisify } = require('node:util');
const initSqlJs = require('sql.js');

const sessionSecret = process.env.SESSION_SECRET;
if (typeof sessionSecret !== 'string' || sessionSecret.length < 32) {
  throw new Error('กรุณาตั้งค่า SESSION_SECRET อย่างน้อย 32 ตัวอักษร');
}

const deriveKey = promisify(scrypt);
const productTypes = ['อ่อน', 'แก่'];
const pageSize = 10;
const publicDirectory = path.join(__dirname, 'public');
const app = express();
let database;
let SQL;

class AppError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function run(sql, parameters = []) {
  database.run(sql, parameters);
}

function rows(sql, parameters = []) {
  const statement = database.prepare(sql);
  try {
    statement.bind(parameters);
    const result = [];
    while (statement.step()) result.push(statement.getAsObject());
    return result;
  } finally {
    statement.free();
  }
}

function saveDatabase() {
  const temporaryPath = `${process.env.MULBERRY_DB_PATH}.tmp`;
  fs.writeFileSync(temporaryPath, Buffer.from(database.export()));
  fs.renameSync(temporaryPath, process.env.MULBERRY_DB_PATH);
}

function transaction(action) {
  const before = database.export();
  run('BEGIN TRANSACTION');
  try {
    const result = action();
    run('COMMIT');
    try {
      saveDatabase();
    } catch (error) {
      database.close();
      database = new SQL.Database(before);
      throw new AppError(500, `บันทึกฐานข้อมูลไม่สำเร็จ: ${error.message}`);
    }
    return result;
  } catch (error) {
    try {
      run('ROLLBACK');
    } catch {
      // The database may already have been restored after a failed write.
    }
    throw error;
  }
}

function requiredText(value, label, maximumLength = 120) {
  if (typeof value !== 'string' || value.trim() === '' || value.trim().length > maximumLength) {
    throw new AppError(400, `กรุณากรอก${label}ให้ถูกต้อง`);
  }
  return value.trim();
}

function positiveNumber(value, label) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) {
    throw new AppError(400, `${label}ต้องมากกว่า 0`);
  }
  return number;
}

function normalizePhone(value) {
  const phone = requiredText(value, 'เบอร์โทร', 40).replace(/[^\d]/g, '');
  if (phone.length < 9 || phone.length > 15) throw new AppError(400, 'กรุณากรอกเบอร์โทรให้ถูกต้อง');
  return phone;
}

function validatePassword(password) {
  if (typeof password !== 'string' || password.length < 12 || password.length > 128) {
    throw new AppError(400, 'รหัสผ่านต้องมีความยาว 12–128 ตัวอักษร');
  }
  if (!/\p{L}/u.test(password) || !/\d/u.test(password)) {
    throw new AppError(400, 'รหัสผ่านต้องมีทั้งตัวอักษรและตัวเลข');
  }
}

async function hashPassword(password) {
  const salt = randomBytes(16);
  const hash = await deriveKey(password, salt, 64);
  return { salt: salt.toString('hex'), hash: hash.toString('hex') };
}

async function verifyPassword(password, account) {
  const salt = account ? Buffer.from(account.salt, 'hex') : Buffer.alloc(16, 0xA5);
  const expected = account ? Buffer.from(account.password_hash, 'hex') : Buffer.alloc(64);
  const actual = await deriveKey(password, salt, 64);
  return Boolean(account && salt.length === 16 && expected.length === 64 && timingSafeEqual(actual, expected));
}

function asyncRoute(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

function requireRole(role) {
  return (req, _res, next) => {
    if (!req.session || req.session.role !== role || !Number.isInteger(req.session.userId)) {
      next(new AppError(401, 'กรุณาเข้าสู่ระบบก่อนใช้งาน'));
      return;
    }
    next();
  };
}

function setSession(req, account) {
  const session = { userId: Number(account.id), role: account.role };
  if (account.customer_id !== undefined && account.customer_id !== null) {
    session.customerId = Number(account.customer_id);
  }
  req.session = session;
}

function adminSetupRequired() {
  return Number(rows("SELECT COUNT(*) AS count FROM users WHERE role = 'admin'")[0].count) === 0;
}

function pageRequest(req) {
  const parsedPage = Number.parseInt(req.query.page, 10);
  const page = Number.isFinite(parsedPage) && parsedPage > 0 ? Math.min(parsedPage, 100000) : 1;
  const search = typeof req.query.search === 'string' ? req.query.search.trim().slice(0, 100) : '';
  return { page, offset: (page - 1) * pageSize, search };
}

function pageResponse(page, total, items) {
  return { items, page, pageSize, total, totalPages: Math.max(1, Math.ceil(total / pageSize)) };
}

function validateDate(value, label = 'วันที่') {
  const date = requiredText(value, label, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new AppError(400, `กรุณาเลือก${label}`);
  const parsed = new Date(`${date}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    throw new AppError(400, `${label}ไม่ถูกต้อง`);
  }
  return date;
}

function readProductType(value) {
  const productType = requiredText(value, 'ชนิดใบ', 20);
  if (!productTypes.includes(productType)) throw new AppError(400, 'เลือกชนิดใบไม่ถูกต้อง');
  return productType;
}

function readPaymentMethod(value) {
  if (!['เงินสด', 'เงินโอน'].includes(value)) throw new AppError(400, 'เลือกวิธีชำระเงินไม่ถูกต้อง');
  return value;
}

function orderCode(id) {
  return `ORD-${String(id).padStart(6, '0')}`;
}

function purchaseCode(id) {
  return `BUY-${String(id).padStart(6, '0')}`;
}

function createOrderRecord(input) {
  const productType = readProductType(input.productType);
  const quantity = positiveNumber(input.quantity, 'จำนวน');
  const requestedDate = validateDate(input.requestedDate, 'วันที่ต้องการรับ');
  const price = rows('SELECT unit_price FROM prices WHERE product_type = ?', [productType])[0];
  if (!price) throw new AppError(409, 'รายการนี้ยังไม่เปิดรับคำสั่งซื้อ กรุณาติดต่อร้าน');
  const unitPrice = Number(price.unit_price);
  const total = Math.round(quantity * unitPrice * 100) / 100;
  if (!Number.isFinite(total) || total <= 0) throw new AppError(400, 'ข้อมูลคำสั่งซื้อไม่ถูกต้อง');

  return transaction(() => {
    let customerId = input.customerId || null;
    let customerName = 'ลูกค้าทั่วไป';
    let phone = '';
    let customerKind = 'anonymous';

    if (customerId) {
      const customer = rows('SELECT * FROM customers WHERE id = ?', [customerId])[0];
      if (!customer) throw new AppError(404, 'ไม่พบรายชื่อลูกค้า');
      customerName = `${customer.first_name} ${customer.last_name}`.trim();
      phone = customer.phone || '';
      customerKind = input.registeredProfile ? 'registered' : 'identified';
    } else if (input.customerInfo) {
      const firstName = requiredText(input.customerInfo.firstName, 'ชื่อ', 80);
      const lastName = requiredText(input.customerInfo.lastName, 'นามสกุล', 100);
      phone = normalizePhone(input.customerInfo.phone);
      customerName = `${firstName} ${lastName}`;
      const registeredProfile = input.registeredProfile;
      if (registeredProfile) {
        customerId = Number(registeredProfile.customer_id);
        run(
          'UPDATE customers SET first_name = ?, last_name = ?, phone = ? WHERE id = ?',
          [firstName, lastName, phone, customerId]
        );
        customerKind = 'registered';
      } else {
        run(
          'INSERT INTO customers (first_name, last_name, phone, created_at) VALUES (?, ?, ?, ?)',
          [firstName, lastName, phone, new Date().toISOString()]
        );
        customerId = rows('SELECT last_insert_rowid() AS id')[0].id;
        customerKind = 'identified';
      }
    }

    const stock = rows('SELECT quantity FROM stock WHERE product_type = ?', [productType])[0];
    if (!stock || Number(stock.quantity) < quantity) {
      throw new AppError(409, 'ขออภัย สินค้าที่เลือกยังไม่พร้อมให้จอง');
    }
    const now = new Date().toISOString();
    run(
      `INSERT INTO orders
       (order_code, customer_id, customer_name, phone, customer_kind, channel, product_type,
        quantity, requested_date, unit_price, total, deposit_due, paid_total, status, stock_reserved, created_at)
       VALUES ('pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'จองแล้ว', 1, ?)`,
      [customerId, customerName, phone, customerKind, input.channel, productType, quantity,
        requestedDate, unitPrice, total, Math.round(total * 50) / 100, now]
    );
    const id = Number(rows('SELECT last_insert_rowid() AS id')[0].id);
    const code = orderCode(id);
    run('UPDATE orders SET order_code = ? WHERE id = ?', [code, id]);
    run('UPDATE stock SET quantity = quantity - ? WHERE product_type = ?', [quantity, productType]);
    run(
      `INSERT INTO stock_log (product_type, action, quantity, before_qty, after_qty, reason, created_at)
       VALUES (?, 'ตัดออก', ?, ?, ?, ?, ?)`,
      [productType, quantity, Number(stock.quantity), Number(stock.quantity) - quantity, `จองสินค้า ${code}`, now]
    );
    return { id, orderCode: code, status: 'จองแล้ว', total };
  });
}

function createPurchaseRecord(input) {
  const productType = readProductType(input.productType);
  const quantity = positiveNumber(input.quantity, 'จำนวน');
  const unitPrice = positiveNumber(input.unitPrice, 'ราคาซื้อ');
  const receivedDate = validateDate(input.receivedDate, 'วันที่รับซื้อ');
  const total = Math.round(quantity * unitPrice * 100) / 100;
  if (!Number.isFinite(total) || total <= 0) throw new AppError(400, 'ยอดรับซื้อไม่ถูกต้อง');

  return transaction(() => {
    let supplierId = Number(input.supplierId) || null;
    let supplierName = 'ผู้ขายทั่วไป';
    let supplierPhone = '';
    if (supplierId) {
      const supplier = rows('SELECT * FROM suppliers WHERE id = ?', [supplierId])[0];
      if (!supplier) throw new AppError(404, 'ไม่พบรายชื่อผู้ขาย');
      supplierName = supplier.name;
      supplierPhone = supplier.phone || '';
    } else if (typeof input.supplierName === 'string' && input.supplierName.trim()) {
      supplierName = requiredText(input.supplierName, 'ชื่อผู้ขาย', 120);
      supplierPhone = typeof input.supplierPhone === 'string' ? input.supplierPhone.trim().slice(0, 40) : '';
      run(
        'INSERT INTO suppliers (name, phone, notes, created_at) VALUES (?, ?, ?, ?)',
        [supplierName, supplierPhone, '', new Date().toISOString()]
      );
      supplierId = Number(rows('SELECT last_insert_rowid() AS id')[0].id);
    }
    const now = new Date().toISOString();
    const current = rows('SELECT quantity FROM stock WHERE product_type = ?', [productType])[0];
    const before = Number(current.quantity);
    const after = before + quantity;
    if (!Number.isFinite(after)) throw new AppError(400, 'ยอดสต็อกเกินค่าที่รองรับ');
    run(
      `INSERT INTO purchases
       (purchase_code, supplier_id, supplier_name, supplier_phone, product_type, quantity,
        unit_price, total, paid_total, received_date, created_at)
       VALUES ('pending', ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      [supplierId, supplierName, supplierPhone, productType, quantity, unitPrice, total, receivedDate, now]
    );
    const id = Number(rows('SELECT last_insert_rowid() AS id')[0].id);
    const code = purchaseCode(id);
    run('UPDATE purchases SET purchase_code = ? WHERE id = ?', [code, id]);
    run('UPDATE stock SET quantity = ? WHERE product_type = ?', [after, productType]);
    run(
      `INSERT INTO stock_log (product_type, action, quantity, before_qty, after_qty, reason, created_at)
       VALUES (?, 'รับเข้า', ?, ?, ?, ?, ?)`,
      [productType, quantity, before, after, `รับซื้อ ${code}`, now]
    );
    return { id, purchaseCode: code, supplierName, productType, quantity, unitPrice, total, receivedDate };
  });
}

function recordPayment(kind, id, input) {
  const amount = positiveNumber(input.amount, 'ยอดรับชำระ');
  const method = readPaymentMethod(input.method);
  const paymentNote = typeof input.note === 'string' ? input.note.trim().slice(0, 120) : '';
  return transaction(() => {
    const table = kind === 'sale' ? 'orders' : 'purchases';
    const paymentTable = kind === 'sale' ? 'sale_payments' : 'purchase_payments';
    const entity = rows(`SELECT * FROM ${table} WHERE id = ?`, [id])[0];
    if (!entity) throw new AppError(404, 'ไม่พบรายการ');
    if (kind === 'sale' && entity.status === 'ยกเลิก') throw new AppError(409, 'รายการที่ยกเลิกแล้วไม่รับชำระเงิน');
    const outstanding = Number(entity.total) - Number(entity.paid_total);
    if (amount > outstanding + 0.001) throw new AppError(400, 'ยอดรับชำระเกินยอดคงเหลือ');
    const paid = Math.round((Number(entity.paid_total) + amount) * 100) / 100;
    const now = new Date().toISOString();
    run(
      `INSERT INTO ${paymentTable} (${kind === 'sale' ? 'order_id' : 'purchase_id'}, method, amount, note, paid_at)
       VALUES (?, ?, ?, ?, ?)`,
      [id, method, amount, paymentNote, now]
    );
    run(`UPDATE ${table} SET paid_total = ? WHERE id = ?`, [paid, id]);
    return { id, method, amount, paidTotal: paid, outstanding: Math.round((Number(entity.total) - paid) * 100) / 100, paidAt: now };
  });
}

function receiptData(kind, id) {
  const table = kind === 'sale' ? 'orders' : 'purchases';
  const paymentTable = kind === 'sale' ? 'sale_payments' : 'purchase_payments';
  const foreignKey = kind === 'sale' ? 'order_id' : 'purchase_id';
  const record = rows(`SELECT * FROM ${table} WHERE id = ?`, [id])[0];
  if (!record) throw new AppError(404, 'ไม่พบรายการ');
  const payments = rows(`SELECT method, amount, note, paid_at FROM ${paymentTable} WHERE ${foreignKey} = ? ORDER BY id`, [id]);
  return { type: kind, record, payments };
}

function paginatedList(req, table, countSql, listSql, values = []) {
  const { page, offset, search } = pageRequest(req);
  const pattern = `%${search}%`;
  const total = Number(rows(countSql, [...values, pattern])[0].count);
  const items = rows(listSql, [...values, pattern, pageSize, offset]);
  return pageResponse(page, total, items);
}

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'ลองทำรายการใหม่ภายหลัง' }
});
const orderLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'ส่งคำสั่งซื้อบ่อยเกินไป กรุณาลองใหม่ภายหลัง' }
});

app.set('trust proxy', process.env.NODE_ENV === 'production' ? 1 : false);
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'"],
      imgSrc: ["'self'", 'data:'],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'"],
      frameAncestors: ["'none'"]
    }
  }
}));
app.use(express.json({ limit: '16kb' }));
app.use(cookieSession({
  name: 'mulberry_session',
  keys: [sessionSecret],
  httpOnly: true,
  secure: process.env.NODE_ENV === 'production',
  sameSite: 'strict',
  maxAge: 8 * 60 * 60 * 1000
}));
app.use('/api', (req, _res, next) => {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
    next();
    return;
  }
  if (req.get('sec-fetch-site') === 'cross-site') {
    next(new AppError(403, 'คำขอข้ามเว็บไซต์ไม่ได้รับอนุญาต'));
    return;
  }
  const origin = req.get('origin');
  if (origin) {
    try {
      if (new URL(origin).host !== req.get('host')) {
        next(new AppError(403, 'คำขอข้ามเว็บไซต์ไม่ได้รับอนุญาต'));
        return;
      }
    } catch {
      next(new AppError(403, 'คำขอไม่ได้รับอนุญาต'));
      return;
    }
  }
  next();
});

app.get('/api/session', (req, res) => {
  if (!req.session || !Number.isInteger(req.session.userId)) {
    res.json({ authenticated: false });
    return;
  }
  const account = rows(
    `SELECT u.id, u.username, u.phone, u.role, c.first_name, c.last_name, u.customer_id
     FROM users u LEFT JOIN customers c ON c.id = u.customer_id WHERE u.id = ?`,
    [req.session.userId]
  )[0];
  if (!account || account.role !== req.session.role) {
    req.session = null;
    res.json({ authenticated: false });
    return;
  }
  res.json({
    authenticated: true,
    role: account.role,
    username: account.username,
    firstName: account.first_name,
    lastName: account.last_name,
    phone: account.phone
  });
});

app.post('/api/register', authLimiter, asyncRoute(async (req, res) => {
  const firstName = requiredText(req.body.firstName, 'ชื่อ', 80);
  const lastName = requiredText(req.body.lastName, 'นามสกุล', 100);
  const phone = normalizePhone(req.body.phone);
  if (req.body.consent !== true) throw new AppError(400, 'กรุณายอมรับการใช้ข้อมูลเพื่อจัดการคำสั่งซื้อ');
  validatePassword(req.body.password);
  const credentials = await hashPassword(req.body.password);
  const createdAt = new Date().toISOString();

  const account = transaction(() => {
    if (rows("SELECT id FROM users WHERE phone = ? AND role = 'customer'", [phone]).length > 0) {
      throw new AppError(409, 'เบอร์โทรนี้ลงทะเบียนแล้ว');
    }
    run(
      'INSERT INTO customers (first_name, last_name, phone, created_at) VALUES (?, ?, ?, ?)',
      [firstName, lastName, phone, createdAt]
    );
    const customerId = Number(rows('SELECT last_insert_rowid() AS id')[0].id);
    run(
      `INSERT INTO users (phone, customer_id, role, password_hash, salt, created_at, consent_at)
       VALUES (?, ?, 'customer', ?, ?, ?, ?)`,
      [phone, customerId, credentials.hash, credentials.salt, createdAt, createdAt]
    );
    return rows('SELECT id, customer_id, role FROM users WHERE id = last_insert_rowid()')[0];
  });
  setSession(req, account);
  res.status(201).json({ authenticated: true, role: 'customer', firstName, lastName, phone });
}));

app.post('/api/login', authLimiter, asyncRoute(async (req, res) => {
  const phone = normalizePhone(req.body.phone);
  const password = req.body.password;
  if (typeof password !== 'string' || password.length === 0 || password.length > 128) {
    throw new AppError(401, 'เบอร์โทรหรือรหัสผ่านไม่ถูกต้อง');
  }
  const account = rows(
    `SELECT u.id, u.phone, u.customer_id, u.role, u.password_hash, u.salt, c.first_name, c.last_name
     FROM users u JOIN customers c ON c.id = u.customer_id
     WHERE u.phone = ? AND u.role = 'customer'`,
    [phone]
  )[0];
  if (!await verifyPassword(password, account)) throw new AppError(401, 'เบอร์โทรหรือรหัสผ่านไม่ถูกต้อง');
  setSession(req, account);
  res.json({ authenticated: true, role: 'customer', firstName: account.first_name, lastName: account.last_name, phone });
}));

app.post('/api/logout', (req, res) => {
  req.session = null;
  res.status(204).end();
});

app.get('/api/orders/mine', requireRole('customer'), (req, res) => {
  const { page, offset, search } = pageRequest(req);
  const pattern = `%${search}%`;
  const total = Number(rows(
    `SELECT COUNT(*) AS count FROM orders
     WHERE customer_id = ? AND (order_code LIKE ? OR product_type LIKE ? OR status LIKE ?)`,
    [req.session.customerId, pattern, pattern, pattern]
  )[0].count);
  const items = rows(
    `SELECT order_code, product_type, quantity, requested_date, status, created_at
     FROM orders
     WHERE customer_id = ? AND (order_code LIKE ? OR product_type LIKE ? OR status LIKE ?)
     ORDER BY id DESC LIMIT ? OFFSET ?`,
    [req.session.customerId, pattern, pattern, pattern, pageSize, offset]
  );
  res.json(pageResponse(page, total, items));
});

app.post('/api/orders', orderLimiter, requireRole('customer'), asyncRoute(async (req, res) => {
  const firstName = requiredText(req.body.firstName, 'ชื่อ', 80);
  const lastName = requiredText(req.body.lastName, 'นามสกุล', 100);
  const phone = normalizePhone(req.body.phone);
  const account = rows(
    `SELECT u.customer_id FROM users u WHERE u.id = ? AND u.role = 'customer'`,
    [req.session.userId]
  )[0];
  if (!account) throw new AppError(401, 'กรุณาเข้าสู่ระบบใหม่');
  const result = createOrderRecord({
    customerId: Number(account.customer_id),
    registeredProfile: { customer_id: Number(account.customer_id) },
    customerInfo: { firstName, lastName, phone },
    channel: 'ออนไลน์',
    productType: req.body.productType,
    quantity: req.body.quantity,
    requestedDate: req.body.requestedDate
  });
  res.status(201).json({ orderCode: result.orderCode, status: result.status });
}));

app.get('/api/admin/status', (req, res) => {
  res.json({
    setupRequired: Number(rows("SELECT COUNT(*) AS count FROM users WHERE role = 'admin'")[0].count) === 0,
    authenticated: Boolean(req.session && req.session.role === 'admin')
  });
});

app.post('/api/admin/setup', authLimiter, asyncRoute(async (req, res) => {
  const setupRequired = Number(rows("SELECT COUNT(*) AS count FROM users WHERE role = 'admin'")[0].count) === 0;
  if (!setupRequired) throw new AppError(409, 'ตั้งค่าผู้ดูแลระบบไว้แล้ว');
  const configuredToken = process.env.ADMIN_SETUP_TOKEN;
  if (typeof configuredToken !== 'string' || configuredToken.length < 32) {
    throw new AppError(503, 'ผู้ดูแลระบบยังไม่ได้ตั้งค่า setup token บนเซิร์ฟเวอร์');
  }
  const supplied = typeof req.body.setupToken === 'string' ? Buffer.from(req.body.setupToken) : Buffer.alloc(0);
  const expected = Buffer.from(configuredToken);
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
    throw new AppError(403, 'setup token ไม่ถูกต้อง');
  }
  const username = requiredText(req.body.username, 'ชื่อผู้ใช้', 64);
  if (username.length < 3) throw new AppError(400, 'ชื่อผู้ใช้ต้องมีอย่างน้อย 3 ตัวอักษร');
  validatePassword(req.body.password);
  const credentials = await hashPassword(req.body.password);
  const account = transaction(() => {
    if (Number(rows("SELECT COUNT(*) AS count FROM users WHERE role = 'admin'")[0].count) > 0) {
      throw new AppError(409, 'ตั้งค่าผู้ดูแลระบบไว้แล้ว');
    }
    run(
      `INSERT INTO users (username, role, password_hash, salt, created_at)
       VALUES (?, 'admin', ?, ?, ?)`,
      [username, credentials.hash, credentials.salt, new Date().toISOString()]
    );
    return rows('SELECT id, role FROM users WHERE id = last_insert_rowid()')[0];
  });
  setSession(req, account);
  res.status(201).json({ authenticated: true, username });
}));

app.post('/api/admin/login', authLimiter, asyncRoute(async (req, res) => {
  const username = requiredText(req.body.username, 'ชื่อผู้ใช้', 64);
  const password = req.body.password;
  if (typeof password !== 'string' || password.length === 0 || password.length > 128) {
    throw new AppError(401, 'ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง');
  }
  const account = rows(
    "SELECT id, role, password_hash, salt FROM users WHERE username = ? AND role = 'admin'",
    [username]
  )[0];
  if (!await verifyPassword(password, account)) throw new AppError(401, 'ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง');
  setSession(req, account);
  res.json({ authenticated: true, username });
}));

app.get('/api/admin/orders', requireRole('admin'), (req, res) => {
  const { page, offset, search } = pageRequest(req);
  const pattern = `%${search}%`;
  const total = Number(rows(
    `SELECT COUNT(*) AS count FROM orders
     WHERE order_code LIKE ? OR customer_name LIKE ? OR phone LIKE ?`,
    [pattern, pattern, pattern]
  )[0].count);
  const items = rows(
    `SELECT id, order_code, customer_id, customer_name, phone, customer_kind, channel,
            product_type, quantity, requested_date, unit_price, total, deposit_due,
            paid_total, status, stock_reserved, created_at
     FROM orders
     WHERE order_code LIKE ? OR customer_name LIKE ? OR phone LIKE ?
     ORDER BY id DESC LIMIT ? OFFSET ?`,
    [pattern, pattern, pattern, pageSize, offset]
  );
  res.json(pageResponse(page, total, items));
});

app.get('/api/admin/orders/:id', requireRole('admin'), (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) throw new AppError(400, 'เลขที่รายการไม่ถูกต้อง');
  res.json(receiptData('sale', id));
});

app.post('/api/admin/orders', requireRole('admin'), (req, res, next) => {
  try {
    const customerId = req.body.customerId ? Number(req.body.customerId) : null;
    if (customerId !== null && (!Number.isInteger(customerId) || customerId < 1)) {
      throw new AppError(400, 'เลือกรายชื่อลูกค้าไม่ถูกต้อง');
    }
    const customerInfo = req.body.firstName || req.body.lastName || req.body.phone
      ? { firstName: req.body.firstName, lastName: req.body.lastName, phone: req.body.phone }
      : null;
    if (customerId && customerInfo) throw new AppError(400, 'เลือกลูกค้าจากรายชื่อหรือกรอกลูกค้าใหม่อย่างใดอย่างหนึ่ง');
    const result = createOrderRecord({
      customerId,
      customerInfo,
      channel: 'หน้าร้าน',
      productType: req.body.productType,
      quantity: req.body.quantity,
      requestedDate: req.body.requestedDate
    });
    res.status(201).json(result);
  } catch (error) {
    next(error);
  }
});

app.post('/api/admin/orders/:id/payments', requireRole('admin'), (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id < 1) throw new AppError(400, 'เลขที่รายการไม่ถูกต้อง');
    res.status(201).json(recordPayment('sale', id, req.body));
  } catch (error) {
    next(error);
  }
});

app.post('/api/admin/orders/:id/status', requireRole('admin'), (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const status = req.body.status;
    if (!Number.isInteger(id) || id < 1) throw new AppError(400, 'เลขที่รายการไม่ถูกต้อง');
    if (!['รับสินค้าแล้ว', 'ยกเลิก'].includes(status)) throw new AppError(400, 'เลือกสถานะไม่ถูกต้อง');
    const result = transaction(() => {
      const order = rows('SELECT * FROM orders WHERE id = ?', [id])[0];
      if (!order) throw new AppError(404, 'ไม่พบคำสั่งซื้อ');
      if (order.status === 'รับสินค้าแล้ว' || order.status === 'ยกเลิก') {
        throw new AppError(409, 'คำสั่งซื้อนี้ปิดรายการแล้ว');
      }
      if (status === 'ยกเลิก') {
        if (Number(order.paid_total) > 0) throw new AppError(409, 'มีประวัติรับชำระแล้ว กรุณาตรวจสอบก่อนยกเลิก');
        if (Number(order.stock_reserved) === 1) {
          const current = rows('SELECT quantity FROM stock WHERE product_type = ?', [order.product_type])[0];
          const before = Number(current.quantity);
          const after = before + Number(order.quantity);
          run('UPDATE stock SET quantity = ? WHERE product_type = ?', [after, order.product_type]);
          run(
            `INSERT INTO stock_log (product_type, action, quantity, before_qty, after_qty, reason, created_at)
             VALUES (?, 'รับเข้า', ?, ?, ?, ?, ?)`,
            [order.product_type, Number(order.quantity), before, after, `คืนสต็อก ยกเลิก ${order.order_code}`, new Date().toISOString()]
          );
        }
        run('UPDATE orders SET status = ?, stock_reserved = 0 WHERE id = ?', [status, id]);
      } else {
        run('UPDATE orders SET status = ?, stock_reserved = 0 WHERE id = ?', [status, id]);
      }
      return rows('SELECT order_code, status FROM orders WHERE id = ?', [id])[0];
    });
    res.json(result);
  } catch (error) {
    next(error);
  }
});

app.get('/api/admin/customers', requireRole('admin'), (req, res) => {
  const { page, offset, search } = pageRequest(req);
  const pattern = `%${search}%`;
  const total = Number(rows(
    'SELECT COUNT(*) AS count FROM customers WHERE first_name LIKE ? OR last_name LIKE ? OR phone LIKE ?',
    [pattern, pattern, pattern]
  )[0].count);
  const items = rows(
    `SELECT c.id, c.first_name, c.last_name, c.phone, c.created_at,
            COUNT(o.id) AS order_count, COALESCE(SUM(o.total), 0) AS total_sales
     FROM customers c LEFT JOIN orders o ON o.customer_id = c.id AND o.status != 'ยกเลิก'
     WHERE c.first_name LIKE ? OR c.last_name LIKE ? OR c.phone LIKE ?
     GROUP BY c.id ORDER BY c.id DESC LIMIT ? OFFSET ?`,
    [pattern, pattern, pattern, pageSize, offset]
  );
  res.json(pageResponse(page, total, items));
});

app.post('/api/admin/customers', requireRole('admin'), (req, res, next) => {
  try {
    const firstName = requiredText(req.body.firstName, 'ชื่อ', 80);
    const lastName = requiredText(req.body.lastName, 'นามสกุล', 100);
    const phone = normalizePhone(req.body.phone);
    const id = transaction(() => {
      run(
        'INSERT INTO customers (first_name, last_name, phone, created_at) VALUES (?, ?, ?, ?)',
        [firstName, lastName, phone, new Date().toISOString()]
      );
      return Number(rows('SELECT last_insert_rowid() AS id')[0].id);
    });
    res.status(201).json({ id, firstName, lastName, phone });
  } catch (error) {
    next(error);
  }
});

app.get('/api/admin/customers/:id', requireRole('admin'), (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) throw new AppError(400, 'เลขที่ลูกค้าไม่ถูกต้อง');
  const customer = rows('SELECT * FROM customers WHERE id = ?', [id])[0];
  if (!customer) throw new AppError(404, 'ไม่พบรายชื่อลูกค้า');
  const orders = rows('SELECT * FROM orders WHERE customer_id = ? ORDER BY id DESC LIMIT 200', [id]);
  res.json({
    customer,
    orders: orders.map((order) => ({
      ...order,
      payments: rows('SELECT method, amount, note, paid_at FROM sale_payments WHERE order_id = ? ORDER BY id', [order.id])
    }))
  });
});

app.get('/api/admin/suppliers', requireRole('admin'), (req, res) => {
  const { page, offset, search } = pageRequest(req);
  const pattern = `%${search}%`;
  const total = Number(rows(
    'SELECT COUNT(*) AS count FROM suppliers WHERE name LIKE ? OR phone LIKE ?',
    [pattern, pattern]
  )[0].count);
  const items = rows(
    `SELECT s.id, s.name, s.phone, s.notes, s.created_at,
            COUNT(p.id) AS purchase_count, COALESCE(SUM(p.total), 0) AS total_purchases
     FROM suppliers s LEFT JOIN purchases p ON p.supplier_id = s.id
     WHERE s.name LIKE ? OR s.phone LIKE ?
     GROUP BY s.id ORDER BY s.id DESC LIMIT ? OFFSET ?`,
    [pattern, pattern, pageSize, offset]
  );
  res.json(pageResponse(page, total, items));
});

app.post('/api/admin/suppliers', requireRole('admin'), (req, res, next) => {
  try {
    const name = requiredText(req.body.name, 'ชื่อผู้ขาย', 120);
    const phone = typeof req.body.phone === 'string' ? req.body.phone.trim().slice(0, 40) : '';
    const notes = typeof req.body.notes === 'string' ? req.body.notes.trim().slice(0, 500) : '';
    const id = transaction(() => {
      run(
        'INSERT INTO suppliers (name, phone, notes, created_at) VALUES (?, ?, ?, ?)',
        [name, phone, notes, new Date().toISOString()]
      );
      return Number(rows('SELECT last_insert_rowid() AS id')[0].id);
    });
    res.status(201).json({ id, name, phone });
  } catch (error) {
    next(error);
  }
});

app.get('/api/admin/suppliers/:id', requireRole('admin'), (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) throw new AppError(400, 'เลขที่ผู้ขายไม่ถูกต้อง');
  const supplier = rows('SELECT * FROM suppliers WHERE id = ?', [id])[0];
  if (!supplier) throw new AppError(404, 'ไม่พบรายชื่อผู้ขาย');
  const purchases = rows('SELECT * FROM purchases WHERE supplier_id = ? ORDER BY id DESC LIMIT 200', [id]);
  res.json({
    supplier,
    purchases: purchases.map((purchase) => ({
      ...purchase,
      payments: rows('SELECT method, amount, note, paid_at FROM purchase_payments WHERE purchase_id = ? ORDER BY id', [purchase.id])
    }))
  });
});

app.get('/api/admin/purchases', requireRole('admin'), (req, res) => {
  const { page, offset, search } = pageRequest(req);
  const pattern = `%${search}%`;
  const total = Number(rows(
    'SELECT COUNT(*) AS count FROM purchases WHERE purchase_code LIKE ? OR supplier_name LIKE ? OR supplier_phone LIKE ?',
    [pattern, pattern, pattern]
  )[0].count);
  const items = rows(
    `SELECT id, purchase_code, supplier_id, supplier_name, supplier_phone, product_type,
            quantity, unit_price, total, paid_total, received_date, created_at
     FROM purchases
     WHERE purchase_code LIKE ? OR supplier_name LIKE ? OR supplier_phone LIKE ?
     ORDER BY id DESC LIMIT ? OFFSET ?`,
    [pattern, pattern, pattern, pageSize, offset]
  );
  res.json(pageResponse(page, total, items));
});

app.post('/api/admin/purchases', requireRole('admin'), (req, res, next) => {
  try {
    res.status(201).json(createPurchaseRecord(req.body));
  } catch (error) {
    next(error);
  }
});

app.get('/api/admin/purchases/:id', requireRole('admin'), (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) throw new AppError(400, 'เลขที่รับซื้อไม่ถูกต้อง');
  res.json(receiptData('purchase', id));
});

app.post('/api/admin/purchases/:id/payments', requireRole('admin'), (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id < 1) throw new AppError(400, 'เลขที่รับซื้อไม่ถูกต้อง');
    res.status(201).json(recordPayment('purchase', id, req.body));
  } catch (error) {
    next(error);
  }
});

app.get('/api/admin/prices-stock', requireRole('admin'), (_req, res) => {
  res.json({
    prices: rows('SELECT product_type, unit_price, updated_at FROM prices ORDER BY product_type'),
    stock: rows('SELECT product_type, quantity FROM stock ORDER BY product_type'),
    stockLog: rows('SELECT * FROM stock_log ORDER BY id DESC LIMIT 100')
  });
});

app.post('/api/admin/prices', requireRole('admin'), (req, res, next) => {
  try {
    if (!Array.isArray(req.body.prices) || req.body.prices.length !== productTypes.length) {
      throw new AppError(400, 'กรุณาระบุราคาของใบหม่อนทั้งสองชนิด');
    }
    const prices = req.body.prices.map((item) => ({
      productType: readProductType(item.productType),
      unitPrice: positiveNumber(item.unitPrice, 'ราคา')
    }));
    if (new Set(prices.map((item) => item.productType)).size !== productTypes.length) {
      throw new AppError(400, 'ชนิดใบซ้ำกัน กรุณาตรวจสอบราคา');
    }
    transaction(() => {
      for (const item of prices) {
        run(
          `INSERT INTO prices (product_type, unit_price, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(product_type) DO UPDATE SET unit_price = excluded.unit_price, updated_at = excluded.updated_at`,
          [item.productType, item.unitPrice, new Date().toISOString()]
        );
      }
    });
    res.json({ prices });
  } catch (error) {
    next(error);
  }
});

app.post('/api/admin/stock', requireRole('admin'), (req, res, next) => {
  try {
    const productType = readProductType(req.body.productType);
    const action = req.body.action;
    if (!['รับเข้า', 'ตัดออก'].includes(action)) throw new AppError(400, 'เลือกรายการปรับสต็อกไม่ถูกต้อง');
    const quantity = positiveNumber(req.body.quantity, 'จำนวน');
    const reason = requiredText(req.body.reason, 'เหตุผล');
    const result = transaction(() => {
      const current = rows('SELECT quantity FROM stock WHERE product_type = ?', [productType])[0];
      const before = Number(current.quantity);
      const after = action === 'รับเข้า' ? before + quantity : before - quantity;
      if (!Number.isFinite(after) || after < 0) throw new AppError(400, 'จำนวนคงเหลือไม่เพียงพอสำหรับรายการนี้');
      run('UPDATE stock SET quantity = ? WHERE product_type = ?', [after, productType]);
      run(
        `INSERT INTO stock_log (product_type, action, quantity, before_qty, after_qty, reason, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [productType, action, quantity, before, after, reason, new Date().toISOString()]
      );
      return { productType, action, quantity, after };
    });
    res.json(result);
  } catch (error) {
    next(error);
  }
});

app.get('/api/admin/reports', requireRole('admin'), (req, res) => {
  const from = typeof req.query.from === 'string' && req.query.from ? validateDate(req.query.from, 'วันที่เริ่มต้น') : '0001-01-01';
  const to = typeof req.query.to === 'string' && req.query.to ? validateDate(req.query.to, 'วันที่สิ้นสุด') : '9999-12-31';
  if (from > to) throw new AppError(400, 'ช่วงวันที่ไม่ถูกต้อง');
  const sales = rows(
    `SELECT COUNT(*) AS count, COALESCE(SUM(total), 0) AS total, COALESCE(SUM(paid_total), 0) AS paid
     FROM orders WHERE substr(created_at, 1, 10) BETWEEN ? AND ? AND status != 'ยกเลิก'`,
    [from, to]
  )[0];
  const purchases = rows(
    `SELECT COUNT(*) AS count, COALESCE(SUM(total), 0) AS total, COALESCE(SUM(paid_total), 0) AS paid
     FROM purchases WHERE substr(created_at, 1, 10) BETWEEN ? AND ?`,
    [from, to]
  )[0];
  const saleMethods = rows(
    `SELECT p.method, COALESCE(SUM(p.amount), 0) AS amount, COUNT(*) AS count
     FROM sale_payments p JOIN orders o ON o.id = p.order_id
     WHERE substr(p.paid_at, 1, 10) BETWEEN ? AND ? GROUP BY p.method`,
    [from, to]
  );
  const purchaseMethods = rows(
    `SELECT p.method, COALESCE(SUM(p.amount), 0) AS amount, COUNT(*) AS count
     FROM purchase_payments p JOIN purchases b ON b.id = p.purchase_id
     WHERE substr(p.paid_at, 1, 10) BETWEEN ? AND ? GROUP BY p.method`,
    [from, to]
  );
  const anonymousSales = rows(
    `SELECT COUNT(*) AS count, COALESCE(SUM(total), 0) AS total
     FROM orders WHERE customer_kind = 'anonymous' AND status != 'ยกเลิก'
       AND substr(created_at, 1, 10) BETWEEN ? AND ?`,
    [from, to]
  )[0];
  const salesByProduct = rows(
    `SELECT product_type, SUM(quantity) AS quantity, SUM(total) AS total
     FROM orders WHERE status != 'ยกเลิก' AND substr(created_at, 1, 10) BETWEEN ? AND ?
     GROUP BY product_type`,
    [from, to]
  );
  const purchasesByProduct = rows(
    `SELECT product_type, SUM(quantity) AS quantity, SUM(total) AS total
     FROM purchases WHERE substr(created_at, 1, 10) BETWEEN ? AND ?
     GROUP BY product_type`,
    [from, to]
  );
  res.json({ from, to, sales, purchases, saleMethods, purchaseMethods, anonymousSales, salesByProduct, purchasesByProduct });
});

app.get('/admin', (_req, res) => res.sendFile(path.join(publicDirectory, 'admin.html')));
app.use(express.static(publicDirectory, { index: 'index.html', fallthrough: true }));
app.use('/design-system', express.static(path.join(__dirname, 'design-system')));
app.use((req, res) => {
  if (req.path.startsWith('/api/')) {
    res.status(404).json({ error: 'ไม่พบรายการที่ร้องขอ' });
    return;
  }
  res.status(404).send('ไม่พบหน้าเว็บที่ร้องขอ');
});
app.use((error, _req, res, _next) => {
  if (error.status && error.status < 500) {
    res.status(error.status).json({ error: error.message });
    return;
  }
  console.error('คำขอเว็บล้มเหลว', error);
  res.status(500).json({ error: 'ระบบทำรายการไม่สำเร็จ กรุณาลองใหม่ภายหลัง' });
});

async function initializeDatabase() {
  const dataDirectory = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
  fs.mkdirSync(dataDirectory, { recursive: true });
  process.env.MULBERRY_DB_PATH = path.join(dataDirectory, 'mulberry-business.sqlite');
  SQL = await initSqlJs({
    locateFile: () => require.resolve('sql.js/dist/sql-wasm.wasm')
  });
  database = fs.existsSync(process.env.MULBERRY_DB_PATH)
    ? new SQL.Database(new Uint8Array(fs.readFileSync(process.env.MULBERRY_DB_PATH)))
    : new SQL.Database();
  database.run('PRAGMA foreign_keys = ON');
  database.exec(`
    CREATE TABLE IF NOT EXISTS customers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      first_name TEXT NOT NULL,
      last_name TEXT NOT NULL,
      phone TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE,
      phone TEXT UNIQUE,
      customer_id INTEGER REFERENCES customers(id),
      role TEXT NOT NULL CHECK (role IN ('admin', 'customer')),
      password_hash TEXT NOT NULL,
      salt TEXT NOT NULL,
      created_at TEXT NOT NULL,
      consent_at TEXT
    );
    CREATE TABLE IF NOT EXISTS suppliers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      phone TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS prices (
      product_type TEXT PRIMARY KEY CHECK (product_type IN ('อ่อน', 'แก่')),
      unit_price REAL NOT NULL CHECK (unit_price > 0),
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS stock (
      product_type TEXT PRIMARY KEY CHECK (product_type IN ('อ่อน', 'แก่')),
      quantity REAL NOT NULL DEFAULT 0 CHECK (quantity >= 0)
    );
    CREATE TABLE IF NOT EXISTS orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_code TEXT NOT NULL UNIQUE,
      customer_id INTEGER REFERENCES customers(id),
      customer_name TEXT NOT NULL,
      phone TEXT NOT NULL DEFAULT '',
      customer_kind TEXT NOT NULL CHECK (customer_kind IN ('registered', 'identified', 'anonymous')),
      channel TEXT NOT NULL CHECK (channel IN ('ออนไลน์', 'หน้าร้าน')),
      product_type TEXT NOT NULL CHECK (product_type IN ('อ่อน', 'แก่')),
      quantity REAL NOT NULL CHECK (quantity > 0),
      requested_date TEXT NOT NULL,
      unit_price REAL NOT NULL CHECK (unit_price > 0),
      total REAL NOT NULL CHECK (total > 0),
      deposit_due REAL NOT NULL CHECK (deposit_due >= 0),
      paid_total REAL NOT NULL DEFAULT 0 CHECK (paid_total >= 0),
      status TEXT NOT NULL,
      stock_reserved INTEGER NOT NULL DEFAULT 1 CHECK (stock_reserved IN (0, 1)),
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS purchases (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      purchase_code TEXT NOT NULL UNIQUE,
      supplier_id INTEGER REFERENCES suppliers(id),
      supplier_name TEXT NOT NULL,
      supplier_phone TEXT NOT NULL DEFAULT '',
      product_type TEXT NOT NULL CHECK (product_type IN ('อ่อน', 'แก่')),
      quantity REAL NOT NULL CHECK (quantity > 0),
      unit_price REAL NOT NULL CHECK (unit_price > 0),
      total REAL NOT NULL CHECK (total > 0),
      paid_total REAL NOT NULL DEFAULT 0 CHECK (paid_total >= 0),
      received_date TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sale_payments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER NOT NULL REFERENCES orders(id),
      method TEXT NOT NULL CHECK (method IN ('เงินสด', 'เงินโอน')),
      amount REAL NOT NULL CHECK (amount > 0),
      note TEXT NOT NULL DEFAULT '',
      paid_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS purchase_payments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      purchase_id INTEGER NOT NULL REFERENCES purchases(id),
      method TEXT NOT NULL CHECK (method IN ('เงินสด', 'เงินโอน')),
      amount REAL NOT NULL CHECK (amount > 0),
      note TEXT NOT NULL DEFAULT '',
      paid_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS stock_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      product_type TEXT NOT NULL,
      action TEXT NOT NULL CHECK (action IN ('รับเข้า', 'ตัดออก')),
      quantity REAL NOT NULL CHECK (quantity > 0),
      before_qty REAL NOT NULL CHECK (before_qty >= 0),
      after_qty REAL NOT NULL CHECK (after_qty >= 0),
      reason TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);
  database.run("INSERT OR IGNORE INTO stock (product_type, quantity) VALUES ('อ่อน', 0), ('แก่', 0)");
  saveDatabase();
}

async function startServer() {
  await initializeDatabase();
  const port = Number(process.env.PORT || 3000);
  app.listen(port, '0.0.0.0', () => {
    console.log(`Mulberry Order server listening on port ${port}`);
  });
}

if (require.main === module) {
  startServer().catch((error) => {
    console.error('เริ่มเซิร์ฟเวอร์ไม่สำเร็จ', error);
    process.exitCode = 1;
  });
}
