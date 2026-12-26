'use strict';

const hostedPaymentSchema = `
  ALTER TABLE payments ADD COLUMN IF NOT EXISTS tender TEXT NOT NULL DEFAULT 'cash';
  ALTER TABLE payments ALTER COLUMN shift_id DROP NOT NULL;
  DO $$
  BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
      WHERE conrelid = 'payments'::regclass AND conname = 'payments_tender_and_shift') THEN
      ALTER TABLE payments ADD CONSTRAINT payments_tender_and_shift CHECK (
        (tender = 'cash' AND shift_id IS NOT NULL)
        OR (tender = 'paystack_sandbox' AND shift_id IS NULL AND kind = 'receipt')
      );
    END IF;
  END;
  $$;
  CREATE TABLE IF NOT EXISTS paystack_checkouts (
    order_id INTEGER PRIMARY KEY REFERENCES orders(id), reference TEXT NOT NULL UNIQUE,
    expected_amount INTEGER NOT NULL CHECK (expected_amount > 0),
    currency TEXT NOT NULL DEFAULT 'KES' CHECK (currency = 'KES'),
    status TEXT NOT NULL CHECK (status IN ('initializing', 'pending', 'needs_review', 'failed', 'succeeded')),
    authorization_url TEXT,
    provider_transaction_id TEXT UNIQUE CHECK (provider_transaction_id ~ '^(0|[1-9][0-9]{0,19})$'),
    provider_status TEXT CHECK (provider_status IN ('abandoned', 'failed', 'ongoing', 'pending', 'processing', 'queued', 'reversed', 'success')),
    review_reason TEXT,
    payment_id INTEGER UNIQUE REFERENCES payments(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK ((status = 'succeeded') = (payment_id IS NOT NULL)),
    CHECK (status <> 'succeeded' OR provider_transaction_id IS NOT NULL)
  );
`;

module.exports = { hostedPaymentSchema };
