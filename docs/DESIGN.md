# RetailDB: Database Design Document

This document explains *why* the database looks the way it does, and maps every syllabus unit (CS2304) to a concrete artifact in this repository.

## 1. Polyglot persistence: what lives where

| Data | Store | Why |
|---|---|---|
| Users, orders, payments, stock, wallet, coupons | **MySQL (InnoDB)** | Money and stock need ACID transactions, foreign keys, constraints |
| Product specifications (RAM for phones, fabric for shirts, ISBN for books) | **MongoDB** `product_catalog` | Attributes differ per category. In SQL this becomes EAV or a wide table full of NULLs; a document holds exactly the fields that apply |
| Clickstream (views, searches, add-to-cart) | **MongoDB** `events` | Very high write rate, no joins, no multi-row transactions, expires after 30 days (TTL index) |
| Aggregated sales history | **MySQL star schema** | Analytical queries (OLAP) scan facts by date, product, customer |
| Execution trace of procedures/triggers | **MySQL MyISAM** `dbms_trace` | Non-transactional on purpose: survives `ROLLBACK`, so the simulator can show what happened before the rollback |

MySQL stays the system of record. MongoDB is never used for anything that must be consistent with money or stock. If MongoDB is down the shop keeps working.

## 2. ER diagram (core)

```mermaid
erDiagram
    USERS ||--o| CARTS : owns
    USERS ||--o| WALLET_ACCOUNTS : has
    USERS ||--o{ ADDRESSES : saves
    USERS ||--o{ ORDERS : places
    USERS ||--o{ REVIEWS : writes
    CATEGORIES ||--o{ CATEGORIES : "parent of"
    CATEGORIES ||--o{ PRODUCTS : classifies
    BRANDS ||--o{ PRODUCTS : makes
    PRODUCTS ||--o{ PRODUCT_VARIANTS : "comes in"
    PRODUCTS ||--o{ REVIEWS : "reviewed in"
    SELLERS ||--o{ SELLER_LISTINGS : lists
    PRODUCT_VARIANTS ||--o{ SELLER_LISTINGS : "sold as"
    SELLER_LISTINGS ||--|| INVENTORY : "stock of"
    SELLER_LISTINGS ||--o{ PRICE_HISTORY : audited
    SELLER_LISTINGS ||--o{ PROMOTION_LISTINGS : "discounted by"
    PROMOTIONS ||--o{ PROMOTION_LISTINGS : includes
    CARTS ||--o{ CART_ITEMS : contains
    SELLER_LISTINGS ||--o{ CART_ITEMS : "added as"
    ORDERS ||--|{ ORDER_ITEMS : contains
    ORDERS ||--|| PAYMENTS : "paid by"
    ORDERS ||--o{ ORDER_STATUS_HISTORY : tracked
    ORDERS ||--o| COUPON_REDEMPTIONS : uses
    WALLET_ACCOUNTS ||--o{ WALLET_TRANSACTIONS : ledger
```

### Extended ER (EER) concepts used

| EER concept | Where |
|---|---|
| **Specialization** (disjoint, total) | `users.role` is the discriminator: customer / seller / admin. Implemented as a single table with a role attribute; role-specific behaviour is enforced by privileges (`role_*`) rather than separate tables |
| **Recursive relationship** | `categories.parent_category_id` (category tree; queried with a recursive CTE) |
| **Associative entity** (M:N with attributes) | `seller_listings` resolves *sellers ↔ product variants* and carries `price`, `listing_status` |
| **Weak-style 1:1 sharing the key** | `inventory.listing_id` is both PK and FK to `seller_listings` |
| **Derived attribute** | `products.rating`, `products.review_count` (maintained by triggers); `order_items.line_total` (validated by trigger) |
| **Aggregation / audit entities** | `price_history`, `inventory_audit`, `order_status_history` written by triggers |

## 3. Functional dependencies and normalization

### 3.1 `seller_listings(listing_id, seller_id, variant_id, price, listing_status)`

Dependencies, from the business rules:

```
F = { listing_id → seller_id, variant_id, price, listing_status
      seller_id, variant_id → listing_id }          (UNIQUE uq_seller_variant)
```

**Closure** `{seller_id, variant_id}⁺`:
1. start: `{seller_id, variant_id}`
2. apply `seller_id, variant_id → listing_id`: add `listing_id`
3. apply `listing_id → seller_id, variant_id, price, listing_status`: add `price`, `listing_status`
4. result = all attributes, so `{seller_id, variant_id}` is a **candidate key** (the other is `listing_id`).

**Minimal (canonical) cover**
1. Split right sides: `listing_id → seller_id`, `listing_id → variant_id`, `listing_id → price`, `listing_id → listing_status`, `{seller_id, variant_id} → listing_id`.
2. Remove extraneous left attributes: none (single-attribute determinants, and `seller_id` alone does not determine `listing_id`).
3. Remove redundant FDs: `listing_id → seller_id` cannot be derived from the others, so all five stay.

**BCNF check:** every determinant (`listing_id`, `{seller_id, variant_id}`) is a candidate key, so the relation is in **BCNF**.

### 3.2 `order_items`

```
order_item_id → order_id, listing_id, product_name_snapshot, variant_snapshot,
                unit_price, quantity, discount_amount, line_total
unit_price, quantity, discount_amount → line_total        (arithmetic dependency)
```

The second FD has a non-key determinant, so strictly the relation is **not in BCNF**. This is a **deliberate, documented denormalization**:

* `line_total` is a *derived* value. It is stored because order history must never change when a price changes later, and it is protected by `trg_order_items_bi` which rejects any row where `line_total ≠ unit_price × quantity − discount_amount`.
* `product_name_snapshot`, `variant_snapshot`, `unit_price` copy values that *do* exist elsewhere (`products`, `seller_listings`). Normalizing them away would make a 2025 invoice change when a product is renamed in 2026. The snapshot columns are therefore a **historical fact**, not redundancy.

### 3.3 Decomposition worked example (lossless join, dependency preservation)

A tempting but bad design is one flat table:

```
order_flat(order_id, user_id, user_name, user_email, listing_id, product_name, price, qty)
F = { order_id → user_id;  user_id → user_name, user_email;
      listing_id → product_name, price;  order_id, listing_id → qty }
```
Key: `{order_id, listing_id}`. Partial dependencies (`order_id → user_id`) violate 2NF; the transitive `user_id → user_name` violates 3NF.

**3NF synthesis:** one relation per FD group with the same determinant, plus a key relation:

| Relation | Key |
|---|---|
| `R1(order_id, user_id)` | order_id |
| `R2(user_id, user_name, user_email)` | user_id |
| `R3(listing_id, product_name, price)` | listing_id |
| `R4(order_id, listing_id, qty)` | order_id, listing_id |

*Lossless:* `R4` contains a candidate key of the original relation. *Dependency preserving:* every FD in `F` lives wholly inside one relation. This is exactly the shape of `orders` / `users` / `seller_listings` / `order_items` in the real schema.

### 3.4 Multivalued dependency and 4NF

For a product, *tags* and *highlights* are independent multivalued facts: `product ↠ tag | highlight`. Storing both in one relational table forces a cross product (3 tags × 3 highlights = 9 rows). 4NF says split them into two tables; MongoDB's answer is simpler: two arrays inside one document (`tags[]`, `highlights[]`), which is why this data lives in `product_catalog`.

## 4. Query processing and indexing (Unit 4)

* InnoDB indexes are **B+-trees**; the primary key is the clustered index, secondary indexes store the PK.
* The optimizer's chosen access path is visible in the simulator's Live tab on every `SELECT` (`EXPLAIN`). `ALL` = full scan, `ref`/`range`/`eq_ref` = index.
* `idx_orders_user_status (user_id, order_status, created_at)` serves the "my orders by status" lookups (`npm run verify:db` checks that `EXPLAIN` really uses it); a FULLTEXT index serves product search.
* `idx_orders_status_date (order_status, created_at)` is useful for status + date filters but **not** for a date-only filter, because the leftmost column is missing (leftmost-prefix rule).

## 5. Transactions, concurrency, recovery (Unit 4)

| Concept | In this project |
|---|---|
| **ACID** | `sp_place_order` / `sp_cancel_order`: `START TRANSACTION … COMMIT`, `EXIT HANDLER` → `ROLLBACK` |
| **Savepoint / partial rollback** | Failed payment → `ROLLBACK TO SAVEPOINT sp_priced` |
| **Strict two-phase locking** | InnoDB takes exclusive row locks on write and holds them until `COMMIT`/`ROLLBACK`. `SELECT … FOR UPDATE` takes them early. |
| **Deadlock avoidance** | A deadlock is a cycle in the wait-for graph (InnoDB's detector picks a victim, error 1213). The project avoids it with a consistent lock order: `ORDER BY listing_id` in the checkout cursor, and `sp_wallet_transfer` locks the lower user id first. `npm run test:db` runs 15 rounds of simultaneous A→B and B→A transfers and expects zero deadlocks. |
| **Isolation levels** | InnoDB's default is REPEATABLE READ (consistent snapshot reads, MVCC); `npm run verify:db` checks the setting. READ COMMITTED, phantoms and Next-Key locks are explained in the report. |
| **Lost update** | `SELECT … FOR UPDATE` in `sp_place_order` and `sp_wallet_transfer` takes the row lock before reading, so two sessions cannot both read the same stock or balance and overwrite each other. |
| **Serializability** | Two transactions are conflict-serializable iff the precedence graph is acyclic. The lost-update schedule `R1(x) R2(x) W1(x) W2(x)` has edges T1→T2 (R1/W2) and T2→T1 (R2/W1): a cycle, so it is **not** serializable. Locking makes it `R1(x) W1(x) C1 R2(x) W2(x)`. |
| **Recovery** | InnoDB write-ahead redo log + undo log: committed changes are redone after a crash, uncommitted ones are undone. `COMMIT` returns only after the redo record is flushed (durability). |

## 6. SQL features: where each appears (Unit 3)

| Feature | Location |
|---|---|
| DDL with PK/FK/CHECK/UNIQUE/indexes | `db/schema.sql` |
| Functions | `fn_effective_price`, `fn_available_stock`, `fn_coupon_discount`, `fn_order_status_can_move`, `fn_my_lock_count`, `fn_current_user` |
| Views (incl. updatable, WITH CHECK OPTION) | `v_listing_offer`, `v_best_offer`, `v_cart_detail`, `v_order_summary`, `v_seller_sales`, `v_low_stock`, `v_admin_listings`, `v_admin_products`, `v_admin_coupons`, `v_active_sellers`, `v_my_*` |
| Cursors | `sp_place_order` (2), `sp_cancel_order`, `sp_restock_low_items` |
| Procedures + handlers + SIGNAL | `db/migrations/003b_triggers_procedures.sql` |
| Triggers (BEFORE/AFTER × INSERT/UPDATE/DELETE) | 25 triggers: audit, guard rules, state machine, derived data, append-only ledger, provisioning, product validation and JSON audit (`trg_products_*`, `trg_coupons_*`, migrations 012-013) |
| Admin catalogue (CRUD in the database) | `sp_admin_create_product` (one transaction over 5 tables, brand find-or-create, handler for duplicate key), `sp_admin_update_product` (`SELECT … FOR UPDATE`, NULL-safe `<=>` change detection, soft delete + cart clean-up), `product_audit` with OLD/NEW as JSON (`012_admin_catalog.sql`); coupons the same way (`sp_admin_create_coupon`, `sp_admin_update_coupon`, `coupon_audit`, `013_admin_coupons.sql`) |
| Dynamic SQL | `sp_add_column_if_missing` (PREPARE/EXECUTE, `003a_trace_functions_views.sql`) |
| Assertions (emulated) | MySQL has no `CREATE ASSERTION`: CHECK constraints for single-row rules, BEFORE triggers with `SIGNAL` for multi-row/table rules |
| DCL: roles & privileges | `db/migrations/005_roles_security.sql` |
| Joins, subqueries, window functions, recursive CTE, ROLLUP | Views in `003a` and `007` (`v_best_offer` window function, `v_category_closure` recursive CTE), `sp_etl_warehouse` (`004`), admin analytics in `server.js` (`GROUP BY … WITH ROLLUP`) |
| Scheduled jobs (MySQL EVENT) | `011_scheduled_maintenance.sql`: nightly warehouse refresh, hourly stale-cart purge |

*The syllabus says PL/SQL (Oracle). MySQL's equivalent is stored routines; the constructs (cursors, handlers, triggers, procedures, functions) map one-to-one.*

### Roles and row-level security

`role_customer` has `EXECUTE` on checkout/cart/cancel procedures and `SELECT` on views only. It cannot read `users` or `orders` directly. `v_my_orders` filters rows with `fn_current_user()` (reads `@app_user_id`), emulating row-level security, which MySQL lacks natively.
Try it: `mysql -u demo_customer -p'Customer#123' retaildb` then `SELECT * FROM users;` → *denied*; `SET @app_user_id = 2; SELECT * FROM v_my_orders;` → only user 2's rows.

## 7. NoSQL and Big Data (Unit 5)

* **Types:** MongoDB is a *document* store. (Key-value, column-family and graph stores are covered in the report; this project uses the document model.)
* **CAP / BASE:** a single MongoDB node is CP-leaning. With a replica set and `w:majority` writes it stays consistent under partition at the cost of availability for the minority side. The clickstream is allowed to be *eventually consistent* (BASE): losing a few view events is acceptable, losing an order is not, which is why orders are in MySQL.
* **Operations used by the app** (`db/mongo.js`, `mongo/seed.js`): CRUD on specs, wishlists and receipts; `$text` search; aggregation (`$group`, `$sort`, `$lookup`, `$unwind`, `$bucket`, `$facet`, `$graphLookup`); array updates (`$addToSet`, `$pull`); TTL index on `events`; partial index on receipts; JSON-Schema validators. MapReduce is covered in the report (the `$group` pipelines are its modern equivalent).
* **Hadoop / HDFS (theory):** the ETL → warehouse path is the single-machine analogue of ingest → HDFS → MapReduce/Hive. `events` would be the data landed in HDFS; the per-product view count is a classic map-reduce.

## 8. Data warehouse and OLAP (Unit 5)

```mermaid
erDiagram
    FACT_SALES }o--|| DIM_DATE : date_key
    FACT_SALES }o--|| DIM_PRODUCT : product_key
    FACT_SALES }o--|| DIM_CUSTOMER : customer_key
    FACT_SALES }o--|| DIM_SELLER : seller_key
```

* **Star schema:** `fact_sales` (measures: quantity, gross, discount, net) with 4 dimensions. Loaded by `sp_etl_warehouse()` from the OLTP tables (surrogate keys, `INSERT … ON DUPLICATE KEY UPDATE`).
* **OLAP operations:** *roll-up* `GROUP BY … WITH ROLLUP`; *drill-down* month → day via `dim_date`; *slice* `WHERE year_no = 2026`; *dice* filter on several dimensions; running totals and ranks with window functions.
* **Partitioning:** `fact_sales` is `RANGE`-partitioned on `date_key`; `EXPLAIN` shows **partition pruning** (only the matching partition is read). MySQL cannot partition InnoDB tables that have foreign keys, so the fact table has none; warehouses enforce integrity in the ETL. This is why partitioning is applied to the warehouse and not to `orders`.

## 9. Parallel and distributed databases (Unit 6)

This project runs on one node, so this section is design, not code:

| Topic | Design for RetailDB |
|---|---|
| **Horizontal partitioning** | Done: `fact_sales` by date range |
| **Sharding** | `orders` by `HASH(user_id)` (all of a customer's orders on one shard, so checkout stays a local transaction). MongoDB `events` by hashed `sid` (even write distribution) |
| **Replication** | Primary + read replicas for catalog browsing; writes to the primary. Replication lag means a customer may briefly not see a just-placed order on a replica: read-your-writes from the primary for order pages |
| **Distributed transaction** | Order across two shards (cross-seller fulfilment) would need two-phase commit (prepare, then commit) or a saga with compensating actions. `sp_cancel_order` is already a compensating transaction |
| **Parallel query** | InnoDB parallel scan / partition-wise aggregation on `fact_sales`; MongoDB aggregation across shards merges partial `$group` results |

## 10. Syllabus coverage matrix

| Unit | Topic | Evidence |
|---|---|---|
| 1 Introduction | ER, EER, relational model | §2, `db/schema.sql` |
| 2 Design | FDs, closure, minimal cover, decomposition, BCNF, 4NF | §3 |
| 3 Query languages | SQL DDL/DML/DCL/TCL, joins, nested, procedures, triggers, assertions, roles, dynamic SQL | §6, `db/` |
| 4 Processing & transactions | optimizer, ACID, schedules, serializability, locking, recovery | §4, §5, the Live simulator (EXPLAIN, savepoint rollback), `scripts/backup_db.js` / `restore_db.js` |
| 5 NoSQL & big data | document store, BASE/CAP, MongoDB CRUD/aggregation/index/MapReduce, warehouse, OLAP | §7, §8, `mongo/` |
| 6 Parallel & distributed | partitioning, sharding, replication, 2PC | §8, §9 |
| Lab-style topics | views, cursors, procedures/functions, triggers, MongoDB, app↔SQL, app↔NoSQL | `db/migrations/`, `db/mongo.js`, `server.js` |

## 11. Known limitations (be upfront about these in the viva)

* Single-node deployment: replication, sharding and 2PC are described, not run.
* `fn_current_user()`-based row-level security trusts the application to set `@app_user_id`; it demonstrates the pattern, and the shop itself connects with one privileged account.
* Payments are simulated. The stock reservation/finalise flow is real, the money movement is a demo wallet.
* The traced `EXPLAIN` runs for the first few `SELECT`s of each click only, to keep the demo fast.
