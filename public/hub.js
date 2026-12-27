'use strict';

if (window.location.hostname === 'cafehub.bethanyhouse.co.ke') {
  for (const link of document.querySelectorAll('[data-storefront-link]')) link.hidden = true;
}

const byId = (id) => document.getElementById(id);
const roleViews = {
  manager: ['overview', 'counter', 'menu', 'hazel', 'social'],
  cashier: ['overview', 'counter'],
  barista: ['overview'],
};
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
const quantityFormatter = new Intl.NumberFormat('en-KE');

let dashboard = null;
let dashboardRequest = 0;
let filter = 'active';
let cart = [];
let configuredItem = null;
let counterRequest = null;
let toastTimer = null;

function staffRole() {
  const role = dashboard?.staff?.role ?? 'manager';
  return Object.hasOwn(roleViews, role) ? role : 'barista';
}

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
  return roleViews[staffRole()].includes(view) ? view : 'overview';
}

function showView() {
  const selected = getView();
  const role = staffRole();
  if (window.location.hash && window.location.hash !== `#${selected}`) {
    window.history.replaceState(null, '', `#${selected}`);
  }
  for (const section of document.querySelectorAll('[data-section]')) {
    section.hidden = section.dataset.section !== selected;
  }
  for (const navLink of document.querySelectorAll('[data-view]')) {
    navLink.hidden = !roleViews[role].includes(navLink.dataset.view);
    if (navLink.dataset.view === selected) navLink.setAttribute('aria-current', 'page');
    else navLink.removeAttribute('aria-current');
  }
  for (const navLink of document.querySelectorAll('[data-manager-link]')) navLink.hidden = role !== 'manager';
}

function renderStaffLayout() {
  const role = staffRole();
  const name = dashboard.staff?.displayName || dashboard.staff?.username;
  byId('staff-identity').textContent = name ? `${name} · ${human(role)}` : human(role);
  byId('overview-title').textContent = role === 'barista' ? 'Preparation queue' : 'Café overview';
  byId('overview-description').textContent = ({
    manager: 'Track your orders, sales, and cash till in one place.',
    cashier: 'Manage customer orders and reconcile the cash till.',
    barista: 'Prepare incoming orders and mark them ready for collection.',
  })[role];
  byId('quick-counter-link').hidden = role === 'barista';
  byId('queue-filters').hidden = role === 'barista';
  byId('metrics').hidden = role !== 'manager';
  byId('channel-sales-panel').hidden = role !== 'manager';
  byId('till-panel').hidden = role === 'barista';
  byId('overview-grid').classList.toggle('queue-only', role === 'barista');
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

function clearStaffWorkspace() {
  for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close();
  cart = [];
  configuredItem = null;
  counterRequest = null;
  for (const id of ['shift-form', 'counter-form', 'draft-form', 'item-form', 'catalogue-form', 'ingredient-form', 'movement-form', 'recipe-form']) {
    byId(id).reset();
  }
  byId('toast').hidden = true;
  for (const id of ['staff-identity', 'metrics', 'channel-sales', 'orders', 'till-metrics', 'counter-menu', 'cart-items', 'cart-total', 'menu-list', 'ingredient-list', 'inventory-activity-list', 'recipe-ingredients', 'receipt-preview', 'receipt-print', 'handoffs', 'channel-list', 'draft-channel', 'draft-list']) {
    byId(id).replaceChildren();
  }
  filter = 'active';
  for (const button of document.querySelectorAll('[data-filter]')) {
    button.setAttribute('aria-pressed', String(button.dataset.filter === filter));
  }
}

function showSignin() {
  clearStaffWorkspace();
  dashboard = null;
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
    const previousRole = dashboard && staffRole();
    dashboard = data;
    const roleChanged = previousRole && previousRole !== staffRole();
    if (roleChanged) clearStaffWorkspace();
    if (quiet && !roleChanged) {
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
  renderStaffLayout();
  showView();
  renderOverview();
  if (staffRole() !== 'barista') {
    renderCounterMenu();
    renderCart();
  }
  if (staffRole() === 'manager') {
    renderMenu();
    renderHandoffs();
    renderSocial();
  }
}

function renderOverview() {
  renderOrders();
  const role = staffRole();
  if (role === 'barista') return;
  const metrics = dashboard.metrics ?? {};
  if (role === 'manager') {
    byId('metrics').innerHTML = metricLabels.map(([key, label]) => `
      <div class="metric"><span>${label}</span><strong>${key === 'orders' ? escapeHtml(metrics[key]) : money(metrics[key])}</strong></div>
    `).join('');
    byId('channel-sales').innerHTML = [['web', 'Website'], ['counter', 'Counter']].map(([channel, label]) => {
      const sales = metrics.byChannel?.find((entry) => entry.channel === channel);
      const orders = sales?.orders ?? 0;
      return `<div><dt>${label}</dt><dd>${money(sales?.sales ?? 0)} · ${escapeHtml(orders)} ${orders === 1 ? 'order' : 'orders'}</dd></div>`;
    }).join('');
  }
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
  const role = staffRole();
  if (order.status === 'submitted') actions.push('prepare');
  if (order.status === 'preparing') actions.push('ready');
  if (role === 'barista') return actions;
  const tillOpen = dashboard.metrics?.shiftOpen;
  const waitingForSandbox = ['initializing', 'pending', 'needs_review'].includes(order.hostedStatus);
  if (order.status === 'ready' && order.paymentStatus === 'paid') actions.push('complete');
  if (active(order) && order.paymentStatus === 'unpaid' && tillOpen && !waitingForSandbox) actions.push('collect');
  if (role === 'manager' && order.paymentStatus === 'paid' && tillOpen && order.paymentTender !== 'paystack_sandbox') actions.push('refund');
  if (active(order) && order.paymentStatus === 'unpaid' && !waitingForSandbox) actions.push('cancel');
  return actions;
}

function renderOrders() {
  const barista = staffRole() === 'barista';
  const showAll = filter === 'all' && !barista;
  const orders = showAll ? dashboard.orders : dashboard.orders.filter(active);
  const rendered = orders.map((order) => {
    const actions = availableOrderActions(order).map((action) => {
      const type = ['refund', 'cancel'].includes(action) ? 'danger' : 'secondary';
      return `<button class="button compact ${type}" type="button" data-order-action="${action}" data-code="${escapeHtml(order.code)}">${orderActions[action].label}</button>`;
    });
    if (canPrintReceipt(order)) {
      actions.push(`<button class="button compact secondary" type="button" data-receipt-code="${escapeHtml(order.code)}">View receipt</button>`);
    }
    const name = barista ? (order.service === 'pickup' ? order.pickupName : null) : order.name;
    const details = [name && order.code, serviceLabel(order.service), human(order.channel), dateTime(order.createdAt)].filter(Boolean);
    const lines = order.items.map((item) => {
      const modifiers = item.modifiers.map((modifier) => typeof modifier === 'string' ? modifier : modifier.name).join(', ');
      return `<li>${escapeHtml(item.quantity)} × ${escapeHtml(item.name)}${modifiers ? ` <span class="muted">(${escapeHtml(modifiers)})</span>` : ''}</li>`;
    }).join('');
    const status = order.status === 'ready' || order.status === 'completed' ? 'good' : active(order) ? 'wait' : '';
    const payment = order.paymentStatus === 'paid' ? 'good' : order.paymentStatus === 'refunded' ? 'closed' : 'wait';
    const paymentLabel = order.paymentTender === 'paystack_sandbox' ? 'Sandbox paid' :
      order.hostedStatus === 'needs_review' ? 'Sandbox needs review' :
      ['initializing', 'pending'].includes(order.hostedStatus) ? 'Sandbox pending' : human(order.paymentStatus);
    return `<article class="order-row">
      <div class="row-heading"><div><h3>${escapeHtml(name || order.code)}</h3><p class="row-description">${details.map(escapeHtml).join(' · ')}</p></div><div class="row-badges">${badge(human(order.status), status)}${barista ? '' : badge(paymentLabel, payment)}</div></div>
      <div class="order-detail"><ul>${lines}</ul>${barista ? '' : `<strong>${money(order.total)}</strong>`}</div>
      ${actions.length ? `<div class="row-actions">${actions.join('')}</div>` : ''}
    </article>`;
  }).join('');
  byId('orders').innerHTML = rendered || empty(showAll ? 'No orders yet.' : 'No active orders.');
}

function canPrintReceipt(order) {
  return staffRole() !== 'barista' && order?.status === 'completed' && order.paymentStatus === 'paid';
}

function openReceipt(order) {
  if (!canPrintReceipt(order)) return;
  const lines = order.items.map((item) => {
    const modifiers = item.modifiers.map((modifier) => typeof modifier === 'string' ? modifier : modifier.name).join(', ');
    return `<tr>
      <td>${escapeHtml(item.name)}${modifiers ? `<br><span class="small muted">${escapeHtml(modifiers)}</span>` : ''}</td>
      <td>${escapeHtml(item.quantity)}</td><td>${money(item.unitPrice)}</td><td>${money(item.total)}</td>
    </tr>`;
  }).join('');
  const receipt = `<article class="receipt-sheet">
    <h3>Bake and Brew Caffee</h3>
    <p>${order.paymentTender === 'paystack_sandbox' ? 'Sandbox receipt · no real transfer' : 'Pilot till receipt'} · ${escapeHtml(order.code)}</p>
    <p class="row-description">Ordered ${escapeHtml(dateTime(order.createdAt))} · ${escapeHtml(serviceLabel(order.service))}</p>
    <table><thead><tr><th scope="col">Item</th><th scope="col">Qty</th><th scope="col">Unit</th><th scope="col">Amount</th></tr></thead>
      <tbody>${lines}</tbody><tfoot><tr><td colspan="3">Total paid</td><td>${money(order.total)}</td></tr></tfoot>
    </table>
  </article>`;
  byId('receipt-preview').innerHTML = receipt;
  byId('receipt-print').innerHTML = receipt;
  byId('receipt-dialog').showModal();
}

function sellableStock(item) {
  return item.availableStock ?? item.stock ?? 20;
}

function renderCounterMenu() {
  const categories = [...new Set(dashboard.menu.map((item) => item.category))];
  byId('counter-menu').innerHTML = categories.map((category) => {
    const items = dashboard.menu.filter((item) => item.category === category).map((item) => {
      const available = item.available && sellableStock(item) > 0;
      return `<button class="product" type="button" data-item-id="${escapeHtml(item.id)}" ${available ? '' : 'disabled'}><span>${escapeHtml(item.name)}</span><small>${available ? money(item.price) : 'Unavailable'}</small></button>`;
    }).join('');
    return `<section><h3 class="category-heading">${escapeHtml(category)}</h3><div class="product-grid">${items}</div></section>`;
  }).join('') || empty('No menu items yet.');
}

function openItem(item) {
  if (!item?.available || sellableStock(item) === 0) return;
  configuredItem = item;
  const form = byId('item-form');
  form.reset();
  const quantity = form.elements.quantity;
  quantity.max = String(Math.min(sellableStock(item), 20));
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
  const max = Math.max(0, Math.min(sellableStock(item) - inCart, 20 - (existing?.quantity ?? 0), 50 - cartQuantity));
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

function inventoryButton(action, label, item, unavailable = false) {
  return `<button class="button compact secondary" type="button" data-inventory-action="${action}" data-id="${escapeHtml(item.id)}"
    aria-label="${escapeHtml(`${label} for ${item.name}`)}" ${unavailable ? 'disabled' : ''}>${label}</button>`;
}

function renderMenu() {
  byId('menu-list').innerHTML = dashboard.menu.map((item) => {
    const status = item.enabled ? (item.available ? badge('In stock', 'good') : badge('Sold out', 'wait')) : badge('Disabled');
    const recipeCount = item.recipe?.length ?? 0;
    const recipeLabel = recipeCount === 1 ? '1 recipe ingredient' : `${recipeCount} recipe ingredients`;
    return `<article class="inventory-row">
      <div>
        <div class="inventory-name"><h3>${escapeHtml(item.name)}</h3>${status}${item.published === false ? badge('Hidden online') : ''}</div>
        <p class="row-description">${escapeHtml(item.category)} · ${money(item.price)} · ${escapeHtml(recipeLabel)}</p>
        ${item.enabled && sellableStock(item) < item.stock ? `<p class="row-description">Ingredients available for ${escapeHtml(quantityFormatter.format(sellableStock(item)))} finished items.</p>` : ''}
      </div>
      <div class="inventory-controls">
        <div class="inventory-actions">
          ${inventoryButton('edit-menu', 'Edit item', item)}
          ${inventoryButton('recipe', 'Recipe', item)}
          ${inventoryButton('finished-waste', 'Record waste', item, item.stock < 1)}
        </div>
        <form class="quick-stock" data-menu-id="${escapeHtml(item.id)}">
          <label class="field">Finished stock<input name="stock" type="number" min="0" max="100000" step="1" inputmode="numeric" value="${escapeHtml(item.stock)}" aria-label="Stock for ${escapeHtml(item.name)}" required></label>
          <label class="input-check"><input name="available" type="checkbox" ${item.enabled ? 'checked' : ''} aria-label="Enable ${escapeHtml(item.name)} on the menu">Enabled</label>
          <button class="button secondary compact" type="submit" aria-label="Save stock for ${escapeHtml(item.name)}">Save stock</button>
        </form>
      </div>
    </article>`;
  }).join('') || empty('No menu items yet.');

  byId('ingredient-list').innerHTML = (dashboard.ingredients ?? []).map((ingredient) => `
    <article class="inventory-row">
      <div>
        <div class="inventory-name"><h3>${escapeHtml(ingredient.name)}</h3>${ingredient.enabled ? badge('Active', 'good') : badge('Disabled')}</div>
        <p class="row-description">${escapeHtml(quantityFormatter.format(ingredient.stock))} ${escapeHtml(ingredient.unit)} on hand</p>
      </div>
      <div class="inventory-actions">
        ${inventoryButton('edit-ingredient', 'Edit ingredient', ingredient)}
        ${inventoryButton('ingredient-movement', 'Move stock', ingredient)}
      </div>
    </article>`).join('') || empty('Add an ingredient to receive stock or start a recipe.');
  renderInventoryActivity();
}

function renderInventoryActivity() {
  const movements = (dashboard.stockActivity ?? []).map((event) => ({
    ...event,
    label: human(event.kind),
    value: `${event.change > 0 ? '+' : ''}${quantityFormatter.format(event.change)} ${event.unit ?? ''}`.trim(),
  }));
  const prices = (dashboard.priceChanges ?? []).map((event) => ({
    ...event,
    label: 'Price change',
    value: `${money(event.previousPrice)} → ${money(event.newPrice)}`,
  }));
  const events = [...movements, ...prices].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)).slice(0, 12);
  byId('inventory-activity-list').innerHTML = events.map((event) => `
    <article class="activity-row">
      <div><p><strong>${escapeHtml(event.name)}</strong> · ${escapeHtml(event.label)} · ${escapeHtml(event.value)}</p>
        ${event.reason ? `<p class="small muted">${escapeHtml(event.reason)}</p>` : ''}</div>
      <time datetime="${escapeHtml(event.createdAt)}">${escapeHtml(dateTime(event.createdAt))}</time>
    </article>`).join('') || empty('No stock movements or price changes recorded yet.');
}

function openCatalogue(item) {
  const form = byId('catalogue-form');
  form.reset();
  form.dataset.id = item?.id ?? '';
  byId('catalogue-error').hidden = true;
  byId('catalogue-dialog-title').textContent = item ? `Edit ${item.name}` : 'Add menu item';
  byId('catalogue-submit').textContent = item ? 'Save changes' : 'Add menu item';
  byId('catalogue-stock-field').hidden = Boolean(item);
  form.elements.stock.required = !item;
  byId('catalogue-price-reason-field').hidden = !item;
  if (item) {
    form.elements.name.value = item.name;
    form.elements.description.value = item.description;
    form.elements.category.value = item.category;
    form.elements.price.value = (item.price / 100).toFixed(2);
    form.elements.allergens.value = item.allergens.join(', ');
    form.elements.available.checked = item.enabled;
    form.elements.published.checked = item.published !== false;
  }
  byId('catalogue-dialog').showModal();
}

function openIngredient(ingredient) {
  const form = byId('ingredient-form');
  form.reset();
  form.dataset.id = ingredient?.id ?? '';
  byId('ingredient-error').hidden = true;
  byId('ingredient-dialog-title').textContent = ingredient ? `Edit ${ingredient.name}` : 'Add ingredient';
  byId('ingredient-submit').textContent = ingredient ? 'Save changes' : 'Add ingredient';
  form.elements.unit.disabled = Boolean(ingredient);
  if (ingredient) {
    form.elements.name.value = ingredient.name;
    form.elements.unit.value = ingredient.unit;
    form.elements.enabled.checked = ingredient.enabled;
  }
  byId('ingredient-dialog').showModal();
}

function syncMovementFields(form) {
  const { kind, quantity, reason } = form.elements;
  const isCount = kind.value === 'count';
  const isWaste = kind.value === 'waste';
  const unit = form.dataset.unit;
  quantity.min = isCount ? '0' : '1';
  quantity.max = isWaste ? form.dataset.stock : '100000000';
  reason.required = isWaste;
  byId('movement-quantity-title').textContent = `${isCount ? 'Counted stock' : 'Quantity'} (${unit})`;
  byId('movement-reason-title').textContent = isWaste ? 'Waste reason' : 'Reason or reference (optional)';
  byId('movement-submit').textContent = isWaste ? 'Record waste' : isCount ? 'Save count' : 'Receive stock';
}

function openMovement(item, isMenu) {
  const form = byId('movement-form');
  form.reset();
  form.dataset.id = item.id;
  form.dataset.kind = isMenu ? 'menu' : 'ingredient';
  form.dataset.unit = isMenu ? 'items' : item.unit;
  form.dataset.stock = String(item.stock);
  form.elements.kind.value = isMenu ? 'waste' : 'receipt';
  byId('movement-error').hidden = true;
  byId('movement-kind-field').hidden = isMenu;
  byId('movement-title').textContent = isMenu ? `Record waste for ${item.name}` : `Move stock for ${item.name}`;
  byId('movement-detail').textContent = `${quantityFormatter.format(item.stock)} ${form.dataset.unit} on hand`;
  syncMovementFields(form);
  byId('movement-dialog').showModal();
}

function openRecipe(item) {
  const form = byId('recipe-form');
  const ingredients = dashboard.ingredients ?? [];
  form.dataset.id = item.id;
  byId('recipe-error').hidden = true;
  byId('recipe-title').textContent = `Recipe for ${item.name}`;
  byId('recipe-submit').disabled = !ingredients.length;
  const quantities = new Map((item.recipe ?? []).map((entry) => [entry.ingredientId, entry.quantity]));
  byId('recipe-ingredients').innerHTML = ingredients.map((ingredient) => `
    <label class="field"><span>${escapeHtml(ingredient.name)} <small class="muted">(${escapeHtml(ingredient.unit)}${ingredient.enabled ? '' : ', disabled'})</small></span>
      <input type="number" min="0" max="1000000" step="1" inputmode="numeric" data-ingredient-id="${escapeHtml(ingredient.id)}"
        value="${escapeHtml(quantities.get(ingredient.id))}" placeholder="0">
    </label>`).join('') || '<p class="muted small">Add an ingredient before setting this recipe.</p>';
  byId('recipe-dialog').showModal();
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
  const statusLabels = { verified: 'Identity verified', error: 'Verification failed', ready_to_verify: 'Ready to verify', pending: 'Identity setup needed' };
  byId('channel-list').innerHTML = channels.map((channel) => {
    const inbox = channel.inbox;
    const needsSetup = Boolean(inbox?.missing?.length);
    const inboxDetail = needsSetup ? `Configure ${inbox.missing.join(', ')}.` : 'Set up the provider callback and confirm an authorized test delivery.';
    return `
      <div class="channel"><h3>${escapeHtml(channel.name)}</h3>
        ${badge(statusLabels[channel.status] || statusLabels.pending, channel.status === 'verified' ? 'good' : 'wait')}
        ${channel.account || channel.message ? `<p class="row-description">${escapeHtml(channel.account || channel.message)}</p>` : ''}
        ${channel.status !== 'pending' ? `<button class="button secondary compact" type="button" data-verify-channel="${escapeHtml(channel.id)}">Verify account</button>` : ''}
        ${inbox ? `<p class="row-description"><strong>${needsSetup ? 'Inbox setup needed' : 'Inbox credentials configured'}</strong><br>${escapeHtml(inboxDetail)}</p>
        <p class="row-description">Storefront callback<br><code>${escapeHtml(inbox.callbackPath).replaceAll('/', '/<wbr>')}</code></p>` : ''}
      </div>
    `;
  }).join('');
  byId('draft-channel').innerHTML = channels.map((channel) => `
    <option value="${escapeHtml(channel.id)}">${escapeHtml(channel.name)}</option>
  `).join('');
  if (channels.some((channel) => channel.id === selected)) byId('draft-channel').value = selected;
  byId('draft-list').innerHTML = dashboard.drafts.map((draft) => {
    const channel = channels.find((item) => item.id === draft.channel);
    return `<article class="draft-row" data-draft-row="${escapeHtml(draft.id)}"><div class="row-heading"><div><h3>${escapeHtml(channel?.name || human(draft.channel))}</h3><p class="row-description">${escapeHtml(dateTime(draft.createdAt))}</p></div>${badge(human(draft.status), draft.status === 'approved' ? 'good' : 'wait')}</div><p class="draft-body">${escapeHtml(draft.body)}</p>
    ${draft.status === 'draft' ? `<div class="row-actions"><button class="button secondary compact" type="button" data-approve="${escapeHtml(draft.id)}">Approve draft</button></div>` : ''}</article>`;
  }).join('') || empty('No social drafts yet.');
  window.CafeDraftPlanner?.mount(byId('draft-list'), dashboard.drafts, (id, scheduledFor, button, feedback) =>
    mutate(button, `/api/staff/drafts/${encodeURIComponent(id)}/schedule`, { method: 'PUT', body: { scheduledFor } }, {
      success: scheduledFor ? 'Planned time saved.' : 'Planned time cleared.', feedback,
    }));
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

async function mutate(button, path, options, { success, onSuccess, feedback } = {}) {
  const dialog = button.closest('.inventory-dialog');
  const closeButtons = dialog?.querySelectorAll('[data-close-dialog]') ?? [];
  button.disabled = true;
  if (dialog) dialog.dataset.saving = 'true';
  for (const closeButton of closeButtons) closeButton.disabled = true;
  if (feedback) feedback.hidden = true;
  showPageError('');
  try {
    const result = await request(path, options);
    if (onSuccess) onSuccess(result);
    await refreshDashboard();
    if (dashboard && success) showToast(success);
  } catch (error) {
    if (error.status === 401) showSignin();
    else if (feedback) {
      feedback.textContent = error.message;
      feedback.hidden = false;
    } else {
      showPageError(error.message);
      byId('page-error').scrollIntoView({ block: 'nearest' });
    }
  } finally {
    button.disabled = button === byId('counter-submit') && cart.length === 0;
    if (dialog) delete dialog.dataset.saving;
    for (const closeButton of closeButtons) closeButton.disabled = false;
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
    const username = form.elements.username.value.trim();
    const body = { password: form.elements.password.value };
    if (username) body.username = username;
    await request('/api/staff/login', { method: 'POST', body });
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
    if (staffRole() === 'barista') return;
    filter = button.dataset.filter;
    for (const filterButton of document.querySelectorAll('[data-filter]')) {
      filterButton.setAttribute('aria-pressed', String(filterButton === button));
    }
    if (dashboard) renderOrders();
  });
}

byId('orders').addEventListener('click', async (event) => {
  const receipt = event.target.closest('[data-receipt-code]');
  if (receipt) {
    openReceipt(dashboard.orders.find((order) => order.code === receipt.dataset.receiptCode));
    return;
  }
  const button = event.target.closest('[data-order-action]');
  if (!button) return;
  const { orderAction: action, code } = button.dataset;
  const order = dashboard.orders.find((entry) => entry.code === code);
  if (!order || !availableOrderActions(order).includes(action)) return;
  const confirmation = {
    collect: ['Record cash collection', `Confirm that you received ${money(order.total)} for ${code}.`],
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
  const item = dashboard.menu.find((entry) => entry.id === form.dataset.menuId);
  if (!item) return;
  const stock = form.elements.stock.valueAsNumber;
  const available = form.elements.available.checked;
  const body = {};
  if (stock !== item.stock) body.stock = stock;
  if (available !== item.enabled) body.available = available;
  if (!Object.keys(body).length) return;
  await mutate(event.submitter, `/api/staff/menu/${encodeURIComponent(item.id)}`, { method: 'PATCH', body }, { success: 'Menu stock and availability saved.' });
});

byId('new-menu-item').addEventListener('click', () => openCatalogue());
byId('new-ingredient').addEventListener('click', () => openIngredient());

byId('menu-list').addEventListener('click', (event) => {
  const button = event.target.closest('[data-inventory-action]');
  if (!button || !dashboard) return;
  const item = dashboard.menu.find((entry) => entry.id === button.dataset.id);
  if (!item) return;
  const handlers = {
    'edit-menu': () => openCatalogue(item),
    'recipe': () => openRecipe(item),
    'finished-waste': () => openMovement(item, true),
  };
  handlers[button.dataset.inventoryAction]?.();
});

byId('ingredient-list').addEventListener('click', (event) => {
  const button = event.target.closest('[data-inventory-action]');
  if (!button || !dashboard) return;
  const ingredient = dashboard.ingredients.find((entry) => entry.id === button.dataset.id);
  if (!ingredient) return;
  if (button.dataset.inventoryAction === 'edit-ingredient') openIngredient(ingredient);
  else openMovement(ingredient, false);
});

function saveInventory(event, path, method, body, success, errorId) {
  const dialog = event.currentTarget.closest('.inventory-dialog');
  return mutate(event.submitter, path, { method, body }, {
    success,
    feedback: byId(errorId),
    onSuccess: () => dialog.close(),
  });
}

byId('catalogue-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const { name, description, category, price, allergens, available, published, stock, priceReason } = form.elements;
  const id = form.dataset.id;
  const body = {
    name: name.value.trim(),
    description: description.value.trim(),
    category: category.value,
    price: Math.round(price.valueAsNumber * 100),
    allergens: allergens.value.split(',').map((entry) => entry.trim()).filter(Boolean),
    enabled: available.checked,
    published: published.checked,
  };
  if (!id) body.stock = stock.valueAsNumber;
  if (id && priceReason.value.trim()) body.priceReason = priceReason.value.trim();
  const path = id ? `/api/staff/menu/${encodeURIComponent(id)}` : '/api/staff/menu';
  void saveInventory(event, path, id ? 'PATCH' : 'POST', body, id ? 'Menu item updated.' : 'Menu item added.', 'catalogue-error');
});

byId('ingredient-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const { name, unit, enabled } = form.elements;
  const id = form.dataset.id;
  const body = { name: name.value.trim(), enabled: enabled.checked };
  if (!id) body.unit = unit.value;
  const path = id ? `/api/staff/ingredients/${encodeURIComponent(id)}` : '/api/staff/ingredients';
  void saveInventory(event, path, id ? 'PATCH' : 'POST', body, id ? 'Ingredient updated.' : 'Ingredient added.', 'ingredient-error');
});

byId('movement-form').elements.kind.addEventListener('change', (event) => {
  syncMovementFields(event.currentTarget.form);
});

byId('movement-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const id = encodeURIComponent(form.dataset.id);
  const { kind, quantity, reason } = form.elements;
  const isMenu = form.dataset.kind === 'menu';
  const body = { quantity: quantity.valueAsNumber, reason: reason.value.trim() };
  if (!body.reason && !reason.required) delete body.reason;
  if (!isMenu) body.kind = kind.value;
  const path = isMenu ? `/api/staff/menu/${id}/waste` : `/api/staff/ingredients/${id}/movements`;
  const message = { receipt: 'Ingredient stock received.', count: 'Ingredient count saved.', waste: 'Waste recorded.' }[kind.value];
  void saveInventory(event, path, 'POST', body, message, 'movement-error');
});

byId('recipe-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const ingredients = [...form.querySelectorAll('[data-ingredient-id]')]
    .filter((input) => input.valueAsNumber > 0)
    .map((input) => ({ ingredientId: input.dataset.ingredientId, quantity: input.valueAsNumber }));
  const path = `/api/staff/menu/${encodeURIComponent(form.dataset.id)}/recipe`;
  void saveInventory(event, path, 'PUT', { ingredients }, 'Recipe saved.', 'recipe-error');
});

for (const dialog of document.querySelectorAll('.inventory-dialog')) {
  dialog.addEventListener('cancel', (event) => {
    if (dialog.dataset.saving) event.preventDefault();
  });
  dialog.addEventListener('click', (event) => {
    if (event.target.closest('[data-close-dialog]') && !dialog.dataset.saving) dialog.close();
  });
}

byId('print-receipt').addEventListener('click', () => {
  document.body.classList.add('receipt-printing');
  window.print();
});
window.addEventListener('afterprint', () => document.body.classList.remove('receipt-printing'));
byId('receipt-dialog').addEventListener('close', () => {
  document.body.classList.remove('receipt-printing');
  byId('receipt-preview').replaceChildren();
  byId('receipt-print').replaceChildren();
});

byId('handoffs').addEventListener('click', async (event) => {
  const button = event.target.closest('[data-resolve]');
  if (!button) return;
  await mutate(button, `/api/staff/handoffs/${encodeURIComponent(button.dataset.resolve)}`, { method: 'PATCH', body: { status: 'resolved' } }, { success: 'Handoff marked resolved.' });
});

byId('channel-list').addEventListener('click', async (event) => {
  const button = event.target.closest('[data-verify-channel]');
  if (!button) return;
  await mutate(button, `/api/staff/integrations/${encodeURIComponent(button.dataset.verifyChannel)}/verify`, { method: 'POST' });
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
