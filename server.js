require("dotenv").config();
const express = require("express");
const tabSession = require("./middleware/tabSession");
const bcrypt = require("bcryptjs");
const crypto = require("crypto");
const path = require("path");
const pool = require("./db/connection");
const tracer = require("./db/tracer");
const mongo = require("./db/mongo");
const { buildReceipts } = require("./db/receipt");
const { requireLogin, requireAdmin } = require("./middleware/auth");

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: false }));
// html/js/css are re-validated on every load so an old cached copy can never run against the new server
app.use(express.static(path.join(__dirname, "public"), { setHeaders: res => res.setHeader("Cache-Control", "no-cache") }));
// API answers depend on WHICH tab asks (each tab has its own login), so they must never be cached or shared
app.use("/api", (req, res, next) => { res.set("Cache-Control", "no-store"); res.vary("X-Tab-Id"); next(); });
app.use(tabSession);   // one independent login per browser tab (see middleware/tabSession.js)

// ---------------------------------------------------------------------------
// Simulator plumbing: every /api request becomes a traced "click".
// The browser tab is identified by its X-Tab-Id header, so even logged-out
// browsing shows up in the simulator (and feeds MongoDB's clickstream).
// ---------------------------------------------------------------------------
app.use((req, res, next) => {
  // Simulator trace id = the tab id, so each tab (admin / customer) sees only its own clicks.
  const sid = req.tabId;
  req.simSid = sid;
  if (!req.path.startsWith("/api/") || req.path.startsWith("/api/sim") || req.path === "/api/health") return next();
  let label = req.get("X-Click-Label");
  try { if (label) label = decodeURIComponent(label); } catch (_) {}
  const click = tracer.startClick({ label: label || `${req.method} ${req.path}`, method: req.method, path: req.originalUrl.split("?")[0], sid, getUser: () => req.session?.user?.user_id || null });
  res.on("finish", () => tracer.finishClick(click, res.statusCode));
  tracer.als.run(click, next);
});

// Administrators only run the admin dashboard; shopping features belong to customer accounts.
// (Stops an admin tab from ever placing orders / carts / wallet moves.)
app.use(["/api/cart", "/api/addresses", "/api/checkout", "/api/wallet", "/api/wishlist", "/api/orders", "/api/returns", "/api/reviews"], (req, res, next) =>
  req.session.user && req.session.user.role === "admin"
    ? res.status(403).json({ error: "Administrators can't use shopping features. Sign in with a customer account." })
    : next());

const asyncRoute = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(e => sendDbError(res, e, next));
function roundMoney(n) { return Math.round((Number(n) + Number.EPSILON) * 100) / 100; }

// Stored procedures signal business errors as SQLSTATE 45xxx with message "E<http>:<text>".
function sendDbError(res, e, next) {
  const m = /^E(\d{3}):(.*)$/s.exec(e.sqlMessage || "");
  if (/^45\d{3}$/.test(e.sqlState || "") && m) return res.status(Number(m[1])).json({ error: m[2].trim() });
  if (e.code === "ER_DUP_ENTRY") return res.status(409).json({ error: "This record already exists." });
  if (e.errno === 3819) return res.status(400).json({ error: "A database CHECK constraint rejected this value." });
  if (e.errno === 1213) return res.status(409).json({ error: "Database deadlock detected; the transaction was rolled back. Please retry." });
  console.error(e);
  return res.status(500).json({ error: "Something went wrong. Check the server console for details." });
}
// Run a CALL with OUT parameters on one connection and read them back.
async function callProc(callSql, params, outNames) {
  const conn = await pool.getConnection();
  try {
    await conn.query(callSql, params);
    const [[out]] = await conn.query("SELECT " + outNames.map(n => `@${n} AS ${n}`).join(", "));
    return out;
  } finally { conn.release(); }
}

app.get("/api/health", async (req, res) => {
  let mysqlOk = false;
  try { await pool.raw.query("SELECT 1"); mysqlOk = true; } catch (_) {}
  res.json({ ok: mysqlOk, app: "RetailDB", mysql: mysqlOk, mongo: mongo.isUp() });
});
app.get("/api/me", (req, res) => res.json({ user: req.session.user || null }));

// ------------------------------------------------------------------ auth
app.post("/api/auth/register", asyncRoute(async (req, res) => {
  const name = String(req.body.name || "").trim();
  const email = String(req.body.email || "").trim().toLowerCase();
  const password = String(req.body.password || "");
  if (name.length < 2 || !email.includes("@") || password.length < 8) {
    return res.status(400).json({ error: "Enter a name, valid email and password with at least 8 characters." });
  }
  const hash = await bcrypt.hash(password, 10);
  try {
    // trg_users_ai creates the cart and wallet automatically
    const [result] = await pool.execute("INSERT INTO users (full_name,email,password_hash,role) VALUES (?,?,?,'customer')", [name, email, hash]);
    req.session.user = { user_id: result.insertId, full_name: name, email, role: "customer" };
    res.status(201).json({ user: req.session.user });
  } catch (e) {
    if (e.code === "ER_DUP_ENTRY") return res.status(409).json({ error: "That email is already registered." });
    throw e;
  }
}));

app.post("/api/auth/login", asyncRoute(async (req, res) => {
  const email = String(req.body.email || "").trim().toLowerCase();
  const password = String(req.body.password || "");
  const [rows] = await pool.execute("SELECT user_id,full_name,email,password_hash,role,status FROM users WHERE email=? LIMIT 1", [email]);
  const user = rows[0];
  if (!user || user.status !== "active" || !(await bcrypt.compare(password, user.password_hash))) {
    return res.status(401).json({ error: "Email or password is incorrect." });
  }
  req.session.regenerate(err => {
    if (err) return res.status(500).json({ error: "Could not start session." });
    req.session.user = { user_id: user.user_id, full_name: user.full_name, email: user.email, role: user.role };
    res.json({ user: req.session.user });
  });
}));
app.post("/api/auth/logout", (req, res) => req.session.destroy(() => res.json({ ok: true })));

// -------------------------------------------------------------- catalogue
app.get("/api/categories", asyncRoute(async (req, res) => {
  // Root departments only; a department's image comes from the best-rated product anywhere below it
  // (v_category_closure = every ancestor/descendant pair, built with a recursive CTE).
  const [rows] = await pool.query(`
    SELECT c.category_id, c.category_name,
      (SELECT p.image_url FROM products p JOIN v_category_closure cc ON cc.descendant_id = p.category_id
        WHERE cc.ancestor_id = c.category_id AND p.is_active = 1 AND p.image_url IS NOT NULL
        ORDER BY p.rating DESC, p.product_id LIMIT 1) AS image_url
    FROM categories c WHERE c.parent_category_id IS NULL ORDER BY c.category_name`);
  res.json(rows);
}));

// Home shelves come from the v_best_offer VIEW (window function + fn_effective_price live inside it).
app.get("/api/home", asyncRoute(async (req, res) => {
  const [rows] = await pool.query("SELECT * FROM v_best_offer");
  const items = rows.map(r => ({ ...r, rating: Number(r.rating), price: Number(r.price), discount_amount: Number(r.discount_amount), effective_price: Number(r.effective_price) }));
  const byRating = (a, b) => b.rating - a.rating || a.product_id - b.product_id;
  const pct = r => (r.price > 0 ? r.discount_amount / r.price : 0);
  const deals = items.filter(r => r.discount_amount > 0).sort((a, b) => pct(b) - pct(a) || byRating(a, b)).slice(0, 12);
  const top = [...items].sort(byRating).slice(0, 12);
  const shelves = {};
  for (const r of [...items].sort(byRating)) (shelves[r.category_id] ||= { category_id: r.category_id, category_name: r.category_name, products: [] }).products.push(r);
  res.json({ deals, top, shelves: Object.values(shelves).sort((a, b) => a.category_id - b.category_id) });
}));

app.get("/api/brands", asyncRoute(async (req, res) => {
  const [rows] = await pool.query("SELECT brand_id,brand_name FROM brands ORDER BY brand_name");
  res.json(rows);
}));

app.get("/api/products", asyncRoute(async (req, res) => {
  const search = String(req.query.q || "").trim();
  const category = Number(req.query.category || 0), brand = Number(req.query.brand || 0);
  const min = req.query.min === undefined ? null : Number(req.query.min);
  const max = req.query.max === undefined ? null : Number(req.query.max);
  const rating = Number(req.query.rating || 0);
  const sortMap = { recommended: "rating DESC, product_id DESC", price_asc: "effective_price ASC", price_desc: "effective_price DESC", rating: "rating DESC", newest: "product_created_at DESC" };
  const sort = sortMap[req.query.sort] || sortMap.recommended;
  const page = Math.max(1, Number.parseInt(req.query.page || "1", 10) || 1);
  const limit = Math.min(48, Math.max(1, Number.parseInt(req.query.limit || "24", 10) || 24));
  const where = ["1=1"], params = [];
  if (search) {
    // FULLTEXT (inverted index, relevance-ranked) on name+description; brand still matched with LIKE.
    // Words shorter than 3 characters are ignored by InnoDB FULLTEXT, so those searches fall back to LIKE.
    const words = search.replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter(w => w.length >= 3);
    if (words.length) {
      where.push("(product_id IN (SELECT product_id FROM products WHERE MATCH(product_name, description) AGAINST (? IN BOOLEAN MODE)) OR brand_name LIKE ?)");
      params.push(words.map(w => `+${w}*`).join(" "), `%${search}%`);
    } else {
      where.push("(product_name LIKE ? OR brand_name LIKE ?)"); params.push(`%${search}%`, `%${search}%`);
    }
  }
  // any level of the tree: a department, a sub-category or a leaf
  if (category) { where.push("leaf_category_id IN (SELECT descendant_id FROM v_category_closure WHERE ancestor_id = ?)"); params.push(category); }
  if (brand) { where.push("brand_id=?"); params.push(brand); }
  if (min !== null && Number.isFinite(min)) { where.push("price >= ?"); params.push(min); }
  if (max !== null && Number.isFinite(max)) { where.push("price <= ?"); params.push(max); }
  if (rating) { where.push("rating >= ?"); params.push(rating); }
  const [rows] = await pool.execute(
    `SELECT product_id,category_id,brand_id,product_name,description,image_url,rating,review_count,category_name,brand_name,variant_id,variant_name,
            listing_id,price,seller_name,discount_amount,effective_price,available_stock
       FROM v_listing_offer WHERE ${where.join(" AND ")} ORDER BY ${sort} LIMIT ? OFFSET ?`,
    [...params, limit, (page - 1) * limit]);
  if (search) await mongo.logEvent({ type: "search", sid: req.simSid, user_id: req.session.user?.user_id || null, q: search, results: rows.length });
  else if (category) await mongo.logEvent({ type: "filter", sid: req.simSid, user_id: req.session.user?.user_id || null, category_id: category });
  res.json({ products: rows, page, limit });
}));

app.get("/api/products/:id", asyncRoute(async (req, res) => {
  const id = Number(req.params.id);
  const [rows] = await pool.execute("SELECT * FROM v_listing_offer WHERE product_id=? ORDER BY effective_price ASC", [id]);
  if (!rows.length) return res.status(404).json({ error: "Product not found." });
  await mongo.logEvent({ type: "view", sid: req.simSid, user_id: req.session.user?.user_id || null, product_id: id, category_id: rows[0].category_id });
  res.json({ product: rows[0], listings: rows });
}));

app.get("/api/products/:id/reviews", asyncRoute(async (req, res) => {
  const [rows] = await pool.execute(`
    SELECT r.review_id, r.rating, r.review_text, r.created_at, u.full_name
    FROM reviews r JOIN users u ON u.user_id=r.user_id
    WHERE r.product_id=? ORDER BY r.created_at DESC LIMIT 30`, [Number(req.params.id)]);
  res.json(rows);
}));

// ---- MongoDB-backed endpoints
app.get("/api/products/:id/specs", asyncRoute(async (req, res) => {
  const doc = await mongo.getSpecs(Number(req.params.id));
  res.json(doc ? { specs: doc.specs, highlights: doc.highlights, tags: doc.tags } : { specs: null });
}));
app.get("/api/products/:id/also-viewed", asyncRoute(async (req, res) => {
  const agg = (await mongo.alsoViewed(Number(req.params.id))) || [];
  if (!agg.length) return res.json([]);
  const ids = agg.map(a => a._id);
  const [rows] = await pool.query(`SELECT * FROM v_best_offer WHERE product_id IN (${ids.map(() => "?").join(",")})`, ids);
  const byId = new Map(rows.map(r => [r.product_id, r]));
  res.json(agg.map(a => byId.get(a._id) && { ...byId.get(a._id), sessions: a.sessions }).filter(Boolean));
}));
app.get("/api/search/suggest", asyncRoute(async (req, res) => {
  const q = String(req.query.q || "").trim();
  if (q.length < 2) return res.json([]);
  const docs = (await mongo.suggest(q)) || [];
  res.json(docs.map(d => ({ product_id: d._id, name: d.name, category: d.category })));
}));
app.get("/api/trending", asyncRoute(async (req, res) => {
  const out = (await mongo.trending())?.[0];
  if (!out) return res.json({ topSearches: [] });
  res.json({ topSearches: out.topSearches.map(s => s._id) });
}));

// ------------------------------------------------------------------- cart
app.get("/api/cart", requireLogin, asyncRoute(async (req, res) => {
  const [rows] = await pool.execute(
    `SELECT cart_item_id,listing_id,quantity,product_id,product_name,image_url,variant_name,price,effective_price,seller_name,available_stock,line_total
       FROM v_cart_detail WHERE user_id=? ORDER BY added_at DESC`, [req.session.user.user_id]);
  res.json(rows);
}));

app.post("/api/cart/items", requireLogin, asyncRoute(async (req, res) => {
  const listingId = Number(req.body.listing_id), quantity = Number(req.body.quantity || 1);
  if (!Number.isInteger(listingId) || listingId < 1 || !Number.isInteger(quantity) || quantity < 1 || quantity > 20) {
    return res.status(400).json({ error: "Choose a valid listing and quantity (1–20)." });
  }
  await pool.execute("CALL sp_add_to_cart(?,?,?)", [req.session.user.user_id, listingId, quantity]);
  await mongo.logEvent({ type: "add_to_cart", sid: req.simSid, user_id: req.session.user.user_id, listing_id: listingId });
  res.json({ ok: true });
}));

app.patch("/api/cart/items/:id", requireLogin, asyncRoute(async (req, res) => {
  const quantity = Number(req.body.quantity), itemId = Number(req.params.id);
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 20) return res.status(400).json({ error: "Quantity must be from 1 to 20." });
  const [result] = await pool.execute(
    `UPDATE cart_items ci JOIN carts c ON c.cart_id=ci.cart_id SET ci.quantity=?
      WHERE ci.cart_item_id=? AND c.user_id=? AND fn_available_stock(ci.listing_id) >= ?`,
    [quantity, itemId, req.session.user.user_id, quantity]);
  if (!result.affectedRows) return res.status(409).json({ error: "Cart item not found or not enough stock." });
  res.json({ ok: true });
}));

app.delete("/api/cart/items/:id", requireLogin, asyncRoute(async (req, res) => {
  const [result] = await pool.execute(
    "DELETE ci FROM cart_items ci JOIN carts c ON c.cart_id=ci.cart_id WHERE ci.cart_item_id=? AND c.user_id=?",
    [Number(req.params.id), req.session.user.user_id]);
  if (!result.affectedRows) return res.status(404).json({ error: "Cart item not found." });
  res.json({ ok: true });
}));

// -------------------------------------------------------------- addresses
app.get("/api/addresses", requireLogin, asyncRoute(async (req, res) => {
  const [rows] = await pool.execute("SELECT * FROM addresses WHERE user_id=? ORDER BY is_default DESC,address_id DESC", [req.session.user.user_id]);
  res.json(rows);
}));
app.post("/api/addresses", requireLogin, asyncRoute(async (req, res) => {
  const { label = "Home", address_line, city, state, postal_code } = req.body;
  if (!address_line || !city || !state || !postal_code) return res.status(400).json({ error: "Fill in the full address." });
  const [[count]] = await pool.execute("SELECT COUNT(*) AS n FROM addresses WHERE user_id=?", [req.session.user.user_id]);
  const [r] = await pool.execute(
    "INSERT INTO addresses (user_id,label,address_line,city,state,postal_code,is_default) VALUES (?,?,?,?,?,?,?)",
    [req.session.user.user_id, String(label).slice(0, 40), address_line, city, state, postal_code, count.n === 0]);
  res.status(201).json({ ok: true, address_id: r.insertId });
}));

// --------------------------------------------------------------- checkout
// The whole checkout is ONE stored procedure (db/migrations/003b): cursor, savepoint, handlers, rollback.
app.post("/api/checkout", requireLogin, asyncRoute(async (req, res) => {
  const userId = req.session.user.user_id;
  const addressId = Number(req.body.address_id || 0);
  const couponCode = String(req.body.coupon_code || "").trim().toUpperCase();
  const method = ["simulated_card", "upi_demo", "cash_on_delivery", "wallet_demo"].includes(req.body.payment_method) ? req.body.payment_method : "simulated_card";
  const out = await callProc(
    "CALL sp_place_order(?,?,?,?,?,@o_id,@o_status,@o_total,@o_pay,@o_ref)",
    [userId, addressId, couponCode, method, req.body.simulate_failure === true ? 1 : 0],
    ["o_id", "o_status", "o_total", "o_pay", "o_ref"]);
  if (out.o_status === "confirmed") {
    await mongo.logEvent({ type: "purchase", sid: req.simSid, user_id: userId, order_id: out.o_id, total: Number(out.o_total) });
    // polyglot persistence: MySQL stays the system of record; Mongo gets the immutable receipt document
    if (mongo.isUp()) { try { const [doc] = await buildReceipts((sql, p) => pool.query(sql, p), [out.o_id]); if (doc && doc.items.length) await mongo.saveReceipt(doc); } catch (e) { console.warn("[receipt]", e.message); } }
    return res.status(201).json({ ok: true, order_id: out.o_id, total: Number(out.o_total), payment_status: out.o_pay, message: "Order placed successfully." });
  }
  res.status(402).json({ ok: false, order_id: out.o_id, payment_status: "failed", message: "Demo payment failed. No stock was deducted; try again." });
}));

// ----------------------------------------------------------------- wallet
app.get("/api/wallet", requireLogin, asyncRoute(async (req, res) => {
  const userId = req.session.user.user_id;
  const [[account]] = await pool.execute("SELECT wallet_id,balance,updated_at FROM wallet_accounts WHERE user_id=?", [userId]);
  const [transactions] = await pool.execute("SELECT transaction_id,transaction_type,amount,balance_after,reference_type,reference_id,note,created_at FROM wallet_transactions WHERE user_id=? ORDER BY transaction_id DESC LIMIT 30", [userId]);
  const [[tier]] = await pool.execute("SELECT fn_loyalty_tier(?) AS tier", [userId]);
  res.json({ account: account || { balance: 0 }, transactions, loyalty_tier: tier.tier });
}));
app.post("/api/wallet/transfer", requireLogin, asyncRoute(async (req, res) => {
  const amount = roundMoney(Number(req.body.amount)), email = String(req.body.to_email || "").trim().toLowerCase();
  if (!email || !Number.isFinite(amount)) return res.status(400).json({ error: "Enter the recipient's email and an amount." });
  const out = await callProc("CALL sp_wallet_transfer(?,?,?,@bal)", [req.session.user.user_id, email, amount], ["bal"]);
  res.json({ ok: true, balance: Number(out.bal) });
}));

// -------------------------------------------------- wishlist + receipts (MongoDB)
const one = async (sql, params) => (await pool.query(sql, params))[0][0] || null;
const needMongo = (res) => { if (mongo.isUp()) return true; res.status(503).json({ error: "MongoDB is offline, so this feature is unavailable. Start MongoDB and run npm run seed:mongo." }); return false; };
app.get("/api/wishlist", requireLogin, asyncRoute(async (req, res) => {
  if (!needMongo(res)) return;
  const doc = await mongo.wishlistGet(req.session.user.user_id);
  const items = doc?.items || [];
  let now = new Map();
  if (items.length) {   // cross-database join done in the app: wishlist (Mongo) x current price (MySQL view)
    const [rows] = await pool.query("SELECT product_id, MIN(effective_price) AS price FROM v_best_offer WHERE product_id IN (?) GROUP BY product_id", [items.map(i => i.product_id)]);
    now = new Map(rows.map(r => [r.product_id, Number(r.price)]));
  }
  res.json(items.map(i => ({ ...i, price_now: now.get(i.product_id) ?? null, price_dropped: now.has(i.product_id) && now.get(i.product_id) < i.price_when_added })));
}));
app.post("/api/wishlist", requireLogin, asyncRoute(async (req, res) => {
  if (!needMongo(res)) return;
  const pid = Number(req.body.product_id);
  const p = await one("SELECT p.product_name AS name, (SELECT MIN(effective_price) FROM v_best_offer b WHERE b.product_id = p.product_id) AS price FROM products p WHERE p.product_id = ?", [pid]);
  if (!p) return res.status(404).json({ error: "Product not found." });
  const added = await mongo.wishlistAdd(req.session.user.user_id, { product_id: pid, name: p.name, price_when_added: Number(p.price || 0), added_at: new Date() });
  res.status(added ? 201 : 200).json({ ok: true, added, message: added ? "Added to your wishlist." : "Already in your wishlist." });
}));
app.delete("/api/wishlist/:pid", requireLogin, asyncRoute(async (req, res) => {
  if (!needMongo(res)) return;
  await mongo.wishlistRemove(req.session.user.user_id, Number(req.params.pid));
  res.json({ ok: true });
}));
app.get("/api/orders/:id/receipt", requireLogin, asyncRoute(async (req, res) => {
  if (!needMongo(res)) return;
  const id = Number(req.params.id);
  const o = await one("SELECT order_status FROM orders WHERE order_id = ? AND user_id = ?", [id, req.session.user.user_id]);
  if (!o) return res.status(404).json({ error: "Order not found." });
  let doc = await mongo.getReceipt(id);
  if (!doc) {   // lazily create receipts for orders that pre-date the Mongo layer
    const [built] = await buildReceipts((sql, p) => pool.query(sql, p), [id]);
    if (built && built.items.length) { await mongo.saveReceipt(built); doc = built; }
  }
  if (!doc) return res.status(404).json({ error: "No receipt for this order." });
  res.json({ ...doc, status_now: o.order_status });
}));
app.get("/api/admin/mongo-insights", requireAdmin, asyncRoute(async (req, res) => {
  if (!needMongo(res)) return;
  const [r] = (await mongo.insights()) || [{}];
  res.json({ ...r, mostWishlisted: (await mongo.mostWishlisted()) || [] });
}));

// ---------------------------------------------------------------- returns
app.get("/api/returns", requireLogin, asyncRoute(async (req, res) => {
  const [rows] = await pool.execute(
    `SELECT r.return_id,r.quantity,r.reason,r.status,r.refund_amount,r.created_at,r.resolved_at,oi.product_name_snapshot,oi.order_id
       FROM order_returns r JOIN order_items oi ON oi.order_item_id=r.order_item_id WHERE r.user_id=? ORDER BY r.return_id DESC LIMIT 50`, [req.session.user.user_id]);
  res.json(rows);
}));
app.post("/api/returns", requireLogin, asyncRoute(async (req, res) => {
  const item = Number(req.body.order_item_id), qty = Number(req.body.quantity || 1);
  if (!Number.isInteger(item) || !Number.isInteger(qty)) return res.status(400).json({ error: "Choose an item and a whole-number quantity." });
  const out = await callProc("CALL sp_request_return(?,?,?,?,@rid)", [req.session.user.user_id, item, qty, String(req.body.reason || "").slice(0, 255)], ["rid"]);
  res.status(201).json({ ok: true, return_id: Number(out.rid) });
}));
app.post("/api/wallet/top-up", requireLogin, asyncRoute(async (req, res) => {
  const amount = roundMoney(Number(req.body.amount));
  if (!Number.isFinite(amount) || amount < 1 || amount > 50000) return res.status(400).json({ error: "Demo top-up must be between ₹1 and ₹50,000." });
  const out = await callProc("CALL sp_wallet_topup(?,?,@bal)", [req.session.user.user_id, amount], ["bal"]);
  res.json({ ok: true, balance: Number(out.bal) });
}));

// ----------------------------------------------------------------- orders
app.get("/api/orders", requireLogin, asyncRoute(async (req, res) => {
  const [rows] = await pool.execute(
    `SELECT order_id,order_status,subtotal,discount_total,grand_total,created_at,payment_status,payment_method,reference_code,unit_count
       FROM v_order_summary WHERE user_id=? ORDER BY created_at DESC, order_id DESC LIMIT 100`, [req.session.user.user_id]);
  res.json(rows);
}));
app.get("/api/orders/:id/tracking", requireLogin, asyncRoute(async (req, res) => {
  const orderId = Number(req.params.id), userId = req.session.user.user_id;
  const [orders] = await pool.execute("SELECT order_id,order_status,created_at FROM orders WHERE order_id=? AND user_id=?", [orderId, userId]);
  if (!orders.length) return res.status(404).json({ error: "Order not found." });
  const [history] = await pool.execute("SELECT old_status,new_status,note,created_at FROM order_status_history WHERE order_id=? ORDER BY created_at ASC,history_id ASC", [orderId]);
  res.json({ order: orders[0], history });
}));
app.get("/api/orders/:id/items", requireLogin, asyncRoute(async (req, res) => {
  const [orders] = await pool.execute("SELECT order_id FROM orders WHERE order_id=? AND user_id=?", [Number(req.params.id), req.session.user.user_id]);
  if (!orders.length) return res.status(404).json({ error: "Order not found." });
  const [rows] = await pool.execute(
    `SELECT oi.order_item_id,oi.product_name_snapshot,oi.variant_snapshot,oi.unit_price,oi.quantity,oi.line_total,
            COALESCE((SELECT SUM(r.quantity) FROM order_returns r WHERE r.order_item_id=oi.order_item_id AND r.status IN ('requested','approved','refunded')),0) AS returned_qty
       FROM order_items oi WHERE oi.order_id=?`, [Number(req.params.id)]);
  const [[o]] = await pool.execute("SELECT order_status FROM orders WHERE order_id=?", [Number(req.params.id)]);
  res.json(rows.map(r => ({ ...r, returnable: o.order_status === "delivered" && r.returned_qty < r.quantity })));
}));
app.post("/api/orders/:id/cancel", requireLogin, asyncRoute(async (req, res) => {
  const out = await callProc("CALL sp_cancel_order(?,?,?,@refund,@note)", [req.session.user.user_id, Number(req.params.id), 0], ["refund", "note"]);
  res.json({ ok: true, refund: Number(out.refund), note: out.note });
}));

app.post("/api/reviews", requireLogin, asyncRoute(async (req, res) => {
  const productId = Number(req.body.product_id), rating = Number(req.body.rating);
  const reviewText = String(req.body.review_text || "").trim().slice(0, 1000);
  if (!Number.isInteger(productId) || !Number.isInteger(rating) || rating < 1 || rating > 5) return res.status(400).json({ error: "Choose a product and rating from 1 to 5." });
  try {
    await pool.execute("INSERT INTO reviews (user_id,product_id,rating,review_text) VALUES (?,?,?,?)", [req.session.user.user_id, productId, rating, reviewText || null]);
  } catch (e) {
    if (e.code === "ER_DUP_ENTRY") return res.status(409).json({ error: "You have already reviewed this product." });
    throw e;
  }
  // trg_reviews_ai has just recomputed the product's rating inside the database
  const [[p]] = await pool.execute("SELECT rating, review_count FROM products WHERE product_id=?", [productId]);
  res.status(201).json({ ok: true, rating: Number(p.rating), review_count: p.review_count });
}));

// ------------------------------------------------------------------ admin
app.get("/api/admin/summary", requireAdmin, asyncRoute(async (req, res) => {
  const [[products]] = await pool.query("SELECT COUNT(*) AS count FROM products WHERE is_active=1");
  const [[orders]] = await pool.query("SELECT COUNT(*) AS count FROM orders");
  const [[sales]] = await pool.query("SELECT COALESCE(SUM(grand_total),0) AS total FROM orders WHERE order_status IN ('confirmed','processing','shipped','delivered')");
  const [[stock]] = await pool.query("SELECT COALESCE(SUM(quantity-reserved_quantity),0) AS count FROM inventory");
  const [lowStock] = await pool.query("SELECT product_name,listing_id,quantity,reserved_quantity FROM v_low_stock ORDER BY quantity LIMIT 8");
  const [recentOrders] = await pool.query("SELECT order_id,order_status,grand_total,created_at FROM orders ORDER BY created_at DESC LIMIT 8");
  const [[alerts]] = await pool.query("SELECT COUNT(*) AS open_alerts FROM stock_alerts WHERE resolved=FALSE");
  const [sellerSales] = await pool.query("SELECT seller_name,orders,units_sold,revenue FROM v_seller_sales ORDER BY revenue DESC LIMIT 5");
  res.json({ products: products.count, orders: orders.count, sales: sales.total, available_stock: stock.count, lowStock, recentOrders, open_alerts: alerts.open_alerts, sellerSales });
}));

app.get("/api/admin/returns", requireAdmin, asyncRoute(async (req, res) => {
  const [rows] = await pool.query(
    `SELECT r.return_id,r.status,r.quantity,r.reason,r.refund_amount,r.created_at,oi.product_name_snapshot,oi.line_total,oi.quantity AS bought,fn_mask_email(u.email) AS customer
       FROM order_returns r JOIN order_items oi ON oi.order_item_id=r.order_item_id JOIN users u ON u.user_id=r.user_id ORDER BY (r.status='requested') DESC, r.return_id DESC LIMIT 30`);
  res.json(rows);
}));
app.post("/api/admin/returns/:id/resolve", requireAdmin, asyncRoute(async (req, res) => {
  const out = await callProc("CALL sp_resolve_return(?,?,?,@refund)", [Number(req.params.id), req.body.approve === true ? 1 : 0, req.session.user.user_id], ["refund"]);
  res.json({ ok: true, refund: Number(out.refund) });
}));
app.get("/api/admin/customers", requireAdmin, asyncRoute(async (req, res) => {
  const [rows] = await pool.query("SELECT user_id,full_name,email_masked,loyalty_tier,orders_n,lifetime_spend,wallet_balance,returns_n FROM v_customer_360 ORDER BY lifetime_spend DESC LIMIT 15");
  res.json(rows);
}));

app.get("/api/admin/listings", requireAdmin, asyncRoute(async (req, res) => {
  const [rows] = await pool.query("SELECT * FROM v_admin_listings ORDER BY product_name");
  res.json(rows);
}));
app.patch("/api/admin/listings/:id/price", requireAdmin, asyncRoute(async (req, res) => {
  const listingId = Number(req.params.id), price = Number(req.body.price);
  const reason = String(req.body.reason || "Admin price update").trim().slice(0, 255);
  if (!Number.isInteger(listingId) || !Number.isFinite(price) || price < 0) return res.status(400).json({ error: "Enter a valid non-negative price." });
  await pool.execute("CALL sp_update_price(?,?,?,?)", [listingId, price, req.session.user.user_id, reason]);
  res.json({ ok: true });
}));
app.patch("/api/admin/listings/:id/stock", requireAdmin, asyncRoute(async (req, res) => {
  const listingId = Number(req.params.id), quantity = Number(req.body.quantity);
  const reason = String(req.body.reason || "Admin stock adjustment").trim().slice(0, 255);
  if (!Number.isInteger(listingId) || !Number.isInteger(quantity) || quantity < 0) return res.status(400).json({ error: "Enter a valid non-negative whole-number quantity." });
  await pool.execute("CALL sp_adjust_stock(?,?,?,?)", [listingId, quantity, req.session.user.user_id, reason]);
  res.json({ ok: true });
}));
app.post("/api/admin/restock-low", requireAdmin, asyncRoute(async (req, res) => {
  const out = await callProc("CALL sp_restock_low_items(?,?,?,@n)", [5, 25, req.session.user.user_id], ["n"]);
  res.json({ ok: true, restocked: Number(out.n) });
}));

app.get("/api/admin/audit/prices", requireAdmin, asyncRoute(async (req, res) => {
  const [rows] = await pool.query(`
    SELECT ph.price_history_id,ph.listing_id,p.product_name,ph.old_price,ph.new_price,u.full_name AS changed_by,ph.change_reason,ph.changed_at
    FROM price_history ph JOIN seller_listings sl ON sl.listing_id=ph.listing_id
    JOIN product_variants pv ON pv.variant_id=sl.variant_id JOIN products p ON p.product_id=pv.product_id
    LEFT JOIN users u ON u.user_id=ph.changed_by ORDER BY ph.changed_at DESC LIMIT 100`);
  res.json(rows);
}));
app.get("/api/admin/audit/inventory", requireAdmin, asyncRoute(async (req, res) => {
  const [rows] = await pool.query(`
    SELECT ia.inventory_audit_id,ia.listing_id,p.product_name,ia.old_quantity,ia.new_quantity,u.full_name AS changed_by,ia.change_reason,ia.changed_at
    FROM inventory_audit ia JOIN seller_listings sl ON sl.listing_id=ia.listing_id
    JOIN product_variants pv ON pv.variant_id=sl.variant_id JOIN products p ON p.product_id=pv.product_id
    LEFT JOIN users u ON u.user_id=ia.changed_by ORDER BY ia.changed_at DESC LIMIT 100`);
  res.json(rows);
}));
// ------------------------------------------------- admin: catalogue (add / edit / hide products)
// Node validates the shape of the request; the procedures and triggers own the business rules
// (admin check, SKU uniqueness, leaf category, one transaction for brand+product+variant+listing+stock).
function parseSpecs(text) {
  const lines = String(text || "").split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (!lines.length) return null;
  if (lines.length > 25) throw Object.assign(new Error("Use at most 25 specification lines."), { http: 400 });
  const specs = {};
  for (const line of lines) {
    const i = line.indexOf(":");
    const key = i > 0 ? line.slice(0, i).trim().toLowerCase().replace(/\s+/g, "_").slice(0, 40) : "";
    const val = i > 0 ? line.slice(i + 1).trim().slice(0, 200) : "";
    if (!key || !val) throw Object.assign(new Error(`Specification "${line.slice(0, 40)}" must look like  Key: value`), { http: 400 });
    specs[key] = /^-?\d+(\.\d+)?$/.test(val) ? Number(val) : val;
  }
  return specs;
}
async function syncCatalog(productId, specs) {
  try {
    const [[p]] = await pool.execute(
      `SELECT p.product_id,p.product_name,p.description,p.rating,p.is_active,ct.root_id,ct.root_name,ct.category_name AS subcategory,b.brand_name
         FROM products p JOIN v_category_tree ct ON ct.category_id=p.category_id LEFT JOIN brands b ON b.brand_id=p.brand_id WHERE p.product_id=?`, [productId]);
    if (!p) return false;
    return !!(await mongo.upsertCatalog(p, specs));
  } catch (e) { console.warn("[mongo] catalogue sync failed:", e.message); return false; }
}
const bad = (res, msg) => res.status(400).json({ error: msg });

app.get("/api/admin/catalog-options", requireAdmin, asyncRoute(async (req, res) => {
  const [categories] = await pool.query("SELECT category_id, path FROM v_category_tree WHERE is_leaf=1 ORDER BY path");
  const [brands] = await pool.query("SELECT brand_name FROM brands ORDER BY brand_name");
  const [sellers] = await pool.query("SELECT seller_id, seller_name FROM sellers WHERE status='active' ORDER BY seller_name");
  res.json({ categories, brands: brands.map(b => b.brand_name), sellers });
}));
app.get("/api/admin/products", requireAdmin, asyncRoute(async (req, res) => {
  const q = String(req.query.q || "").trim().slice(0, 80);
  const [rows] = q
    ? await pool.execute("SELECT * FROM v_admin_products WHERE product_name LIKE ? OR brand_name LIKE ? OR category_path LIKE ? ORDER BY product_id DESC LIMIT 100", [`%${q}%`, `%${q}%`, `%${q}%`])
    : await pool.query("SELECT * FROM v_admin_products ORDER BY product_id DESC LIMIT 100");
  res.json(rows);
}));
app.post("/api/admin/products", requireAdmin, asyncRoute(async (req, res) => {
  const b = req.body || {};
  const name = String(b.product_name || "").trim(), category = Number(b.category_id), seller = Number(b.seller_id);
  const price = Number(b.price), qty = Number(b.quantity), sku = String(b.sku || "").trim();
  if (name.length < 3 || name.length > 180) return bad(res, "Product name must be 3–180 characters.");
  if (!Number.isInteger(category) || category < 1) return bad(res, "Choose a category.");
  if (!Number.isInteger(seller) || seller < 1) return bad(res, "Choose a seller.");
  if (!Number.isFinite(price) || price <= 0) return bad(res, "Enter a price greater than 0.");
  if (!Number.isInteger(qty) || qty < 0) return bad(res, "Opening stock must be a whole number, 0 or more.");
  if (!sku) return bad(res, "Enter a SKU.");
  let specs; try { specs = parseSpecs(b.specs); } catch (e) { return bad(res, e.message); }
  const out = await callProc("CALL sp_admin_create_product(?,?,?,?,?,?,?,?,?,?,?,@pid,@lid)",
    [req.session.user.user_id, category, String(b.brand_name || "").slice(0, 100), name, String(b.description || "").slice(0, 2000), String(b.image_url || "").slice(0, 500),
     seller, String(b.variant_name || "").slice(0, 120), sku, roundMoney(price), qty], ["pid", "lid"]);
  const synced = await syncCatalog(Number(out.pid), specs);
  res.status(201).json({ ok: true, product_id: Number(out.pid), listing_id: Number(out.lid), mongo_synced: synced });
}));
app.patch("/api/admin/products/:id", requireAdmin, asyncRoute(async (req, res) => {
  const id = Number(req.params.id), b = req.body || {};
  if (!Number.isInteger(id) || id < 1) return bad(res, "Invalid product id.");
  const has = k => Object.prototype.hasOwnProperty.call(b, k) && b[k] !== undefined && b[k] !== null;
  const name = has("product_name") ? String(b.product_name).trim() : null;
  if (name !== null && (name.length < 3 || name.length > 180)) return bad(res, "Product name must be 3–180 characters.");
  const category = has("category_id") ? Number(b.category_id) : null;
  if (category !== null && (!Number.isInteger(category) || category < 1)) return bad(res, "Choose a valid category.");
  const active = has("is_active") ? (b.is_active === true || b.is_active === 1 ? 1 : 0) : null;
  let specs = null; if (has("specs")) { try { specs = parseSpecs(b.specs); } catch (e) { return bad(res, e.message); } }
  const out = await callProc("CALL sp_admin_update_product(?,?,?,?,?,?,?,?,?,@chg,@carts)",
    [req.session.user.user_id, id, name, has("description") ? String(b.description).slice(0, 2000) : null, has("image_url") ? String(b.image_url).slice(0, 500) : null,
     category, has("brand_name") ? String(b.brand_name).slice(0, 100) : null, active, String(b.reason || "").slice(0, 255)],
    ["chg", "carts"]);
  const synced = await syncCatalog(id, specs);
  res.json({ ok: true, changed: !!Number(out.chg), carts_cleared: Number(out.carts), mongo_synced: synced });
}));
app.get("/api/admin/audit/products", requireAdmin, asyncRoute(async (req, res) => {
  const pid = Number(req.query.product || 0);
  const [rows] = await pool.query(`
    SELECT pa.audit_id, pa.product_id, p.product_name, pa.action, pa.old_values, pa.new_values, u.full_name AS changed_by, pa.change_reason, pa.changed_at
    FROM product_audit pa JOIN products p ON p.product_id=pa.product_id LEFT JOIN users u ON u.user_id=pa.changed_by
    WHERE (? = 0 OR pa.product_id = ?) ORDER BY pa.audit_id DESC LIMIT 100`, [pid, pid]);
  res.json(rows);
}));

// ------------------------------------------------- admin: coupons (create / edit / switch on and off)
const toSqlDate = v => { const m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})/.exec(String(v || "")); return m ? `${m[1]} ${m[2]}:00` : null; };
const optNum = v => (v === "" || v === null || v === undefined) ? null : Number(v);
function couponArgs(b) {
  const value = Number(b.discount_value), min = b.minimum_order === "" || b.minimum_order == null ? 0 : Number(b.minimum_order);
  const max = optNum(b.max_discount), limit = optNum(b.usage_limit), start = toSqlDate(b.starts_at), end = toSqlDate(b.ends_at);
  if (!Number.isFinite(value) || value <= 0) return { error: "Enter a discount value above 0." };
  if (!Number.isFinite(min) || min < 0) return { error: "Minimum order cannot be negative." };
  if (max !== null && (!Number.isFinite(max) || max <= 0)) return { error: "Maximum discount must be above 0, or empty for none." };
  if (limit !== null && (!Number.isInteger(limit) || limit < 1)) return { error: "Usage limit must be a whole number from 1, or empty for unlimited." };
  if (!start || !end) return { error: "Choose a start and an end date." };
  return { value: roundMoney(value), min: roundMoney(min), max: max === null ? null : roundMoney(max), limit, start, end };
}
app.get("/api/admin/coupons", requireAdmin, asyncRoute(async (req, res) => {
  const [rows] = await pool.query("SELECT * FROM v_admin_coupons ORDER BY coupon_id DESC");
  res.json(rows);
}));
app.post("/api/admin/coupons", requireAdmin, asyncRoute(async (req, res) => {
  const b = req.body || {}, code = String(b.code || "").trim(), type = String(b.discount_type || "");
  if (!code) return bad(res, "Enter a coupon code.");
  if (!["percent", "fixed"].includes(type)) return bad(res, "Choose percent or fixed.");
  const a = couponArgs(b); if (a.error) return bad(res, a.error);
  const out = await callProc("CALL sp_admin_create_coupon(?,?,?,?,?,?,?,?,?,@cid)",
    [req.session.user.user_id, code, type, a.value, a.min, a.max, a.start, a.end, a.limit], ["cid"]);
  res.status(201).json({ ok: true, coupon_id: Number(out.cid) });
}));
app.patch("/api/admin/coupons/:id", requireAdmin, asyncRoute(async (req, res) => {
  const id = Number(req.params.id), b = req.body || {};
  if (!Number.isInteger(id) || id < 1) return bad(res, "Invalid coupon id.");
  const a = couponArgs(b); if (a.error) return bad(res, a.error);
  const active = b.is_active === undefined || b.is_active === null ? null : (b.is_active === true || b.is_active === 1 ? 1 : 0);
  const out = await callProc("CALL sp_admin_update_coupon(?,?,?,?,?,?,?,?,?,?,@chg)",
    [req.session.user.user_id, id, a.value, a.min, a.max, a.start, a.end, a.limit, active, String(b.reason || "").slice(0, 255)], ["chg"]);
  res.json({ ok: true, changed: !!Number(out.chg) });
}));
app.get("/api/admin/audit/coupons", requireAdmin, asyncRoute(async (req, res) => {
  const [rows] = await pool.query(`SELECT ca.audit_id, c.code, ca.action, ca.old_values, ca.new_values, u.full_name AS changed_by, ca.change_reason, ca.changed_at
    FROM coupon_audit ca JOIN coupons c ON c.coupon_id=ca.coupon_id LEFT JOIN users u ON u.user_id=ca.changed_by ORDER BY ca.audit_id DESC LIMIT 100`);
  res.json(rows);
}));

app.patch("/api/admin/orders/:id/status", requireAdmin, asyncRoute(async (req, res) => {
  const allowed = ["confirmed", "processing", "shipped", "delivered", "cancelled"];
  const status = String(req.body.status || "");
  if (!allowed.includes(status)) return res.status(400).json({ error: "Invalid order status." });
  // the BEFORE UPDATE trigger enforces the lifecycle state machine; the AFTER UPDATE trigger writes history
  await pool.execute("CALL sp_set_order_status(?,?,?)", [Number(req.params.id), status, req.session.user.user_id]);
  res.json({ ok: true });
}));
app.get("/api/admin/reports/top-products", requireAdmin, asyncRoute(async (req, res) => {
  const [rows] = await pool.query(`
    SELECT product_name, units_sold, gross_sales, sales_rank FROM (
      SELECT oi.product_name_snapshot AS product_name, SUM(oi.quantity) AS units_sold, SUM(oi.line_total) AS gross_sales,
             DENSE_RANK() OVER (ORDER BY SUM(oi.quantity) DESC) AS sales_rank
      FROM order_items oi JOIN orders o ON o.order_id=oi.order_id
      WHERE o.order_status IN ('confirmed','processing','shipped','delivered')
      GROUP BY oi.product_name_snapshot) t WHERE sales_rank <= 10 ORDER BY sales_rank, product_name`);
  res.json(rows);
}));
// Analytics = data warehouse (MySQL star schema, OLAP) + clickstream (MongoDB aggregation)
app.get("/api/admin/analytics", requireAdmin, asyncRoute(async (req, res) => {
  const [monthly] = await pool.query(`
    SELECT d.year_no, d.month_no, d.month_name, COUNT(DISTINCT f.order_id) AS orders, SUM(f.quantity) AS units, ROUND(SUM(f.net_amount)) AS revenue
    FROM fact_sales f JOIN dim_date d ON d.date_key=f.date_key GROUP BY d.year_no,d.month_no,d.month_name ORDER BY d.year_no,d.month_no`);
  const [byCategory] = await pool.query(`
    SELECT COALESCE(p.category_name,'ALL CATEGORIES') AS category, ROUND(SUM(f.net_amount)) AS revenue
    FROM fact_sales f JOIN dim_product p ON p.product_key=f.product_key GROUP BY p.category_name WITH ROLLUP`);
  const trend = (await mongo.trending())?.[0] || null;
  res.json({ monthly, byCategory, clickstream: trend, mongo: mongo.isUp() });
}));
app.post("/api/admin/warehouse/refresh", requireAdmin, asyncRoute(async (req, res) => {
  const out = await callProc("CALL sp_etl_warehouse(@f)", [], ["f"]);
  res.json({ ok: true, facts: Number(out.f) });
}));

// =========================================================================
// DBMS SIMULATOR API  (not traced itself)
// =========================================================================
app.get("/api/sim/clicks", (req, res) => {
  const after = Number(req.query.after || 0);
  const list = tracer.clicksFor(req.simSid, after);
  res.json({ clicks: list, latest: list.length ? list[list.length - 1].seq : after });
});
app.delete("/api/sim/clicks", (req, res) => { tracer.clearClicks(req.simSid); res.json({ ok: true }); });

const WATCH = ["users", "products", "seller_listings", "inventory", "carts", "cart_items", "orders", "order_items", "payments",
  "coupon_redemptions", "wallet_transactions", "order_status_history", "price_history", "inventory_audit", "product_audit", "coupon_audit", "stock_alerts", "reviews", "dbms_trace"];
const STATUS_VARS = ["Com_commit", "Com_rollback", "Innodb_rows_read", "Innodb_rows_inserted", "Innodb_rows_updated", "Innodb_rows_deleted", "Innodb_row_lock_waits", "Questions"];
app.get("/api/sim/state", asyncRoute(async (req, res) => {
  const sql = WATCH.map(t => `SELECT '${t}' AS t, COUNT(*) AS n FROM ${t}`).join(" UNION ALL ");
  const [tables] = await pool.raw.query(sql);
  const [st] = await pool.raw.query(`SHOW GLOBAL STATUS WHERE Variable_name IN (${STATUS_VARS.map(v => `'${v}'`).join(",")})`);
  res.json({
    tables: Object.fromEntries(tables.map(r => [r.t, Number(r.n)])),
    engine: Object.fromEntries(st.map(r => [r.Variable_name, Number(r.Value)])),
    mongo: await mongo.counts(), mongo_up: mongo.isUp()
  });
}));

// ---------------------------------------------------------------- fallbacks
app.use((req, res) => {
  if (req.path.startsWith("/api/")) return res.status(404).json({ error: "API route not found." });
  res.sendFile(path.join(__dirname, "public", "index.html"));
});
app.use((err, req, res, next) => sendDbError(res, err, next));

const port = Number(process.env.PORT || 3000);
mongo.init().then(up => {
  app.listen(port, () => console.log(`RetailDB running at http://localhost:${port}  (MySQL ✔, MongoDB ${up ? "✔" : "✖ offline — shop works, Mongo features empty"})`));
});