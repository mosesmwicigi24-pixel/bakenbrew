# Cafe Management

Cafe Management runs the **Bake and Brew Caffee** storefront, **Bake and Brew Hub**, and **Hazel, your Brew Guide**. The pilot has its own application, Compose network, database, session store, credentials, and host port. Its sample menu and location are for testing.

## Start the pilot

1. Copy `.env.example` to `.env` inside this directory. Set `STAFF_PASSWORD` to a unique value of at least 12 characters. Use a separate `openssl rand -hex 32` value for each of `CAFE_POSTGRES_PASSWORD` and `CAFE_REDIS_PASSWORD`.
2. Run `docker compose up --build -d --wait`.
3. Visit `http://127.0.0.1:3017` for the storefront and `http://127.0.0.1:3017/hub` for the staff hub. Sign in with the configured password. `CAFE_PORT` sets the host port.

The default bind address is loopback. PostgreSQL is the source of record for menus, orders, payments, stock, shifts, handoffs, and drafts. Redis stores staff sessions and request rate limits. Both services use dedicated volumes and accept connections from the Compose network. `/healthz` checks both services.

See the [roadmap](ROADMAP.md) for the build sequence and [five project rules](AGENTS.md) for how changes are evaluated and released.
Use the [Hub hostname deployment guide](deploy/README.md) to serve the staff workspace at `cafehub.bethanyhouse.co.ke`.

For an HTTPS deployment, use a separate [customer origin](deploy/STOREFRONT.md) and staff origin. Proxy each page and the API paths it uses through its own origin and preserve the original `Host` header. Set `SECURE_COOKIES=1` for HTTPS staff sessions. For a Node.js 24 run outside Compose, run `npm ci` and start with `npm start` with `DATABASE_URL`, `REDIS_URL`, and `STAFF_PASSWORD` in the environment. Node defaults to port 3000.

When using the included Nginx sites and loopback-only app binding, set `CAFE_TRUSTED_PROXY_IP` to the single Nginx connection address the app sees. This lets Hazel and ordering rate limits use the guest address from the header Nginx overwrites. Leave it blank for direct app connections. Check the café bridge gateway as a starting point when verifying the peer.

```sh
docker network inspect cafe-management_default --format '{{(index .IPAM.Config 0).Gateway}}'
```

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
5. Open **Menu & stock** to manage menu prices, record ingredient receipts and waste, and assign recipes. The order reserves the finished item and recipe ingredients together. A cancellation before preparation reverses the original reservation. Historical prices and recipe quantities stay attached to their original records.
6. Open **Café settings** to update hours and address or pause website pickup while the counter stays open. Guests can still track existing orders.
7. Draft promotional copy for a channel and approve it from the hub. Approval records the internal decision.

Hazel uses the published café menu and pickup settings to recommend a drink or pairing and explain ordering. She can check a KES budget against current prices, including supported options such as oat milk or an extra shot. She routes uncertain allergen questions and service issues to staff. The pilot accepts cash at collection. The café owner needs to approve actual prices, stock, allergen data, hours, and tax rules before launch. Live checkout providers, social permissions, and the production deployment also need configuration.

Use **Show on the customer website** when editing an approved item. New items created in the Hub start hidden online. Hiding an item removes it from the website, Hazel recommendations, and new pickup orders. Staff can still sell it at the counter when it is enabled and in stock. Existing pickup references and receipts retain their recorded items and prices.

Managers can open **Daily sales** to reconcile a date range in Nairobi time. The report recognises cash sales on completion, records a later sales refund on its own date, and shows cash movements and sandbox receipts separately.

## Staff access

On the café VPS, `sudo python3 deploy/setup-manager.py <username> '<display name>'` creates and verifies the first named manager over the Hub's HTTPS interface. The terminal prompts privately for the new password.

Use the bootstrap password with the username field empty to open **Team access** and create the initial named manager. After verifying that manager's sign-in, you can remove the bootstrap password from the deployment environment and restart the app.

- **Manager** can manage staff, prices, stock, pickup settings, refunds, and approvals.
- **Cashier** can run counter orders and shifts, collect payment, and print a till receipt.
- **Barista** can manage preparation and readiness. The queue supplies order details without payment amounts or the till.

The hub records the acting staff identity on operational changes. Changing a staff role, password, or access state invalidates that account’s existing sessions. Keep at least one enabled named manager.

## Verify a café social account

Set account credentials in the deployment environment using the variable names in `.env.example`. After restarting the app, open **Social drafts** in the hub and select **Verify account**.

| Café account | Required for verification |
| --- | --- |
| Instagram | Graph account ID and a token authorized to read the profile |
| Facebook Page with Messenger | Page ID and a token authorized to read the Page |
| WhatsApp Business | Cloud API phone number ID and a token authorized to read the number |
| TikTok | User access token with the `user.info.basic` permission |

The check reads account identity. Publishing, messaging, and analytics each require their own supported API access and permissions. Keep provider credentials outside Git. Verification expires after one day or when the configured credentials change.

Each channel card also lists the local inbox settings it needs and its path on the customer website. When those settings are present, confirm delivery using the authorized café account on the public HTTPS website. A verified profile alone does not confirm inbox delivery.

Staff can set a planned time on a draft using Nairobi time. Changing the plan returns an approved draft to review. The calendar provides internal planning and approval. Publishing remains a separate provider operation.

## Receive café account messages

Configure the café's Meta app to deliver private text events to the public HTTPS route `/api/social/meta/webhook`. Set `CAFE_META_APP_SECRET`, `CAFE_META_WEBHOOK_TOKEN`, and the applicable café account IDs in the deployment environment. Only events signed by the configured app and addressed to those accounts enter the inbox.

The TikTok relay uses `POST /api/social/tiktok/inbound` with the bearer value configured in `CAFE_TIKTOK_RELAY_TOKEN` and JSON fields `eventId`, `senderId`, and `text`. Configure the relay on the café-owned account and supply a stable event ID for each message.

Managers can review private text messages in **Social inbox** and ask Hazel for an internal reply draft. The inbox deduplicates delivery retries and stores scoped sender keys. Staff retain control of any outward reply or publication.

## Optional Paystack sandbox

Pay-at-pickup is the default. To enable hosted **test-only** checkout, configure `CAFE_PAYSTACK_TEST_SECRET_KEY` with a Paystack test key and `CAFE_PAYSTACK_CALLBACK_URL` with the café’s reachable HTTPS `/payment/return` URL. Leave both blank to keep hosted checkout disabled. Configure Paystack sandbox notifications at `/api/payments/paystack/webhook` and set `CAFE_PAYSTACK_WEBHOOK_SIGNING_SECRET` if the account uses a dedicated webhook signing secret.

The hosted page handles card or mobile-money test details. Cafe Management confirms the exact KES amount and order reference on its server, records at most one test receipt, and keeps test receipts outside cash, recognised sales, and till totals. An unresolved checkout holds alternative payment and cancellation until it is verified. The pilot accepts test keys, and real payment activation requires a separate provider and reconciliation check. [Paystack payment verification](https://paystack.com/docs/payments/verify-payments/)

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
