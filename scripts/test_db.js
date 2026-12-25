// Behaviour tests for the procedures / triggers added in migration 008:   npm run test:db
// NOTE: unlike verify:db this WRITES data (returns, transfers). Run `npm run setup:db` afterwards for a clean demo.
require("dotenv").config();
const mysql = require("mysql2/promise");
(async () => {
  const conn = await mysql.createConnection({
    host: process.env.DB_HOST || "localhost", port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || "root", password: process.env.DB_PASSWORD || "",
    database: process.env.DB_NAME || "retaildb", decimalNumbers: true
  });
  let pass = 0, fail = 0;
  const q = async (s, p) => (await conn.query(s, p))[0];
  const ok = (n, c, extra = "") => { c ? pass++ : fail++; console.log(c ? "  ✓" : "  ✗", n, c ? "" : "→ " + extra); };
  const rejects = async (n, fn, code) => {
    try { await fn(); ok(n, false, "no error raised"); }
    catch (e) { ok(n, (e.sqlMessage || "").startsWith(code), e.sqlMessage); }
  };
  const [{ id: cust }] = await q("SELECT user_id id FROM users WHERE email='customer@retaildb.local'");
  const [{ id: other }] = await q("SELECT user_id id FROM users WHERE email='shopper1@retaildb.local'");
  const items = await q("SELECT oi.order_item_id id, oi.quantity qty, oi.line_total lt FROM order_items oi JOIN orders o USING(order_id) WHERE o.user_id=? ORDER BY 1", [cust]);
  const it = items[0];
  console.log("Functions");
  ok("fn_mask_email", (await q("SELECT fn_mask_email('priya@x.com') v"))[0].v === "p***@x.com");
  ok("fn_loyalty_tier returns a tier", ["Bronze","Silver","Gold","Platinum"].includes((await q("SELECT fn_loyalty_tier(?) v", [cust]))[0].v));
  console.log("Returns");
  await rejects("cannot return more than bought", () => conn.query("CALL sp_request_return(?,?,?,?,@r)", [cust, it.id, it.qty + 1, "x"]), "E409");
  await rejects("cannot return someone else's item", () => conn.query("CALL sp_request_return(?,?,?,?,@r)", [other, it.id, 1, "x"]), "E403");
  const [{ id: openItem }] = await q("SELECT oi.order_item_id id FROM order_items oi JOIN orders o USING(order_id) WHERE o.user_id=? AND o.order_status='confirmed' LIMIT 1", [other]).then(r => r.length ? r : [{ id: 0 }]);
  if (openItem) await rejects("only delivered orders can be returned", () => conn.query("CALL sp_request_return(?,?,?,?,@r)", [other, openItem, 1, "x"]), "E409");
  await conn.query("CALL sp_request_return(?,?,?,?,@r)", [cust, it.id, 1, "Changed my mind"]);
  const [{ r: rid }] = await q("SELECT @r r");
  ok("return request created", rid > 0);
  await rejects("2nd return cannot exceed remaining quantity", () => conn.query("CALL sp_request_return(?,?,?,?,@r)", [cust, it.id, it.qty, "x"]), "E409");
  const [{ b: before }] = await q("SELECT balance b FROM wallet_accounts WHERE user_id=?", [cust]);
  const [{ s: stockBefore }] = await q("SELECT i.quantity s FROM inventory i JOIN order_items oi ON oi.listing_id=i.listing_id WHERE oi.order_item_id=?", [it.id]);
  await conn.query("CALL sp_resolve_return(?,TRUE,1,@refund)", [rid]);
  const [{ refund }] = await q("SELECT @refund refund");
  const [{ b: after }] = await q("SELECT balance b FROM wallet_accounts WHERE user_id=?", [cust]);
  const [{ s: stockAfter }] = await q("SELECT i.quantity s FROM inventory i JOIN order_items oi ON oi.listing_id=i.listing_id WHERE oi.order_item_id=?", [it.id]);
  ok("refund = proportional share of line total", Math.abs(refund - it.lt / it.qty) < 0.01, refund);
  ok("wallet credited by the refund", Math.abs(after - before - refund) < 0.01);
  ok("stock restored (+1)", stockAfter === stockBefore + 1);
  await rejects("a return cannot be resolved twice", () => conn.query("CALL sp_resolve_return(?,TRUE,1,@refund)", [rid]), "E409");
  console.log("Wallet transfer");
  await conn.query("CALL sp_wallet_topup(?,500,@b)", [cust]);
  const [{ b: o0 }] = await q("SELECT balance b FROM wallet_accounts WHERE user_id=?", [other]);
  const [{ b: c0 }] = await q("SELECT balance b FROM wallet_accounts WHERE user_id=?", [cust]);
  await conn.query("CALL sp_wallet_transfer(?,?,?,@bal)", [cust, "shopper1@retaildb.local", 200]);
  const [{ b: o1 }] = await q("SELECT balance b FROM wallet_accounts WHERE user_id=?", [other]);
  const [{ b: c1 }] = await q("SELECT balance b FROM wallet_accounts WHERE user_id=?", [cust]);
  ok("sender debited 200, receiver credited 200", Math.abs(c0 - c1 - 200) < 0.01 && Math.abs(o1 - o0 - 200) < 0.01);
  const led = await q("SELECT COUNT(*) n FROM wallet_transactions WHERE reference_type='transfer' AND user_id IN (?,?)", [cust, other]);
  ok("double-entry: two ledger rows", led[0].n === 2);
  await rejects("insufficient balance is rejected", () => conn.query("CALL sp_wallet_transfer(?,?,?,@bal)", [cust, "shopper1@retaildb.local", 40000]), "E402");
  await rejects("transfer to self is rejected", () => conn.query("CALL sp_wallet_transfer(?,?,?,@bal)", [cust, "customer@retaildb.local", 10]), "E400");
  await rejects("unknown recipient is rejected", () => conn.query("CALL sp_wallet_transfer(?,?,?,@bal)", [cust, "nobody@nowhere.test", 10]), "E404");
  const [c2] = await q("SELECT balance b FROM wallet_accounts WHERE user_id=?", [cust]);
  ok("failed transfers changed nothing (rollback)", Math.abs(c2.b - c1) < 0.01);
  console.log("Concurrent opposite transfers (deadlock-free)");
  const a = await mysql.createConnection({ host: process.env.DB_HOST || "localhost", user: process.env.DB_USER || "root", password: process.env.DB_PASSWORD || "", database: "retaildb" });
  const b = await mysql.createConnection({ host: process.env.DB_HOST || "localhost", user: process.env.DB_USER || "root", password: process.env.DB_PASSWORD || "", database: "retaildb" });
  await conn.query("CALL sp_wallet_topup(?,2000,@b)", [other]);
  let dead = 0;
  for (let i = 0; i < 15; i++) {
    const r = await Promise.allSettled([
      a.query("CALL sp_wallet_transfer(?,?,5,@x)", [cust, "shopper1@retaildb.local"]),
      b.query("CALL sp_wallet_transfer(?,?,5,@x)", [other, "customer@retaildb.local"])]);
    dead += r.filter(x => x.status === "rejected" && /1213|Deadlock/i.test(x.reason.message)).length;
  }
  ok("no deadlocks across 15 rounds of A→B and B→A at the same time", dead === 0, dead + " deadlocks");
  await a.end(); await b.end();
  console.log("Triggers");
  await rejects("last active admin cannot be demoted", () => conn.query("UPDATE users SET role='customer' WHERE email='admin@retaildb.local'"), "E409");
  await rejects("last active admin cannot be deleted", () => conn.query("DELETE FROM users WHERE email='admin@retaildb.local'"), "E409");

  console.log("Scheduled maintenance (migration 011)");
  await conn.query("CALL sp_run_maintenance_events(7, @f, @e)");
  const [mt] = await q("SELECT @f f, @e e");
  ok("maintenance procedure refreshes the warehouse and expires stale carts", Number(mt.f) > 0 && Number(mt.e) >= 0, JSON.stringify(mt));

  console.log("Admin catalogue (migration 012)");
  const [{ id: adminId }] = await q("SELECT user_id id FROM users WHERE email='admin@retaildb.local'");
  const [{ id: leafCat }] = await q("SELECT category_id id FROM v_category_tree WHERE is_leaf=1 ORDER BY category_id LIMIT 1");
  const [{ id: parentCat }] = await q("SELECT category_id id FROM v_category_tree WHERE is_leaf=0 LIMIT 1");
  const tg = Date.now().toString(36).toUpperCase(), prodName = "Test Product " + tg, skuVal = "TST-" + tg;
  const createProd = (o = {}) => conn.query("CALL sp_admin_create_product(?,?,?,?,?,?,?,?,?,?,?,@p,@l)",
    [o.actor ?? adminId, o.cat ?? leafCat, o.brand ?? "TestBrand" + tg, o.name ?? prodName, "desc", o.img ?? "https://example.com/x.png", 1, "Std", o.sku ?? skuVal, o.price ?? 100, o.qty ?? 10]);
  const tableCounts = async () => (await q("SELECT (SELECT COUNT(*) FROM products) p,(SELECT COUNT(*) FROM brands) b,(SELECT COUNT(*) FROM product_variants) v,(SELECT COUNT(*) FROM seller_listings) l,(SELECT COUNT(*) FROM inventory) i"))[0];
  await rejects("non-admin cannot add a product", () => createProd({ actor: cust }), "E403");
  await rejects("category with sub-categories is refused (trigger reads another table)", () => createProd({ cat: parentCat }), "E400");
  await rejects("image URL must be http(s) (BEFORE INSERT trigger)", () => createProd({ img: "javascript:alert(1)" }), "E400");
  await rejects("price must be positive", () => createProd({ price: 0 }), "E400");
  const cnt0 = await tableCounts();
  await createProd();
  const [{ p: prodId, l: listId }] = await q("SELECT @p p, @l l");
  const cnt1 = await tableCounts();
  ok("one call created brand + product + variant + listing + inventory", cnt1.p === cnt0.p + 1 && cnt1.b === cnt0.b + 1 && cnt1.v === cnt0.v + 1 && cnt1.l === cnt0.l + 1 && cnt1.i === cnt0.i + 1, JSON.stringify([cnt0, cnt1]));
  ok("AFTER INSERT trigger wrote a 'create' audit row", (await q("SELECT COUNT(*) n FROM product_audit WHERE product_id=? AND action='create'", [prodId]))[0].n === 1);
  ok("opening stock produced an inventory_audit row 0 → 10", (await q("SELECT COUNT(*) n FROM inventory_audit WHERE listing_id=? AND old_quantity=0 AND new_quantity=10", [listId]))[0].n === 1);
  ok("new product is visible in the shop view", (await q("SELECT COUNT(*) n FROM v_listing_offer WHERE product_id=?", [prodId]))[0].n === 1);
  const snapBefore = await tableCounts();
  await rejects("duplicate SKU is rejected", () => createProd({ sku: skuVal, name: "Other " + tg, brand: "NewBrand" + tg }), "E409");
  const snapAfter = await tableCounts();
  ok("failed creation rolled back everything (no product, no brand left behind)", snapBefore.p === snapAfter.p && snapBefore.b === snapAfter.b && snapBefore.v === snapAfter.v && snapBefore.l === snapAfter.l, JSON.stringify([snapBefore, snapAfter]));
  await rejects("same name in same category is refused", () => createProd({ sku: "TST2-" + tg, brand: "TestBrand" + tg }), "E409");
  await conn.query("CALL sp_admin_update_product(?,?,?,NULL,NULL,NULL,NULL,NULL,'rename',@c,@k)", [adminId, prodId, prodName + " v2"]);
  ok("edit changes the row and reports changed = 1", (await q("SELECT @c c"))[0].c === 1 && (await q("SELECT product_name n FROM products WHERE product_id=?", [prodId]))[0].n === prodName + " v2");
  const updRow = (await q("SELECT old_values o, new_values n FROM product_audit WHERE product_id=? AND action='update'", [prodId]))[0];
  ok("audit row keeps OLD and NEW as JSON", updRow && updRow.o.name === prodName && updRow.n.name === prodName + " v2", JSON.stringify(updRow));
  await conn.query("CALL sp_admin_update_product(?,?,?,NULL,NULL,NULL,NULL,NULL,'same',@c,@k)", [adminId, prodId, prodName + " v2"]);
  ok("saving identical values is a no-op (changed = 0, no extra audit row)", (await q("SELECT @c c"))[0].c === 0 && (await q("SELECT COUNT(*) n FROM product_audit WHERE product_id=?", [prodId]))[0].n === 2);
  await rejects("edit cannot move a product into a non-leaf category", () => conn.query("CALL sp_admin_update_product(?,?,NULL,NULL,NULL,?,NULL,NULL,'x',@c,@k)", [adminId, prodId, parentCat]), "E400");
  await rejects("edit of an unknown product returns 404", () => conn.query("CALL sp_admin_update_product(?,?,'Valid name',NULL,NULL,NULL,NULL,NULL,'x',@c,@k)", [adminId, 99999999]), "E404");
  await q("INSERT INTO cart_items (cart_id, listing_id, quantity) SELECT cart_id, ?, 1 FROM carts WHERE user_id=?", [listId, cust]).catch(() => {});
  await conn.query("CALL sp_admin_update_product(?,?,NULL,NULL,NULL,NULL,NULL,0,'hide',@c,@k)", [adminId, prodId]);
  ok("hiding removes the product from the shop view", (await q("SELECT COUNT(*) n FROM v_listing_offer WHERE product_id=?", [prodId]))[0].n === 0);
  ok("hiding clears it from carts and audits it as 'hide'", (await q("SELECT COUNT(*) n FROM cart_items WHERE listing_id=?", [listId]))[0].n === 0 && (await q("SELECT COUNT(*) n FROM product_audit WHERE product_id=? AND action='hide'", [prodId]))[0].n === 1);
  const [{ n: auditBefore }] = await q("SELECT COUNT(*) n FROM product_audit WHERE product_id=?", [prodId]);
  await conn.query("INSERT INTO reviews (user_id, product_id, rating, review_text) VALUES (?,?,5,'t')", [cust, prodId]);
  ok("a review (rating recompute UPDATE) is NOT written to product_audit", (await q("SELECT COUNT(*) n FROM product_audit WHERE product_id=?", [prodId]))[0].n === auditBefore);

  console.log("Admin coupons (migration 013)");
  const cpTag = Date.now().toString(36).toUpperCase(), cpCode = "CP" + cpTag;
  const cpCreate = (o = {}) => conn.query("CALL sp_admin_create_coupon(?,?,?,?,?,?,NOW(),DATE_ADD(NOW(),INTERVAL 5 DAY),?,@cid)",
    [o.actor ?? adminId, o.code ?? cpCode, o.type ?? "percent", o.value ?? 10, 0, o.max ?? null, o.limit ?? 3]);
  await rejects("non-admin cannot create a coupon", () => cpCreate({ actor: cust }), "E403");
  await rejects("percentage above 100 is refused (trigger)", () => cpCreate({ value: 150 }), "E400");
  await rejects("bad code format is refused (trigger)", () => cpCreate({ code: "a b" }), "E400");
  await conn.query("CALL sp_admin_create_coupon(?,?,?,?,?,?,DATE_ADD(NOW(),INTERVAL 2 DAY),NOW(),NULL,@cid)", [adminId, "X" + cpTag, "fixed", 5, 0, null]).then(() => ok("end before start is refused", false), e => ok("end before start is refused", /E400/.test(e.message), e.message));
  await cpCreate();
  const [{ id: cpId }] = await q("SELECT @cid id");
  ok("created coupon is live and audited", (await q("SELECT status FROM v_admin_coupons WHERE coupon_id=?", [cpId]))[0].status === "live" && (await q("SELECT COUNT(*) n FROM coupon_audit WHERE coupon_id=? AND action='create'", [cpId]))[0].n === 1);
  ok("code was normalised to upper case and checkout function accepts it", (await q("SELECT fn_coupon_discount(?, 1000) d", [cpCode]))[0].d == 100);
  await rejects("duplicate code is refused", () => cpCreate({ code: cpCode.toLowerCase() }), "E409");
  const cpUpd = (val, act = null, lim = 3) => conn.query("CALL sp_admin_update_coupon(?,?,?,0,NULL,(SELECT starts_at FROM coupons WHERE coupon_id=?),(SELECT ends_at FROM coupons WHERE coupon_id=?),?,?,'t',@ch)", [adminId, cpId, val, cpId, cpId, lim, act]);
  await cpUpd(20);
  ok("edit changes the value and audits OLD → NEW", (await q("SELECT @ch c"))[0].c === 1 && (await q("SELECT fn_coupon_discount(?, 1000) d", [cpCode]))[0].d == 200);
  await cpUpd(20);
  ok("saving identical values is a no-op", (await q("SELECT @ch c"))[0].c === 0 && (await q("SELECT COUNT(*) n FROM coupon_audit WHERE coupon_id=?", [cpId]))[0].n === 2);
  await rejects("code cannot be changed by a direct UPDATE (trigger)", () => conn.query("UPDATE coupons SET code='HACK1' WHERE coupon_id=?", [cpId]), "E400");
  await cpUpd(20, 0);
  await rejects("a switched-off coupon is rejected at checkout", () => conn.query("SELECT fn_coupon_discount(?, 1000)", [cpCode]), "E400");
  await conn.query("INSERT INTO coupon_redemptions (coupon_id, user_id, order_id, discount_amount) SELECT ?, o.user_id, o.order_id, 1 FROM orders o LIMIT 2", [cpId]);
  await rejects("usage limit cannot drop below redemptions already made", () => cpUpd(20, null, 1), "E409");

  console.log(`\n${pass} passed, ${fail} failed   (run npm run setup:db to restore clean demo data)`);
  await conn.end(); process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e.sqlMessage || e.message); process.exit(1); });
