# Cafe Management development rules

Cafe Management is the independent project for **Bake and Brew Caffee**, **Bake and Brew Hub**, and **Hazel, your Brew Guide**. Bethany House is a read-only reference. This project owns its source, deployment, data, and provider connections.

## 1. Inspect and verify before adapting

Trace the current code, configuration, data, and customer workflow before choosing an implementation. Reuse verified patterns. Mark unresolved facts `UNKNOWN — NEEDS VERIFICATION`. Keep development and test data inside Cafe Management.

## 2. Prove the money path

PostgreSQL is authoritative for the menu, orders, inventory, till shifts, payments, refunds, and approvals. Redis supports sessions and rate limits. Track recognised sales, collections, settlements, refunds, tax, and costs independently. Use server-calculated prices, auditable state changes, and idempotent financial writes. Reconcile displayed totals to their underlying records.

## 3. Audit the full workflow

Follow each change from entry point to authoritative record, permissions, retries, reversals, and reporting. Cover the storefront, counter, preparation queue, Hazel handoffs, and social workflows where the change applies. Use approved café data for menu and business claims. Take account permissions and verified provider capabilities into account before activating live integrations.

## 4. Run approved work end to end

Take ownership of the approved outcome and keep work moving through planning, implementation, testing, integration, and release. Make routine choices independently. Push, open or merge changes, and deploy when appropriate to the approved repository and environment. Monitor each step, diagnose failures, retry safely, and advance any work that can proceed independently. Pause when an unresolved owner decision, missing access, or a consequential action outside the approved scope genuinely requires input.

When multiple viable options exist, choose the best-supported option for Cafe Management and proceed without waiting for a preference. Consider the project goal, correctness, data integrity, and ease of recovery. Record significant assumptions and trade-offs so the owner can review the choice later. When a prerequisite is genuinely blocked, continue every part of the project that can proceed without it.

## 5. Verify the result before calling it complete

Test the normal path, failures, concurrency, permissions, and recovery as applicable. Verify the deployed version, service health, data isolation, and rollback path. Report the result, decisions made, checks run, and any specific blockers that remain.
