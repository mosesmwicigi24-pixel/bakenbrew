# Cafe Management

Cafe Management runs the **Bake and Brew Caffee** storefront, **Bake and Brew Hub**, and **Hazel, your Brew Guide**. The pilot has its own application, Compose network, database, session store, credentials, and host port. Its sample menu and location are for testing.

## Start the pilot

1. Copy `.env.example` to `.env` inside this directory. Set `STAFF_PASSWORD` to a unique value of at least 12 characters. Use a separate `openssl rand -hex 32` value for each of `CAFE_POSTGRES_PASSWORD` and `CAFE_REDIS_PASSWORD`.
2. Run `docker compose up --build -d --wait`.
3. Visit `http://127.0.0.1:3017` for the storefront and `http://127.0.0.1:3017/hub` for the staff hub. Sign in with the configured password. `CAFE_PORT` sets the host port.

The default bind address is loopback. PostgreSQL is the source of record for menus, orders, payments, stock, shifts, handoffs, and drafts. Redis stores staff sessions and request rate limits. Both services use dedicated volumes and accept connections from the Compose network. `/healthz` checks both services.

For an HTTPS deployment, serve the site, hub, and API on the same browser origin through a reverse proxy that preserves the original `Host` header. Set `SECURE_COOKIES=1` for HTTPS staff sessions. For a Node.js 24 run outside Compose, run `npm ci` and start with `npm start` with `DATABASE_URL`, `REDIS_URL`, and `STAFF_PASSWORD` in the environment. Node defaults to port 3000.

Use `docker compose logs app db redis` for startup diagnostics and `docker compose down` to stop the project while retaining its volumes.

## Verify the pilot

```sh
npm ci
npm test
```

The launcher starts and removes dedicated test-only PostgreSQL and Redis containers. It uses separate network bindings, volumes, schemas, and session keys for test data. You can also run `node --test tests/pilot.test.js` with `DATABASE_URL` and `REDIS_URL` pointing at disposable services you manage.

## Walk through a café shift

1. Open a till in the hub and record its opening cash.
2. Place a pickup order from the storefront or enter a counter order in the hub. The server takes menu prices and modifiers from its own catalog and assigns the order reference.
3. Start preparing the order, mark it ready, collect cash, and complete it. Refunds and cancellations each have their own staff action.
4. Review the hub totals and enter counted cash at shift close. Sales and average ticket cover completed orders over the lifetime of the pilot, with fully refunded orders excluded. Cash collections and refunds are separate totals. The till shows expected cash, counted cash, and their difference for the latest shift.
5. Draft promotional copy for a channel and approve it from the hub. Instagram, Facebook Page with Messenger, WhatsApp Business, and TikTok are pending the café's account setup and provider permissions. Approval records the internal decision.

Hazel uses menu-based rules in the pilot to recommend a drink or pairing. She routes uncertain allergen questions and service issues to staff. The pilot accepts cash at collection and uses a single manager credential. Stock tracks sellable-item quantities and staff adjustments. Ingredient recipes and depletion are future work. The café owner needs to approve actual menu prices, stock, allergen data, opening hours, and tax rules before launch. Live checkout providers, social account permissions, per-person staff identities, and deployment access also need configuration.

## Back up and restore

Use `pg_dump` to make a consistent backup of café records while the app is running. Keep the archive in the café's approved backup location. Redis session and rate-limit entries can be recreated from normal use, and staff sign in again on a restored instance.

```sh
mkdir -p backups
backup="backups/cafe-$(date -u +%Y%m%dT%H%M%SZ).dump"
docker compose exec -T db pg_dump -U cafe -d cafe_management --format=custom > "$backup"
```

Restore into a fresh Compose project on a different port. Verify the restored menu, an existing order, and staff access there. Ask the owner to approve any production replacement of the current database.

```sh
CAFE_PORT=3018 docker compose -p cafe-management-restore up -d --wait db redis
CAFE_PORT=3018 docker compose -p cafe-management-restore exec -T db pg_restore \
  -U cafe -d cafe_management --no-owner --no-privileges --exit-on-error < "$backup"
CAFE_PORT=3018 docker compose -p cafe-management-restore up --build -d --wait
```

## Foundation and verification

Bethany House is the read-only reference for a shared ordering and inventory backend, staff POS, reconciliation, and an assistant that uses published catalog data. Cafe Management adapts that pattern to café service modes, a barista queue, pickup, and quantity-limited stock. Each Compose project has its own application, PostgreSQL and Redis volumes, and network. An earlier SQLite pilot's data requires a separately reviewed migration before it can be carried into PostgreSQL.
