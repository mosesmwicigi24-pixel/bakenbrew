'use strict';

const byId = id => document.getElementById(id);
const createForm = byId('create-form');
const accounts = byId('accounts');
const template = byId('account-template');

function show(element, message) {
  element.textContent = message;
  element.hidden = !message;
}

function showAccessError(status) {
  if (status !== 401 && status !== 403) return false;
  byId('management').hidden = true;
  byId('access-title').textContent = status === 403 ? 'Manager access required' : 'Staff sign-in required';
  byId('access-message').textContent = status === 403
    ? 'A manager can create staff accounts and update team access.' : 'Sign in to a manager account to continue.';
  byId('access-panel').hidden = false;
  byId('access-title').focus();
  return true;
}

async function request(path, method = 'GET', body) {
  const options = { method, cache: 'no-store' };
  if (body !== undefined) {
    options.headers = { 'Content-Type': 'application/json' };
    options.body = JSON.stringify(body);
  }
  const response = await fetch(path, options);
  const payload = await response.json().catch(() => null);
  if (!response.ok || !payload) {
    const error = new Error(payload?.error || 'Could not complete this request. Try again.');
    error.status = response.status;
    throw error;
  }
  return payload;
}

function renderAccount(user) {
  const card = template.content.firstElementChild.cloneNode(true);
  const title = card.querySelector('[data-account-title]');
  const form = card.querySelector('form');
  const controls = form.elements;
  title.textContent = user.username;
  controls.displayName.value = user.displayName;
  controls.role.value = user.role;
  controls.enabled.checked = user.enabled;

  form.addEventListener('submit', async event => {
    event.preventDefault();
    const body = {
      displayName: controls.displayName.value,
      role: controls.role.value,
      enabled: controls.enabled.checked,
    };
    if (controls.password.value) body.password = controls.password.value;
    await submit(form, `/api/staff/users/${encodeURIComponent(user.username)}`, 'PATCH', body,
      next => {
        controls.displayName.value = next.displayName;
        controls.role.value = next.role;
        controls.enabled.checked = next.enabled;
        controls.password.value = '';
        form.querySelector('details').open = false;
      }, 'Staff account saved.');
  });

  return card;
}

async function submit(form, path, method, body, onSaved, successMessage) {
  const fields = form.querySelector('fieldset');
  const button = form.querySelector('button[type="submit"]');
  const status = form.querySelector('[role="status"]');
  const notice = form.querySelector('[role="alert"]');
  if (button.disabled) return;
  fields.disabled = true;
  button.disabled = true;
  show(status, '');
  show(notice, '');

  try {
    const { user } = await request(path, method, body);
    onSaved(user);
    show(status, successMessage);
  } catch (error) {
    if (!showAccessError(error.status)) show(notice, error.message || 'Could not save the account.');
  } finally {
    fields.disabled = false;
    button.disabled = false;
  }
}

async function load() {
  byId('loading').hidden = false;
  byId('load-error').hidden = true;
  try {
    const { users } = await request('/api/staff/users');
    accounts.replaceChildren(...users.map(renderAccount));
    byId('empty').hidden = users.length > 0;
    byId('management').hidden = false;
  } catch (error) {
    if (!showAccessError(error.status)) {
      byId('load-message').textContent = 'Staff accounts could not be loaded. Try again.';
      byId('load-error').hidden = false;
    }
  } finally {
    byId('loading').hidden = true;
  }
}

createForm.addEventListener('submit', async event => {
  event.preventDefault();
  const body = Object.fromEntries(new FormData(createForm));
  await submit(createForm, '/api/staff/users', 'POST', body, user => {
    accounts.append(renderAccount(user));
    byId('empty').hidden = true;
    createForm.reset();
  }, 'Staff account created.');
});

byId('retry').addEventListener('click', load);
load();
