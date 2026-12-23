'use strict';

const $ = (selector) => document.querySelector(selector);
const escapeText = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[char]));
const statusIcon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M12 16v-4m0-4h.01"/></svg>';

function notice(id, type, message) {
  const element = $(id);
  element.className = `msg msg-${type}`;
  const text = document.createElement('span');
  text.textContent = message;
  element.innerHTML = statusIcon;
  element.append(text);
}

function clearNotices() {
  $('#customer-error').classList.add('hidden');
  $('#customer-success').classList.add('hidden');
}

async function request(url, body) {
  const options = { method: body === undefined ? 'GET' : 'POST', credentials: 'same-origin' };
  if (body !== undefined) {
    options.headers = { 'Content-Type': 'application/json' };
    options.body = JSON.stringify(body);
  }
  const response = await fetch(url, options);
  if (response.status === 204) return null;
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'ไม่สามารถทำรายการได้');
  return result;
}

function showLogin() {
  $('#customer-login').classList.remove('hidden');
  $('#customer-register').classList.add('hidden');
  $('#show-login').classList.add('active');
  $('#show-register').classList.remove('active');
  $('#show-login').setAttribute('aria-pressed', 'true');
  $('#show-register').setAttribute('aria-pressed', 'false');
  clearNotices();
}

function showRegistration() {
  $('#customer-register').classList.remove('hidden');
  $('#customer-login').classList.add('hidden');
  $('#show-register').classList.add('active');
  $('#show-login').classList.remove('active');
  $('#show-register').setAttribute('aria-pressed', 'true');
  $('#show-login').setAttribute('aria-pressed', 'false');
  clearNotices();
}

function renderOrders(orders) {
  $('#customer-orders').innerHTML = orders.map((order) => `
    <tr>
      <td class="order-code">${escapeText(order.order_code)}</td>
      <td>ใบหม่อน${escapeText(order.product_type)}</td>
      <td class="num">${Number(order.quantity).toLocaleString('th-TH', { maximumFractionDigits: 2 })}</td>
      <td>${escapeText(order.requested_date)}</td>
      <td><span class="status-label">${statusIcon}${escapeText(order.status)}</span></td>
    </tr>
  `).join('');
  $('#customer-orders-empty').classList.toggle('hidden', orders.length > 0);
}

async function showCustomer(account) {
  if (account.role !== 'customer') {
    throw new Error('บัญชีนี้ไม่ใช่บัญชีลูกค้า กรุณาใช้หน้าผู้ดูแลระบบ');
  }
  clearNotices();
  const { orders } = await request('/api/orders/mine');
  $('#customer-auth').classList.add('hidden');
  $('#customer-app').classList.remove('hidden');
  $('#customer-chip').textContent = `${account.firstName} ${account.lastName}`;
  $('#customer-chip').classList.remove('hidden');
  $('#customer-logout').classList.remove('hidden');
  $('#order-first-name').value = account.firstName;
  $('#order-last-name').value = account.lastName;
  $('#order-phone').value = account.phone;
  renderOrders(orders);
}

$('#show-login').addEventListener('click', showLogin);
$('#show-register').addEventListener('click', showRegistration);

$('#customer-register').addEventListener('submit', async (event) => {
  event.preventDefault();
  clearNotices();
  const password = $('#register-password').value;
  if (password !== $('#register-confirm').value) {
    notice('#customer-error', 'err', 'รหัสผ่านทั้งสองช่องไม่ตรงกัน');
    $('#register-confirm').focus();
    return;
  }
  const button = event.currentTarget.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    const account = await request('/api/register', {
      firstName: $('#register-first-name').value,
      lastName: $('#register-last-name').value,
      phone: $('#register-phone').value,
      consent: $('#register-consent').checked,
      password
    });
    $('#register-password').value = '';
    $('#register-confirm').value = '';
    await showCustomer({ ...account, role: 'customer' });
  } catch (error) {
    notice('#customer-error', 'err', error.message);
  } finally {
    button.disabled = false;
  }
});

$('#customer-login').addEventListener('submit', async (event) => {
  event.preventDefault();
  clearNotices();
  const button = event.currentTarget.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    const account = await request('/api/login', {
      phone: $('#login-phone').value,
      password: $('#login-password').value
    });
    $('#login-password').value = '';
    await showCustomer({ ...account, role: 'customer' });
  } catch (error) {
    notice('#customer-error', 'err', error.message);
    $('#login-password').value = '';
  } finally {
    button.disabled = false;
  }
});

$('#customer-order').addEventListener('submit', async (event) => {
  event.preventDefault();
  clearNotices();
  const button = event.currentTarget.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    const order = await request('/api/orders', {
      firstName: $('#order-first-name').value,
      lastName: $('#order-last-name').value,
      phone: $('#order-phone').value,
      productType: $('#order-product').value,
      quantity: $('#order-quantity').value,
      requestedDate: $('#order-date').value
    });
    $('#order-quantity').value = '';
    $('#order-date').value = '';
    notice('#customer-success', 'ok', `ส่งคำสั่งซื้อ ${order.orderCode} แล้ว · สถานะ ${order.status}`);
    const { orders } = await request('/api/orders/mine');
    renderOrders(orders);
  } catch (error) {
    notice('#customer-error', 'err', error.message);
  } finally {
    button.disabled = false;
  }
});

$('#customer-logout').addEventListener('click', async () => {
  try {
    await request('/api/logout', {});
    $('#customer-app').classList.add('hidden');
    $('#customer-auth').classList.remove('hidden');
    $('#customer-chip').classList.add('hidden');
    $('#customer-logout').classList.add('hidden');
    $('#customer-order').reset();
    $('#customer-orders').replaceChildren();
    $('#login-password').value = '';
    showLogin();
  } catch (error) {
    notice('#customer-error', 'err', error.message);
  }
});

(async function initialize() {
  const date = new Date();
  date.setMinutes(date.getMinutes() - date.getTimezoneOffset());
  $('#order-date').min = date.toISOString().slice(0, 10);
  try {
    const account = await request('/api/session');
    if (account.authenticated) await showCustomer(account);
  } catch (error) {
    notice('#customer-error', 'err', error.message);
  }
}());
