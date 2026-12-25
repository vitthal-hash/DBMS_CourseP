// Self-check for the database layer:   npm run verify:db
// Read-only. Every module adds its own section; sections for modules that are not installed are skipped.
require("dotenv").config();
const mysql = require("mysql2/promise");

(async () => {
  const conn = await mysql.createConnection({
    host: process.env.DB_HOST || "localhost", port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || "root", password: process.env.DB_PASSWORD || "",
    database: process.env.DB_NAME || "retaildb", decimalNumbers: true
  });
  let pass = 0, fail = 0;
  const q = async (sql, p) => (await conn.query(sql, p))[0];
  const check = async (name, fn) => {
    try { const r = await fn(); if (r === true) { pass++; console.log("  ✓", name); } else { fail++; console.log("  ✗", name, "→", r); } }
    catch (e) { fail++; console.log("  ✗", name, "→", e.sqlMessage || e.message); }
  };
  const exists = async (sql, p) => (await q(sql, p)).length > 0;
  const hasTable = t => exists("SELECT 1 FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name=?", [t]);
  const hasIndex = (t, i) => exists("SELECT 1 FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name=? AND index_name=?", [t, i]);
  const [[v]] = await conn.query("SELECT VERSION() v");
  console.log(`MySQL ${v.v}\n`);

  // ------------------------------------------------------------------
  console.log("Schema completion — category hierarchy, indexes, returns");
  const ROOTS = ["Beauty & Personal Care", "Books", "Electronics", "Fashion", "Grocery & Gourmet", "Home & Kitchen", "Sports & Fitness", "Toys & Baby"];
  if (!(await hasTable("order_returns"))) {
    console.log("  (migration 007 not installed - skipped)");
  } else {
    await check("8 root departments", async () => {
      const r = (await q("SELECT category_name n FROM categories WHERE parent_category_id IS NULL ORDER BY n")).map(x => x.n);
      return JSON.stringify(r) === JSON.stringify(ROOTS) || "roots: " + r.join(", ");
    });
    await check("32 categories in total, tree is 3 levels deep (depth 0..2)", async () => {
      const [r] = await q("SELECT COUNT(*) n, MAX(depth) d FROM v_category_tree");
      return (r.n === 32 && r.d === 2) || `rows ${r.n}, max depth ${r.d}`;
    });
    await check("v_category_tree gives the full path of a third-level category", async () => {
      const [r] = await q("SELECT path FROM v_category_tree WHERE category_name='Smartphones & Tablets'");
      return (r && r.path === "Electronics > Mobiles & Wearables > Smartphones & Tablets") || "path: " + (r && r.path);
    });
    await check("all 120 products sit in LEAF categories", async () => {
      const [r] = await q("SELECT COUNT(*) n, SUM(ct.is_leaf = 1) leaf FROM products p JOIN v_category_tree ct ON ct.category_id = p.category_id");
      return (r.n === 120 && Number(r.leaf) === 120) || `${r.n} products, ${r.leaf} on leaves`;
    });
    await check("v_category_closure: Electronics has 7 descendants including itself", async () => {
      const [r] = await q("SELECT COUNT(*) n FROM v_category_closure WHERE ancestor_id = (SELECT category_id FROM categories WHERE category_name='Electronics')");
      return r.n === 7 || "count " + r.n;
    });
    await check("closure view and root column agree: listings under Electronics", async () => {
      const [a] = await q("SELECT COUNT(*) n FROM v_listing_offer WHERE leaf_category_id IN (SELECT descendant_id FROM v_category_closure WHERE ancestor_id=(SELECT category_id FROM categories WHERE category_name='Electronics'))");
      const [b] = await q("SELECT COUNT(*) n FROM v_listing_offer WHERE category_name='Electronics'");
      return (a.n > 0 && a.n === b.n) || `closure ${a.n}, root column ${b.n}`;
    });
    await check("v_listing_offer still exposes only the 8 root departments as category_name", async () => {
      const r = (await q("SELECT DISTINCT category_name n FROM v_listing_offer ORDER BY n")).map(x => x.n);
      return JSON.stringify(r) === JSON.stringify(ROOTS) || "found: " + r.join(", ");
    });
    await check("v_listing_offer and v_best_offer expose leaf_category_name and category_path", async () => {
      const [a] = await q("SELECT leaf_category_name, category_path FROM v_listing_offer LIMIT 1");
      const [b] = await q("SELECT leaf_category_name, category_path FROM v_best_offer LIMIT 1");
      return (a && b && a.category_path && b.category_path && a.leaf_category_name && b.leaf_category_name) ? true : "columns missing";
    });
    await check("dependent views still work (v_best_offer, v_cart_detail, v_my_cart)", async () => {
      const [a] = await q("SELECT COUNT(*) n FROM v_best_offer");
      await q("SELECT * FROM v_cart_detail LIMIT 1");
      await q("SELECT * FROM v_my_cart LIMIT 1");
      return a.n > 0 || "v_best_offer is empty";
    });
    await check("FULLTEXT index ft_products_search exists", () => hasIndex("products", "ft_products_search"));
    await check("FULLTEXT search for 'wireless' returns relevance-ranked rows", async () => {
      const r = await q("SELECT product_name, MATCH(product_name, description) AGAINST('wireless' IN NATURAL LANGUAGE MODE) AS score FROM products WHERE MATCH(product_name, description) AGAINST('wireless' IN NATURAL LANGUAGE MODE) ORDER BY score DESC");
      return (r.length > 0 && r[0].score > 0) || "no match";
    });
    await check("EXPLAIN uses the FULLTEXT access type for MATCH ... AGAINST", async () => {
      const r = await q("EXPLAIN SELECT product_id FROM products WHERE MATCH(product_name, description) AGAINST('wireless' IN NATURAL LANGUAGE MODE)");
      return r.some(x => x.type === "fulltext") || "plan: " + r.map(x => x.type).join(",");
    });
    await check("functional index idx_inventory_available exists", () => hasIndex("inventory", "idx_inventory_available"));
    await check("the functional-index query runs and returns the same rows as the plain expression", async () => {
      const a = await q("SELECT COUNT(*) n FROM inventory WHERE quantity - reserved_quantity <= 5");
      const b = await q("SELECT COUNT(*) n FROM inventory USE INDEX (idx_inventory_available) WHERE quantity - reserved_quantity <= 5");
      return a[0].n === b[0].n || "counts differ";
    });
    await check("composite index idx_orders_user_status exists (user_id, order_status, created_at)", async () => {
      const r = (await q("SELECT column_name c FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name='orders' AND index_name='idx_orders_user_status' ORDER BY seq_in_index")).map(x => x.c);
      return JSON.stringify(r) === JSON.stringify(["user_id", "order_status", "created_at"]) || "columns: " + r.join(",");
    });
    await check("order_returns exists with a foreign key to order_items", () =>
      exists("SELECT 1 FROM information_schema.referential_constraints WHERE constraint_schema=DATABASE() AND table_name='order_returns' AND referenced_table_name='order_items'"));
    await check("migration is re-runnable: helper procedure exists", () =>
      exists("SELECT 1 FROM information_schema.routines WHERE routine_schema=DATABASE() AND routine_name='sp_add_index_if_missing'"));
    await check("earlier objects are intact: >= 14 triggers, >= 12 views, sp_place_order present", async () => {
      const [t] = await q("SELECT COUNT(*) n FROM information_schema.triggers WHERE trigger_schema=DATABASE()");
      const [w] = await q("SELECT COUNT(*) n FROM information_schema.tables WHERE table_schema=DATABASE() AND table_type='VIEW'");
      const p = await exists("SELECT 1 FROM information_schema.routines WHERE routine_schema=DATABASE() AND routine_name='sp_place_order'");
      return (t.n >= 14 && w.n >= 12 && p) || `triggers ${t.n}, views ${w.n}, sp_place_order ${p}`;
    });
  }


  console.log("\nSecurity — roles and column privileges");
  if (!(await exists("SELECT 1 FROM information_schema.routines WHERE routine_schema=DATABASE() AND routine_name='sp_wallet_transfer'"))) {
    console.log("  (migration 008 not installed - skipped)");
  } else {
    await check("4 roles exist (customer, seller, admin, analyst)", async () => {
      const [r] = await q("SELECT COUNT(*) n FROM mysql.user WHERE user LIKE 'role\\_%' AND account_locked='Y'");
      return r.n >= 4 || "roles: " + r.n;
    });
    await check("column-level grant: analyst may read users.full_name but not users.email", async () => {
      const r = (await q("SELECT column_name c FROM mysql.columns_priv WHERE user='role_analyst' AND table_name='users'")).map(x => x.c);
      return (r.includes("full_name") && !r.includes("email") && !r.includes("password_hash")) || "columns: " + r.join(",");
    });
    await check("demo accounts exist for the role demo", async () => {
      const [r] = await q("SELECT COUNT(*) n FROM mysql.user WHERE user IN ('demo_customer','demo_seller','demo_analyst')");
      return r.n === 3 || "found " + r.n;
    });
  }

  console.log("\nIndexes and query plans");
  await check("EXPLAIN on orders uses idx_orders_user_status for user + status lookup", async () => {
    const r = await q("EXPLAIN SELECT order_id FROM orders WHERE user_id = 2 AND order_status = 'delivered'");
    return r.some(x => x.key === "idx_orders_user_status") || "key: " + r.map(x => x.key).join(",");
  });

  console.log("\nScheduled maintenance (migration 011)");
  if (!(await hasTable("event_run_log"))) {
    console.log("  (migration 011 not installed - skipped)");
  } else {
    await check("procedure sp_run_maintenance_events exists", () =>
      exists("SELECT 1 FROM information_schema.routines WHERE routine_schema=DATABASE() AND routine_type='PROCEDURE' AND routine_name='sp_run_maintenance_events'"));
    await check("2 scheduled MySQL EVENTs exist and are ENABLED", async () => {
      const r = await q("SELECT event_name AS event_name, status AS status FROM information_schema.events WHERE event_schema=DATABASE() AND event_name IN ('evt_nightly_warehouse_etl','evt_expire_stale_carts') ORDER BY event_name");
      return (r.length === 2 && r.every(e => e.status === "ENABLED")) || JSON.stringify(r);
    });
    await check("event_scheduler is ON", async () => {
      const [r] = await q("SHOW VARIABLES LIKE 'event_scheduler'");
      return (r && r.Value === "ON") || "event_scheduler=" + (r && r.Value);
    });
  }

  console.log("\nTransactions and durability");
  await check("default transaction_isolation is REPEATABLE-READ", async () => {
    const [r] = await q("SELECT @@transaction_isolation v");
    return (r && r.v === "REPEATABLE-READ") || "isolation=" + (r && r.v);
  });

  await check("InnoDB durability: innodb_flush_log_at_trx_commit = 1", async () => {
    const [r] = await q("SELECT @@innodb_flush_log_at_trx_commit v");
    return Number(r.v) === 1 || "flush_log_at_trx_commit=" + r.v;
  });

  console.log("Admin catalogue (migration 012)");
  if (!(await hasTable("product_audit"))) {
    console.log("  (migration 012 not installed - skipped)");
  } else {
    for (const t of ["trg_products_bi", "trg_products_bu", "trg_products_ai", "trg_products_au"])
      await check(`trigger ${t} exists`, () => exists("SELECT 1 FROM information_schema.triggers WHERE trigger_schema=DATABASE() AND trigger_name=?", [t]));
    for (const r of ["sp_admin_create_product", "sp_admin_update_product"])
      await check(`procedure ${r} exists`, () => exists("SELECT 1 FROM information_schema.routines WHERE routine_schema=DATABASE() AND routine_type='PROCEDURE' AND routine_name=?", [r]));
    await check("v_admin_products lists every product (hidden ones included)", async () => {
      const [a] = await q("SELECT COUNT(*) n FROM products"), [b] = await q("SELECT COUNT(*) n FROM v_admin_products");
      return a.n === b.n || `${a.n} products vs ${b.n} rows`;
    });
    await check("every product_audit row points to an existing product", async () => {
      const [r] = await q("SELECT COUNT(*) n FROM product_audit pa LEFT JOIN products p ON p.product_id=pa.product_id WHERE p.product_id IS NULL");
      return r.n === 0 || r.n + " orphan rows";
    });
  }

  console.log("Admin coupons (migration 013)");
  if (!(await hasTable("coupon_audit"))) {
    console.log("  (migration 013 not installed - skipped)");
  } else {
    for (const t of ["trg_coupons_bi", "trg_coupons_bu", "trg_coupons_ai", "trg_coupons_au"])
      await check(`trigger ${t} exists`, () => exists("SELECT 1 FROM information_schema.triggers WHERE trigger_schema=DATABASE() AND trigger_name=?", [t]));
    for (const r of ["sp_admin_create_coupon", "sp_admin_update_coupon"])
      await check(`procedure ${r} exists`, () => exists("SELECT 1 FROM information_schema.routines WHERE routine_schema=DATABASE() AND routine_type='PROCEDURE' AND routine_name=?", [r]));
    await check("v_admin_coupons redemption counts match coupon_redemptions", async () => {
      const [a] = await q("SELECT COUNT(*) n FROM coupon_redemptions"), [b] = await q("SELECT COALESCE(SUM(redeemed_count),0) n FROM v_admin_coupons");
      return Number(a.n) === Number(b.n) || `${a.n} vs ${b.n}`;
    });
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  await conn.end();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e.sqlMessage || e.message); process.exit(1); });
