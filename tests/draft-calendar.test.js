'use strict';

const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { test } = require('node:test');
const { Pool } = require('pg');
const { openDomain } = require('../domain.js');
const { openDraftCalendar } = require('../draft-calendar.js');

const day = 24 * 60 * 60 * 1000;

test('draft planning changes approval and audits exactly once inside one transaction', async t => {
  assert.ok(process.env.DATABASE_URL, 'Use the disposable PostgreSQL test fixture.');
  const schema = 'draft_calendar_' + randomBytes(8).toString('hex');
  const setup = new Pool({ connectionString: process.env.DATABASE_URL });
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, options: '-c search_path=' + schema });
  t.after(async () => {
    await pool.end();
    await setup.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).finally(() => setup.end());
  });
  await setup.query(`CREATE SCHEMA ${schema}`);

  const manager = 'fixture-manager';
  const domain = await openDomain(pool, { currentActor: () => manager });
  const draft = await domain.createDraft({ channel: 'instagram', body: 'Coffee and cake this weekend.' });
  const [calendar] = await Promise.all([openDraftCalendar(pool), openDraftCalendar(pool)]);
  await domain.approveDraft(String(draft.id), 'approved');

  const planned = new Date(Date.now() + 2 * day);
  const nrbTime = new Date(planned.getTime() + 3 * 60 * 60 * 1000).toISOString().replace(/Z$/, '+03:00');
  const scheduled = await Promise.all([
    calendar.setSchedule(draft.id, { scheduledFor: nrbTime }, manager),
    calendar.setSchedule(String(draft.id), { scheduledFor: planned.toISOString() }, manager),
  ]);
  assert.equal(scheduled[0].scheduledFor.toISOString(), planned.toISOString());
  assert.equal(scheduled[0].status, 'draft');
  assert.deepEqual(scheduled[0], scheduled[1]);

  await domain.approveDraft(String(draft.id), 'approved');
  const noChange = await calendar.setSchedule(draft.id, { scheduledFor: nrbTime }, manager);
  assert.equal(noChange.status, 'approved');

  await assert.rejects(calendar.setSchedule(draft.id, { scheduledFor: '2028-02-30T12:00:00Z' }, manager), { status: 400 });
  await assert.rejects(calendar.setSchedule(draft.id, { scheduledFor: nrbTime.slice(0, -6) }, manager), { status: 400 });
  await assert.rejects(calendar.setSchedule(draft.id, { scheduledFor: new Date(Date.now() - day).toISOString() }, manager), { status: 400 });
  await assert.rejects(calendar.setSchedule(draft.id, { scheduledFor: new Date(Date.now() + 366 * day).toISOString() }, manager), { status: 400 });
  await assert.rejects(calendar.setSchedule(2147483647, { scheduledFor: null }, manager), { status: 404 });

  await pool.query("ALTER TABLE activity ADD CHECK (actor <> 'fixture-denied')");
  await assert.rejects(calendar.setSchedule(draft.id, { scheduledFor: null }, 'fixture-denied'), { code: '23514' });
  assert.deepEqual(await calendar.setSchedule(draft.id, { scheduledFor: nrbTime }, manager), noChange);

  const cleared = await calendar.setSchedule(draft.id, { scheduledFor: null }, manager);
  assert.equal(cleared.scheduledFor, null);
  assert.equal(cleared.status, 'draft');
  const audit = await pool.query(
    'SELECT action, actor FROM activity WHERE subject = $1 AND action = ANY($2) ORDER BY id',
    [`draft-${draft.id}`, ['social_schedule_set', 'social_schedule_cleared']],
  );
  assert.deepEqual(audit.rows, [
    { action: 'social_schedule_set', actor: manager },
    { action: 'social_schedule_cleared', actor: manager },
  ]);
});
