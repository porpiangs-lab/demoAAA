'use strict';

const $ = (selector) => document.querySelector(selector);
const baht = (value) => `฿${Number(value || 0).toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const kg = (value) => Number(value || 0).toLocaleString('th-TH', { maximumFractionDigits: 2 });
const escapeText = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[char]));
const localDateTime = (value) => new Date(value).toLocaleString('th-TH', { dateStyle: 'short', timeStyle: 'short' });
const icons = {
  ok: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/></svg>',
  warn: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m10.29 3.86-8.1 14.14A2 2 0 0 0 3.93 21h16.14a2 2 0 0 0 1.74-3L13.71 3.86a2 2 0 0 0-3.42 0Z"/><path d="M12 9v4m0 4h.01"/></svg>',
  err: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="m15 9-6 6m0-6 6 6"/></svg>',
  info: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M12 16v-4m0-4h.01"/></svg>'
};

let snapshot = { orders: [], stock: [], stockLog: [] };

function displayError(error) {
  const box = $('#app-error');
  setMessage(box, 'err', `เกิดข้อผิดพลาด: ${error.message || 'ไม่สามารถดำเนินการได้'}`);
}

function clearError() {
  $('#app-error').classList.add('hidden');
}

function setMessage(element, type, message) {
  element.className = `msg msg-${type}`;
  element.innerHTML = `${icons[type]}<span>${escapeText(message)}</span>`;
}

function stockAmount(leafType) {
  return Number(snapshot.stock.find((item) => item.leaf_type === leafType)?.quantity || 0);
}

function selectedLeafType() {
  return $('input[name="leafType"]:checked').value;
}

function updateOrderSummary() {
  const leafType = selectedLeafType();
  const quantity = Number($('#quantity').value);
  const unitPrice = Number($('#unit-price').value);
  const quantityValid = Number.isFinite(quantity) && quantity > 0;
  const priceValid = Number.isFinite(unitPrice) && unitPrice > 0;
  const valid = quantityValid && priceValid;
  const total = valid ? quantity * unitPrice : 0;
  const deposit = Math.round(total * 50) / 100;

  $('#total-value').textContent = baht(total);
  $('#deposit-value').textContent = baht(deposit);
  $('#balance-value').textContent = baht(total - deposit);
  $('#field-quantity').classList.toggle('is-invalid', $('#quantity').value !== '' && !quantityValid);
  $('#field-price').classList.toggle('is-invalid', $('#unit-price').value !== '' && !priceValid);
  $('#quantity-error').classList.toggle('hidden', $('#quantity').value === '' || quantityValid);
  $('#price-error').classList.toggle('hidden', $('#unit-price').value === '' || priceValid);

  const available = stockAmount(leafType);
  const message = $('#order-stock-message');
  if (!valid) {
    setMessage(message, 'err', 'กรุณากรอกจำนวนและราคาให้มากกว่า 0');
  } else if (quantity > available) {
    setMessage(message, 'warn', `สต็อกใบ${leafType}ไม่เพียงพอ · ขาด ${kg(quantity - available)} กก. สามารถบันทึกคำสั่งซื้อและจัดหาเพิ่มได้`);
  } else {
    setMessage(message, 'ok', `สต็อกใบ${leafType}เพียงพอ · คงเหลือหลังจัดเตรียม ${kg(available - quantity)} กก.`);
  }
  $('#save-order').disabled = !valid;
}

function renderOrders() {
  const query = $('#order-search').value.trim().toLocaleLowerCase();
  const visible = snapshot.orders.filter((order) =>
    `${order.order_code} ${order.customer_name}`.toLocaleLowerCase().includes(query)
  );
  $('#order-rows').innerHTML = visible.map((order) => {
    const statusClass = order.status === 'ชำระครบแล้ว' ? 'pill-ok'
      : order.status === 'ชำระมัดจำแล้ว' ? 'pill-info' : 'pill-warn';
    const outstanding = Number(order.total) - Number(order.paid);
    const depositOutstanding = Number(order.deposit_due) - Number(order.paid);
    const paymentAmount = depositOutstanding > 0 ? depositOutstanding : outstanding;
    const statusIcon = order.status === 'ชำระครบแล้ว' ? icons.ok
      : order.status === 'ชำระมัดจำแล้ว' ? icons.info : icons.warn;
    const paymentAction = outstanding > 0
      ? `<button class="btn btn-sm" type="button" data-pay="${escapeText(order.order_code)}" data-amount="${paymentAmount}">${depositOutstanding > 0 ? 'รับมัดจำ' : 'รับส่วนที่เหลือ'}</button>`
      : '<span class="muted">รับครบแล้ว</span>';
    return `<tr>
      <td class="order-code">${escapeText(order.order_code)}</td>
      <td>${escapeText(order.customer_name)}${order.phone ? `<small class="cell-subtitle">${escapeText(order.phone)}</small>` : ''}</td>
      <td>ใบ${escapeText(order.leaf_type)}</td>
      <td class="num">${kg(order.quantity)}</td>
      <td class="num">${baht(order.total)}</td>
      <td class="num">${baht(order.paid)}</td>
      <td><span class="pill ${statusClass}">${statusIcon}${escapeText(order.status)}</span></td>
      <td>${paymentAction}</td>
    </tr>`;
  }).join('');
  $('#orders-empty').classList.toggle('hidden', visible.length > 0);
}

function renderStock() {
  $('#stock-rows').innerHTML = snapshot.stock.map((item) => `
    <tr><td>ใบ${escapeText(item.leaf_type)}</td><td class="num">${kg(item.quantity)}</td></tr>
  `).join('');
  $('#stock-log-rows').innerHTML = snapshot.stockLog.map((entry) => `
    <tr>
      <td>${localDateTime(entry.created_at)}</td>
      <td>ใบ${escapeText(entry.leaf_type)}</td>
      <td><span class="pill ${entry.action === 'รับเข้า' ? 'pill-ok' : 'pill-warn'}">${entry.action === 'รับเข้า' ? icons.ok : icons.warn}${escapeText(entry.action)}</span></td>
      <td class="num">${kg(entry.quantity)}</td>
      <td class="num">${kg(entry.after_qty)}</td>
      <td>${escapeText(entry.reason)}</td>
    </tr>
  `).join('');
  $('#stock-log-empty').classList.toggle('hidden', snapshot.stockLog.length > 0);
  updateStockMessage();
}

function updateStockMessage() {
  const leafType = $('#stock-leaf').value;
  setMessage($('#stock-current'), 'info', `สต็อกใบ${leafType}ปัจจุบัน ${kg(stockAmount(leafType))} กก.`);
}

async function refresh() {
  snapshot = await window.mulberryApp.getSnapshot();
  renderOrders();
  renderStock();
  updateOrderSummary();
}

function showAuthMessage(type, message) {
  setMessage($('#auth-message'), type, message);
}

async function enterApp(username) {
  await refresh();
  $('.user-chip').textContent = `ผู้ดูแลระบบ · ${username}`;
  document.body.classList.remove('is-locked');
}

async function initializeAuth() {
  if (!window.mulberryApp) {
    $('#browser-notice').classList.remove('hidden');
    return;
  }
  try {
    const state = await window.mulberryApp.getAuthState();
    if (state.authenticated) {
      await enterApp(state.username);
    } else if (state.setupRequired) {
      $('#setup-form').classList.remove('hidden');
      $('#setup-username').focus();
    } else {
      $('#login-form').classList.remove('hidden');
      $('#login-username').focus();
    }
  } catch (error) {
    showAuthMessage('err', `ไม่สามารถตรวจสอบบัญชีได้: ${error.message}`);
  }
}

$('#setup-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const username = $('#setup-username').value.trim();
  const password = $('#setup-password').value;
  const confirmation = $('#setup-confirm').value;
  if (password !== confirmation) {
    showAuthMessage('err', 'รหัสผ่านทั้งสองช่องไม่ตรงกัน');
    $('#setup-confirm').focus();
    return;
  }

  const button = event.currentTarget.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    const account = await window.mulberryApp.setupAdmin({ username, password });
    $('#setup-password').value = '';
    $('#setup-confirm').value = '';
    await enterApp(account.username);
  } catch (error) {
    showAuthMessage('err', error.message);
  } finally {
    button.disabled = false;
  }
});

$('#login-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = event.currentTarget.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    const account = await window.mulberryApp.login({
      username: $('#login-username').value.trim(),
      password: $('#login-password').value
    });
    $('#login-password').value = '';
    await enterApp(account.username);
  } catch (error) {
    showAuthMessage('err', error.message);
    $('#login-password').value = '';
    $('#login-password').focus();
  } finally {
    button.disabled = false;
  }
});

$('#logout-btn').addEventListener('click', async () => {
  try {
    await window.mulberryApp.logout();
    snapshot = { orders: [], stock: [], stockLog: [] };
    $('#order-form').reset();
    $('#stock-form').reset();
    $('#order-search').value = '';
    $('#order-rows').replaceChildren();
    $('#stock-rows').replaceChildren();
    $('#stock-log-rows').replaceChildren();
    $('#app-error').classList.add('hidden');
    $('#order-message').classList.add('hidden');
    $('#stock-message').classList.add('hidden');
    document.body.classList.add('is-locked');
    $('#login-form').classList.remove('hidden');
    $('#setup-form').classList.add('hidden');
    $('#login-password').value = '';
    $('#auth-message').classList.add('hidden');
    $('#login-username').focus();
  } catch (error) {
    displayError(error);
  }
});

document.querySelectorAll('.menu-tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.menu-tab').forEach((item) => {
      const selected = item === tab;
      item.classList.toggle('active', selected);
      item.setAttribute('aria-selected', String(selected));
    });
    document.querySelectorAll('.tab-panel').forEach((panel) => {
      const selected = panel.id === tab.getAttribute('aria-controls');
      panel.hidden = !selected;
      panel.classList.toggle('hidden', !selected);
    });
    clearError();
  });
});

$('#order-form').addEventListener('input', updateOrderSummary);
$('#order-form').addEventListener('change', updateOrderSummary);
$('#customer').addEventListener('input', () => {
  const valid = $('#customer').value.trim() !== '';
  $('#field-customer').classList.toggle('is-invalid', !valid);
  $('#customer-error').classList.toggle('hidden', valid);
});
$('#order-form').addEventListener('reset', () => {
  window.setTimeout(updateOrderSummary);
  $('#order-message').classList.add('hidden');
});

$('#order-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  clearError();
  const customerName = $('#customer').value.trim();
  $('#field-customer').classList.toggle('is-invalid', customerName === '');
  $('#customer-error').classList.toggle('hidden', customerName !== '');
  if (!customerName) {
    $('#customer').focus();
    return;
  }
  try {
    const order = await window.mulberryApp.createOrder({
      customerName,
      phone: $('#phone').value,
      channel: $('#channel').value,
      leafType: selectedLeafType(),
      quantity: $('#quantity').value,
      unitPrice: $('#unit-price').value,
      needDate: $('#need-date').value,
      delivery: $('#delivery').value
    });
    await refresh();
    $('#order-form').reset();
    setMessage($('#order-message'), 'info', `บันทึกแล้ว ${order.order_code} · ${order.customer_name} · ${baht(order.total)} · รอชำระมัดจำ`);
  } catch (error) {
    displayError(error);
  }
});

$('#order-search').addEventListener('input', renderOrders);
$('#order-rows').addEventListener('click', async (event) => {
  const button = event.target.closest('[data-pay]');
  if (!button) return;
  const amount = Number(button.dataset.amount);
  if (!window.confirm(`ยืนยันรับชำระ ${baht(amount)} สำหรับ ${button.dataset.pay} หรือไม่`)) return;
  clearError();
  try {
    await window.mulberryApp.receivePayment({ orderCode: button.dataset.pay, amount });
    await refresh();
  } catch (error) {
    displayError(error);
  }
});

$('#stock-leaf').addEventListener('change', updateStockMessage);
$('#stock-form').addEventListener('reset', () => {
  $('#stock-message').classList.add('hidden');
  window.setTimeout(updateStockMessage);
});
$('#stock-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  clearError();
  try {
    const result = await window.mulberryApp.adjustStock({
      leafType: $('#stock-leaf').value,
      action: $('input[name="action"]:checked').value,
      quantity: $('#stock-quantity').value,
      reason: $('#stock-reason').value
    });
    await refresh();
    setMessage($('#stock-message'), 'ok', `บันทึกแล้ว · ใบ${result.leafType} ${result.action} ${kg(result.quantity)} กก. · คงเหลือ ${kg(result.after)} กก.`);
  } catch (error) {
    displayError(error);
  }
});

initializeAuth();
