const { app, BrowserWindow, dialog, ipcMain } = require('electron');
const { randomBytes, scrypt, timingSafeEqual } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { promisify } = require('node:util');
const initSqlJs = require('sql.js');

const deriveKey = promisify(scrypt);
let database;
let databasePath;
let authenticatedUsername = null;
let failedLoginAttempts = 0;
let loginBlockedUntil = 0;

function saveDatabase() {
  const temporaryPath = `${databasePath}.tmp`;
  fs.writeFileSync(temporaryPath, Buffer.from(database.export()));
  fs.renameSync(temporaryPath, databasePath);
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

function persistedTransaction(action) {
  const before = database.export();
  run('BEGIN TRANSACTION');
  try {
    const result = action();
    run('COMMIT');
    try {
      saveDatabase();
    } catch (error) {
      database.close();
      const SQL = global.SQL;
      database = new SQL.Database(before);
      throw new Error(`บันทึกฐานข้อมูลไม่สำเร็จ: ${error.message}`);
    }
    return result;
  } catch (error) {
    try {
      run('ROLLBACK');
    } catch {
      // The database may have been restored after a failed save.
    }
    throw error;
  }
}

function requireText(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`กรุณาระบุ${label}`);
  }
  return value.trim();
}

function requirePositiveNumber(value, label) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) {
    throw new Error(`${label}ต้องมากกว่า 0`);
  }
  return number;
}

function requireAuthenticated() {
  if (!authenticatedUsername) throw new Error('กรุณาเข้าสู่ระบบก่อนใช้งาน');
}

function getAuthState() {
  const accountCount = Number(rows('SELECT COUNT(*) AS count FROM users')[0].count);
  return {
    setupRequired: accountCount === 0,
    authenticated: Boolean(authenticatedUsername),
    username: authenticatedUsername
  };
}

function validatePassword(password) {
  if (typeof password !== 'string' || password.length < 12 || password.length > 128) {
    throw new Error('รหัสผ่านต้องมีความยาว 12–128 ตัวอักษร');
  }
  if (!/\p{L}/u.test(password) || !/\d/u.test(password)) {
    throw new Error('รหัสผ่านต้องมีทั้งตัวอักษรและตัวเลข');
  }
}

async function setupAdmin(input) {
  const username = requireText(input.username, 'ชื่อผู้ใช้');
  if (username.length < 3 || username.length > 64) {
    throw new Error('ชื่อผู้ใช้ต้องมีความยาว 3–64 ตัวอักษร');
  }
  validatePassword(input.password);
  if (rows('SELECT COUNT(*) AS count FROM users')[0].count > 0) {
    throw new Error('ตั้งค่าบัญชีผู้ดูแลระบบไว้แล้ว');
  }

  const salt = randomBytes(16);
  const passwordHash = await deriveKey(input.password, salt, 64);
  persistedTransaction(() => {
    if (rows('SELECT COUNT(*) AS count FROM users')[0].count > 0) {
      throw new Error('ตั้งค่าบัญชีผู้ดูแลระบบไว้แล้ว');
    }
    run(
      'INSERT INTO users (username, password_hash, salt, created_at) VALUES (?, ?, ?, ?)',
      [username, passwordHash.toString('hex'), salt.toString('hex'), new Date().toISOString()]
    );
  });
  authenticatedUsername = username;
  failedLoginAttempts = 0;
  loginBlockedUntil = 0;
  return { username };
}

async function login(input) {
  const username = requireText(input.username, 'ชื่อผู้ใช้');
  const password = input.password;
  if (username.length > 64 || typeof password !== 'string' || password.length === 0 || password.length > 128) {
    throw new Error('ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง');
  }
  if (Date.now() < loginBlockedUntil) {
    const seconds = Math.ceil((loginBlockedUntil - Date.now()) / 1000);
    throw new Error(`ลองเข้าสู่ระบบอีกครั้งใน ${seconds} วินาที`);
  }

  const user = rows('SELECT username, password_hash, salt FROM users WHERE username = ?', [username])[0];
  const salt = user ? Buffer.from(user.salt, 'hex') : Buffer.alloc(16, 0xA5);
  const expected = user ? Buffer.from(user.password_hash, 'hex') : Buffer.alloc(64);
  const actual = await deriveKey(password, salt, 64);
  const valid = Boolean(user && salt.length === 16 && expected.length === 64 && timingSafeEqual(actual, expected));

  if (!valid) {
    failedLoginAttempts += 1;
    if (failedLoginAttempts >= 5) {
      failedLoginAttempts = 0;
      loginBlockedUntil = Date.now() + 60_000;
      throw new Error('เข้าสู่ระบบไม่สำเร็จหลายครั้ง โปรดลองใหม่ใน 1 นาที');
    }
    throw new Error('ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง');
  }

  failedLoginAttempts = 0;
  loginBlockedUntil = 0;
  authenticatedUsername = user.username;
  return { username: authenticatedUsername };
}

function logout() {
  authenticatedUsername = null;
  return true;
}

function getSnapshot() {
  return {
    orders: rows('SELECT * FROM orders ORDER BY id DESC'),
    stock: rows('SELECT leaf_type, quantity FROM stock ORDER BY leaf_type'),
    stockLog: rows('SELECT * FROM stock_log ORDER BY id DESC LIMIT 100')
  };
}

function createOrder(input) {
  const customerName = requireText(input.customerName, 'ชื่อลูกค้า');
  const leafType = requireText(input.leafType, 'ชนิดใบ');
  if (!['อ่อน', 'แก่'].includes(leafType)) throw new Error('ชนิดใบไม่ถูกต้อง');

  const quantity = requirePositiveNumber(input.quantity, 'จำนวน');
  const unitPrice = requirePositiveNumber(input.unitPrice, 'ราคา');
  const phone = typeof input.phone === 'string' ? input.phone.trim() : '';
  const channel = typeof input.channel === 'string' ? input.channel.trim() : '';
  const needDate = typeof input.needDate === 'string' ? input.needDate : '';
  const delivery = typeof input.delivery === 'string' ? input.delivery.trim() : '';
  const total = Math.round(quantity * unitPrice * 100) / 100;
  if (!Number.isFinite(total) || total <= 0) throw new Error('ยอดคำสั่งซื้อต้องมากกว่า 0');
  const deposit = Math.round(total * 50) / 100;
  const createdAt = new Date().toISOString();

  return persistedTransaction(() => {
    run(
      `INSERT INTO orders
       (order_code, customer_name, phone, channel, leaf_type, quantity, unit_price,
        need_date, delivery, total, deposit_due, paid, status, created_at)
       VALUES ('pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'รอชำระมัดจำ', ?)`,
      [customerName, phone, channel, leafType, quantity, unitPrice, needDate, delivery, total, deposit, createdAt]
    );
    const id = rows('SELECT last_insert_rowid() AS id')[0].id;
    const orderCode = `ORD-${String(id).padStart(4, '0')}`;
    run('UPDATE orders SET order_code = ? WHERE id = ?', [orderCode, id]);
    return rows('SELECT * FROM orders WHERE id = ?', [id])[0];
  });
}

function adjustStock(input) {
  const leafType = requireText(input.leafType, 'ชนิดใบ');
  if (!['อ่อน', 'แก่'].includes(leafType)) throw new Error('ชนิดใบไม่ถูกต้อง');
  const action = input.action;
  if (!['รับเข้า', 'ตัดออก'].includes(action)) throw new Error('ประเภทรายการไม่ถูกต้อง');
  const quantity = requirePositiveNumber(input.quantity, 'จำนวน');
  const reason = requireText(input.reason, 'เหตุผล');

  return persistedTransaction(() => {
    const current = rows('SELECT quantity FROM stock WHERE leaf_type = ?', [leafType])[0];
    if (!current) throw new Error('ไม่พบข้อมูลสต็อกชนิดใบนี้');
    const before = Number(current.quantity);
    const after = action === 'รับเข้า' ? before + quantity : before - quantity;
    if (after < 0) throw new Error('ตัดออกมากกว่าจำนวนสต็อกคงเหลือไม่ได้');
    run('UPDATE stock SET quantity = ? WHERE leaf_type = ?', [after, leafType]);
    run(
      `INSERT INTO stock_log (leaf_type, action, quantity, before_qty, after_qty, reason, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [leafType, action, quantity, before, after, reason, new Date().toISOString()]
    );
    return { leafType, action, quantity, before, after };
  });
}

function receivePayment(input) {
  const orderCode = requireText(input.orderCode, 'เลขที่คำสั่งซื้อ');
  const amount = requirePositiveNumber(input.amount, 'ยอดรับเงิน');

  return persistedTransaction(() => {
    const order = rows('SELECT * FROM orders WHERE order_code = ?', [orderCode])[0];
    if (!order) throw new Error('ไม่พบคำสั่งซื้อ');
    const outstanding = Number(order.total) - Number(order.paid);
    if (amount > outstanding + 0.001) throw new Error('ยอดรับเงินเกินยอดคงเหลือ');
    const paid = Math.round((Number(order.paid) + amount) * 100) / 100;
    const status = paid >= Number(order.total)
      ? 'ชำระครบแล้ว'
      : paid >= Number(order.deposit_due)
        ? 'ชำระมัดจำแล้ว'
        : 'รอชำระมัดจำ';
    run('UPDATE orders SET paid = ?, status = ? WHERE order_code = ?', [paid, status, orderCode]);
    run(
      'INSERT INTO payments (order_code, amount, paid_at) VALUES (?, ?, ?)',
      [orderCode, amount, new Date().toISOString()]
    );
    return rows('SELECT * FROM orders WHERE order_code = ?', [orderCode])[0];
  });
}

async function initializeDatabase() {
  const SQL = await initSqlJs({
    locateFile: () => require.resolve('sql.js/dist/sql-wasm.wasm')
  });
  global.SQL = SQL;
  databasePath = path.join(app.getPath('userData'), 'mulberry-order.sqlite');
  fs.mkdirSync(path.dirname(databasePath), { recursive: true });

  database = fs.existsSync(databasePath)
    ? new SQL.Database(new Uint8Array(fs.readFileSync(databasePath)))
    : new SQL.Database();
  database.run('PRAGMA foreign_keys = ON');
  database.exec(`
    CREATE TABLE IF NOT EXISTS stock (
      leaf_type TEXT PRIMARY KEY CHECK (leaf_type IN ('อ่อน', 'แก่')),
      quantity REAL NOT NULL DEFAULT 0 CHECK (quantity >= 0)
    );
    CREATE TABLE IF NOT EXISTS orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_code TEXT NOT NULL UNIQUE,
      customer_name TEXT NOT NULL,
      phone TEXT NOT NULL DEFAULT '',
      channel TEXT NOT NULL DEFAULT '',
      leaf_type TEXT NOT NULL CHECK (leaf_type IN ('อ่อน', 'แก่')),
      quantity REAL NOT NULL CHECK (quantity > 0),
      unit_price REAL NOT NULL CHECK (unit_price > 0),
      need_date TEXT NOT NULL DEFAULT '',
      delivery TEXT NOT NULL DEFAULT '',
      total REAL NOT NULL CHECK (total > 0),
      deposit_due REAL NOT NULL CHECK (deposit_due >= 0),
      paid REAL NOT NULL DEFAULT 0 CHECK (paid >= 0),
      status TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS stock_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      leaf_type TEXT NOT NULL,
      action TEXT NOT NULL CHECK (action IN ('รับเข้า', 'ตัดออก')),
      quantity REAL NOT NULL CHECK (quantity > 0),
      before_qty REAL NOT NULL CHECK (before_qty >= 0),
      after_qty REAL NOT NULL CHECK (after_qty >= 0),
      reason TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS payments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_code TEXT NOT NULL REFERENCES orders(order_code),
      amount REAL NOT NULL CHECK (amount > 0),
      paid_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS users (
      username TEXT PRIMARY KEY,
      password_hash TEXT NOT NULL,
      salt TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);
  database.run("INSERT OR IGNORE INTO stock (leaf_type, quantity) VALUES ('อ่อน', 0), ('แก่', 0)");
  saveDatabase();
}

function createWindow() {
  const window = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 760,
    minHeight: 620,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  window.loadFile(path.join(__dirname, 'index.html'));
}

ipcMain.handle('auth:get-state', getAuthState);
ipcMain.handle('auth:setup-admin', (_event, input) => setupAdmin(input));
ipcMain.handle('auth:login', (_event, input) => login(input));
ipcMain.handle('auth:logout', logout);
ipcMain.handle('app:get-snapshot', () => {
  requireAuthenticated();
  return getSnapshot();
});
ipcMain.handle('orders:create', (_event, input) => {
  requireAuthenticated();
  return createOrder(input);
});
ipcMain.handle('stock:adjust', (_event, input) => {
  requireAuthenticated();
  return adjustStock(input);
});
ipcMain.handle('orders:receive-payment', (_event, input) => {
  requireAuthenticated();
  return receivePayment(input);
});

app.whenReady().then(async () => {
  try {
    await initializeDatabase();
    createWindow();
  } catch (error) {
    console.error('เริ่มต้นฐานข้อมูลไม่สำเร็จ', error);
    dialog.showErrorBox('เริ่มต้นระบบไม่สำเร็จ', error.message);
    app.quit();
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  if (database) database.close();
});
