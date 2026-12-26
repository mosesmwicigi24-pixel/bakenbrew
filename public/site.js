"use strict";

const get = (id) => document.getElementById(id);
const cartDialog = get("cart-dialog");
const itemDialog = get("item-dialog");
const hazelDialog = get("hazel-dialog");
const trackingDialog = get("tracking-dialog");
const paymentDialog = get("payment-dialog");
const cartStorageKey = "bake-and-brew.cart";
const pendingStorageKey = "bake-and-brew.pending-order";
const maxQuantity = 20;

let menu = [];
let menuById = new Map();
let menuLoaded = false;
let currency = "KES";
let pickupPaused = false;
let sandboxPayment = false;
let selectedCategory = "";
let selectedItem;
let cart = readStorage(localStorage, cartStorageKey, []);
let pendingOrders = readStorage(sessionStorage, pendingStorageKey, {});
let recentOrder;
let trackedOrder;
let trackingSequence = 0;
let paymentOrder;
let paymentRequest;
let orderSubmitting = false;
let chatSubmitting = false;
let toastTimer;

function create(tag, classes, content) {
  const element = document.createElement(tag);
  if (classes) element.className = classes;
  if (content) element.textContent = content;
  return element;
}

function readStorage(storage, key, fallback) {
  try {
    const value = JSON.parse(storage.getItem(key));
    if (Array.isArray(fallback)) return Array.isArray(value) ? value : fallback;
    return value && typeof value === "object" && !Array.isArray(value) ? value : fallback;
  } catch {
    return fallback;
  }
}

function writeStorage(storage, key, value) {
  try {
    storage.setItem(key, JSON.stringify(value));
  } catch {
    // Keep the current visit working when browser storage is full or disabled.
  }
}

function money(minorUnits) {
  return new Intl.NumberFormat("en-KE", {
    style: "currency",
    currency,
    currencyDisplay: "code",
    minimumFractionDigits: minorUnits % 100 === 0 ? 0 : 2,
  }).format(minorUnits / 100);
}

async function request(path, options) {
  const response = await fetch(path, options).catch(() => {
    throw new Error("Couldn’t connect. Please try again.");
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) {
    const message = data?.error?.message || data?.error || data?.message;
    throw new Error(typeof message === "string" ? message : "Couldn’t connect. Please try again.");
  }
  return data;
}

function post(path, body, extraHeaders = {}) {
  return request(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...extraHeaders },
    body: JSON.stringify(body),
  });
}

function showDialog(dialog, title) {
  if (!dialog.open) dialog.showModal();
  get(title).focus({ preventScroll: true });
}

function toast(message) {
  const notice = get("toast");
  clearTimeout(toastTimer);
  notice.hidden = false;
  notice.textContent = message;
  toastTimer = setTimeout(() => { notice.hidden = true; }, 3500);
}

function displayLocation(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.filter((line) => typeof line === "string").join("\n");
  return "";
}

async function loadMenu() {
  const status = get("menu-loading");
  status.hidden = false;
  status.textContent = "Loading the menu…";
  try {
    const data = await request("/api/menu");
    menu = data.items;
    menuById = new Map(menu.map((item) => [item.id, item]));
    currency = data.currency || currency;
    sandboxPayment = data.onlinePayment === "paystack_sandbox";
    menuLoaded = true;
    updateVisit(data.location);
    cleanCart();
    renderFilters();
    renderMenu();
    renderCart();
    status.hidden = true;
  } catch {
    status.replaceChildren(create("p", "", "The menu is temporarily unavailable."));
    const retry = create("button", "button button-outline", "Reload menu");
    retry.type = "button";
    retry.addEventListener("click", loadMenu);
    status.append(retry);
  }
}

function updateVisit(location) {
  const hours = displayLocation(location?.hours);
  const address = displayLocation(location?.address);
  if (hours) get("visit-hours").textContent = hours;
  if (address) get("visit-address").textContent = address;
  const phone = location?.customerPhone;
  const hasPhone = typeof phone === "string" && /^\+[1-9]\d{7,14}$/.test(phone);
  const phoneLink = get("visit-phone");
  get("visit-contact").hidden = !hasPhone;
  phoneLink.textContent = hasPhone ? phone : "";
  if (hasPhone) phoneLink.href = `tel:${phone}`;
  else phoneLink.removeAttribute("href");
  pickupPaused = location?.pickupEnabled === false;
  const pickupNotice = get("pickup-notice");
  pickupNotice.hidden = !pickupPaused;
  pickupNotice.textContent = pickupPaused ? location.pickupMessage || "Pickup ordering is paused." : "";
}

function renderFilters() {
  const filters = get("menu-filters");
  const categories = ["", ...new Set(menu.map((item) => item.category).filter(Boolean))];
  filters.hidden = categories.length < 3;
  filters.replaceChildren();
  for (const category of categories) {
    const button = create("button", "filter-button", category || "All");
    button.type = "button";
    button.setAttribute("aria-pressed", String(category === selectedCategory));
    button.addEventListener("click", () => {
      selectedCategory = category;
      for (const filter of filters.children) filter.setAttribute("aria-pressed", String(filter === button));
      renderMenu();
    });
    filters.append(button);
  }
}

function renderMenu() {
  const grid = get("menu-items");
  const items = selectedCategory ? menu.filter((item) => item.category === selectedCategory) : menu;
  grid.replaceChildren();
  if (items.length === 0) grid.append(create("p", "muted", "Menu items will be available here soon."));

  for (const item of items) {
    const card = create("article", "menu-card");
    const media = create("div", "menu-image");
    if (item.image) {
      const image = create("img");
      image.src = item.image;
      image.alt = "";
      image.loading = "lazy";
      image.decoding = "async";
      image.addEventListener("error", () => image.remove(), { once: true });
      media.append(image);
    }
    const body = create("div", "menu-card-body");
    const actions = create("div", "menu-card-actions");
    const add = create("button", "add-button", !item.available ? "Sold out" : pickupPaused ? "Pickup paused" : "Add +");
    add.type = "button";
    add.disabled = !item.available || pickupPaused;
    add.setAttribute("aria-label", !item.available ? `${item.name} sold out` : pickupPaused ? "Pickup paused" : `Add ${item.name}`);
    add.setAttribute("aria-haspopup", "dialog");
    add.addEventListener("click", () => openItem(item));

    actions.append(create("span", "menu-card-price", money(item.price)), add);
    body.append(create("span", "eyebrow", item.category), create("h3", "", item.name), create("p", "", item.description), actions);
    card.append(media, body);
    grid.append(card);
  }
}

function openItem(item) {
  if (!item.available || orderSubmitting || pickupPaused) return;
  if (hazelDialog.open) hazelDialog.close();
  selectedItem = item;
  get("item-title").textContent = item.name;
  get("item-description").textContent = item.description;
  get("item-quantity").value = "1";

  const allergens = Array.isArray(item.allergens) ? item.allergens.join(", ") : item.allergens;
  const note = get("item-allergens");
  note.hidden = !allergens;
  note.textContent = allergens ? `Listed allergens: ${allergens}` : "";
  const modifiers = get("item-modifiers");
  modifiers.replaceChildren();
  get("item-options").hidden = item.modifiers.length === 0;

  for (const modifier of item.modifiers) {
    const label = create("label", "modifier");
    const input = create("input");
    input.type = "checkbox";
    input.name = "modifier";
    input.value = modifier.id;
    label.append(input, create("span", "", modifier.name), create("span", "", modifier.price ? `+${money(modifier.price)}` : "Included"));
    modifiers.append(label);
  }
  updateItemTotal();
  showDialog(itemDialog, "item-title");
}

function currentModifiers() {
  return [...get("item-form").querySelectorAll('input[name="modifier"]:checked')].map((input) => input.value).sort();
}

function itemPrice(item, modifierIds) {
  const extras = item.modifiers.filter((modifier) => modifierIds.includes(modifier.id));
  return extras.reduce((price, modifier) => price + modifier.price, item.price);
}

function updateItemTotal() {
  if (!selectedItem) return;
  const quantity = get("item-quantity").valueAsNumber;
  get("item-total").textContent = money(itemPrice(selectedItem, currentModifiers()) * (quantity > 0 ? quantity : 1));
}

function lineKey(id, modifiers) {
  return JSON.stringify([id, modifiers]);
}

function cleanCart() {
  const validLines = [];
  let changed = false;
  for (const line of cart) {
    const item = menuById.get(line?.id);
    const quantity = line?.quantity;
    const modifiers = line?.modifiers;
    if (!item || !Number.isInteger(quantity) || quantity < 1 || !Array.isArray(modifiers)) {
      changed = true;
      continue;
    }
    if (modifiers.some((id) => !item.modifiers.some((modifier) => modifier.id === id))) {
      changed = true;
      continue;
    }
    const validQuantity = Math.min(maxQuantity, quantity);
    changed ||= validQuantity !== quantity;
    validLines.push({ id: line.id, quantity: validQuantity, modifiers });
  }
  cart = validLines;
  saveCart();
  if (changed) toast("Some items or add-ons are no longer available and were removed from your order.");
}

function saveCart() {
  writeStorage(localStorage, cartStorageKey, cart);
}

function changeQuantity(line, quantity, control) {
  if (orderSubmitting) return;
  const focusKey = lineKey(line.id, line.modifiers);
  if (quantity === 0) cart = cart.filter((entry) => entry !== line);
  else line.quantity = Math.min(maxQuantity, quantity);
  get("order-error").hidden = true;
  saveCart();
  renderCart(focusKey, control);
}

function quantityButton(line, item, action, text, label, quantity) {
  const button = create("button", action === "remove" ? "remove-item" : "", text);
  button.type = "button";
  button.disabled = orderSubmitting || (action === "increase" && (!item.available || line.quantity >= maxQuantity));
  button.dataset.action = action;
  button.setAttribute("aria-label", `${label} ${item.name}`);
  button.addEventListener("click", () => changeQuantity(line, quantity, action));
  return button;
}

function renderCart(focusKey, control) {
  const result = get("order-result");
  result.hidden = !recentOrder;
  get("cart-content").hidden = Boolean(recentOrder);
  renderSandboxOptions();
  const count = menuLoaded ? cart.reduce((total, line) => total + line.quantity, 0) : 0;
  const badge = get("cart-count");
  badge.hidden = count === 0;
  badge.textContent = String(count);
  get("open-cart").setAttribute("aria-label", count ? `Pickup order, ${count} ${count === 1 ? "item" : "items"}` : "Pickup order");
  get("cart-empty").hidden = count > 0;
  get("cart-filled").hidden = count === 0;

  const lines = get("cart-lines");
  lines.replaceChildren();
  let orderTotal = 0;
  let refocus;

  for (const line of cart) {
    const item = menuById.get(line.id);
    if (!item) continue;
    const total = itemPrice(item, line.modifiers) * line.quantity;
    const entry = create("li", "cart-line");
    const description = create("div");
    const extras = item.modifiers.filter((modifier) => line.modifiers.includes(modifier.id)).map((modifier) => modifier.name);
    description.append(create("h3", "", item.name));
    if (extras.length) description.append(create("p", "", extras.join(", ")));
    if (!item.available) description.append(create("p", "", "Currently sold out"));
    const controls = create("div", "quantity-controls");
    controls.append(
      quantityButton(line, item, "decrease", "−", "Decrease quantity of", line.quantity - 1),
      create("span", "", String(line.quantity)),
      quantityButton(line, item, "increase", "+", "Increase quantity of", line.quantity + 1),
      quantityButton(line, item, "remove", "Remove", "Remove", 0),
    );
    if (focusKey === lineKey(line.id, line.modifiers)) {
      refocus = [...controls.children].find((button) => button.dataset.action === control && !button.disabled);
      refocus ||= controls.querySelector("button:not(:disabled)");
    }
    entry.append(description, create("strong", "cart-line-total", money(total)), controls);
    lines.append(entry);
    orderTotal += total;
  }
  get("cart-total").textContent = money(orderTotal);
  if (focusKey) (refocus || lines.querySelector("button") || get("browse-menu")).focus();
}

function addToCart(event) {
  event.preventDefault();
  if (!selectedItem?.available || pickupPaused) return;
  const quantity = get("item-quantity").valueAsNumber;
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > maxQuantity) return;
  const modifiers = currentModifiers();
  const key = lineKey(selectedItem.id, modifiers);
  const existing = cart.find((line) => lineKey(line.id, line.modifiers) === key);
  if (existing && existing.quantity + quantity > maxQuantity) {
    const quantityInput = get("item-quantity");
    quantityInput.setCustomValidity(`You can order up to ${maxQuantity} of this item with these add-ons.`);
    quantityInput.reportValidity();
    return;
  }
  if (existing) existing.quantity += quantity;
  else cart.push({ id: selectedItem.id, quantity, modifiers });
  recentOrder = undefined;
  get("order-error").hidden = true;
  saveCart();
  itemDialog.close();
  renderCart();
  toast(`${selectedItem.name} added to your pickup order.`);
}

function setOrderBusy(busy) {
  orderSubmitting = busy;
  const submit = get("submit-order");
  submit.disabled = busy;
  get("submit-order-label").textContent = busy ? "Placing order…" : "Place pickup order";
  get("pickup-name").disabled = busy;
  cartDialog.querySelector(".close-dialog").disabled = busy;
  renderCart();
}

function orderKey(signature) {
  if (!pendingOrders[signature]) {
    const key = crypto.randomUUID?.() || Array.from(crypto.getRandomValues(new Uint8Array(24)), (byte) => byte.toString(16).padStart(2, "0")).join("");
    pendingOrders[signature] = key;
    writeStorage(sessionStorage, pendingStorageKey, pendingOrders);
  }
  return pendingOrders[signature];
}

async function submitOrder(event) {
  event.preventDefault();
  if (orderSubmitting || cart.length === 0) return;
  const nameInput = get("pickup-name");
  const name = nameInput.value.trim();
  if (!name) {
    nameInput.setCustomValidity("Enter a name for pickup.");
    nameInput.reportValidity();
    return;
  }
  const items = [...cart].sort((a, b) => lineKey(a.id, a.modifiers).localeCompare(lineKey(b.id, b.modifiers)));
  const body = { name, items };
  const signature = JSON.stringify(body);
  const error = get("order-error");
  error.hidden = true;
  setOrderBusy(true);
  try {
    const data = await post("/api/orders", body, { "Idempotency-Key": orderKey(signature) });
    if (!data.order?.code) throw new Error("We couldn’t confirm your order. Please try again.");
    recentOrder = data.order;
    delete pendingOrders[signature];
    writeStorage(sessionStorage, pendingStorageKey, pendingOrders);
    cart = [];
    saveCart();
    get("order-form").reset();
    get("result-code").textContent = recentOrder.code;
    get("result-total").textContent = `${money(recentOrder.total)} · Pay at pickup`;
  } catch (failure) {
    error.textContent = failure.message;
    error.hidden = false;
  } finally {
    setOrderBusy(false);
  }
  if (recentOrder) get("result-title").focus();
}

function openTracking(code = "") {
  if (cartDialog.open) cartDialog.close();
  trackingSequence += 1;
  trackedOrder = undefined;
  renderSandboxOptions();
  const input = get("tracking-code");
  input.disabled = false;
  input.setCustomValidity("");
  input.value = code;
  get("submit-tracking").disabled = false;
  get("tracking-result").hidden = true;
  showDialog(trackingDialog, "tracking-title");
  if (code) get("tracking-form").requestSubmit();
}

function formatStatus(value) {
  return String(value || "").replaceAll("_", " ").replaceAll("-", " ").replace(/^\w/, (letter) => letter.toUpperCase());
}

function renderTrackedOrder(order) {
  const result = get("tracking-result");
  result.replaceChildren(
    create("h3", "", formatStatus(order.status)),
    create("p", "", `${order.code} · ${money(order.total)}`),
    create("p", "small muted", `Payment: ${formatStatus(order.paymentStatus)}`),
  );
}

async function trackOrder(event) {
  event.preventDefault();
  const input = get("tracking-code");
  const code = input.value.trim().toUpperCase();
  if (!code) {
    input.setCustomValidity("Enter your pickup order code.");
    input.reportValidity();
    return;
  }
  const result = get("tracking-result");
  const button = get("submit-tracking");
  const sequence = ++trackingSequence;
  trackedOrder = undefined;
  renderSandboxOptions();
  result.hidden = false;
  result.textContent = "Checking pickup status…";
  input.disabled = true;
  button.disabled = true;
  try {
    const { order } = await request(`/api/orders/${encodeURIComponent(code)}`);
    if (sequence !== trackingSequence) return;
    trackedOrder = order;
    renderTrackedOrder(order);
    renderSandboxOptions();
  } catch (failure) {
    if (sequence === trackingSequence) result.textContent = failure.message;
  } finally {
    if (sequence === trackingSequence) {
      input.disabled = false;
      button.disabled = false;
    }
  }
}

function eligibleForSandbox(order) {
  return sandboxPayment && order?.service === "pickup" && order.paymentStatus === "unpaid" &&
    ["submitted", "preparing", "ready"].includes(order.status);
}

function renderSandboxOptions() {
  get("paystack-from-order").hidden = !eligibleForSandbox(recentOrder);
  get("paystack-from-tracking").hidden = !eligibleForSandbox(trackedOrder);
}

function openSandboxCheckout(order) {
  if (!eligibleForSandbox(order)) return;
  paymentOrder = order;
  get("payment-order-reference").textContent = `${order.code} · ${money(order.total)}`;
  get("payment-form").reset();
  get("payment-error").hidden = true;
  showDialog(paymentDialog, "payment-title");
}

function safeCheckoutUrl(value) {
  if (typeof value !== "string") return null;
  try {
    const destination = new URL(value);
    return destination.protocol === "https:" && destination.origin === "https://checkout.paystack.com" &&
      !destination.username && !destination.password
      ? destination.href : null;
  } catch {
    return null;
  }
}

function setCheckoutBusy(busy) {
  get("submit-payment").disabled = busy;
  get("payment-email").disabled = busy;
  get("submit-payment-label").textContent = busy ? "Preparing test checkout…" : "Continue to Paystack test checkout";
}

function markTestPaymentConfirmed(order) {
  const update = (entry) => entry?.code === order.code ? { ...entry, paymentStatus: "paid" } : entry;
  recentOrder = update(recentOrder);
  trackedOrder = update(trackedOrder);
  if (recentOrder?.code === order.code) get("result-total").textContent = `${money(recentOrder.total)} · Paid`;
  if (trackedOrder?.code === order.code) renderTrackedOrder(trackedOrder);
  renderSandboxOptions();
  paymentDialog.close();
  toast("Paystack test payment already confirmed.");
}

async function startSandboxCheckout(event) {
  event.preventDefault();
  const order = paymentOrder;
  if (!paymentDialog.open || !eligibleForSandbox(order) || paymentRequest) return;
  const email = get("payment-email").value.trim();
  if (!email) return;

  const controller = new AbortController();
  const error = get("payment-error");
  const checkLink = get("payment-check-link");
  paymentRequest = controller;
  error.hidden = true;
  checkLink.hidden = true;
  checkLink.removeAttribute("href");
  setCheckoutBusy(true);
  try {
    const { checkout } = await request(`/api/orders/${encodeURIComponent(order.code)}/paystack`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email }),
      signal: controller.signal,
    });
    if (!paymentDialog.open || controller.signal.aborted) return;
    if (checkout?.status === "succeeded") {
      markTestPaymentConfirmed(order);
      return;
    }
    if (checkout?.status === "pending" && checkout.authorizationUrl) {
      const destination = safeCheckoutUrl(checkout.authorizationUrl);
      if (!destination) throw new Error("Paystack test checkout could not open from this link.");
      get("payment-form").reset();
      window.location.assign(destination);
      return;
    }
    const message = {
      initializing: "Test checkout is being prepared. Try again in a moment.",
      pending: "This test payment is still pending. Check your pickup order status.",
      needs_review: "This test payment needs review. Check your pickup order status.",
    }[checkout?.status];
    if (message && /^bb-[0-9a-f]{32}$/.test(checkout.reference ?? "")) {
      checkLink.href = `/payment/return?reference=${encodeURIComponent(checkout.reference)}`;
      checkLink.hidden = false;
    }
    throw new Error(message || "Paystack test checkout is unavailable. You can pay at pickup.");
  } catch (failure) {
    if (!paymentDialog.open || controller.signal.aborted) return;
    error.textContent = failure.message;
    error.hidden = false;
  } finally {
    if (paymentRequest === controller) {
      paymentRequest = undefined;
      setCheckoutBusy(false);
    }
  }
}

function addMessage(message, options = {}) {
  const log = get("chat-log");
  const bubble = create("div", options.user ? "chat-message user" : "chat-message");
  bubble.append(create("p", "", message));
  if (options.caseCode) bubble.append(create("p", "case-code", `Staff case ${options.caseCode}`));
  const suggestions = options.items?.map((id) => menuById.get(id)).filter((item) => item?.available);
  if (suggestions?.length) {
    const links = create("div", "chat-item-links");
    for (const item of suggestions) {
      const link = create("button", "", `View ${item.name}`);
      link.type = "button";
      link.addEventListener("click", () => openItem(item));
      links.append(link);
    }
    bubble.append(links);
  }
  log.append(bubble);
  log.scrollTop = log.scrollHeight;
}

async function askHazel(text) {
  if (chatSubmitting || !text) return;
  const field = get("chat-message");
  const submit = get("submit-chat");
  const status = get("chat-status");
  chatSubmitting = true;
  submit.disabled = true;
  get("chat-suggestions").hidden = true;
  field.value = "";
  addMessage(text, { user: true });
  status.textContent = "Hazel is replying…";
  status.hidden = false;
  try {
    const response = await post("/api/hazel", { message: text });
    addMessage(response.reply, {
      items: response.items,
      caseCode: response.handoff && !response.reply.includes(response.caseCode) ? response.caseCode : null,
    });
    status.hidden = true;
  } catch (failure) {
    status.textContent = failure.message;
    if (!field.value) field.value = text;
  } finally {
    chatSubmitting = false;
    submit.disabled = false;
  }
}

document.querySelectorAll(".close-dialog").forEach((button) => {
  button.addEventListener("click", () => button.closest("dialog").close());
});
cartDialog.addEventListener("cancel", (event) => {
  if (orderSubmitting) event.preventDefault();
});
get("open-cart").addEventListener("click", () => {
  renderCart();
  showDialog(cartDialog, "cart-title");
});
get("browse-menu").addEventListener("click", () => {
  cartDialog.close();
  get("menu").scrollIntoView();
  get("menu-title").setAttribute("tabindex", "-1");
  get("menu-title").focus({ preventScroll: true });
});
get("item-form").addEventListener("input", () => {
  get("item-quantity").setCustomValidity("");
  updateItemTotal();
});
itemDialog.addEventListener("close", () => get("item-quantity").setCustomValidity(""));
get("item-form").addEventListener("submit", addToCart);
get("pickup-name").addEventListener("input", (event) => event.target.setCustomValidity(""));
get("order-form").addEventListener("submit", submitOrder);
get("open-tracking").addEventListener("click", () => openTracking());
get("track-recent-order").addEventListener("click", () => openTracking(recentOrder?.code));
get("tracking-code").addEventListener("input", (event) => {
  event.target.setCustomValidity("");
  trackedOrder = undefined;
  renderSandboxOptions();
});
get("tracking-form").addEventListener("submit", trackOrder);
get("paystack-from-order").addEventListener("click", () => openSandboxCheckout(recentOrder));
get("paystack-from-tracking").addEventListener("click", () => openSandboxCheckout(trackedOrder));
get("payment-form").addEventListener("submit", startSandboxCheckout);
paymentDialog.addEventListener("close", () => {
  paymentRequest?.abort();
  paymentRequest = undefined;
  paymentOrder = undefined;
  get("payment-form").reset();
  get("payment-order-reference").textContent = "";
  get("payment-error").hidden = true;
  const checkLink = get("payment-check-link");
  checkLink.hidden = true;
  checkLink.removeAttribute("href");
  setCheckoutBusy(false);
});
get("open-hazel").addEventListener("click", () => showDialog(hazelDialog, "hazel-title"));
get("chat-suggestions").addEventListener("click", (event) => {
  const button = event.target.closest("button");
  if (button) {
    get("chat-message").focus();
    askHazel(button.textContent);
  }
});
get("chat-form").addEventListener("submit", (event) => {
  event.preventDefault();
  askHazel(get("chat-message").value.trim());
});

if (["localhost", "127.0.0.1", "[::1]"].includes(window.location.hostname)) get("staff-hub-link").href = "/hub";
loadMenu();
