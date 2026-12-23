'use strict';

const $ = (selector) => document.querySelector(selector);
const escapeText = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[char]));
const baht = (value) => `฿${Number(value || 0).toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const dateTime = (value) => new Date(value).toLocaleString('th-TH', { dateStyle: 'short', timeStyle: 'short' });

function notice(id, type, message) {
  const element = $(id);
  element.className = `msg msg-${type}`;
  const icon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M12 16v-4m0-4h.01"/></svg>';
  const text = document.createElement('span');
  text.textContent = message;
  element.innerHTML = icon;
  element.append(text);
}

function clearNotices() {
  $('#admin-error').classList.add('hidden');
  $('#admin-success').classList.add('hidden');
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
  $('#admin-setup').classList.add('hidden');
  $('#admin-login').classList.remove('hidden');
  $('#admin-app').classList.add('hidden');
}

async function enterAdmin(username) {
  await refresh();
  $('#admin-setup').classList.add('hidden');
  $('#admin-login').classList.add('hidden');
  $('#admin-app').classList.remove('hidden');
  $('#admin-chip').textContent = `ผู้ดูแล · ${username}`;
  $('#admin-chip').classList.remove('hidden');
  $('#admin-logout').classList.remove('hidden');
}

function renderSnapshot(data) {
  $('#admin-orders').innerHTML = data.orders.map((order) => `
    <tr>
      <td class="order-code">${escapeText(order.order_code)}</td>
      <td>${escapeText(order.first_name)} ${escapeText(order.last_name)}</td>
      <td>${escapeText(order.phone)}</td>
      <td>ใบหม่อน${escapeText(order.product_type)}</td>
      <td class="num">${Number(order.quantity).toLocaleString('th-TH', { maximumFractionDigits: 2 })}</td>
      <td>${escapeText(order.requested_date)}</td>
      <td class="num">${baht(order.unit_price)}</td>
      <td class="num">${baht(order.total)}</td>
      <td>${escapeText(order.status)}</td>
    </tr>
  `).join('');
  $('#admin-orders-empty').classList.toggle('hidden', data.orders.length > 0);

  const prices = new Map(data.prices.map((item) => [item.product_type, item.unit_price]));
  $('#price-young').value = prices.get('อ่อน') ?? '';
  $('#price-old').value = prices.get('แก่') ?? '';
  $('#admin-stock').innerHTML = data.stock.map((item) => `
    <tr><td>ใบหม่อน${escapeText(item.product_type)}</td><td class="num">${Number(item.quantity).toLocaleString('th-TH', { maximumFractionDigits: 2 })}</td></tr>
  `).join('');
  $('#admin-stock-log').innerHTML = data.stockLog.map((item) => `
    <tr>
      <td>${dateTime(item.created_at)}</td>
      <td>ใบหม่อน${escapeText(item.product_type)}</td>
      <td>${escapeText(item.action)}</td>
      <td class="num">${Number(item.quantity).toLocaleString('th-TH', { maximumFractionDigits: 2 })}</td>
      <td class="num">${Number(item.after_qty).toLocaleString('th-TH', { maximumFractionDigits: 2 })}</td>
      <td>${escapeText(item.reason)}</td>
    </tr>
  `).join('');
  $('#admin-stock-log-empty').classList.toggle('hidden', data.stockLog.length > 0);
}

async function refresh() {
  renderSnapshot(await request('/api/admin/snapshot'));
}

document.querySelectorAll('#admin-app .menu-tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('#admin-app .menu-tab').forEach((item) => {
      const selected = item === tab;
      item.classList.toggle('active', selected);
      item.setAttribute('aria-selected', String(selected));
    });
    document.querySelectorAll('#admin-app .tab-panel').forEach((panel) => {
      const selected = panel.id === tab.getAttribute('aria-controls');
      panel.hidden = !selected;
      panel.classList.toggle('hidden', !selected);
    });
  });
});

$('#admin-setup').addEventListener('submit', async (event) => {
  event.preventDefault();
  clearNotices();
  const password = $('#admin-setup-password').value;
  if (password !== $('#admin-setup-confirm').value) {
    notice('#admin-error', 'err', 'รหัสผ่านทั้งสองช่องไม่ตรงกัน');
    return;
  }
  const button = event.currentTarget.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    const account = await request('/api/admin/setup', {
      setupToken: $('#admin-setup-token').value,
      username: $('#admin-setup-username').value,
      password
    });
    $('#admin-setup-token').value = '';
    $('#admin-setup-password').value = '';
    $('#admin-setup-confirm').value = '';
    await enterAdmin(account.username);
  } catch (error) {
    notice('#admin-error', 'err', error.message);
  } finally {
    button.disabled = false;
  }
});

$('#admin-login').addEventListener('submit', async (event) => {
  event.preventDefault();
  clearNotices();
  const button = event.currentTarget.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    const account = await request('/api/admin/login', {
      username: $('#admin-login-username').value,
      password: $('#admin-login-password').value
    });
    $('#admin-login-password').value = '';
    await enterAdmin(account.username);
  } catch (error) {
    notice('#admin-error', 'err', error.message);
    $('#admin-login-password').value = '';
  } finally {
    button.disabled = false;
  }
});

$('#admin-prices').addEventListener('submit', async (event) => {
  event.preventDefault();
  clearNotices();
  try {
    await request('/api/admin/prices', {
      prices: [
        { productType: 'อ่อน', unitPrice: $('#price-young').value },
        { productType: 'แก่', unitPrice: $('#price-old').value }
      ]
    });
    await refresh();
    notice('#admin-success', 'ok', 'บันทึกราคาสำหรับร้านแล้ว ลูกค้าจะไม่เห็นราคา');
  } catch (error) {
    notice('#admin-error', 'err', error.message);
  }
});

$('#admin-stock-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  clearNotices();
  try {
    const result = await request('/api/admin/stock', {
      productType: $('#stock-product').value,
      action: $('#stock-action').value,
      quantity: $('#stock-amount').value,
      reason: $('#stock-reason').value
    });
    $('#stock-amount').value = '';
    $('#stock-reason').value = '';
    await refresh();
    notice('#admin-success', 'ok', `บันทึกแล้ว · คงเหลือ ${Number(result.after).toLocaleString('th-TH')} กก.`);
  } catch (error) {
    notice('#admin-error', 'err', error.message);
  }
});

$('#admin-logout').addEventListener('click', async () => {
  try {
    await request('/api/logout', {});
    $('#admin-app').classList.add('hidden');
    $('#admin-chip').classList.add('hidden');
    $('#admin-logout').classList.add('hidden');
    $('#admin-login-password').value = '';
    showLogin();
  } catch (error) {
    notice('#admin-error', 'err', error.message);
  }
});

(async function initialize() {
  try {
    const state = await request('/api/admin/status');
    if (state.authenticated) {
      const session = await request('/api/session');
      if (session.role === 'admin') {
        await enterAdmin(session.username);
        return;
      }
    }
    if (state.setupRequired) $('#admin-setup').classList.remove('hidden');
    else showLogin();
  } catch (error) {
    notice('#admin-error', 'err', error.message);
  }
}());
