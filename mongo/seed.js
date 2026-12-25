// Usage:  node mongo/seed.js            (needs MySQL seeded + MongoDB running)
// Builds: product_catalog (flexible per-category specs) and events (synthetic clickstream).
require("dotenv").config();
const mysql = require("mysql2/promise");
const { MongoClient } = require("mongodb");

const rng = (() => { let s = 20260101; return () => (s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296; })();
const pick = a => a[Math.floor(rng() * a.length)];
const pickN = (a, n) => [...a].sort(() => rng() - 0.5).slice(0, n);

const SPEC = {
  "Electronics": () => ({ ram_gb: pick([4, 6, 8, 12, 16]), storage_gb: pick([64, 128, 256, 512]), battery_mah: pick([3000, 4500, 5000, 6000]), warranty_months: pick([12, 24]), connectivity: pickN(["WiFi 6", "Bluetooth 5.3", "NFC", "USB-C", "5G"], 3) }),
  "Fashion": () => ({ fit: pick(["Regular", "Slim", "Relaxed"]), fabric: pick(["Cotton", "Denim", "Polyester blend", "Linen"]), sizes: pickN(["S", "M", "L", "XL", "XXL"], 4), care: pick(["Machine wash", "Hand wash", "Dry clean"]) }),
  "Home & Kitchen": () => ({ material: pick(["Stainless steel", "Borosilicate glass", "BPA-free plastic", "Cast iron"]), capacity_l: pick([0.5, 1, 1.5, 2, 5]), power_w: pick([null, 500, 800, 1200]), dishwasher_safe: rng() > 0.4 }),
  "Books": () => ({ pages: 120 + Math.floor(rng() * 480), language: pick(["English", "Hindi", "Marathi"]), isbn: "978" + Math.floor(1e9 + rng() * 9e9), format: pick(["Paperback", "Hardcover"]) }),
  "Beauty & Personal Care": () => ({ skin_type: pick(["All", "Dry", "Oily", "Sensitive"]), volume_ml: pick([30, 50, 100, 200]), key_ingredients: pickN(["Vitamin C", "Hyaluronic acid", "Aloe vera", "Niacinamide", "Shea butter"], 2), cruelty_free: rng() > 0.3 }),
  "Sports & Fitness": () => ({ material: pick(["Neoprene", "Rubber", "Nylon", "Aluminium"]), weight_kg: pick([0.4, 1, 2.5, 5]), level: pick(["Beginner", "Intermediate", "Pro"]) }),
  "Toys & Baby": () => ({ age_range: pick(["0-2 yrs", "3-5 yrs", "6-8 yrs", "9+ yrs"]), material: pick(["Wood", "Soft plush", "ABS plastic"]), safety_certified: true, battery_required: rng() > 0.6 }),
  "Grocery & Gourmet": () => ({ weight_g: pick([250, 500, 1000, 2000]), shelf_life_days: pick([90, 180, 365]), vegetarian: true, organic: rng() > 0.6 })
};

(async () => {
  const my = await mysql.createConnection({ host: process.env.DB_HOST || "localhost", port: Number(process.env.DB_PORT || 3306), user: process.env.DB_USER || "root", password: process.env.DB_PASSWORD || "", database: process.env.DB_NAME || "retaildb" });
  const client = new MongoClient(process.env.MONGO_URL || "mongodb://127.0.0.1:27017");
  await client.connect();
  const db = client.db(process.env.MONGO_DB || "retaildb");

  // collections with JSON-Schema validators (document-level integrity)
  for (const n of ["product_catalog", "events"]) await db.collection(n).drop().catch(() => {});
  await db.createCollection("product_catalog", { validator: { $jsonSchema: { bsonType: "object", required: ["_id", "name", "category"], properties: { _id: { bsonType: ["int", "long", "double"] }, name: { bsonType: "string" }, category: { bsonType: "string" }, tags: { bsonType: "array" }, specs: { bsonType: "object" } } } } });
  await db.createCollection("events", { validator: { $jsonSchema: { bsonType: "object", required: ["ts", "type", "sid"], properties: { ts: { bsonType: "date" }, type: { enum: ["view", "search", "add_to_cart", "purchase", "filter"] }, sid: { bsonType: "string" } } } } });

  // category = the ROOT department (spec templates are per department); subcategory = the leaf the product sits in
  const [products] = await my.query(`SELECT p.product_id, p.product_name, p.description, p.rating, ct.root_id AS category_id, ct.root_name AS category_name, ct.category_name AS subcategory, b.brand_name FROM products p JOIN v_category_tree ct ON ct.category_id=p.category_id LEFT JOIN brands b ON b.brand_id=p.brand_id`);
  const docs = products.map(p => ({
    _id: p.product_id, name: p.product_name, name_lc: p.product_name.toLowerCase(), brand_lc: p.brand_name ? p.brand_name.toLowerCase() : null, category: p.category_name, category_id: p.category_id, subcategory: p.subcategory, brand: p.brand_name || null,
    description: p.description || "", rating: Number(p.rating),
    tags: [...new Set([p.category_name.toLowerCase().split(/[ &]+/)[0], ...(p.brand_name ? [p.brand_name.toLowerCase()] : []), ...p.product_name.toLowerCase().split(/\W+/).filter(w => w.length > 3)])],
    specs: (SPEC[p.category_name] || (() => ({})))(),
    highlights: pickN(["Top rated", "Best seller", "Easy returns", "Free delivery", "Eco packaging", "1-year warranty"], 3)
  }));
  await db.collection("product_catalog").insertMany(docs);

  // clickstream: ~900 sessions in the last 14 days, browsing inside one category
  const byCat = {};
  for (const p of products) (byCat[p.category_id] ||= []).push(p);
  const cats = Object.keys(byCat);
  const words = ["headphones", "cotton shirt", "cookware", "novel", "face wash", "yoga mat", "building blocks", "oats", "smartphone", "water bottle", "sneakers", "lamp"];
  const events = [];
  for (let s = 0; s < 900; s++) {
    const sid = "seed-" + s, cat = pick(cats), list = byCat[cat];
    let t = Date.now() - Math.floor(rng() * 14 * 864e5);
    const step = (type, extra = {}) => { t += 3000 + Math.floor(rng() * 40000); events.push({ ts: new Date(t), sid, type, ...extra }); };
    if (rng() > 0.55) step("search", { q: pick(words) });
    const viewed = pickN(list, 3 + Math.floor(rng() * 5));
    for (const p of viewed) {
      step("view", { product_id: p.product_id, category_id: p.category_id });
      if (rng() < 0.22) step("add_to_cart", { product_id: p.product_id, category_id: p.category_id });
    }
    if (rng() < 0.12) step("purchase", { category_id: Number(cat), product_id: viewed[0].product_id });
  }
  await db.collection("events").insertMany(events);
  // ---- wishlists, order receipts, category tree (documents built from MySQL; JSON-Schema validated) ----
  for (const n of ["wishlists", "order_receipts", "categories"]) await db.collection(n).drop().catch(() => {});
  await db.createCollection("wishlists", { validator: { $jsonSchema: { bsonType: "object", required: ["_id", "items"],
    properties: { _id: { bsonType: ["int", "long"] }, items: { bsonType: "array", maxItems: 50, items: { bsonType: "object", required: ["product_id", "name", "added_at"],
      properties: { product_id: { bsonType: ["int", "long"] }, name: { bsonType: "string" }, price_when_added: { bsonType: ["double", "int", "long", "decimal"] }, added_at: { bsonType: "date" } } } } } } } });
  await db.createCollection("order_receipts", { validator: { $jsonSchema: { bsonType: "object", required: ["_id", "user_id", "receipt_no", "items", "totals"],
    properties: { items: { bsonType: "array", minItems: 1 }, totals: { bsonType: "object", required: ["grand_total"], properties: { grand_total: { bsonType: ["double", "int", "long"], minimum: 0 } } } } } } });
  const { buildReceipts } = require("../db/receipt");
  const [orderRows] = await my.query("SELECT order_id FROM orders");
  const receipts = [];
  for (let i = 0; i < orderRows.length; i += 200) receipts.push(...await buildReceipts((sql, p) => my.query(sql, p), orderRows.slice(i, i + 200).map(r => r.order_id)));
  const valid = receipts.filter(r => r.items.length);
  if (valid.length) await db.collection("order_receipts").bulkWrite(valid.map(r => ({ replaceOne: { filter: { _id: r._id }, replacement: r, upsert: true } })), { ordered: false });
  // category hierarchy as a parent-reference tree (query it with $graphLookup, the Mongo twin of the recursive CTE)
  const [catRows] = await my.query("SELECT category_id AS _id, parent_category_id AS parent_id, category_name AS name, depth FROM v_category_tree");
  await db.collection("categories").insertMany(catRows.map(c => ({ ...c, _id: Number(c._id), parent_id: c.parent_id === null ? null : Number(c.parent_id), depth: Number(c.depth) })));
  // a starter wishlist for the demo customer (3 products they have not bought yet)
  const [[demo]] = await my.query("SELECT user_id FROM users WHERE email = 'customer@retaildb.local'");
  if (demo) {
    const pick3 = docs.filter(d => d.rating >= 4).slice(0, 3);
    const [prices] = await my.query("SELECT product_id, MIN(effective_price) AS price FROM v_best_offer WHERE product_id IN (?) GROUP BY product_id", [pick3.map(d => d._id)]);
    await db.collection("wishlists").insertOne({ _id: Number(demo.user_id), created_at: new Date(), updated_at: new Date(),
      items: pick3.map(d => ({ product_id: d._id, name: d.name, price_when_added: Number((prices.find(x => x.product_id === d._id) || {}).price || 0), added_at: new Date() })) });
  }
  await require("../db/mongo").init();   // (re)creates text, TTL and compound indexes
  await client.close(); await my.end();
  console.log(`MongoDB seeded: ${docs.length} catalog documents, ${events.length} events, ${valid.length} order receipts, ${catRows.length} categories`);
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
