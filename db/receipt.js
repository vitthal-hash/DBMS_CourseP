// Builds ONE self-contained receipt document per order from MySQL rows.
// Why a document? A receipt is read as a whole, never joined or updated, and must stay
// exactly as it was issued even if prices, names or addresses change later (an "aggregate" in DDD terms).
// `q` is any function (sql, params) => Promise<[rows]>  (pool.query or connection.query).
async function buildReceipts(q, orderIds) {
  if (!orderIds.length) return [];
  const [orders] = await q(
    `SELECT o.order_id, o.user_id, o.order_status, o.subtotal, o.discount_total, o.grand_total, o.coupon_code, o.created_at,
            u.full_name, fn_mask_email(u.email) AS email_masked, fn_loyalty_tier(o.user_id) AS tier,
            a.address_line, a.city, a.state, a.postal_code,
            p.payment_method, p.payment_status, p.reference_code
       FROM orders o JOIN users u ON u.user_id = o.user_id
       LEFT JOIN addresses a ON a.address_id = o.address_id
       LEFT JOIN payments p ON p.order_id = o.order_id
      WHERE o.order_id IN (?)`, [orderIds]);
  const [items] = await q(
    "SELECT order_id, product_name_snapshot, variant_snapshot, unit_price, quantity, discount_amount, line_total FROM order_items WHERE order_id IN (?) ORDER BY order_item_id", [orderIds]);
  const byOrder = new Map();
  for (const i of items) (byOrder.get(i.order_id) || byOrder.set(i.order_id, []).get(i.order_id)).push({
    name: i.product_name_snapshot, variant: i.variant_snapshot, unit_price: Number(i.unit_price), qty: i.quantity,
    discount: Number(i.discount_amount), line_total: Number(i.line_total) });
  return orders.map(o => ({
    _id: o.order_id, order_id: o.order_id, user_id: o.user_id, receipt_no: "RCP-" + String(o.order_id).padStart(6, "0"),
    status: o.order_status, created_at: new Date(o.created_at), issued_at: new Date(),
    customer: { name: o.full_name, email_masked: o.email_masked, tier_at_purchase: o.tier },
    address: o.address_line ? { line: o.address_line, city: o.city, state: o.state, postal_code: o.postal_code } : null,
    items: byOrder.get(o.order_id) || [],
    totals: { subtotal: Number(o.subtotal), discount: Number(o.discount_total), grand_total: Number(o.grand_total), coupon: o.coupon_code || null },
    payment: { method: o.payment_method || null, status: o.payment_status || null, reference: o.reference_code || null }
  }));
}
module.exports = { buildReceipts };
