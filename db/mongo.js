// =====================================================================
// MongoDB layer.  Why Mongo here (and not just more MySQL tables)?
//   product_catalog  -> every category has DIFFERENT attributes (phone: RAM/storage,
//                       shirt: fit/fabric, book: pages/ISBN). Documents fit that naturally;
//                       in SQL it would be EAV or a wide, mostly-NULL table.
//   events           -> clickstream: very high write rate, no joins, no transactions needed,
//                       expires automatically (TTL index). Perfect for a document store.
// MySQL stays the system of record for money, stock and orders (ACID).
// If MongoDB is down the shop keeps working; Mongo features just return empty.
// =====================================================================
const { MongoClient } = require("mongodb");
const { performance } = require("perf_hooks");
const tracer = require("./tracer");

let client = null, db = null, up = false, lastError = null;
const url = () => process.env.MONGO_URL || "mongodb://127.0.0.1:27017";
const dbName = () => process.env.MONGO_DB || "retaildb";

async function init() {
  try {
    client = new MongoClient(url(), { serverSelectionTimeoutMS: 2500 });
    await client.connect();
    db = client.db(dbName());
    await db.command({ ping: 1 });
    up = true; lastError = null;
    await ensureIndexes();
  } catch (e) { up = false; lastError = e.message; console.warn("[mongo] unavailable:", e.message); }
  return up;
}

async function ensureIndexes() {
  const cat = db.collection("product_catalog"), ev = db.collection("events");
  await cat.createIndex({ name: "text", brand: "text", tags: "text", description: "text" }, { name: "ix_text", weights: { name: 10, brand: 5, tags: 3 } });
  await cat.createIndex({ category: 1, brand: 1 }, { name: "ix_category_brand" });
  await cat.createIndex({ tags: 1 }, { name: "ix_tags" });
  await cat.createIndex({ name_lc: 1 }, { name: "ix_name_lc" });
  await cat.createIndex({ brand_lc: 1 }, { name: "ix_brand_lc" });
  await ev.createIndex({ ts: 1 }, { name: "ix_ttl_30d", expireAfterSeconds: 60 * 60 * 24 * 30 });
  await ev.createIndex({ type: 1, product_id: 1, ts: -1 }, { name: "ix_type_product_ts" });
  await ev.createIndex({ sid: 1, ts: 1 }, { name: "ix_sid_ts" });
  // wishlists: _id = user_id (one document per user); multikey index on the embedded array
  await db.collection("wishlists").createIndex({ "items.product_id": 1 }, { name: "ix_items_product" });
  // order_receipts: _id = order_id; compound index for "my receipts, newest first"; multikey for "who bought product X"
  const rc = db.collection("order_receipts");
  await rc.createIndex({ user_id: 1, created_at: -1 }, { name: "ix_user_created" });
  await rc.createIndex({ "items.name": 1 }, { name: "ix_items_name" });
  // partial index: only big orders (>= 15000) are indexed, so the index is small; it serves queries whose range lies inside that filter
  await rc.createIndex({ "totals.grand_total": 1 }, { name: "ix_big_orders_partial", partialFilterExpression: { "totals.grand_total": { $gte: 15000 } } });
  await db.collection("categories").createIndex({ parent_id: 1 }, { name: "ix_parent" });
}

function planSummary(explain) {
  try {
    const q = explain.queryPlanner?.winningPlan || explain.stages?.[0]?.$cursor?.queryPlanner?.winningPlan;
    const chain = [];
    let node = q;
    while (node) { chain.push(node.stage + (node.indexName ? `(${node.indexName})` : "")); node = node.inputStage || node.inputStages?.[0]; }
    return chain.reverse().join(" → ");
  } catch (_) { return null; }
}

function countOf(r) {
  if (Array.isArray(r)) return r.length;
  if (r == null) return 0;
  return r.insertedCount ?? r.modifiedCount ?? r.upsertedCount ?? r.deletedCount ?? (typeof r === "number" ? r : 1);
}

// op(): run one Mongo operation, trace it, never throw into the shop.
async function op(coll, name, detail, fn, { explain } = {}) {
  if (!up) return null;
  const t0 = performance.now();
  try {
    const c = db.collection(coll);
    const result = await fn(c);
    const step = { coll, op: name, detail: JSON.stringify(detail).slice(0, 400), ms: Math.round((performance.now() - t0) * 100) / 100, n: countOf(result), error: null };
    if (explain) { try { step.plan = planSummary(await explain(c)); } catch (_) {} }
    tracer.addMongoStep(step);
    return result;
  } catch (e) {
    tracer.addMongoStep({ coll, op: name, detail: JSON.stringify(detail).slice(0, 400), ms: Math.round((performance.now() - t0) * 100) / 100, n: 0, error: e.message });
    return null;
  }
}

const api = {
  init,
  isUp: () => up,
  lastError: () => lastError,
  db: () => db,
  op,

  logEvent(ev) {
    return op("events", "insertOne", { type: ev.type, product_id: ev.product_id, q: ev.q },
      c => c.insertOne({ ts: new Date(), ...ev }));
  },
  getSpecs(productId) {
    const filter = { _id: productId };
    return op("product_catalog", "findOne", filter, c => c.findOne(filter));
  },
  // Admin catalogue sync: MySQL is the system of record, this keeps the MongoDB search/specs copy aligned.
  // $set refreshes the fields MySQL owns; $setOnInsert gives a new document its flexible parts.
  // Specs are only overwritten when the admin supplied them (specs === null keeps what is stored).
  upsertCatalog(p, specs) {
    const brand = p.brand_name || null;
    const set = {
      name: p.product_name, name_lc: p.product_name.toLowerCase(), brand, brand_lc: brand ? brand.toLowerCase() : null,
      category: p.root_name, category_id: p.root_id, subcategory: p.subcategory, description: p.description || "",
      rating: Number(p.rating), active: !!p.is_active,
      tags: [...new Set([p.root_name.toLowerCase().split(/[ &]+/)[0], ...(brand ? [brand.toLowerCase()] : []), ...p.product_name.toLowerCase().split(/\W+/).filter(w => w.length > 3)])]
    };
    if (specs) set.specs = specs;
    const update = { $set: set, $setOnInsert: { highlights: [] } };
    if (!specs) update.$setOnInsert.specs = {};
    return op("product_catalog", "updateOne(upsert)", { _id: p.product_id, fields: Object.keys(set).join(",") },
      c => c.updateOne({ _id: p.product_id }, update, { upsert: true }));
  },
  suggest(prefix) {
    // lowercase fields + anchored, case-sensitive regex => the optimizer can use an index range scan
    const rx = new RegExp("^" + prefix.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    const filter = { active: { $ne: false }, $or: [{ name_lc: rx }, { brand_lc: rx }, { tags: rx }] };
    return op("product_catalog", "find", filter, c => c.find(filter).project({ name: 1, category: 1 }).limit(6).toArray(),
      { explain: c => c.find(filter).limit(6).explain("queryPlanner") });
  },
  textSearch(q) {
    const filter = { $text: { $search: q }, active: { $ne: false } };
    return op("product_catalog", "find($text)", filter,
      c => c.find(filter, { projection: { score: { $meta: "textScore" }, name: 1 } }).sort({ score: { $meta: "textScore" } }).limit(10).toArray(),
      { explain: c => c.find(filter).explain("queryPlanner") });
  },
  alsoViewed(productId) {
    const pipeline = [
      { $match: { type: "view", product_id: productId } },
      { $group: { _id: "$sid" } },
      { $lookup: { from: "events", localField: "_id", foreignField: "sid", as: "e" } },
      { $unwind: "$e" },
      { $match: { "e.type": "view", "e.product_id": { $ne: productId } } },
      { $group: { _id: "$e.product_id", sessions: { $addToSet: "$_id" } } },
      { $project: { sessions: { $size: "$sessions" } } },
      { $sort: { sessions: -1, _id: 1 } }, { $limit: 6 }
    ];
    return op("events", "aggregate", { pipeline: "match→group→$lookup→unwind→group→sort" }, c => c.aggregate(pipeline).toArray());
  },
  trending() {
    const since = new Date(Date.now() - 1000 * 60 * 60 * 24 * 30);
    const pipeline = [
      { $match: { ts: { $gte: since } } },
      { $facet: {
          topViewed:   [ { $match: { type: "view" } }, { $group: { _id: "$product_id", views: { $sum: 1 } } }, { $sort: { views: -1 } }, { $limit: 8 } ],
          topSearches: [ { $match: { type: "search", q: { $ne: null } } }, { $group: { _id: { $toLower: "$q" }, n: { $sum: 1 } } }, { $sort: { n: -1 } }, { $limit: 8 } ],
          funnel:      [ { $group: { _id: "$type", n: { $sum: 1 } } } ]
      } }
    ];
    return op("events", "aggregate($facet)", { pipeline: "match(ts) → facet[topViewed, topSearches, funnel]" }, c => c.aggregate(pipeline).toArray());
  },
  hourly() {
    const pipeline = [
      { $group: { _id: { $hour: "$ts" }, events: { $sum: 1 } } }, { $sort: { _id: 1 } }
    ];
    return op("events", "aggregate", { pipeline: "group by hour" }, c => c.aggregate(pipeline).toArray());
  },
  // ---------------- wishlists: ONE document per user, items embedded as an array ----------------
  wishlistGet(userId) {
    const filter = { _id: userId };
    return op("wishlists", "findOne", filter, c => c.findOne(filter));
  },
  async wishlistAdd(userId, item) {
    // Pipeline-style update (MongoDB 4.2+): one ATOMIC statement that appends the item only if its product_id is not
    // already in the array, keeps at most 50 items, and creates the user's document on first use (upsert).
    const has = { $in: [item.product_id, { $ifNull: ["$items.product_id", []] }] };
    const update = [{ $set: {
      items: { $cond: [has, { $ifNull: ["$items", []] }, { $slice: [{ $concatArrays: [{ $ifNull: ["$items", []] }, [item]] }, -50] }] },
      updated_at: { $cond: [has, "$updated_at", "$$NOW"] },
      created_at: { $ifNull: ["$created_at", "$$NOW"] } } }];
    const r = await op("wishlists", "updateOne(pipeline, upsert)", { _id: userId, update: "append if absent, cap 50" }, c => c.updateOne({ _id: userId }, update, { upsert: true }));
    return !!r && (r.upsertedCount > 0 || r.modifiedCount > 0);   // false => already in the wishlist
  },
  wishlistRemove(userId, productId) {
    const filter = { _id: userId }, update = { $pull: { items: { product_id: productId } }, $set: { updated_at: new Date() } };
    return op("wishlists", "updateOne($pull)", { filter, update }, c => c.updateOne(filter, update));
  },
  // ---------------- receipts ----------------
  saveReceipt(doc) {
    return op("order_receipts", "replaceOne(upsert)", { _id: doc._id }, c => c.replaceOne({ _id: doc._id }, doc, { upsert: true }));
  },
  getReceipt(orderId) {
    const filter = { _id: orderId };
    return op("order_receipts", "findOne", filter, c => c.findOne(filter));
  },
  insights() {
    return op("order_receipts", "aggregate($facet)", { pipeline: "payment mix · top products · size buckets" }, c => c.aggregate([
      { $match: { status: { $ne: "cancelled" } } },
      { $facet: {
          paymentMix: [ { $group: { _id: "$payment.method", orders: { $sum: 1 }, revenue: { $sum: "$totals.grand_total" } } }, { $sort: { revenue: -1 } } ],
          topProducts: [ { $unwind: "$items" }, { $group: { _id: "$items.name", units: { $sum: "$items.qty" }, revenue: { $sum: "$items.line_total" } } }, { $sort: { units: -1 } }, { $limit: 5 } ],
          tiers: [ { $group: { _id: "$customer.tier_at_purchase", orders: { $sum: 1 }, avgOrder: { $avg: "$totals.grand_total" } } }, { $sort: { avgOrder: -1 } } ],
          sizes: [ { $bucket: { groupBy: "$totals.grand_total", boundaries: [0, 1000, 5000, 15000, 50000, 1e9], default: "other", output: { orders: { $sum: 1 } } } } ]
      } } ]).toArray());
  },
  mostWishlisted() {
    return op("wishlists", "aggregate", { pipeline: "unwind → group → sort" }, c => c.aggregate([
      { $unwind: "$items" }, { $group: { _id: "$items.product_id", name: { $first: "$items.name" }, wishers: { $sum: 1 } } }, { $sort: { wishers: -1, _id: 1 } }, { $limit: 5 } ]).toArray());
  },
  async counts() {
    if (!up) return null;
    const out = {};
    for (const n of ["product_catalog", "events", "wishlists", "order_receipts", "categories"]) out[n] = await db.collection(n).estimatedDocumentCount();
    return out;
  }
};
module.exports = api;
