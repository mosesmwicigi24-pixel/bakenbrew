# Bake and Brew Caffee roadmap

Cafe Management is the home for the Bake and Brew Caffee storefront, Bake and Brew Hub, and Hazel. Its code, PostgreSQL data, Redis state, and deployment are independent of Bethany House. The project follows the five rules in [AGENTS.md](AGENTS.md).

## 1. Foundation and delivery

The first PostgreSQL and Redis release is deployed in the independent Cloud pilot. The public repository and GitHub Actions are working.

- Verify the independent app, PostgreSQL, and Redis containers, including TCP isolation and health checks.
- Publish the public source to [bakenbrew](https://github.com/mosesmwicigi24-pixel/bakenbrew). Keep secrets, café data, and backups in the deployment environment.
- Run the same tests locally and in GitHub Actions. Verify the commit and deployed version after changes.
- Keep a tested PostgreSQL backup and restore procedure. Preserve the original SQLite pilot volume separately during the transition.

## 2. Café operations

The pilot covers catalog and price history, recipe stock, waste, receipts, named staff access, cash reconciliation, and daily sales by order channel.

- Manage sale prices, menu details, availability, modifiers, and stock. Preserve the original item and price on historical receipts.
- Track ingredients, recipe quantities, stock receipts, counts, and waste. Reserve stock across counter and web orders and reverse unprepared cancellations safely.
- Run dine-in, takeaway, and pickup orders through the preparation queue. Record payments, refunds, receipts, shift closes, and sales by channel.
- Add named staff access and separate permissions for tills, refunds, stock, and approvals. Verify who performed each sensitive action.
- Reconcile cash, digital tender, receipts, refunds, tax, and stock across the same order history.

## 3. Storefront and Hazel

The public pilot supports menu browsing, pickup and tracking, store settings, and Hazel handoffs. Approved location details and delivery policies are still needed for launch.

- Configure the verified café address, opening hours, menu, prices, ingredient details, and pickup rules. Add delivery once service area, fees, and fulfillment are available.
- Keep browsing, item options, checkout, and pickup tracking usable on desktop and mobile.
- Let Hazel recommend current items and pairings from the shared menu, explain pickup, and send allergen concerns and service exceptions to staff. Exercise handoff resolution and any live channel consent.

## 4. Provider connections

Account checks, an internal social calendar, and a shared inbound inbox with Hazel reply drafts are available. Paystack test checkout is implemented and disabled by default. Connecting the real accounts, confirming provider permissions, and enabling production payments and outbound messages remain launch work.

- Verify each café-owned account and its permissions for Instagram, Facebook with Messenger, WhatsApp Business, and TikTok.
- Use one draft and approvals workflow. Support per-channel publishing, inbox traffic, and attribution where the approved account and provider API allow it.
- Select and test the café’s payment provider in its sandbox. Verify callbacks, duplicate events, reversals, receipts, and settlements before handling live payments.

## 5. Launch and operate

- Verify actual prices, tax treatment, allergen information, hours, staff access, and the production domain.
- Exercise an entire café shift and a web order through fulfillment, stock, cash, and reporting. Repeat with concurrent checkout, cancellations, and failed or duplicate provider events.
- Verify restore, monitoring, data retention, and rollback in the intended deployment. Open real payment and social traffic once the required café accounts and approved business data are available.
