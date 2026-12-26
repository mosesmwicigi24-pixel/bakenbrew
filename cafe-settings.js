'use strict';

const { requireInput } = require('./domain.js');

const initialHours = 'Daily · 8:00 am–6:00 pm';
const initialAddress = 'Pilot location · address to be confirmed';
const columns = 'hours, address, customer_phone AS "customerPhone", pickup_enabled AS "pickupEnabled", pickup_message AS "pickupMessage"';

function settingText(value, maximum, message, optional = false) {
  requireInput(typeof value === 'string' && !value.includes('\u0000'), message);
  const text = value.trim();
  requireInput(text.length <= maximum && (optional || text.length > 0), message);
  return text;
}

function normalizeCustomerPhone(value) {
  const message = 'Enter a Kenyan phone number beginning with 0 or an international phone number with a country code.';
  const phone = settingText(value, 48, message, true);
  if (!phone) return '';
  let normalized = phone.replace(/[\s().-]+/g, '');
  if (normalized.startsWith('00')) normalized = '+' + normalized.slice(2);
  else if (/^0\d{9}$/.test(normalized)) normalized = '+254' + normalized.slice(1);
  const valid = normalized.startsWith('+254')
    ? /^\+254[1-9]\d{8}$/.test(normalized)
    : /^\+[1-9]\d{7,14}$/.test(normalized);
  requireInput(valid, message);
  return normalized;
}

async function openCafeSettings(pool) {
  const connection = await pool.connect();
  try {
    await connection.query('BEGIN');
    await connection.query('SELECT pg_advisory_xact_lock(455403, 0)');
    await connection.query(`CREATE TABLE IF NOT EXISTS cafe_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      hours TEXT NOT NULL,
      address TEXT NOT NULL,
      pickup_enabled BOOLEAN NOT NULL,
      pickup_message TEXT NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
    await connection.query("ALTER TABLE cafe_settings ADD COLUMN IF NOT EXISTS customer_phone TEXT NOT NULL DEFAULT ''");
    await connection.query(`INSERT INTO cafe_settings (id, hours, address, pickup_enabled, pickup_message)
      VALUES (1, $1, $2, true, '') ON CONFLICT (id) DO NOTHING`, [initialHours, initialAddress]);
    await connection.query('COMMIT');
  } catch (error) {
    await connection.query('ROLLBACK');
    throw error;
  } finally {
    connection.release();
  }

  function settingsRow(result) {
    const settings = result.rows[0];
    requireInput(settings, 'Café settings are temporarily unavailable.', 503);
    return settings;
  }

  return {
    async get() {
      return settingsRow(await pool.query(`SELECT ${columns} FROM cafe_settings WHERE id = 1`));
    },
    async update(body) {
      requireInput(body && typeof body === 'object' && !Array.isArray(body), 'Send the café settings.');
      const hours = settingText(body.hours, 120, 'Enter opening hours of up to 120 characters.');
      const address = settingText(body.address, 200, 'Enter a café address of up to 200 characters.');
      const customerPhone = body.customerPhone === undefined ? null : normalizeCustomerPhone(body.customerPhone);
      const pickupMessage = settingText(body.pickupMessage, 240, 'Use up to 240 characters for the pickup message.', true);
      requireInput(typeof body.pickupEnabled === 'boolean', 'Choose whether website pickup is open.');
      return settingsRow(await pool.query(`UPDATE cafe_settings
        SET hours = $1, address = $2, pickup_enabled = $3, pickup_message = $4,
          customer_phone = COALESCE($5, customer_phone), updated_at = now()
        WHERE id = 1 RETURNING ${columns}`, [hours, address, body.pickupEnabled, pickupMessage, customerPhone]));
    },
  };
}

module.exports = { openCafeSettings };
