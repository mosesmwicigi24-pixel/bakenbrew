'use strict';

const byId = id => document.getElementById(id);
const form = byId('settings-form');
const fields = byId('settings-fields');
const save = byId('save');
const hours = byId('hours');
const address = byId('address');
const customerPhone = byId('customer-phone');
const pickupEnabled = byId('pickup-enabled');
const pickupMessage = byId('pickup-message');

function showFeedback(id, message) {
  const element = byId(id);
  element.textContent = message;
  element.hidden = !message;
}

function fill(settings) {
  hours.value = settings.hours;
  address.value = settings.address;
  customerPhone.value = settings.customerPhone ?? '';
  pickupEnabled.checked = settings.pickupEnabled;
  pickupMessage.value = settings.pickupMessage;
}

function requireSignIn() {
  form.hidden = true;
  byId('signin-panel').hidden = false;
  byId('signin-title').focus();
}

async function loadSettings() {
  byId('loading').hidden = false;
  byId('load-error').hidden = true;
  try {
    const response = await fetch('/api/staff/settings', { cache: 'no-store' });
    if (response.status === 401) return requireSignIn();
    if (!response.ok) throw new Error('Settings could not be loaded. Try again.');
    const { settings } = await response.json();
    fill(settings);
    form.hidden = false;
  } catch {
    byId('load-message').textContent = 'Settings could not be loaded. Try again.';
    byId('load-error').hidden = false;
  } finally {
    byId('loading').hidden = true;
  }
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (save.disabled) return;
  const body = {
    hours: hours.value,
    address: address.value,
    customerPhone: customerPhone.value,
    pickupEnabled: pickupEnabled.checked,
    pickupMessage: pickupMessage.value,
  };
  showFeedback('saved', '');
  showFeedback('save-error', '');
  fields.disabled = true;
  save.disabled = true;
  save.textContent = 'Saving…';
  try {
    const response = await fetch('/api/staff/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (response.status === 401) return requireSignIn();
    const payload = await response.json().catch(() => null);
    if (!response.ok || !payload?.settings) {
      showFeedback('save-error', payload?.error || 'Settings could not be saved. Try again.');
      return;
    }
    fill(payload.settings);
    showFeedback('saved', 'Café settings saved.');
  } catch {
    showFeedback('save-error', 'Settings could not be saved. Try again.');
  } finally {
    fields.disabled = false;
    save.disabled = false;
    save.textContent = 'Save settings';
  }
});

form.addEventListener('input', () => {
  showFeedback('saved', '');
  showFeedback('save-error', '');
});

byId('retry').addEventListener('click', loadSettings);
loadSettings();
