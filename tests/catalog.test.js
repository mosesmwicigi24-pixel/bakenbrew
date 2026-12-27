'use strict';

const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { test } = require('node:test');
const { Pool } = require('pg');
const { openCafeSettings } = require('../cafe-settings.js');
const { openDomain } = require('../domain.js');

async function catalogFixture(t) {
  const databaseUrl = process.env.DATABASE_URL;
  assert.ok(databaseUrl, 'Set DATABASE_URL to a disposable PostgreSQL test service.');
  const schema = 'cafe_catalog_test_' + randomBytes(8).toString('hex');
  const admin = new Pool({ connectionString: databaseUrl });
  const scopedUrl = new URL(databaseUrl);
  const options = [scopedUrl.searchParams.get('options'), `-c search_path=${schema}`].filter(Boolean);
  scopedUrl.searchParams.set('options', options.join(' '));
  const pools = Array.from({ length: 2 }, () => new Pool({ connectionString: scopedUrl.href }));
  let schemaCreated = false;
  t.after(async () => {
    try {
      await Promise.all(pools.map(pool => pool.end()));
      if (schemaCreated) await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
    } finally {
      await admin.end();
    }
  });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  schemaCreated = true;
  await openCafeSettings(pools[0]);
  const [domain, other] = await Promise.all(pools.map(pool => openDomain(pool)));
  return { domain, other, pool: pools[0] };
}

function menuFields(name) {
  return { name, price: 25000, description: 'Test serving', category: 'Cakes', stock: 12 };
}

function orderFields(...items) {
  return { name: 'Catalog test guest', items: items.map(([id, quantity]) => ({ id, quantity })) };
}

test('menu price history is immutable and existing order prices are frozen', async t => {
  const { domain, pool } = await catalogFixture(t);
  const item = await domain.createMenu(menuFields('Lemon slice'));
  assert.equal(item.image, '');
  const { order } = await domain.createOrder(orderFields([item.id, 1]), 'before-menu-price-change');
  await domain.updateMenu(item.id, { price: 27500, priceReason: 'Updated menu price' });
  const { order: later } = await domain.createOrder(orderFields([item.id, 1]), 'after-menu-price-change');
  assert.equal((await domain.orderByCode(order.code)).items[0].unitPrice, 25000);
  assert.equal(later.items[0].unitPrice, 27500);
  const [change] = (await domain.dashboard()).priceChanges;
  assert.deepEqual([change.itemId, change.previousPrice, change.newPrice, change.reason],
    [item.id, 25000, 27500, 'Updated menu price']);
  await assert.rejects(pool.query('UPDATE menu_price_changes SET reason = NULL'), { code: '55000' });
  await assert.rejects(pool.query('DELETE FROM menu_price_changes'), { code: '55000' });
  await assert.rejects(pool.query('TRUNCATE menu_price_changes'), { code: '55000' });

  await assert.rejects(domain.recordMenuWaste(item.id, { quantity: 1 }), { status: 400 });
  const reduced = await domain.recordMenuWaste(item.id, { quantity: 1, reason: 'Dropped serving' });
  assert.equal(reduced.stock, 9);
  const { stockActivity } = await domain.dashboard();
  assert.ok(stockActivity.some(event => event.itemId === item.id && event.kind === 'waste' &&
    event.change === -1 && event.reason === 'Dropped serving'));
});

test('website visibility gates new pickup orders and Hazel while allowing counter orders and replays', async t => {
  const { domain, other, pool } = await catalogFixture(t);
  const item = await domain.createMenu({ ...menuFields('Orange oat slice'), published: false });
  const order = orderFields([item.id, 1]);
  const publicItems = () => domain.menu();
  const hasPublicItem = async () => (await publicItems()).some(entry => entry.id === item.id);

  assert.equal(item.published, false);
  assert.equal(item.available, true);
  assert.ok((await publicItems()).some(entry => entry.id === 'flat-white'));
  assert.equal(await hasPublicItem(), false);
  assert.ok(!(await domain.hazel({ message: 'Which cakes are available?' })).items.includes(item.id));
  await assert.rejects(domain.createOrder(order, 'rejected-hidden-pickup'), { status: 409 });
  const counter = await domain.createOrder({ ...order, service: 'takeaway' }, 'accepted-hidden-counter', true);
  assert.equal(counter.order.items[0].unitPrice, item.price);

  await assert.rejects(domain.updateMenu(item.id, { published: 'true' }), { status: 400 });
  await other.updateMenu(item.id, { published: true });
  assert.equal(await hasPublicItem(), true);
  assert.ok((await domain.hazel({ message: 'Which cakes are available?' })).items.includes(item.id));
  const pickup = await domain.createOrder(order, 'accepted-visible-pickup');
  await other.updateMenu(item.id, { published: false });
  const edited = await other.updateMenu(item.id, { description: 'Updated counter description' });
  assert.equal(edited.published, false);
  assert.equal(await hasPublicItem(), false);
  await assert.rejects(domain.createOrder(order, 'rejected-after-hide'), { status: 409 });
  const retried = await domain.createOrder(order, 'accepted-visible-pickup');
  assert.equal(retried.replay, true);
  assert.equal(retried.order.code, pickup.order.code);
  assert.equal((await domain.dashboard()).menu.find(entry => entry.id === item.id).stock, item.stock - 2);
  const history = await pool.query("SELECT action FROM activity WHERE subject = $1 AND action IN ('menu_published', 'menu_unpublished') ORDER BY id", [item.id]);
  assert.deepEqual(history.rows.map(row => row.action), ['menu_published', 'menu_unpublished']);
});

test('recipes reserve shared ingredients once and unprepared reversals restore the frozen recipe', async t => {
  const { domain, other } = await catalogFixture(t);
  const ingredients = async () => new Map((await domain.dashboard()).ingredients.map(item => [item.id, item.stock]));
  const firstItem = await domain.createMenu(menuFields('First recipe slice'));
  const secondItem = await domain.createMenu(menuFields('Second recipe slice'));
  const milk = await domain.saveIngredient(null, { name: 'Milk', unit: 'ml' });
  const flour = await domain.saveIngredient(null, { name: 'Flour', unit: 'g' });
  await domain.recordIngredientMovement(milk.id, { kind: 'receipt', quantity: 15 });
  await domain.recordIngredientMovement(flour.id, { kind: 'count', quantity: 4 });
  const recipe = await domain.saveRecipe(firstItem.id, { ingredients: [{ ingredientId: milk.id, quantity: 10 }] });
  assert.equal(recipe.availableStock, 1);
  await domain.saveRecipe(secondItem.id, { ingredients: [{ ingredientId: milk.id, quantity: 10 }] });
  await assert.rejects(domain.createOrder(orderFields([firstItem.id, 1], [secondItem.id, 1]), 'two-items-sharing-stock'),
    { status: 409 });
  assert.equal((await ingredients()).get(milk.id), 15);
  assert.equal((await domain.dashboard()).menu.find(item => item.id === firstItem.id).stock, 12);

  const outcomes = await Promise.allSettled([
    domain.createOrder(orderFields([firstItem.id, 1]), 'shared-stock-first'),
    other.createOrder(orderFields([secondItem.id, 1]), 'shared-stock-second'),
  ]);
  assert.equal(outcomes.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(outcomes.find(result => result.status === 'rejected').reason.status, 409);
  const winner = outcomes.find(result => result.status === 'fulfilled').value.order;
  const winningItem = winner.items[0].id;
  const winningKey = winningItem === firstItem.id ? 'shared-stock-first' : 'shared-stock-second';
  assert.equal((await other.createOrder(orderFields([winningItem, 1]), winningKey)).replay, true);
  assert.equal((await ingredients()).get(milk.id), 5);
  assert.equal((await domain.menu()).find(item => item.id === winningItem).available, false);

  await domain.saveRecipe(winningItem, { ingredients: [{ ingredientId: flour.id, quantity: 2 }] });
  await Promise.all([domain.updateOrder(winner.code, 'cancel'), other.updateOrder(winner.code, 'cancel')]);
  assert.equal((await ingredients()).get(milk.id), 15);
  assert.equal((await ingredients()).get(flour.id), 4);

  const { order: refundable } = await domain.createOrder(orderFields([winningItem, 1]), 'paid-recipe-order');
  await domain.updateShift({ action: 'open', amount: 0 });
  await domain.updateOrder(refundable.code, 'collect');
  await Promise.all([domain.updateOrder(refundable.code, 'refund'), other.updateOrder(refundable.code, 'refund')]);
  assert.equal((await ingredients()).get(flour.id), 4);

  const { order: prepared } = await domain.createOrder(orderFields([winningItem, 1]), 'prepare-recipe-order');
  await domain.updateOrder(prepared.code, 'prepare');
  await domain.updateOrder(prepared.code, 'cancel');
  assert.equal((await ingredients()).get(flour.id), 2);
  await assert.rejects(domain.recordIngredientMovement(flour.id, { kind: 'waste', quantity: 1 }), { status: 400 });
  await domain.recordIngredientMovement(flour.id, { kind: 'waste', quantity: 1, reason: 'Contaminated flour' });
  assert.equal((await ingredients()).get(flour.id), 1);
  assert.equal((await domain.menu()).find(item => item.id === winningItem).available, false);
});
