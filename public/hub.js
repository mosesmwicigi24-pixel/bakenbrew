'use strict';

const byId = (id) => document.getElementById(id);
const views = ['overview', 'counter', 'menu', 'hazel', 'social'];
const metricLabels = [
  ['sales', 'Recognised sales'],
  ['received', 'Payments received'],
  ['refunds', 'Refunds'],
  ['orders', 'Net completed orders'],
  ['averageTicket', 'Average ticket'],
];
const orderActions = {
  prepare: { label: 'Start preparation', success: 'Order moved to preparation.' },
  ready: { label: 'Mark ready', success: 'Order marked ready.' },
  complete: { label: 'Complete order', success: 'Order completed.' },
  collect: { label: 'Collect cash', success: 'Cash collection recorded.' },
  refund: { label: 'Refund', success: 'Refund recorded.' },
  cancel: { label: 'Cancel order', success: 'Order cancelled.' },
};
const amountFormatter = new Intl.NumberFormat('en-KE', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
const dateFormatter = new Intl.DateTimeFormat('en-KE', { dateStyle: 'medium', timeStyle: 'short' });

let dashboard = null;
let dashboardRequest = 0;
let filter = 'active';
let cart = [];
let configuredItem = null;
let counterRequest = null;
let toastTimer = null;

function escapeHtml(value) {
  const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  return String(value ?? '').replace(/[&<>"']/g, (character) => entities[character]);
}

function money(value) {
  return typeof value === 'number' && Number.isFinite(value)
    ? `${value < 0 ? '−' : ''}KSh ${amountFormatter.format(Math.abs(value) / 100)}`
    : '—';
}

function dateTime(value) {
  const date = new Date(value);
  return value && Number.isFinite(date.getTime()) ? dateFormatter.format(date) : '';
}

function human(value) {
  const label = String(value ?? '').replace(/[_-]/g, ' ');
  return label ? label.charAt(0).toUpperCase() + label.slice(1) : '—';
}

function serviceLabel(value) {
  return ({ dine_in: 'Dine-in', takeaway: 'Takeaway', pickup: 'Pickup' })[value] || human(value);
}

function empty(message) {
  return `<p class="empty">${escapeHtml(message)}</p>`;
}

function badge(label, tone = '') {
  return `<span class="badge ${tone}">${escapeHtml(label)}</span>`;
}

function getView() {
  const view = window.location.hash.slice(1);
  return views.includes(view) ? view : 'overview';
}

function showView() {
  const selected = getView();
  for (const section of document.querySelectorAll('[data-section]')) {
    section.hidden = section.dataset.section !== selected;
  }
  for (const navLink of document.querySelectorAll('[data-view]')) {
    if (navLink.dataset.view === selected) navLink.setAttribute('aria-current', 'page');
    else navLink.removeAttribute('aria-current');
  }
}

function showPageError(message) {
  const alert = byId('page-error');
  alert.textContent = message;
  alert.hidden = !message;
}

function showToast(message) {
  const toast = byId('toast');
  window.clearTimeout(toastTimer);
  toast.textContent = message;
  toast.hidden = false;
  toastTimer = window.setTimeout(() => { toast.hidden = true; }, 4400);
}

function showSignin() {
  if (byId('item-dialog').open) byId('item-dialog').close();
  if (byId('confirm-dialog').open) byId('confirm-dialog').close();
  dashboard = null;
  cart = [];
  counterRequest = null;
  byId('shift-form').reset();
  byId('counter-form').reset();
  byId('draft-form').reset();
  byId('toast').hidden = true;
  for (const id of ['metrics', 'channel-sales', 'orders', 'till-metrics', 'counter-menu', 'cart-items', 'menu-list', 'handoffs', 'channel-list', 'draft-list']) {
    byId(id).replaceChildren();
  }
  byId('staff-app').hidden = true;
  byId('boot').hidden = true;
  byId('signin').hidden = false;
}

async function request(path, { method = 'GET', body, headers = {} } = {}) {
  const options = { method, headers: { Accept: 'application/json', ...headers } };
  if (body !== undefined) {
    options.headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(body);
  }
  const response = await fetch(path, options);
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const error = new Error(data?.error || `Request failed (${response.status}).`);
    error.status = response.status;
    throw error;
  }
  return data;
}

async function refreshDashboard({ quiet = false } = {}) {
  const sequence = ++dashboardRequest;
  try {
    const data = await request('/api/staff/dashboard');
    if (sequence !== dashboardRequest) return;
    dashboard = data;
    if (quiet) {
      renderOverview();
      return;
    }
    renderAll();
    byId('signin').hidden = true;
    byId('boot').hidden = true;
    byId('staff-app').hidden = false;
    showPageError('');
  } catch (error) {
    if (sequence !== dashboardRequest) return;
    if (error.status === 401) {
      showSignin();
      return;
    }
    if (!dashboard) {
      byId('boot').hidden = true;
      byId('signin').hidden = false;
      byId('signin-error').textContent = 'The hub could not load. Try signing in again.';
      byId('signin-error').hidden = false;
    } else if (!quiet) {
      showPageError(error.message);
    }
  }
}

function renderAll() {
  showView();
  renderOverview();
  renderCounterMenu();
  renderCart();
  renderMenu();
  renderHandoffs();
  renderSocial();
}

function renderOverview() {
  const metrics = dashboard.metrics;
  byId('metrics').innerHTML = metricLabels.map(([key, label]) => `
    <div class="metric"><span>${label}</span><strong>${key === 'orders' ? escapeHtml(metrics[key]) : money(metrics[key])}</strong></div>
  `).join('');
  byId('channel-sales').innerHTML = [['web', 'Website'], ['counter', 'Counter']].map(([channel, label]) => {
    const sales = metrics.byChannel?.find((entry) => entry.channel === channel);
    const orders = sales?.orders ?? 0;
    return `<div><dt>${label}</dt><dd>${money(sales?.sales ?? 0)} · ${escapeHtml(orders)} ${orders === 1 ? 'order' : 'orders'}</dd></div>`;
  }).join('');
  renderOrders();
  const tillState = byId('till-state');
  tillState.textContent = metrics.shiftOpen ? 'Open' : 'Closed';
  tillState.className = `badge ${metrics.shiftOpen ? 'good' : ''}`;
  byId('till-metrics').innerHTML = [
    ['Expected cash', metrics.expectedCash],
    ['Counted cash', metrics.actualCash],
    ['Variance', metrics.variance],
  ].map(([label, value]) => `<div><dt>${label}</dt><dd>${money(value)}</dd></div>`).join('');
  byId('shift-label').textContent = metrics.shiftOpen ? 'Counted cash (KSh)' : 'Opening float (KSh)';
  byId('shift-submit').textContent = metrics.shiftOpen ? 'Close and reconcile' : 'Open shift';
}

function active(order) {
  return !['complete', 'completed', 'cancelled', 'canceled', 'refunded'].includes(order.status);
}

function availableOrderActions(order) {
  const actions = [];
  if (order.status === 'submitted') actions.push('prepare');
  if (order.status === 'preparing') actions.push('ready');
  if (order.status === 'ready' && order.paymentStatus === 'paid') actions.push('complete');
  if (active(order) && order.paymentStatus === 'unpaid' && dashboard.metrics.shiftOpen) actions.push('collect');
  if (order.paymentStatus === 'paid' && dashboard.metrics.shiftOpen) actions.push('refund');
  if (active(order) && order.paymentStatus === 'unpaid') actions.push('cancel');
  return actions;
}

function renderOrders() {
  const orders = filter === 'all' ? dashboard.orders : dashboard.orders.filter(active);
  const rendered = orders.map((order) => {
    const actions = availableOrderActions(order).map((action) => {
      const type = ['refund', 'cancel'].includes(action) ? 'danger' : 'secondary';
      return `<button class="button compact ${type}" type="button" data-order-action="${action}" data-code="${escapeHtml(order.code)}">${orderActions[action].label}</button>`;
    }).join('');
    const details = [order.code, serviceLabel(order.service), human(order.channel), dateTime(order.createdAt)].filter(Boolean);
    const lines = order.items.map((item) => {
      const modifiers = item.modifiers.map((modifier) => typeof modifier === 'string' ? modifier : modifier.name).join(', ');
      return `<li>${escapeHtml(item.quantity)} × ${escapeHtml(item.name)}${modifiers ? ` <span class="muted">(${escapeHtml(modifiers)})</span>` : ''}</li>`;
    }).join('');
    const status = order.status === 'ready' || order.status === 'completed' ? 'good' : active(order) ? 'wait' : '';
    const payment = order.paymentStatus === 'paid' ? 'good' : order.paymentStatus === 'refunded' ? 'closed' : 'wait';
    return `<article class="order-row">
      <div class="row-heading"><div><h3>${escapeHtml(order.name)}</h3><p class="row-description">${details.map(escapeHtml).join(' · ')}</p></div><div class="row-badges">${badge(human(order.status), status)}${badge(human(order.paymentStatus), payment)}</div></div>
      <div class="order-detail"><ul>${lines}</ul><strong>${money(order.total)}</strong></div>
      ${actions ? `<div class="row-actions">${actions}</div>` : ''}
    </article>`;
  }).join('');
  byId('orders').innerHTML = rendered || empty(filter === 'active' ? 'No active orders.' : 'No orders yet.');
}

function renderCounterMenu() {
  const categories = [...new Set(dashboard.menu.map((item) => item.category))];
  byId('counter-menu').innerHTML = categories.map((category) => {
    const items = dashboard.menu.filter((item) => item.category === category).map((item) => {
      const available = item.available && item.stock !== 0;
      return `<button class="product" type="button" data-item-id="${escapeHtml(item.id)}" ${available ? '' : 'disabled'}><span>${escapeHtml(item.name)}</span><small>${available ? money(item.price) : 'Unavailable'}</small></button>`;
    }).join('');
    return `<section><h3 class="category-heading">${escapeHtml(category)}</h3><div class="product-grid">${items}</div></section>`;
  }).join('') || empty('No menu items yet.');
}

function openItem(item) {
  if (!item?.available || item.stock === 0) return;
  configuredItem = item;
  const form = byId('item-form');
  form.reset();
  const quantity = form.elements.quantity;
  quantity.max = String(Math.min(item.stock ?? 20, 20));
  byId('item-dialog-title').textContent = item.name;
  byId('item-dialog-price').textContent = money(item.price);
  const modifiers = item.modifiers.map((modifier) => `
    <label class="modifier"><input type="checkbox" name="modifiers" value="${escapeHtml(modifier.id)}">${escapeHtml(modifier.name)}<small>${modifier.price > 0 ? '+' : ''}${money(modifier.price)}</small></label>
  `).join('');
  byId('item-options').innerHTML = modifiers ? `<fieldset><legend>Customise your item</legend>${modifiers}</fieldset>` : '';
  byId('item-dialog').showModal();
}

function addConfiguredItem(event) {
  event.preventDefault();
  const item = configuredItem;
  if (!item) return;
  const fields = new FormData(event.currentTarget);
  const quantity = Number(fields.get('quantity'));
  const selected = fields.getAll('modifiers');
  const modifiers = item.modifiers.filter((modifier) => selected.includes(modifier.id));
  const key = JSON.stringify([item.id, selected]);
  const inCart = cart.filter((line) => line.id === item.id).reduce((sum, line) => sum + line.quantity, 0);
  const cartQuantity = cart.reduce((sum, line) => sum + line.quantity, 0);
  const existing = cart.find((line) => line.key === key);
  if (!existing && cart.length >= 30) {
    event.currentTarget.elements.quantity.setCustomValidity('The ticket has reached its 30-line limit.');
    event.currentTarget.elements.quantity.reportValidity();
    return;
  }
  const max = Math.max(0, Math.min((item.stock ?? Infinity) - inCart, 20 - (existing?.quantity ?? 0), 50 - cartQuantity));
  if (quantity > max) {
    const message = max ? `You can add ${max} more with these options.` : 'This ticket has reached the quantity or stock limit.';
    event.currentTarget.elements.quantity.setCustomValidity(message);
    event.currentTarget.elements.quantity.reportValidity();
    return;
  }
  if (existing) existing.quantity += quantity;
  else cart.push({ key, id: item.id, name: item.name, price: item.price, quantity, modifiers });
  byId('item-dialog').close();
  renderCart();
  showToast(`${item.name} added to the ticket.`);
}

function lineTotal(line) {
  return (line.price + line.modifiers.reduce((sum, modifier) => sum + modifier.price, 0)) * line.quantity;
}

function renderCart() {
  byId('cart-items').innerHTML = cart.map((line, index) => `
    <div class="cart-item"><div><strong>${line.quantity} × ${escapeHtml(line.name)}</strong>${line.modifiers.length ? `<p class="muted small">${line.modifiers.map((modifier) => escapeHtml(modifier.name)).join(', ')}</p>` : ''}</div><div><strong>${money(lineTotal(line))}</strong><button type="button" data-remove-line="${index}" aria-label="Remove ${escapeHtml(line.name)} from ticket">Remove</button></div></div>
  `).join('') || empty('Your ticket is empty.');
  byId('cart-total').textContent = money(cart.reduce((sum, line) => sum + lineTotal(line), 0));
  byId('counter-submit').disabled = cart.length === 0;
}

function renderMenu() {
  byId('menu-list').innerHTML = dashboard.menu.map((item) => `
    <form class="menu-row" data-menu-id="${escapeHtml(item.id)}">
      <div><h3>${escapeHtml(item.name)}</h3><p class="row-description">${escapeHtml(item.category)} · ${money(item.price)}</p></div>
      <label class="field">Stock<input name="stock" type="number" min="0" max="100000" step="1" value="${escapeHtml(item.stock)}" placeholder="Untracked" aria-label="Stock for ${escapeHtml(item.name)}"></label>
      <label class="input-check"><input name="available" type="checkbox" ${item.enabled ? 'checked' : ''} aria-label="Enable ${escapeHtml(item.name)} on the menu">Enabled</label>
      <button class="button secondary compact" type="submit" aria-label="Save ${escapeHtml(item.name)}">Save</button>
    </form>
  `).join('') || empty('No menu items yet.');
}

function renderHandoffs() {
  const queue = dashboard.handoffs;
  const count = queue.filter((handoff) => handoff.status !== 'resolved').length;
  byId('handoff-count').textContent = `${count} open`;
  byId('handoffs').innerHTML = queue.map((handoff) => `
    <article class="handoff-row"><div class="row-heading"><div><h3>${escapeHtml(handoff.code)}</h3><p class="row-description">${escapeHtml(dateTime(handoff.createdAt))}</p></div>${badge(human(handoff.status), handoff.status === 'resolved' ? 'good' : 'wait')}</div>
    <p class="handoff-body">${escapeHtml(handoff.message)}</p>
    ${handoff.status === 'resolved' ? '' : `<div class="row-actions"><button class="button secondary compact" type="button" data-resolve="${escapeHtml(handoff.code)}">Mark resolved</button></div>`}</article>
  `).join('') || empty('No handoffs from Hazel yet.');
}

function renderSocial() {
  const channels = dashboard.channels;
  const selected = byId('draft-channel').value;
  byId('channel-list').innerHTML = channels.map((channel) => `
    <div class="channel"><h3>${escapeHtml(channel.name)}</h3>${channel.status === 'connected' ? badge('Connected', 'good') : badge('Connection pending', 'wait')}</div>
  `).join('');
  byId('draft-channel').innerHTML = channels.map((channel) => `
    <option value="${escapeHtml(channel.id)}">${escapeHtml(channel.name)}</option>
  `).join('');
  if (channels.some((channel) => channel.id === selected)) byId('draft-channel').value = selected;
  byId('draft-list').innerHTML = dashboard.drafts.map((draft) => {
    const channel = channels.find((item) => item.id === draft.channel);
    return `<article class="draft-row"><div class="row-heading"><div><h3>${escapeHtml(channel?.name || human(draft.channel))}</h3><p class="row-description">${escapeHtml(dateTime(draft.createdAt))}</p></div>${badge(human(draft.status), draft.status === 'approved' ? 'good' : 'wait')}</div><p class="draft-body">${escapeHtml(draft.body)}</p>
    ${draft.status === 'draft' ? `<div class="row-actions"><button class="button secondary compact" type="button" data-approve="${escapeHtml(draft.id)}">Approve draft</button></div>` : ''}</article>`;
  }).join('') || empty('No social drafts yet.');
}

function confirmAction(title, detail, action) {
  const dialog = byId('confirm-dialog');
  byId('confirm-title').textContent = title;
  byId('confirm-detail').textContent = detail;
  byId('confirm-action').textContent = action;
  dialog.returnValue = 'back';
  return new Promise((resolve) => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'confirm'), { once: true });
    dialog.showModal();
  });
}

async function mutate(button, path, options, { success, onSuccess } = {}) {
  button.disabled = true;
  showPageError('');
  try {
    const result = await request(path, options);
    if (onSuccess) onSuccess(result);
    await refreshDashboard();
    if (dashboard && success) showToast(success);
  } catch (error) {
    if (error.status === 401) showSignin();
    else {
      showPageError(error.message);
      byId('page-error').scrollIntoView({ block: 'nearest' });
    }
  } finally {
    button.disabled = button === byId('counter-submit') && cart.length === 0;
  }
}

byId('signin-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const button = event.submitter;
  const feedback = byId('signin-error');
  button.disabled = true;
  feedback.hidden = true;
  try {
    await request('/api/staff/login', { method: 'POST', body: { password: form.elements.password.value } });
    form.reset();
    await refreshDashboard();
  } catch (error) {
    feedback.textContent = error.message;
    feedback.hidden = false;
  } finally {
    button.disabled = false;
  }
});

byId('signout').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    await request('/api/staff/logout', { method: 'POST' });
    dashboardRequest++;
    showSignin();
  } catch (error) {
    if (error.status === 401) showSignin();
    else showPageError(error.message);
  } finally {
    button.disabled = false;
  }
});

byId('refresh').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  button.disabled = true;
  await refreshDashboard();
  button.disabled = false;
});

window.addEventListener('hashchange', () => {
  showView();
  showPageError('');
});

for (const button of document.querySelectorAll('[data-filter]')) {
  button.addEventListener('click', () => {
    filter = button.dataset.filter;
    for (const filterButton of document.querySelectorAll('[data-filter]')) {
      filterButton.setAttribute('aria-pressed', String(filterButton === button));
    }
    if (dashboard) renderOrders();
  });
}

byId('orders').addEventListener('click', async (event) => {
  const button = event.target.closest('[data-order-action]');
  if (!button) return;
  const { orderAction: action, code } = button.dataset;
  const confirmation = {
    collect: ['Record cash collection', `Confirm that you received ${money(dashboard.orders.find((order) => order.code === code)?.total)} for ${code}.`],
    refund: ['Record a refund', `Confirm the refund for ${code}. Refunds are reflected in the till and sales reports.`],
    cancel: ['Cancel this order', `Confirm cancellation for ${code}.`],
  }[action];
  if (confirmation && !await confirmAction(...confirmation, orderActions[action].label)) return;
  await mutate(button, `/api/staff/orders/${encodeURIComponent(code)}`, { method: 'PATCH', body: { action } }, orderActions[action]);
});

byId('shift-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const amount = Math.round(Number(form.elements.amount.value) * 100);
  const action = dashboard.metrics.shiftOpen ? 'close' : 'open';
  if (action === 'close' && !await confirmAction('Close and reconcile the till', `Record counted cash of ${money(amount)} and close this shift.`, 'Close shift')) return;
  await mutate(event.submitter, '/api/staff/shift', { method: 'POST', body: { action, amount } }, {
    success: action === 'open' ? 'Cash shift opened.' : 'Cash shift closed.',
    onSuccess: () => form.reset(),
  });
});

byId('counter-menu').addEventListener('click', (event) => {
  const button = event.target.closest('[data-item-id]');
  if (button) openItem(dashboard.menu.find((item) => item.id === button.dataset.itemId));
});
byId('item-form').addEventListener('submit', addConfiguredItem);
byId('item-form').addEventListener('input', (event) => event.currentTarget.elements.quantity.setCustomValidity(''));
byId('item-dialog-close').addEventListener('click', () => byId('item-dialog').close());
byId('item-dialog').addEventListener('close', () => {
  byId('item-form').elements.quantity.setCustomValidity('');
  configuredItem = null;
});

byId('cart-items').addEventListener('click', (event) => {
  const button = event.target.closest('[data-remove-line]');
  if (!button) return;
  cart.splice(Number(button.dataset.removeLine), 1);
  renderCart();
});

byId('counter-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!cart.length) return;
  const form = event.currentTarget;
  const payload = {
    name: form.elements.name.value.trim(),
    service: form.elements.service.value,
    items: cart.map((line) => ({ id: line.id, quantity: line.quantity, modifiers: line.modifiers.map((modifier) => modifier.id) })),
  };
  if (!payload.name) {
    showPageError('Enter a guest name.');
    form.elements.name.focus();
    return;
  }
  const signature = JSON.stringify(payload);
  if (counterRequest?.signature !== signature) {
    const key = Array.from(window.crypto.getRandomValues(new Uint32Array(4)), (part) => part.toString(16).padStart(8, '0')).join('');
    counterRequest = { signature, key };
  }
  await mutate(event.submitter, '/api/staff/orders', {
    method: 'POST', body: payload, headers: { 'Idempotency-Key': counterRequest.key },
  }, {
    success: 'Counter order added to the queue.',
    onSuccess: () => {
      counterRequest = null;
      cart = [];
      renderCart();
      form.reset();
      window.location.hash = 'overview';
    },
  });
});

byId('menu-list').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.target;
  const body = { available: form.elements.available.checked };
  if (form.elements.stock.value !== '') body.stock = Number(form.elements.stock.value);
  await mutate(event.submitter, `/api/staff/menu/${encodeURIComponent(form.dataset.menuId)}`, { method: 'PATCH', body }, { success: 'Menu item updated.' });
});

byId('handoffs').addEventListener('click', async (event) => {
  const button = event.target.closest('[data-resolve]');
  if (!button) return;
  await mutate(button, `/api/staff/handoffs/${encodeURIComponent(button.dataset.resolve)}`, { method: 'PATCH', body: { status: 'resolved' } }, { success: 'Handoff marked resolved.' });
});

byId('draft-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const body = { channel: form.elements.channel.value, body: form.elements.body.value.trim() };
  if (!body.body) {
    showPageError('Enter some copy for the post.');
    form.elements.body.focus();
    return;
  }
  await mutate(event.submitter, '/api/staff/drafts', { method: 'POST', body }, { success: 'Social draft saved.', onSuccess: () => { form.elements.body.value = ''; } });
});

byId('draft-list').addEventListener('click', async (event) => {
  const button = event.target.closest('[data-approve]');
  if (!button) return;
  await mutate(button, `/api/staff/drafts/${encodeURIComponent(button.dataset.approve)}`, { method: 'PATCH', body: { status: 'approved' } }, { success: 'Draft approved for staff use.' });
});

window.setInterval(() => {
  const editingOverview = document.activeElement?.closest('.overview-grid');
  if (dashboard && getView() === 'overview' && !document.hidden && !editingOverview && !byId('confirm-dialog').open) {
    void refreshDashboard({ quiet: true });
  }
}, 15000);

void refreshDashboard();
