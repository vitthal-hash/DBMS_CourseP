# RetailDB: an e-commerce database project (MySQL + MongoDB) with a live DBMS simulator

A Flipkart-style shop whose **business logic lives in the database**, with a simulator panel that shows what *every click* does to MySQL and MongoDB.

## What is in the database layer

| | Count | Examples |
|---|---|---|
| Tables | 35 | OLTP schema (users, products, listings, inventory, cart, orders, payments, wallet, returns, reviews, coupons), audit tables (price, stock, product, coupon), star-schema warehouse, trace table |
| Views | 17 | `v_best_offer` (window function), `v_cart_detail`, `v_category_closure` (recursive CTE), `v_active_sellers` (updatable, `WITH CHECK OPTION`), `v_my_orders` (row-level security), `v_admin_products`, `v_admin_coupons` |
| Stored procedures | 23 | `sp_place_order` (2 cursors, SAVEPOINT, handlers), `sp_cancel_order`, `sp_request_return`, `sp_wallet_transfer`, `sp_etl_warehouse`, `sp_admin_create_product`, `sp_admin_update_product`, `sp_admin_create_coupon`, `sp_admin_update_coupon` |
| Functions | 8 | `fn_effective_price`, `fn_coupon_discount`, `fn_loyalty_tier` |
| Triggers | 25 | audit, price guard, order-status state machine, rating recompute, append-only ledger, auto-provisioning, product and coupon validation + audit |
| Events | 2 | nightly warehouse refresh, hourly stale-cart purge |
| Roles | 4 | `role_customer`, `role_seller`, `role_analyst`, `role_admin` (+ column-level grants) |
| MongoDB collections | 5 | `product_catalog` (flexible specs), `events` (clickstream, TTL), `wishlists`, `order_receipts`, `categories` |

Node never implements checkout itself: it calls `CALL sp_place_order(...)` and the database does the locking, pricing, stock reservation, payment, wallet ledger, coupon, history rows, commit or rollback.

## Setup

Requirements: Node 18+, MySQL 8.0.31+, MongoDB 6+ (optional; the shop runs without it, but wishlists, receipts, specs and "customers also viewed" stay empty).

```bash
npm install
cp .env.example .env          # set DB_PASSWORD (and SESSION_SECRET)
npm run setup:db              # drops and recreates `retaildb`: schema, seed, views, procedures, triggers, warehouse, roles, events, demo history
npm run seed:mongo            # MongoDB catalog, clickstream, receipts, wishlists, categories (needs MongoDB running)
npm run verify:db             # read-only checks (expect: 0 failed)
npm run test:db               # behaviour tests for returns, wallet transfer, deadlock-freedom, triggers (writes data; re-run setup:db afterwards)
npm run backup:db             # mysqldump into backups/
npm run restore:db -- --verify   # restore into a temporary schema, compare object counts, drop it
npm start                     # http://localhost:3000
```

Demo logins (password `Demo123!`): `customer@retaildb.local`, `admin@retaildb.local`, `seller@retaildb.local`.

If you load the SQL files manually, use `mysql --default-character-set=utf8mb4` (the trace messages contain `·`, `→`, `₹`).

## The simulator (right-hand panel)

Every click in the shop becomes a trace. Expand a card to see:

* each **SQL statement** with parameters, rows returned/affected, timing, tables read/written, and the **EXPLAIN plan** (⚠ marks full scans)
* **inside the database**: what the procedure or trigger did, step by step (cursor, locks, savepoint, rollback, commit, audit rows written by triggers)
* **MongoDB operations**: collection, operation, filter, timing, index used
* **row-count changes** per table after the click

Two tabs: **Live** (clicks) and **Tables** (live row counts and InnoDB counters).

### Admin: managing the catalogue
Sign in as `admin@retaildb.local`, open the dashboard and use the **Products** tab: search, **Add product**, **Edit**, **Hide / Show** and **History**. **Product audit** lists every catalogue change with OLD → NEW values.

* **Add product** calls `sp_admin_create_product`: brand (created if new), product, variant, seller listing and opening stock are written in ONE transaction. A duplicate SKU or any failed rule rolls all of it back.
* **Edit** calls `sp_admin_update_product`: row lock, no-op detection (saving identical values writes nothing), and a trigger writes the audit row.
* **Hide** is a soft delete (`is_active = 0`): the product disappears from the shop and from every cart, but past orders keep working. Products are never hard-deleted because `order_items` reference listings.
* Rules live in triggers, so they hold for every writer: name length, `http(s)` image URL, products only in leaf categories.
* Specifications entered as `Key: value` lines are saved to MongoDB `product_catalog` (best effort; MySQL stays the system of record).

### Admin: coupons
The **Coupons** tab lists every coupon with its live status (live, scheduled, expired, used up, off), redemptions and total discount given. **New coupon**, **Edit**, **Switch on/off** and **Change history** call `sp_admin_create_coupon` / `sp_admin_update_coupon`. Triggers enforce the rules for every writer (code format, percent ≤ 100, end after start, a usage limit can never drop below redemptions already made, code and type are immutable) and write the JSON audit. Coupons are switched off, never deleted, because `coupon_redemptions` references them.

Things worth trying: tick *Simulate a failed payment* at checkout (watch `ROLLBACK TO SAVEPOINT`); cancel an order (restock + refund); write a review (a trigger recomputes the rating); in Admin → Orders try *confirmed → delivered* (the state-machine trigger rejects it); set a price to ₹1 (the price-guard trigger rejects it).

### How the tracing works
`db/tracer.js` wraps the MySQL pool. Each HTTP request gets a click id that is also set as the MySQL session variable `@trace_id`. Procedures and triggers write progress rows to `dbms_trace` (a **MyISAM** table on purpose: non-transactional, so rows survive `ROLLBACK`). At the end of the request the tracer merges those rows with the SQL it observed. Nothing in the trace is simulated.

## Project layout
```
db/schema.sql, seed.sql            base schema and data
db/migrations/                     functions, views, triggers, procedures, warehouse, roles, category tree, returns, events, admin catalogue (012), admin coupons (013)
db/tracer.js, mongo.js, receipt.js simulator back-end and MongoDB layer
mongo/seed.js                      MongoDB seeder
scripts/                           setup_db, verify_db, test_db, backup_db, restore_db
server.js                          thin API: validation + CALL procedure + map errors to HTTP
public/js/simulator.js             simulator UI
docs/DESIGN.md                     ER/EER, functional dependencies, normalization, transactions, warehouse, distributed design, syllabus coverage
```

## Security notes
* `.env` is never committed. Passwords are bcrypt-hashed; sessions are httpOnly cookies.
* Procedures signal business errors as `SQLSTATE 45000` with `E<http>:<message>`; the API maps them to HTTP status codes.
* The simulator shows SQL parameters but masks them for statements that touch password fields. Traces are per browser tab and held in memory only.
* The app connects with one account for simplicity; `005_roles_security.sql` and `009_column_privileges.sql` define least-privilege roles separately (see DESIGN.md §6).

## Known limitations
Single node; payments are simulated; replication, sharding and 2PC are design only (DESIGN.md §9).
