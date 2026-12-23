'use strict';

(function enableLocalMode() {
  if (new URLSearchParams(location.search).get('local') !== '1') return;

  const storageKey = 'demoAAA.local.v1';
  const productTypes = ['อ่อน', 'แก่'];
  const initialState = {
    admin: null,
    customers: [],
    orders: [],
    prices: {},
    session: null,
    stock: { อ่อน: 0, แก่: 0 },
    stockLog: [],
    nextCustomerId: 1,
    nextOrderId: 1
  };
  let state = initialState;
  let storageError = null;
  const nativeFetch = window.fetch.bind(window);

  try {
    const saved = localStorage.getItem(storageKey);
    if (saved) state = { ...initialState, ...JSON.parse(saved) };
  } catch (error) {
    storageError = error;
  }

  function fail(status, message) {
    const error = new Error(message);
    error.status = status;
    throw error;
  }

  function text(value, label, max = 120) {
    if (typeof value !== 'string' || !value.trim() || value.trim().length > max) {
      fail(400, `กรุณากรอก${label}ให้ถูกต้อง`);
    }
    return value.trim();
  }

  function phoneNumber(value) {
    const phone = text(value, 'เบอร์โทร', 40).replace(/\D/g, '');
    if (phone.length < 9 || phone.length > 15) fail(400, 'กรุณากรอกเบอร์โทรให้ถูกต้อง');
    return phone;
  }

  function validatePassword(password) {
    if (typeof password !== 'string' || password.length < 12 || password.length > 128) {
      fail(400, 'รหัสผ่านต้องมีความยาว 12–128 ตัวอักษร');
    }
    if (!/\p{L}/u.test(password) || !/\d/u.test(password)) {
      fail(400, 'รหัสผ่านต้องมีทั้งตัวอักษรและตัวเลข');
    }
  }

  function randomHex(byteLength) {
    const bytes = crypto.getRandomValues(new Uint8Array(byteLength));
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  }

  async function passwordHash(password, saltHex) {
    if (!crypto.subtle) fail(500, 'เบราว์เซอร์นี้ไม่รองรับการเข้ารหัสสำหรับโหมดในเครื่อง');
    const salt = Uint8Array.from(saltHex.match(/.{2}/g), (byte) => parseInt(byte, 16));
    const key = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(password),
      'PBKDF2',
      false,
      ['deriveBits']
    );
    const bits = await crypto.subtle.deriveBits(
      { name: 'PBKDF2', salt, iterations: 120000, hash: 'SHA-256' },
      key,
      256
    );
    return Array.from(new Uint8Array(bits), (byte) => byte.toString(16).padStart(2, '0')).join('');
  }

  async function credentials(password) {
    const salt = randomHex(16);
    return { salt, passwordHash: await passwordHash(password, salt) };
  }

  function commit(draft, result) {
    localStorage.setItem(storageKey, JSON.stringify(draft));
    state = draft;
    return result;
  }

  function requireAdmin(draft) {
    if (!draft.session || draft.session.role !== 'admin') fail(401, 'กรุณาเข้าสู่ระบบผู้ดูแลก่อน');
  }

  function requireCustomer(draft) {
    if (!draft.session || draft.session.role !== 'customer') fail(401, 'กรุณาเข้าสู่ระบบก่อนใช้งาน');
  }

  function snapshot(draft) {
    requireAdmin(draft);
    return {
      orders: [...draft.orders].reverse().map((order) => ({
        order_code: order.order_code,
        first_name: order.first_name,
        last_name: order.last_name,
        phone: order.phone,
        product_type: order.product_type,
        quantity: order.quantity,
        requested_date: order.requested_date,
        unit_price: order.unit_price,
        total: order.total,
        status: order.status
      })),
      prices: productTypes
        .filter((productType) => Number(draft.prices[productType]) > 0)
        .map((product_type) => ({ product_type, unit_price: draft.prices[product_type] })),
      stock: productTypes.map((product_type) => ({
        product_type,
        quantity: Number(draft.stock[product_type]) || 0
      })),
      stockLog: [...draft.stockLog].reverse().slice(0, 100)
    };
  }

  async function handleApi(url, method, body) {
    if (storageError) fail(500, 'อ่านข้อมูลในเบราว์เซอร์ไม่ได้ กรุณาใช้เบราว์เซอร์ปกติและอย่าล้างข้อมูลเว็บไซต์');
    const draft = JSON.parse(JSON.stringify(state));
    const path = url.pathname;

    if (path === '/api/session' && method === 'GET') {
      const session = draft.session;
      if (!session) return { authenticated: false };
      return {
        authenticated: true,
        role: session.role,
        username: session.username,
        firstName: session.firstName,
        lastName: session.lastName,
        phone: session.phone
      };
    }

    if (path === '/api/admin/status' && method === 'GET') {
      return {
        setupRequired: !draft.admin,
        authenticated: Boolean(draft.session && draft.session.role === 'admin')
      };
    }

    if (path === '/api/register' && method === 'POST') {
      const firstName = text(body.firstName, 'ชื่อ', 80);
      const lastName = text(body.lastName, 'นามสกุล', 100);
      const phone = phoneNumber(body.phone);
      if (body.consent !== true) fail(400, 'กรุณายินยอมให้ใช้ข้อมูลเพื่อจัดการคำสั่งซื้อ');
      validatePassword(body.password);
      if (draft.customers.some((customer) => customer.phone === phone)) fail(409, 'เบอร์โทรนี้ลงทะเบียนแล้ว');
      const accountCredentials = await credentials(body.password);
      const customer = {
        id: draft.nextCustomerId++,
        first_name: firstName,
        last_name: lastName,
        phone,
        ...accountCredentials,
        created_at: new Date().toISOString()
      };
      draft.customers.push(customer);
      draft.session = { role: 'customer', customerId: customer.id, firstName, lastName, phone };
      return commit(draft, { authenticated: true, role: 'customer', firstName, lastName, phone });
    }

    if (path === '/api/login' && method === 'POST') {
      const phone = phoneNumber(body.phone);
      const customer = draft.customers.find((item) => item.phone === phone);
      if (!customer || await passwordHash(body.password, customer.salt) !== customer.passwordHash) {
        fail(401, 'เบอร์โทรหรือรหัสผ่านไม่ถูกต้อง');
      }
      draft.session = {
        role: 'customer',
        customerId: customer.id,
        firstName: customer.first_name,
        lastName: customer.last_name,
        phone: customer.phone
      };
      return commit(draft, {
        authenticated: true,
        role: 'customer',
        firstName: customer.first_name,
        lastName: customer.last_name,
        phone: customer.phone
      });
    }

    if (path === '/api/orders/mine' && method === 'GET') {
      requireCustomer(draft);
      const orders = draft.orders.filter((order) => order.customer_id === draft.session.customerId);
      return { orders: [...orders].reverse() };
    }

    if (path === '/api/orders' && method === 'POST') {
      requireCustomer(draft);
      const productType = body.productType;
      if (!productTypes.includes(productType)) fail(400, 'เลือกชนิดใบไม่ถูกต้อง');
      const quantity = Number(body.quantity);
      if (!Number.isFinite(quantity) || quantity <= 0) fail(400, 'จำนวนต้องมากกว่า 0');
      const requestedDate = text(body.requestedDate, 'วันที่ต้องการรับ', 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(requestedDate)) fail(400, 'วันที่ไม่ถูกต้อง');
      const firstName = text(body.firstName, 'ชื่อ', 80);
      const lastName = text(body.lastName, 'นามสกุล', 100);
      const phone = phoneNumber(body.phone);
      const unitPrice = Number(draft.prices[productType]);
      if (!Number.isFinite(unitPrice) || unitPrice <= 0) fail(409, 'ร้านยังไม่ได้ตั้งค่ารายการนี้ กรุณาติดต่อร้าน');
      if (Number(draft.stock[productType]) < quantity) fail(409, 'ขออภัย สินค้าที่เลือกยังไม่พร้อมให้จอง');
      const id = draft.nextOrderId++;
      const orderCode = `ORD-${String(id).padStart(6, '0')}`;
      const now = new Date().toISOString();
      const order = {
        id,
        order_code: orderCode,
        customer_id: draft.session.customerId,
        customer_kind: 'registered',
        channel: 'เบราว์เซอร์เครื่องนี้',
        first_name: firstName,
        last_name: lastName,
        phone,
        product_type: productType,
        quantity,
        requested_date: requestedDate,
        unit_price: unitPrice,
        total: Math.round(quantity * unitPrice * 100) / 100,
        status: 'จองแล้ว',
        created_at: now
      };
      draft.orders.push(order);
      draft.stock[productType] -= quantity;
      draft.stockLog.push({
        product_type: productType,
        action: 'ตัดออก',
        quantity,
        before_qty: draft.stock[productType] + quantity,
        after_qty: draft.stock[productType],
        reason: `จองสินค้า ${orderCode}`,
        created_at: now
      });
      return commit(draft, { orderCode, status: order.status });
    }

    if (path === '/api/admin/setup' && method === 'POST') {
      if (draft.admin) fail(409, 'ตั้งค่าผู้ดูแลระบบไว้แล้ว');
      const username = text(body.username, 'ชื่อผู้ใช้', 64);
      if (username.length < 3) fail(400, 'ชื่อผู้ใช้ต้องมีอย่างน้อย 3 ตัวอักษร');
      validatePassword(body.password);
      draft.admin = { username, ...(await credentials(body.password)) };
      draft.session = { role: 'admin', username };
      return commit(draft, { authenticated: true, username });
    }

    if (path === '/api/admin/login' && method === 'POST') {
      const username = text(body.username, 'ชื่อผู้ใช้', 64);
      if (!draft.admin || draft.admin.username !== username ||
          await passwordHash(body.password, draft.admin.salt) !== draft.admin.passwordHash) {
        fail(401, 'ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง');
      }
      draft.session = { role: 'admin', username };
      return commit(draft, { authenticated: true, username });
    }

    if (path === '/api/admin/snapshot' && method === 'GET') return snapshot(draft);

    if (path === '/api/admin/prices' && method === 'POST') {
      requireAdmin(draft);
      if (!Array.isArray(body.prices) || body.prices.length !== productTypes.length) {
        fail(400, 'กรุณาระบุราคาของใบหม่อนทั้งสองชนิด');
      }
      const prices = {};
      for (const item of body.prices) {
        const amount = Number(item.unitPrice);
        if (!productTypes.includes(item.productType) || !Number.isFinite(amount) || amount <= 0) {
          fail(400, 'กรุณาตรวจสอบราคาสินค้า');
        }
        prices[item.productType] = amount;
      }
      if (Object.keys(prices).length !== productTypes.length) fail(400, 'ชนิดใบซ้ำกัน กรุณาตรวจสอบราคา');
      draft.prices = prices;
      return commit(draft, { prices: productTypes.map((productType) => ({ productType, unitPrice: prices[productType] })) });
    }

    if (path === '/api/admin/stock' && method === 'POST') {
      requireAdmin(draft);
      const productType = body.productType;
      const action = body.action;
      const quantity = Number(body.quantity);
      const reason = text(body.reason, 'เหตุผล');
      if (!productTypes.includes(productType) || !['รับเข้า', 'ตัดออก'].includes(action) ||
          !Number.isFinite(quantity) || quantity <= 0) {
        fail(400, 'กรุณาตรวจสอบรายการปรับสต็อก');
      }
      const before = Number(draft.stock[productType]) || 0;
      const after = action === 'รับเข้า' ? before + quantity : before - quantity;
      if (after < 0) fail(400, 'จำนวนคงเหลือไม่เพียงพอสำหรับรายการนี้');
      draft.stock[productType] = after;
      draft.stockLog.push({
        product_type: productType,
        action,
        quantity,
        before_qty: before,
        after_qty: after,
        reason,
        created_at: new Date().toISOString()
      });
      return commit(draft, { productType, action, quantity, after });
    }

    if (path === '/api/logout' && method === 'POST') {
      draft.session = null;
      return commit(draft, null);
    }

    fail(404, 'ไม่พบรายการที่ร้องขอ');
  }

  function jsonResponse(data, status = 200) {
    if (status === 204) return new Response(null, { status });
    return new Response(JSON.stringify(data), {
      status,
      headers: { 'Content-Type': 'application/json; charset=utf-8' }
    });
  }

  window.fetch = async (input, init = {}) => {
    const rawUrl = typeof input === 'string' ? input : input.url;
    const url = new URL(rawUrl, location.href);
    if (!url.pathname.startsWith('/api/')) return nativeFetch(input, init);
    try {
      let body = {};
      if (init.body) {
        try {
          body = JSON.parse(init.body);
        } catch {
          fail(400, 'ข้อมูลคำขอไม่ถูกต้อง');
        }
      }
      const result = await handleApi(url, (init.method || 'GET').toUpperCase(), body);
      return jsonResponse(result, url.pathname === '/api/logout' ? 204 : 200);
    } catch (error) {
      return jsonResponse({ error: error.message || 'ทำรายการไม่สำเร็จ' }, error.status || 500);
    }
  };

  document.querySelectorAll('#local-mode-warning').forEach((element) => element.classList.remove('hidden'));
  const setupToken = document.querySelector('#admin-setup-token');
  if (setupToken) {
    setupToken.required = false;
    setupToken.closest('.field').classList.add('hidden');
  }
  const setupHelp = document.querySelector('#admin-setup-help');
  if (setupHelp) setupHelp.textContent = 'บัญชีนี้ใช้ในเบราว์เซอร์เครื่องนี้เท่านั้น ไม่ได้ป้องกันผู้ใช้เครื่องเดียวกัน';
  document.querySelectorAll('a[href="/admin"]').forEach((link) => { link.href = '/admin?local=1'; });
  document.querySelectorAll('a[href="/"]').forEach((link) => { link.href = '/?local=1'; });
}());
