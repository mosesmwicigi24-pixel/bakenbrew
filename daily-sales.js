'use strict';

const { requireInput } = require('./domain.js');

const timezone = 'Africa/Nairobi';
const currency = 'KES';
const maxDays = 93;
const dayMilliseconds = 24 * 60 * 60 * 1000;

const dailySalesQuery = `
  WITH report_bounds AS (
    SELECT $1::date::timestamp AT TIME ZONE $3::text AS starts_at,
           ($2::date + 1)::timestamp AT TIME ZONE $3::text AS ends_at
  ), first_completion AS (
    SELECT activity.subject AS code, MIN(activity.created_at) AS completed_at
    FROM activity CROSS JOIN report_bounds
    WHERE activity.action = 'order_complete' AND activity.created_at < report_bounds.ends_at
    GROUP BY activity.subject
  ), recognized_orders AS (
    SELECT orders.id, orders.channel, orders.total, first_completion.completed_at
    FROM first_completion JOIN orders ON orders.code = first_completion.code
    WHERE EXISTS (
      SELECT 1 FROM payments WHERE order_id = orders.id AND kind = 'receipt' AND tender = 'cash'
    )
  ), financial_events AS (
    SELECT (recognized_orders.completed_at AT TIME ZONE $3::text)::date AS day,
           recognized_orders.channel, 'completed' AS event, recognized_orders.total AS amount,
           FALSE AS reverses_recognized_sale
    FROM recognized_orders CROSS JOIN report_bounds
    WHERE recognized_orders.completed_at >= report_bounds.starts_at
      AND recognized_orders.completed_at < report_bounds.ends_at

    UNION ALL

    SELECT (payments.created_at AT TIME ZONE $3::text)::date AS day,
           orders.channel, payments.tender || ':' || payments.kind AS event, payments.amount,
           recognized_orders.completed_at <= payments.created_at AS reverses_recognized_sale
    FROM payments JOIN orders ON orders.id = payments.order_id
    LEFT JOIN recognized_orders ON recognized_orders.id = orders.id
    CROSS JOIN report_bounds
    WHERE payments.created_at >= report_bounds.starts_at AND payments.created_at < report_bounds.ends_at
  )
  SELECT to_char(day, 'YYYY-MM-DD') AS date, channel,
    COUNT(*) FILTER (WHERE event = 'completed') AS completed_orders,
    COALESCE(SUM(amount) FILTER (WHERE event = 'completed'), 0) AS recognized_gross,
    COALESCE(SUM(amount) FILTER (WHERE event = 'cash:refund' AND reverses_recognized_sale), 0) AS recognized_refunds,
    COALESCE(SUM(amount) FILTER (WHERE event = 'cash:receipt'), 0) AS cash_receipts,
    COALESCE(SUM(amount) FILTER (WHERE event = 'cash:refund'), 0) AS cash_refunds,
    COALESCE(SUM(amount) FILTER (WHERE event = 'paystack_sandbox:receipt'), 0) AS sandbox_receipts,
    COUNT(*) FILTER (WHERE event = 'paystack_sandbox:receipt') AS sandbox_receipt_count
  FROM financial_events
  GROUP BY GROUPING SETS ((day), (channel), ());
`;

function parseDay(value, label) {
  const validShape = typeof value === 'string' && /^(?!0000)\d{4}-\d{2}-\d{2}$/.test(value);
  const stamp = validShape ? Date.parse(value + 'T00:00:00.000Z') : NaN;
  requireInput(Number.isFinite(stamp) && new Date(stamp).toISOString().slice(0, 10) === value,
    'Enter a real ' + label + ' in YYYY-MM-DD format.');
  return stamp;
}

function ledgerInteger(value) {
  const number = Number(value ?? 0);
  if (!Number.isSafeInteger(number)) throw new Error('Daily sales total exceeds the supported range.');
  return number;
}

function metrics(row = {}) {
  const recognizedGross = ledgerInteger(row.recognized_gross);
  const recognizedRefunds = ledgerInteger(row.recognized_refunds);
  const cashReceipts = ledgerInteger(row.cash_receipts);
  const cashRefunds = ledgerInteger(row.cash_refunds);
  return {
    completedOrders: ledgerInteger(row.completed_orders), recognizedGross, recognizedRefunds,
    recognizedNet: recognizedGross - recognizedRefunds, cashReceipts, cashRefunds, cashNet: cashReceipts - cashRefunds,
    sandboxReceipts: ledgerInteger(row.sandbox_receipts), sandboxReceiptCount: ledgerInteger(row.sandbox_receipt_count),
  };
}

async function dailySales(pool, { from, to } = {}) {
  const first = parseDay(from, 'start date');
  const last = parseDay(to, 'end date');
  requireInput(first <= last, 'The start date must be on or before the end date.');
  requireInput((last - first) / dayMilliseconds + 1 <= maxDays, 'Choose a range of up to 93 days.');

  const { rows } = await pool.query(dailySalesQuery, [from, to, timezone]);
  const dayRows = new Map();
  const channelRows = new Map();
  let totalRow;
  for (const row of rows) {
    if (row.date !== null) dayRows.set(row.date, row);
    else if (row.channel !== null) channelRows.set(row.channel, row);
    else totalRow = row;
  }
  const days = [];
  for (let time = first; time <= last; time += dayMilliseconds) {
    const date = new Date(time).toISOString().slice(0, 10);
    days.push({ date, ...metrics(dayRows.get(date)) });
  }
  const channels = new Set(['web', 'counter', ...[...channelRows.keys()].sort()]);
  const byChannel = [...channels].map(channel => ({ channel, ...metrics(channelRows.get(channel)) }));
  return { from, to, timezone, currency, totals: metrics(totalRow), days, byChannel };
}

module.exports = { dailySales };
