'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');
const { requireInput } = require('./domain.js');

const actor = new AsyncLocalStorage();

const permissions = {
  manager: ['*'],
  cashier: [
    'counter:write', 'order:prepare', 'order:ready', 'order:collect', 'order:complete', 'order:cancel',
    'shift:write', 'receipt:read',
  ],
  barista: ['order:prepare', 'order:ready'],
};

function staffView(account) {
  return {
    username: account.username, displayName: account.displayName, role: account.role,
    permissions: [...permissions[account.role]],
  };
}

function authorize(account, permission) {
  const grants = permissions[account.role] ?? [];
  requireInput(grants.includes('*') || grants.includes(permission),
    'Your staff role cannot perform this action.', 403);
}

function staffOrder(order, account) {
  if (account.role !== 'barista') return order;
  return {
    id: order.id, code: order.code, channel: order.channel, service: order.service, status: order.status,
    createdAt: order.createdAt,
    ...(order.service === 'pickup' ? { pickupName: order.name } : {}),
    items: order.items.map(({ id, name, quantity, modifiers }) => ({
      id, name, quantity, modifiers: modifiers.map(({ id, name }) => ({ id, name })),
    })),
  };
}

function staffDashboard(dashboard, account) {
  const staff = staffView(account);
  if (account.role === 'manager') return { ...dashboard, staff };
  const cashier = account.role === 'cashier';
  const { shiftOpen, expectedCash, actualCash, variance } = dashboard.metrics;
  return {
    staff,
    orders: cashier ? dashboard.orders : dashboard.orders
      .filter(order => ['submitted', 'preparing', 'ready'].includes(order.status))
      .map(order => staffOrder(order, account)),
    menu: cashier ? dashboard.menu.map(({ id, name, category, price, available, availableStock, modifiers }) => ({
      id, name, category, price, available, availableStock, modifiers,
    })) : [],
    metrics: cashier ? { shiftOpen, expectedCash, actualCash, variance } : {},
    channels: [], drafts: [], handoffs: [], ingredients: [], stockActivity: [], priceChanges: [],
  };
}

module.exports = { actor, authorize, staffOrder, staffDashboard };
