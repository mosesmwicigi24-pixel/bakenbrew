'use strict';

const { requireInput } = require('./domain.js');

const columns = 'id, channel, body, status, created_at AS "createdAt", scheduled_for AS "scheduledFor"';
const scheduleWindow = 365 * 24 * 60 * 60 * 1000;
const explicitIso = /^(\d{4})-(0[1-9]|1[0-2])-([0-2]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:0\d|1[0-3]):[0-5]\d|[+-]14:00)$/;

function scheduleDate(value) {
  if (value === null) return null;
  const dateParts = typeof value === 'string' ? value.match(explicitIso) : null;
  const message = 'Enter an ISO date and time with its timezone, or clear the planned time.';
  requireInput(dateParts && dateParts[0] === value, message);
  const [, year, month, day] = dateParts;
  const finalDay = new Date(Date.UTC(Number(year), Number(month), 0)).getUTCDate();
  const date = new Date(value);
  requireInput(Number(day) >= 1 && Number(day) <= finalDay && Number.isFinite(date.getTime()), message);
  return date;
}

async function openDraftCalendar(pool) {
  await pool.query('ALTER TABLE drafts ADD COLUMN IF NOT EXISTS scheduled_for TIMESTAMPTZ');

  return {
    async setSchedule(id, body, actor) {
      requireInput((typeof id === 'number' || typeof id === 'string') && /^\d{1,10}$/.test(String(id)) &&
        Number(id) > 0 && Number(id) <= 2147483647, 'Social draft not found.', 404);
      requireInput(body && typeof body === 'object' && !Array.isArray(body) && Object.hasOwn(body, 'scheduledFor'),
        'Provide a planned date and time, or clear the planned time.');
      requireInput(typeof actor === 'string' && actor.trim().length > 0 && actor.length <= 80 && !actor.includes('\u0000'),
        'A staff actor is required.', 403);
      const scheduledFor = scheduleDate(body.scheduledFor);

      const connection = await pool.connect();
      try {
        await connection.query('BEGIN');
        const selected = await connection.query(`SELECT ${columns} FROM drafts WHERE id = $1 FOR UPDATE`, [id]);
        const draft = selected.rows[0];
        requireInput(draft, 'Social draft not found.', 404);

        let result = draft;
        if (draft.scheduledFor?.getTime() !== scheduledFor?.getTime()) {
          const now = Date.now();
          requireInput(scheduledFor === null || (scheduledFor.getTime() > now && scheduledFor.getTime() <= now + scheduleWindow),
            'Choose a future time within the next 365 days.');
          const updated = await connection.query(`UPDATE drafts SET scheduled_for = $2,
            status = CASE WHEN status = 'approved' THEN 'draft' ELSE status END
            WHERE id = $1 RETURNING ${columns}`, [id, scheduledFor]);
          result = updated.rows[0];
          await connection.query('INSERT INTO activity (subject, action, actor) VALUES ($1, $2, $3)', [
            `draft-${draft.id}`, scheduledFor ? 'social_schedule_set' : 'social_schedule_cleared', actor,
          ]);
        }

        await connection.query('COMMIT');
        return result;
      } catch (error) {
        await connection.query('ROLLBACK').catch(() => {});
        throw error;
      } finally {
        connection.release();
      }
    },
  };
}

module.exports = { openDraftCalendar };
