const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const state = { q: "", category: "", brand: "", min: "", max: "", rating: "0", sort: "recommended", page: 1, products: [], user: null, cart: [], routeMode: "home", categories: [] };
let toastTimer;

/* DBMS simulator lives in simulator.js */


async function api(url, options = {}) {
  const response = await fetch(url, {
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", ...(window.simLabel ? { "X-Click-Label": encodeURIComponent(window.simLabel()) } : {}), ...(options.headers || {}) },
    ...options
  });
  const data = response.status === 204 ? {} : await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || "Something went wrong.");
  return data;
}
function money(value) { return new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 0 }).format(Number(value || 0)); }
function escapeHtml(value) { return String(value ?? "").replace(/[&<>"']/g, ch => ({ "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;" }[ch])); }
function showToast(message) {
  const el = $("#toast"); el.textContent = message; el.classList.add("show");
  clearTimeout(toastTimer); toastTimer = setTimeout(() => el.classList.remove("show"), 2600);
}
function openModal(html) { $("#modal-content").innerHTML = html; $("#modal-backdrop").classList.remove("hidden"); }
function closeModal() { $("#modal-backdrop").classList.add("hidden"); $("#modal-content").innerHTML = ""; }
$("#modal-close").addEventListener("click", closeModal);
$("#modal-backdrop").addEventListener("click", e => { if (e.target.id === "modal-backdrop") closeModal(); });
document.addEventListener("keydown", e => { if (e.key === "Escape") closeModal(); });
async function refreshUser() {
  const result = await api("/api/me"); state.user = result.user;
  window.simOnUser && simOnUser();
  $("#account-label").textContent = state.user ? state.user.full_name.split(" ")[0] : "Login";
  $("#account-button").title = state.user ? `Signed in as ${state.user.email}` : "Login";
  // make it obvious which tab is which when admin and customer are shown side by side
  const isAdmin = state.user?.role === "admin";
  if (state.user) $("#account-label").textContent = (isAdmin ? "Admin · " : "") + state.user.full_name.split(" ")[0];
  document.body.dataset.role = state.user ? state.user.role : "guest";
  document.title = state.user ? `${isAdmin ? "[ADMIN]" : "[USER]"} ${state.user.full_name.split(" ")[0]} — RetailDB` : "RetailDB — Online Shopping";
  $("#logout-button").classList.toggle("hidden", !state.user);
  if (state.user && state.user.role !== "admin") await refreshCartCount();
  else { state.cart = []; $("#cart-count").textContent = "0"; }
}
async function refreshCartCount() {
  if (!state.user) return;
  try { state.cart = await api("/api/cart"); $("#cart-count").textContent = state.cart.reduce((sum, item) => sum + Number(item.quantity), 0); }
  catch { $("#cart-count").textContent = "0"; }
}
function authModal(mode = "login") {
  const isRegister = mode === "register";
  openModal(`<span class="eyebrow">WELCOME TO RETAILDB</span><h2 id="modal-title">${isRegister ? "Create your account" : "Good to see you again."}</h2><p>${isRegister ? "A few details and you're ready to discover." : "Sign in to manage your cart and orders."}</p>
    <form id="auth-form" class="form-stack">
      ${isRegister ? `<label>Full name<input name="name" required minlength="2" placeholder="Your name"></label>` : ""}
      <label>Email address<input type="email" name="email" required placeholder="you@example.com"></label>
      <label>Password<input type="password" name="password" required minlength="${isRegister ? 8 : 1}" placeholder="${isRegister ? "At least 8 characters" : "Your password"}"></label>
      <button class="primary-button" type="submit">${isRegister ? "Create account" : "Sign in"} ↗</button>
    </form><div class="form-switch">${isRegister ? "Already have an account?" : "New to RetailDB?"}<button class="text-button" id="auth-switch">${isRegister ? "Sign in" : "Create an account"}</button></div>
    <p class="demo-hint">Demo admin: admin@retaildb.local · password: Demo123! (if using a valid seeded password)</p>`);
  $("#auth-switch").addEventListener("click", () => authModal(isRegister ? "login" : "register"));
  $("#auth-form").addEventListener("submit", async e => {
    e.preventDefault(); const form = new FormData(e.currentTarget);
    const payload = Object.fromEntries(form.entries());
    try {
      const result = await api(`/api/auth/${isRegister ? "register" : "login"}`, { method: "POST", body: JSON.stringify(payload) });
      state.user = result.user; closeModal(); await refreshUser(); await renderRoute(); showToast(`Welcome${state.user.full_name ? ", " + state.user.full_name.split(" ")[0] : ""}!`);
    } catch (error) { showToast(error.message); }
  });
}
async function addToCart(listingId) {
  if (!state.user) { authModal("login"); showToast("Sign in to add items to your cart."); return; }
  try { await api("/api/cart/items", { method: "POST", body: JSON.stringify({ listing_id: Number(listingId), quantity: 1 }) }); await refreshCartCount(); showToast("Added to your cart."); }
  catch (error) { showToast(error.message); }
}
async function showCart() {
  if (!state.user) return authModal("login");
  try {
    const items = await api("/api/cart"); state.cart = items;
    const total = items.reduce((sum, item) => sum + Number(item.effective_price) * Number(item.quantity), 0);
    openModal(`<span class="eyebrow">YOUR SELECTION</span><h2 id="modal-title">Shopping cart</h2><p>Review your items before checkout. Prices are revalidated when you place an order.</p>
      ${items.length ? `<div class="modal-list">${items.map(item => `<div class="cart-row"><div><strong>${escapeHtml(item.product_name)}</strong><small>${escapeHtml(item.variant_name)} · ${money(item.effective_price)} each${Number(item.effective_price) < Number(item.price) ? ` <del>${money(item.price)}</del>` : ""}</small><button data-remove="${item.cart_item_id}">Remove</button></div><div><input type="number" min="1" max="20" value="${item.quantity}" data-quantity="${item.cart_item_id}" aria-label="Quantity"><p><b>${money(item.effective_price * item.quantity)}</b></p></div></div>`).join("")}</div>
      <div class="cart-total"><span>Subtotal (estimate)</span><span>${money(total)}</span></div><button class="primary-button" id="go-checkout">Continue to checkout ↗</button>` : `<div class="empty-state">Your cart is empty. Find something you love.</div>`}`);
    $$("[data-remove]").forEach(btn => btn.addEventListener("click", async () => { await api(`/api/cart/items/${btn.dataset.remove}`, { method: "DELETE" }); showCart(); await refreshCartCount(); }));
    $$("[data-quantity]").forEach(input => input.addEventListener("change", async () => { try { await api(`/api/cart/items/${input.dataset.quantity}`, { method: "PATCH", body: JSON.stringify({ quantity: Number(input.value) }) }); showCart(); await refreshCartCount(); } catch (e) { showToast(e.message); } }));
    if ($("#go-checkout")) $("#go-checkout").addEventListener("click", showCheckout);
  } catch (error) { showToast(error.message); }
}
async function showCheckout() {
  try {
    const [addresses, items] = await Promise.all([api("/api/addresses"), api("/api/cart")]);
    if (!items.length) { showToast("Your cart is empty."); return; }
    openModal(`<span class="eyebrow">ALMOST THERE</span><h2 id="modal-title">Checkout</h2><p>Demo checkout uses simulated payment. No real payment is collected.</p>
      ${addresses.length ? "" : `<p>Add a delivery address to continue.</p>`}
      <form id="address-form" class="form-stack ${addresses.length ? "hidden" : ""}">
        <label>Address line<input name="address_line" required placeholder="House, street, area"></label>
        <label>City<input name="city" required value="Pune"></label><label>State<input name="state" required value="Maharashtra"></label><label>Postal code<input name="postal_code" required value="411001"></label>
        <button class="secondary-button" type="submit">Save address</button>
      </form>
      <form id="checkout-form" class="form-stack">
        <label>Delivery address<select name="address_id" required>${addresses.map(a => `<option value="${a.address_id}">${escapeHtml(a.label)} — ${escapeHtml(a.address_line)}, ${escapeHtml(a.city)}</option>`).join("")}</select></label>
        <label>Coupon code (optional)<input name="coupon_code" placeholder="WELCOME10"></label>
        <label>Payment method<select name="payment_method"><option value="simulated_card">Simulated card payment</option><option value="upi_demo">Demo UPI payment</option><option value="wallet_demo">RetailDB demo wallet</option><option value="cash_on_delivery">Cash on delivery (demo)</option></select></label>
        <label class="radio-line"><input type="checkbox" name="simulate_failure"> Simulate a failed payment (for DBMS demo)</label>
        <button class="primary-button" type="submit">Place demo order ↗</button>
      </form>`);
    if (!addresses.length) $("#checkout-form").classList.add("hidden");
    $("#address-form").addEventListener("submit", async e => {
      e.preventDefault(); const payload = Object.fromEntries(new FormData(e.currentTarget).entries());
      try { await api("/api/addresses", { method: "POST", body: JSON.stringify(payload) }); showCheckout(); } catch (err) { showToast(err.message); }
    });
    $("#checkout-form").addEventListener("submit", async e => {
      e.preventDefault(); const fd = new FormData(e.currentTarget);
      const payload = Object.fromEntries(fd.entries()); payload.simulate_failure = fd.has("simulate_failure");
      try {
        const result = await api("/api/checkout", { method: "POST", body: JSON.stringify(payload) });
        closeModal(); await refreshCartCount(); showToast(`Order #${result.order_id} placed · ${money(result.total)}`);
        setTimeout(showOrders, 500);
      } catch (error) { showToast(error.message); }
    });
  } catch (error) { showToast(error.message); }
}
async function showOrders() {
  if (!state.user) return authModal("login");
  try {
    const orders = await api("/api/orders");
    openModal(`<span class="eyebrow">YOUR ACCOUNT</span><h2 id="modal-title">Your orders</h2><p>Orders and payment statuses from your RetailDB account.</p>
      ${orders.length ? `<div class="modal-list">${orders.map(o => `<div class="modal-row"><span><b>Order #${o.order_id}</b><br><small>${new Date(o.created_at).toLocaleString("en-IN")} · ${escapeHtml(o.order_status)}</small><br><small>Payment: ${escapeHtml(o.payment_status || "not recorded")}</small></span><span><b>${money(o.grand_total)}</b><br><button class="small-btn" data-order-items="${o.order_id}">View items</button><button class="small-btn" data-order-track="${o.order_id}">Track status</button><button class="small-btn" data-order-receipt="${o.order_id}">Receipt</button>${["confirmed","processing"].includes(o.order_status) ? `<button class="small-btn" data-order-cancel="${o.order_id}">Cancel &amp; refund</button>` : ""}</span></div>`).join("")}</div>` : `<div class="empty-state">No orders yet. Your next good find is waiting.</div>`}`);
    $$("[data-order-items]").forEach(btn => btn.addEventListener("click", async () => {
      try { const items = await api(`/api/orders/${btn.dataset.orderItems}/items`); openModal(`<h2>Order #${btn.dataset.orderItems}</h2><div class="modal-list">${items.map(i => `<div class="modal-row"><span>${escapeHtml(i.product_name_snapshot)}<br><small>${escapeHtml(i.variant_snapshot)} · Qty ${i.quantity}${i.returned_qty ? ` · ${i.returned_qty} returned` : ""}</small></span><span><b>${money(i.line_total)}</b>${i.returnable ? `<br><button class="small-btn" data-return-item="${i.order_item_id}" data-max="${i.quantity - i.returned_qty}">Return</button>` : ""}</span></div>`).join("")}</div>`);
        $$("[data-return-item]").forEach(b => b.addEventListener("click", async () => {
          const qty = prompt(`How many to return? (max ${b.dataset.max})`, "1"); if (qty === null) return;
          const reason = prompt("Reason for return:", "Not as expected") || "";
          try { await api("/api/returns", { method: "POST", body: JSON.stringify({ order_item_id: Number(b.dataset.returnItem), quantity: Number(qty), reason }) }); showToast("Return requested. An admin will review it."); showOrders(); }
          catch (e) { showToast(e.message); }
        }));
      } catch (e) { showToast(e.message); }
    }));
    $$('[data-order-cancel]').forEach(btn => btn.addEventListener('click', async () => {
      if (!confirm(`Cancel order #${btn.dataset.orderCancel}? Stock is returned and any payment is refunded to your wallet.`)) return;
      try { const r = await api(`/api/orders/${btn.dataset.orderCancel}/cancel`, { method: 'POST' }); showToast(r.refund ? `Order cancelled. ${money(r.refund)} refunded to wallet.` : 'Order cancelled.'); showOrders(); }
      catch (e) { showToast(e.message); }
    }));
    $$('[data-order-receipt]').forEach(btn => btn.addEventListener('click', async () => {
      try {
        const r = await api(`/api/orders/${btn.dataset.orderReceipt}/receipt`);
        openModal(`<span class="eyebrow">RECEIPT · STORED IN MONGODB</span><h2 id="modal-title">${escapeHtml(r.receipt_no)}</h2>
          <p>${escapeHtml(r.customer.name)} · tier at purchase: <b>${escapeHtml(r.customer.tier_at_purchase)}</b><br><small>${r.address ? escapeHtml(`${r.address.line}, ${r.address.city}, ${r.address.state} ${r.address.postal_code}`) : "No address on file"}</small></p>
          <div class="modal-list">${r.items.map(i => `<div class="modal-row"><span>${escapeHtml(i.name)}<br><small>${escapeHtml(i.variant)} · ${money(i.unit_price)} × ${i.qty}</small></span><b>${money(i.line_total)}</b></div>`).join("")}</div>
          <p><b>Total ${money(r.totals.grand_total)}</b>${r.totals.discount ? ` <small>(discount ${money(r.totals.discount)})</small>` : ""}<br><small>Paid by ${escapeHtml(r.payment.method || "n/a")} · ${escapeHtml(r.payment.status || "")} · ref ${escapeHtml(r.payment.reference || "-")}</small><br><small>Order status now (MySQL): <b>${escapeHtml(r.status_now)}</b>. The receipt itself is an immutable snapshot of what was issued.</small></p>`);
      } catch (e) { showToast(e.message); }
    }));
    $$('[data-order-track]').forEach(btn => btn.addEventListener('click', async () => {
      try { const t = await api(`/api/orders/${btn.dataset.orderTrack}/tracking`); const steps = t.history.length ? t.history.map(x => `<div class="modal-row"><span><b>${escapeHtml(x.new_status)}</b><br><small>${new Date(x.created_at).toLocaleString('en-IN')} · ${escapeHtml(x.note || '')}</small></span><small>${escapeHtml(x.old_status || 'order created')} → ${escapeHtml(x.new_status)}</small></div>`).join('') : `<p class="empty-state">No status transitions recorded yet. Current status: ${escapeHtml(t.order.order_status)}.</p>`; openModal(`<span class="eyebrow">ORDER TRACKING</span><h2 id="modal-title">Order #${t.order.order_id}</h2><p>Current status: <b>${escapeHtml(t.order.order_status)}</b></p><div class="modal-list">${steps}</div>`); } catch(e) { showToast(e.message); }
    }));
  } catch (error) { showToast(error.message); }
}
async function showWallet() {
  if (!state.user) return authModal('login');
  try { const w = await api('/api/wallet'); openModal(`<span class="eyebrow">YOUR MONEY · DEMO ONLY</span><h2 id="modal-title">RetailDB Wallet</h2><div class="wallet-balance"><small>Available balance</small><strong>${money(w.account.balance)}</strong><p>Simulated wallet. No real money is added or charged. Loyalty tier: <b>${escapeHtml(w.loyalty_tier || "Bronze")}</b> <small>(computed by fn_loyalty_tier)</small></p></div><form id="wallet-topup-form" class="form-stack"><label>Add demo funds (₹1–₹50,000)<input name="amount" type="number" min="1" max="50000" step="1" required placeholder="e.g. 1000"></label><button class="primary-button" type="submit">Add demo funds</button></form><form id="wallet-transfer-form" class="form-stack"><label>Send to another user (email)<input name="to_email" type="email" required placeholder="shopper1@retaildb.local"></label><label>Amount (₹1–₹50,000)<input name="amount" type="number" min="1" max="50000" step="1" required></label><button class="primary-button" type="submit">Transfer (sp_wallet_transfer)</button></form><h3>Wallet ledger</h3>${w.transactions.length ? `<div class="modal-list">${w.transactions.map(t => `<div class="modal-row"><span><b>${escapeHtml(t.transaction_type.toUpperCase())} · ${money(t.amount)}</b><br><small>${escapeHtml(t.note || t.reference_type)} · ${new Date(t.created_at).toLocaleString('en-IN')}</small></span><b>Balance ${money(t.balance_after)}</b></div>`).join('')}</div>` : '<p class="empty-state">No wallet transactions yet.</p>'}`); $('#wallet-transfer-form').addEventListener('submit', async e => { e.preventDefault(); const f = new FormData(e.currentTarget); try { const r = await api('/api/wallet/transfer',{method:'POST',body:JSON.stringify({to_email:f.get('to_email'),amount:Number(f.get('amount'))})}); showToast(`Transferred. New balance ${money(r.balance)}`); showWallet(); } catch(err) { showToast(err.message); } }); $('#wallet-topup-form').addEventListener('submit', async e => { e.preventDefault(); const amount = Number(new FormData(e.currentTarget).get('amount')); try { const r = await api('/api/wallet/top-up',{method:'POST',body:JSON.stringify({amount})}); showToast(`Demo wallet topped up. Balance ${money(r.balance)}`); showWallet(); } catch(err) { showToast(err.message); } }); } catch(e) { showToast(e.message); }
}
/* ---------------- Admin: product catalogue (add / edit / hide) ---------------- */
const AP_FIELD_LABELS = { name: "Name", description: "Description", image_url: "Image URL", category_id: "Category", brand_id: "Brand", is_active: "Visible" };
function apDiff(oldV, newV) {
  if (!oldV) return `<small>Created as “${escapeHtml(newV.name)}”</small>`;
  const out = Object.keys(AP_FIELD_LABELS).filter(k => String(oldV[k] ?? "") !== String(newV[k] ?? "")).map(k => {
    const f = v => k === "is_active" ? (v ? "yes" : "no") : String(v ?? "—").slice(0, 60);
    return `<div><small>${AP_FIELD_LABELS[k]}:</small> ${escapeHtml(f(oldV[k]))} → <b>${escapeHtml(f(newV[k]))}</b></div>`;
  });
  return out.join("") || "<small>No visible change</small>";
}
async function renderProductAudit(panel, productId = 0) {
  panel.innerHTML = "Loading…";
  try {
    const rows = await api(`/api/admin/audit/products${productId ? `?product=${productId}` : ""}`);
    panel.innerHTML = `<p style="font-size:12px;color:#666">Written by the <code>trg_products_ai</code> / <code>trg_products_au</code> triggers: every catalogue change keeps its OLD and NEW values as JSON.${productId ? ` <button class="small-btn" id="pa-back">Back to products</button>` : ""}</p>` +
      (rows.length ? `<table class="admin-table"><thead><tr><th>Product</th><th>Action</th><th>Change</th><th>By</th><th>When</th></tr></thead><tbody>${rows.map(r => `<tr><td>${escapeHtml(r.product_name)}</td><td>${escapeHtml(r.action)}<br><small>${escapeHtml(r.change_reason)}</small></td><td>${apDiff(r.old_values, r.new_values)}</td><td>${escapeHtml(r.changed_by || "System")}</td><td>${new Date(r.changed_at).toLocaleString("en-IN")}</td></tr>`).join("")}</tbody></table>` : `<div class="empty-state">No catalogue changes yet. Add or edit a product to create one.</div>`);
    const back = $("#pa-back", panel); if (back) back.addEventListener("click", () => renderAdminProducts(panel));
  } catch (e) { panel.innerHTML = `<p>${escapeHtml(e.message)}</p>`; }
}
async function renderAdminProducts(panel, q = "") {
  panel.innerHTML = `<p style="font-size:12px;color:#666">Add runs <code>sp_admin_create_product</code> (brand, product, variant, listing and stock saved in ONE transaction). Edit runs <code>sp_admin_update_product</code> (row lock + audit trigger). Products are hidden, never deleted, so past orders keep their history.</p>
    <div class="admin-toolbar"><input id="ap-q" type="search" placeholder="Search name, brand or category" value="${escapeHtml(q)}"><button class="small-btn" id="ap-go">Search</button><button class="small-btn solid" id="ap-add">Add product</button></div><div id="ap-body">Loading…</div>`;
  const reload = (query = q) => renderAdminProducts(panel, query);   // default = the search this list was opened with (the box is gone while a form is open)
  const search = () => reload($("#ap-q", panel).value.trim());
  $("#ap-go", panel).addEventListener("click", search);
  $("#ap-q", panel).addEventListener("keydown", e => { if (e.key === "Enter") search(); });
  $("#ap-add", panel).addEventListener("click", () => showProductForm(panel, null, () => reload("")));
  try {
    const rows = await api(`/api/admin/products${q ? `?q=${encodeURIComponent(q)}` : ""}`);
    const byId = new Map(rows.map(r => [r.product_id, r]));
    $("#ap-body", panel).innerHTML = rows.length ? `<table class="admin-table"><thead><tr><th>Product</th><th>Status</th><th>From</th><th>Stock</th><th>Action</th></tr></thead><tbody>${rows.map(r => `<tr${r.is_active ? "" : ' class="row-muted"'}><td>${escapeHtml(r.product_name)}<br><small>${escapeHtml(r.brand_name || "No brand")} · ${escapeHtml(r.category_path)}</small></td><td>${r.is_active ? "Visible" : "Hidden"}</td><td>${r.listing_count ? money(r.min_price) : "—"}<br><small>${r.listing_count} listing(s)</small></td><td>${r.available_stock}</td><td><button class="small-btn" data-ap-edit="${r.product_id}">Edit</button> <button class="small-btn" data-ap-toggle="${r.product_id}">${r.is_active ? "Hide" : "Show"}</button> <button class="small-btn" data-ap-hist="${r.product_id}">History</button></td></tr>`).join("")}</tbody></table>${rows.length === 100 ? "<small>Showing the latest 100. Use search to narrow down.</small>" : ""}` : `<div class="empty-state">No products match. Try another search or add a product.</div>`;
    $$("[data-ap-edit]", panel).forEach(b => b.addEventListener("click", () => showProductForm(panel, byId.get(Number(b.dataset.apEdit)), () => reload())));
    $$("[data-ap-hist]", panel).forEach(b => b.addEventListener("click", () => renderProductAudit(panel, Number(b.dataset.apHist))));
    $$("[data-ap-toggle]", panel).forEach(b => b.addEventListener("click", async () => {
      const r = byId.get(Number(b.dataset.apToggle)), hide = !!r.is_active;
      if (hide && !confirm(`Hide “${r.product_name}” from the shop? It will also be removed from every cart.`)) return;
      try {
        const res = await api(`/api/admin/products/${r.product_id}`, { method: "PATCH", body: JSON.stringify({ is_active: !hide, reason: hide ? "Hidden by admin" : "Shown again by admin" }) });
        showToast(hide ? `Hidden. ${res.carts_cleared} cart line(s) removed.` : "Visible in the shop again."); reload();
      } catch (e) { showToast(e.message); }
    }));
  } catch (e) { $("#ap-body", panel).innerHTML = `<p>${escapeHtml(e.message)}</p>`; }
}
async function showProductForm(panel, product, done) {
  const editing = !!product;
  panel.innerHTML = "Loading form…";
  let opts, specText = "";
  try { opts = await api("/api/admin/catalog-options"); } catch (e) { panel.innerHTML = `<p>${escapeHtml(e.message)}</p>`; return; }
  if (editing) { try { const sp = await api(`/api/products/${product.product_id}/specs`); if (sp.specs) specText = Object.entries(sp.specs).map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(", ") : typeof v === "object" ? JSON.stringify(v) : v}`).join("\n"); } catch (_) {} }
  const v = k => escapeHtml(editing ? (product[k] ?? "") : "");
  panel.innerHTML = `<h3>${editing ? `Edit “${escapeHtml(product.product_name)}”` : "Add a product"}</h3>
    <form id="ap-form" class="form-stack ap-form">
      <label>Product name<input name="product_name" required minlength="3" maxlength="180" value="${v("product_name")}"></label>
      <label>Category (most specific level)<select name="category_id" required>${editing ? "" : '<option value="">Choose…</option>'}${opts.categories.map(c => `<option value="${c.category_id}" ${editing && c.category_id === product.leaf_category_id ? "selected" : ""}>${escapeHtml(c.path)}</option>`).join("")}</select></label>
      <label>Brand (type a new name to create it)<input name="brand_name" list="ap-brands" maxlength="100" value="${v("brand_name")}"></label><datalist id="ap-brands">${opts.brands.map(b => `<option value="${escapeHtml(b)}">`).join("")}</datalist>
      <label>Description<textarea name="description" rows="3" maxlength="2000">${v("description")}</textarea></label>
      <label>Image URL (https://…)<input name="image_url" type="url" maxlength="500" value="${v("image_url")}" placeholder="https://"></label>
      ${editing ? "" : `<div class="ap-grid"><label>Seller<select name="seller_id" required>${opts.sellers.map(s => `<option value="${s.seller_id}">${escapeHtml(s.seller_name)}</option>`).join("")}</select></label>
        <label>Variant<input name="variant_name" maxlength="120" placeholder="Standard"></label>
        <label>SKU<input name="sku" required maxlength="80" placeholder="e.g. KETTLE-17-ST"></label>
        <label>Price (₹)<input name="price" type="number" min="0.01" step="0.01" required></label>
        <label>Opening stock<input name="quantity" type="number" min="0" step="1" value="0" required></label></div>`}
      <label>Specifications <small>(one per line as Key: value · saved in MongoDB${editing ? " · leave empty to keep as is" : ""})</small><textarea name="specs" rows="4" placeholder="Capacity: 1.7 L&#10;Power: 2000 W">${escapeHtml(specText)}</textarea></label>
      ${editing ? `<label>Reason for change<input name="reason" maxlength="255" placeholder="Shown in the product audit"></label><small>Price and stock are changed from the Listings tab.</small>` : ""}
      <div class="ap-actions"><button class="primary-button" type="submit">${editing ? "Save changes" : "Add product"}</button><button class="secondary-button" type="button" id="ap-cancel">Cancel</button></div>
    </form>`;
  $("#ap-cancel", panel).addEventListener("click", () => done());
  $("#ap-form", panel).addEventListener("submit", async e => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.currentTarget).entries());
    const btn = $("button[type=submit]", panel); btn.disabled = true;
    try {
      if (editing) {
        const body = { product_name: f.product_name, category_id: Number(f.category_id), brand_name: f.brand_name || "", description: f.description || "", image_url: f.image_url || "", reason: f.reason || "" };
        if ((f.specs || "").trim()) body.specs = f.specs;
        const r = await api(`/api/admin/products/${product.product_id}`, { method: "PATCH", body: JSON.stringify(body) });
        showToast(r.changed ? "Product updated and audit recorded." : "Nothing changed, so nothing was written.");
      } else {
        const r = await api("/api/admin/products", { method: "POST", body: JSON.stringify({ ...f, category_id: Number(f.category_id), seller_id: Number(f.seller_id), price: Number(f.price), quantity: Number(f.quantity) }) });
        showToast(`Product #${r.product_id} added with listing #${r.listing_id}.`);
      }
      done();
    } catch (err) { btn.disabled = false; showToast(err.message); }
  });
}
/* ---------------- Admin: coupons (create / edit / switch on and off) ---------------- */
const pad2 = n => String(n).padStart(2, "0");
function toLocalInput(v) { const d = new Date(v); return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`; }
const couponWhat = c => (c.discount_type === "percent" ? `${Number(c.discount_value)}% off` : `${money(c.discount_value)} off`) + (c.max_discount ? ` (max ${money(c.max_discount)})` : "");
async function renderCouponAudit(panel) {
  panel.innerHTML = "Loading…";
  try {
    const rows = await api("/api/admin/audit/coupons");
    const diff = r => { if (!r.old_values) return "<small>Created</small>"; const L = { value: "Value", min_order: "Min order", max_discount: "Max discount", starts_at: "Starts", ends_at: "Ends", usage_limit: "Limit", is_active: "On" };
      return Object.keys(L).filter(k => String(r.old_values[k] ?? "") !== String(r.new_values[k] ?? "")).map(k => { const f = x => k === "is_active" ? (x ? "yes" : "no") : /_at$/.test(k) ? new Date(x).toLocaleDateString("en-IN") : (x ?? "none"); return `<div><small>${L[k]}:</small> ${escapeHtml(String(f(r.old_values[k])))} → <b>${escapeHtml(String(f(r.new_values[k])))}</b></div>`; }).join("") || "<small>No visible change</small>"; };
    panel.innerHTML = `<p style="font-size:12px;color:#666">Written by <code>trg_coupons_ai</code> / <code>trg_coupons_au</code>. <button class="small-btn" id="ca-back">Back to coupons</button></p>` +
      (rows.length ? `<table class="admin-table"><thead><tr><th>Coupon</th><th>Action</th><th>Change</th><th>By</th><th>When</th></tr></thead><tbody>${rows.map(r => `<tr><td>${escapeHtml(r.code)}</td><td>${escapeHtml(r.action)}<br><small>${escapeHtml(r.change_reason)}</small></td><td>${diff(r)}</td><td>${escapeHtml(r.changed_by || "System")}</td><td>${new Date(r.changed_at).toLocaleString("en-IN")}</td></tr>`).join("")}</tbody></table>` : `<div class="empty-state">No coupon changes yet.</div>`);
    $("#ca-back", panel).addEventListener("click", () => renderAdminCoupons(panel));
  } catch (e) { panel.innerHTML = `<p>${escapeHtml(e.message)}</p>`; }
}
async function renderAdminCoupons(panel) {
  panel.innerHTML = `<p style="font-size:12px;color:#666">Create runs <code>sp_admin_create_coupon</code>; edit runs <code>sp_admin_update_coupon</code> (row lock, audit trigger). Code and type are fixed once created. Coupons are switched off, never deleted, because past orders reference them.</p>
    <div class="admin-toolbar"><button class="small-btn solid" id="ac-add">New coupon</button><button class="small-btn" id="ac-hist">Change history</button></div><div id="ac-body">Loading…</div>`;
  const reload = () => renderAdminCoupons(panel);
  $("#ac-add", panel).addEventListener("click", () => showCouponForm(panel, null, reload));
  $("#ac-hist", panel).addEventListener("click", () => renderCouponAudit(panel));
  try {
    const rows = await api("/api/admin/coupons"), byId = new Map(rows.map(r => [r.coupon_id, r]));
    $("#ac-body", panel).innerHTML = rows.length ? `<table class="admin-table"><thead><tr><th>Coupon</th><th>Status</th><th>Used</th><th>Valid until</th><th>Action</th></tr></thead><tbody>${rows.map(r => `<tr${r.status === "live" ? "" : ' class="row-muted"'}><td><b>${escapeHtml(r.code)}</b><br><small>${couponWhat(r)} · min ${money(r.minimum_order)}</small></td><td>${r.status}</td><td>${r.redeemed_count}${r.usage_limit ? " / " + r.usage_limit : ""}<br><small>${money(r.total_discount_given)} given</small></td><td>${new Date(r.ends_at).toLocaleDateString("en-IN")}</td><td><button class="small-btn" data-ac-edit="${r.coupon_id}">Edit</button> <button class="small-btn" data-ac-toggle="${r.coupon_id}">${r.is_active ? "Switch off" : "Switch on"}</button></td></tr>`).join("")}</tbody></table>` : `<div class="empty-state">No coupons yet.</div>`;
    $$("[data-ac-edit]", panel).forEach(b => b.addEventListener("click", () => showCouponForm(panel, byId.get(Number(b.dataset.acEdit)), reload)));
    $$("[data-ac-toggle]", panel).forEach(b => b.addEventListener("click", async () => {
      const r = byId.get(Number(b.dataset.acToggle));
      try {
        await api(`/api/admin/coupons/${r.coupon_id}`, { method: "PATCH", body: JSON.stringify({ discount_value: r.discount_value, minimum_order: r.minimum_order, max_discount: r.max_discount, usage_limit: r.usage_limit, starts_at: toLocalInput(r.starts_at), ends_at: toLocalInput(r.ends_at), is_active: !r.is_active, reason: r.is_active ? "Switched off by admin" : "Switched on by admin" }) });
        showToast(r.is_active ? "Coupon switched off." : "Coupon switched on."); reload();
      } catch (e) { showToast(e.message); }
    }));
  } catch (e) { $("#ac-body", panel).innerHTML = `<p>${escapeHtml(e.message)}</p>`; }
}
function showCouponForm(panel, c, done) {
  const editing = !!c, now = new Date(), later = new Date(now.getTime() + 30 * 864e5);
  const v = k => escapeHtml(editing && c[k] != null ? c[k] : "");
  panel.innerHTML = `<h3>${editing ? `Edit ${escapeHtml(c.code)}` : "New coupon"}</h3>
    <form id="ac-form" class="form-stack ap-form">
      ${editing ? `<small>Code and type cannot change. Already used ${c.redeemed_count} time(s).</small>` : `<div class="ap-grid"><label>Code<input name="code" required maxlength="40" placeholder="e.g. DIWALI15" style="text-transform:uppercase"></label>
        <label>Type<select name="discount_type"><option value="percent">Percent off</option><option value="fixed">Fixed amount off</option></select></label></div>`}
      <div class="ap-grid"><label>Discount value<input name="discount_value" type="number" min="0.01" step="0.01" required value="${v("discount_value")}"></label>
        <label>Minimum order (₹)<input name="minimum_order" type="number" min="0" step="0.01" value="${editing ? v("minimum_order") : 0}"></label>
        <label>Max discount (₹) <small>empty = none</small><input name="max_discount" type="number" min="0.01" step="0.01" value="${v("max_discount")}"></label>
        <label>Usage limit <small>empty = unlimited</small><input name="usage_limit" type="number" min="${editing ? Math.max(1, c.redeemed_count) : 1}" step="1" value="${v("usage_limit")}"></label>
        <label>Starts<input name="starts_at" type="datetime-local" required value="${toLocalInput(editing ? c.starts_at : now)}"></label>
        <label>Ends<input name="ends_at" type="datetime-local" required value="${toLocalInput(editing ? c.ends_at : later)}"></label></div>
      ${editing ? `<label>Reason for change<input name="reason" maxlength="255" placeholder="Shown in the change history"></label>` : ""}
      <div class="ap-actions"><button class="primary-button" type="submit">${editing ? "Save changes" : "Create coupon"}</button><button class="secondary-button" type="button" id="ac-cancel">Cancel</button></div>
    </form>`;
  $("#ac-cancel", panel).addEventListener("click", () => done());
  $("#ac-form", panel).addEventListener("submit", async e => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.currentTarget).entries()), btn = $("button[type=submit]", panel); btn.disabled = true;
    try {
      if (editing) { const r = await api(`/api/admin/coupons/${c.coupon_id}`, { method: "PATCH", body: JSON.stringify(f) }); showToast(r.changed ? "Coupon updated and audit recorded." : "Nothing changed, so nothing was written."); }
      else { const r = await api("/api/admin/coupons", { method: "POST", body: JSON.stringify(f) }); showToast(`Coupon #${r.coupon_id} created.`); }
      done();
    } catch (err) { btn.disabled = false; showToast(err.message); }
  });
}
function renderAdminPage(html) {
  closeModal();
  $("#view").innerHTML = `<section class="card admin-page">${html}</section>`;
  window.scrollTo({ top: 0 });
}
async function showAdmin() {
  if (!state.user) return authModal("login");
  if (state.user.role !== "admin") { showToast("Sign in with an administrator account to open the admin dashboard."); return; }
  try {
    const [summary, listings, prices, stock] = await Promise.all([
      api("/api/admin/summary"), api("/api/admin/listings"), api("/api/admin/audit/prices"), api("/api/admin/audit/inventory")
    ]);
    renderAdminPage(`<button class="secondary-button" id="admin-signout" type="button" style="float:right">Sign out</button><span class="eyebrow">RETAILDB CONTROL CENTRE</span><h2 id="modal-title">Admin dashboard · ${escapeHtml(state.user.full_name)}</h2><p>Manage listing prices and inventory. Price changes are recorded by a MySQL trigger.</p>
      <div class="trust-row" style="margin:15px 0;padding:12px;grid-template-columns:repeat(2,1fr)"><div><p><small>Active products</small><b>${summary.products}</b></p></div><div><p><small>Total orders</small><b>${summary.orders}</b></p></div><div><p><small>Recorded sales</small><b>${money(summary.sales)}</b></p></div><div><p><small>Available stock</small><b>${summary.available_stock}</b></p></div></div>
      <div class="modal-tabs"><button class="active" data-admin-tab="orders">Orders</button><button data-admin-tab="listings">Listings</button><button data-admin-tab="products">Products</button><button data-admin-tab="coupons">Coupons</button><button data-admin-tab="returns">Returns</button><button data-admin-tab="customers">Customers</button><button data-admin-tab="analytics">Analytics</button><button data-admin-tab="prices">Price audit (${prices.length})</button><button data-admin-tab="stock">Inventory audit (${stock.length})</button><button data-admin-tab="pa">Product audit</button><button data-admin-tab="mongo">Mongo insights</button></div><div id="admin-panel"></div>`);
    $("#admin-signout").addEventListener("click", () => $("#logout-button").click());
    const panel = $("#admin-panel");
    const renderTab = tab => {
      $$(".modal-tabs button").forEach(b => b.classList.toggle("active", b.dataset.adminTab === tab));
      if (tab === "listings") panel.innerHTML = `<table class="admin-table"><thead><tr><th>Product</th><th>Price</th><th>Stock</th><th>Action</th></tr></thead><tbody>${listings.map(l => `<tr><td>${escapeHtml(l.product_name)}<br><small>${escapeHtml(l.seller_name)}</small></td><td>${money(l.price)}</td><td>${l.available}</td><td><button class="small-btn" data-edit-price="${l.listing_id}" data-current="${l.price}">Price</button> <button class="small-btn" data-edit-stock="${l.listing_id}" data-current="${l.quantity}">Stock</button></td></tr>`).join("")}</tbody></table>`;
      else if (tab === "returns") {
        panel.innerHTML = `<p style="font-size:12px;color:#666">Approving runs <code>sp_resolve_return</code>: refund to wallet + restock + status change in ONE transaction.</p><div id="returns-body">Loading…</div>`;
        api("/api/admin/returns").then(rows => {
          $("#returns-body").innerHTML = rows.length ? `<table class="admin-table"><thead><tr><th>#</th><th>Item</th><th>Qty</th><th>Customer</th><th>Status</th></tr></thead><tbody>${rows.map(r => `<tr><td>${r.return_id}</td><td>${escapeHtml(r.product_name_snapshot)}<br><small>${escapeHtml(r.reason || "")}</small></td><td>${r.quantity}/${r.bought}</td><td>${escapeHtml(r.customer)}</td><td>${r.status === "requested" ? `<button class="small-btn" data-ret-ok="${r.return_id}">Approve</button> <button class="small-btn" data-ret-no="${r.return_id}">Reject</button>` : `${escapeHtml(r.status)}${r.refund_amount > 0 ? " · " + money(r.refund_amount) : ""}`}</td></tr>`).join("")}</tbody></table>` : `<div class="empty-state">No returns yet. Log in as customer@retaildb.local, open Orders → View items → Return.</div>`;
          $$("[data-ret-ok],[data-ret-no]", panel).forEach(b => b.addEventListener("click", async () => {
            const approve = b.hasAttribute("data-ret-ok"), id = b.dataset.retOk || b.dataset.retNo;
            try { const r = await api(`/api/admin/returns/${id}/resolve`, { method: "POST", body: JSON.stringify({ approve }) }); showToast(approve ? `Refunded ${money(r.refund)} to the customer's wallet.` : "Return rejected."); renderTab("returns"); } catch (e) { showToast(e.message); }
          }));
        }).catch(e => showToast(e.message));
      } else if (tab === "mongo") {
        panel.innerHTML = `<p style="font-size:12px;color:#666">Aggregation pipelines over the <code>order_receipts</code> and <code>wishlists</code> collections ($facet, $unwind, $bucket).</p><div id="mongo-body">Loading…</div>`;
        api("/api/admin/mongo-insights").then(m => {
          const tbl = (title, rows, cols) => `<h3>${title}</h3><table class="admin-table"><tbody>${(rows || []).map(r => `<tr>${cols.map(c => `<td>${escapeHtml(typeof c === "function" ? c(r) : r[c])}</td>`).join("")}</tr>`).join("") || "<tr><td>No data</td></tr>"}</tbody></table>`;
          $("#mongo-body").innerHTML = tbl("Payment mix", m.paymentMix, [r => r._id, r => r.orders + " orders", r => money(r.revenue)])
            + tbl("Top products by units", m.topProducts, [r => r._id, r => r.units + " units", r => money(r.revenue)])
            + tbl("Average order by loyalty tier at purchase", m.tiers, [r => r._id, r => r.orders + " orders", r => money(r.avgOrder)])
            + tbl("Most wishlisted", m.mostWishlisted, [r => r.name, r => r.wishers + " wisher(s)"]);
        }).catch(e => { $("#mongo-body").textContent = e.message; });
      } else if (tab === "customers") {
        panel.innerHTML = `<p style="font-size:12px;color:#666">View <code>v_customer_360</code> combines aggregates, <code>fn_loyalty_tier()</code> and <code>fn_mask_email()</code>.</p><div id="cust-body">Loading…</div>`;
        api("/api/admin/customers").then(rows => { $("#cust-body").innerHTML = `<table class="admin-table"><thead><tr><th>Customer</th><th>Tier</th><th>Orders</th><th>Spend</th><th>Wallet</th></tr></thead><tbody>${rows.map(c => `<tr><td>${escapeHtml(c.full_name)}<br><small>${escapeHtml(c.email_masked)}</small></td><td>${escapeHtml(c.loyalty_tier)}</td><td>${c.orders_n}</td><td>${money(c.lifetime_spend)}</td><td>${money(c.wallet_balance)}</td></tr>`).join("")}</tbody></table>`; }).catch(e => showToast(e.message));
      } else if (tab === "coupons") { renderAdminCoupons(panel); } else if (tab === "products") { renderAdminProducts(panel); } else if (tab === "pa") { renderProductAudit(panel); } else if (tab === "orders") {
        panel.innerHTML = `<p style="font-size:12px;color:#666">Status changes go through <code>sp_set_order_status</code>; a BEFORE UPDATE trigger rejects illegal jumps (e.g. confirmed → shipped). Try one.</p><table class="admin-table"><thead><tr><th>Order</th><th>Status</th><th>Total</th><th>Set to</th></tr></thead><tbody>${summary.recentOrders.map(o => `<tr><td>#${o.order_id}</td><td>${escapeHtml(o.order_status)}</td><td>${money(o.grand_total)}</td><td><select data-st="${o.order_id}">${["confirmed", "processing", "shipped", "delivered", "cancelled"].map(x => `<option ${x === o.order_status ? "selected" : ""}>${x}</option>`).join("")}</select> <button class="small-btn" data-st-go="${o.order_id}">Apply</button></td></tr>`).join("")}</tbody></table><p><button class="small-btn" id="restock-low">Bulk restock low-stock items (cursor procedure)</button> <small>${summary.open_alerts} open stock alert(s)</small></p>`;
        $$("[data-st-go]", panel).forEach(b => b.addEventListener("click", async () => { const st = $(`[data-st="${b.dataset.stGo}"]`, panel).value; try { await api(`/api/admin/orders/${b.dataset.stGo}/status`, { method: "PATCH", body: JSON.stringify({ status: st }) }); showToast(`Order #${b.dataset.stGo} → ${st}`); showAdmin(); } catch (e) { showToast(e.message); } }));
        $("#restock-low", panel).addEventListener("click", async () => { try { const r = await api("/api/admin/restock-low", { method: "POST" }); showToast(`${r.restocked} low-stock listing(s) restocked.`); showAdmin(); } catch (e) { showToast(e.message); } });
      } else if (tab === "analytics") {
        panel.innerHTML = "<p>Loading analytics…</p>";
        api("/api/admin/analytics").then(a => {
          const max = Math.max(1, ...a.monthly.map(m => Number(m.revenue)));
          const cs = a.clickstream;
          panel.innerHTML = `<h3>Monthly revenue <small>(MySQL star schema · partitioned fact_sales)</small></h3>${a.monthly.map(m => `<div style="display:flex;gap:8px;align-items:center;margin:3px 0"><span style="width:70px">${m.month_name.slice(0, 3)} ${m.year_no}</span><span style="background:#2874f0;height:12px;width:${Math.round(Number(m.revenue) / max * 60)}%"></span><b style="font-size:12px">${money(m.revenue)}</b></div>`).join("")}
            <h3>Revenue by category <small>(GROUP BY … WITH ROLLUP)</small></h3><table class="admin-table"><tbody>${a.byCategory.map(c => `<tr><td>${escapeHtml(c.category)}</td><td>${money(c.revenue)}</td></tr>`).join("")}</tbody></table>
            <h3>Clickstream <small>(MongoDB $facet aggregation)</small></h3>${cs ? `<p>${cs.funnel.map(f => `<b>${escapeHtml(f._id)}</b>: ${f.n}`).join(" · ")}</p><p>Top searches: ${cs.topSearches.map(t => `${escapeHtml(t._id)} (${t.n})`).join(", ")}</p>` : "<p>MongoDB is offline.</p>"}
            <p><button class="small-btn" id="etl-run">Re-run ETL (sp_etl_warehouse)</button></p>`;
          $("#etl-run", panel).addEventListener("click", async () => { try { const r = await api("/api/admin/warehouse/refresh", { method: "POST" }); showToast(`ETL loaded ${r.facts} fact rows.`); renderTab("analytics"); } catch (e) { showToast(e.message); } });
        }).catch(e => { panel.innerHTML = `<p>${escapeHtml(e.message)}</p>`; });
      } else {
        const rows = tab === "prices" ? prices : stock;
        panel.innerHTML = rows.length ? `<table class="admin-table"><thead><tr><th>Listing</th><th>Change</th><th>By</th><th>When</th></tr></thead><tbody>${rows.map(r => `<tr><td>${escapeHtml(r.product_name)}</td><td>${tab === "prices" ? `${money(r.old_price)} → ${money(r.new_price)}` : `${r.old_quantity} → ${r.new_quantity}`}</td><td>${escapeHtml(r.changed_by || "System")}</td><td>${new Date(r.changed_at).toLocaleString("en-IN")}</td></tr>`).join("")}</tbody></table>` : `<div class="empty-state">No audit changes yet. Change a price or stock value to create one.</div>`;
      }
      $$("[data-edit-price]", panel).forEach(b => b.addEventListener("click", async () => {
        const price = prompt("New listing price (₹):", b.dataset.current); if (price === null) return;
        const reason = prompt("Reason for price change:", "Admin price update") || "Admin price update";
        try { await api(`/api/admin/listings/${b.dataset.editPrice}/price`, { method: "PATCH", body: JSON.stringify({ price: Number(price), reason }) }); showToast("Price updated and audit recorded."); showAdmin(); } catch (e) { showToast(e.message); }
      }));
      $$("[data-edit-stock]", panel).forEach(b => b.addEventListener("click", async () => {
        const quantity = prompt("New total stock quantity:", b.dataset.current); if (quantity === null) return;
        const reason = prompt("Reason for stock change:", "Restock / adjustment") || "Stock adjustment";
        try { await api(`/api/admin/listings/${b.dataset.editStock}/stock`, { method: "PATCH", body: JSON.stringify({ quantity: Number(quantity), reason }) }); showToast("Stock updated and audit recorded."); showAdmin(); } catch (e) { showToast(e.message); }
      }));
    };
    $$(".modal-tabs button").forEach(b => b.addEventListener("click", () => renderTab(b.dataset.adminTab)));
    renderTab("orders");
  } catch (error) { showToast(error.message); }
}

/* ================= Flipkart-style storefront ================= */
const CFG = window.SITE_CONFIG || {};
let carouselTimer = null;
const ARROW_L = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="m15 5-7 7 7 7"/></svg>';
const ARROW_R = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="m9 5 7 7-7 7"/></svg>';

/* A banner/ad slot: shows a labelled placeholder, and the real image on top when it exists. */
function slot(item = {}, label, size, cls = "") {
  const link = item.link ? ` href="${escapeHtml(item.link)}" data-link="1"` : "";
  const tag = item.link ? "a" : "div";
  const img = item.img ? `<img src="${escapeHtml(item.img)}" alt="${escapeHtml(item.alt || label)}" loading="lazy" onerror="this.remove()">` : "";
  return `<${tag} class="slot ${cls}"${link}><span class="slot-ph"><em>Your banner here</em><b>${escapeHtml(label)}</b><small>${escapeHtml(size)}</small></span>${img}</${tag}>`;
}
const PH_GRADIENTS = ["linear-gradient(120deg,#dbe8ff,#f1e3ff)", "linear-gradient(120deg,#ffe3d6,#ffd9ec)", "linear-gradient(120deg,#d9f5e4,#d7ecff)"];

/* ---------- small helpers ---------- */
const discountPct = p => (Number(p.price) > 0 && Number(p.discount_amount) > 0 ? Math.round((Number(p.discount_amount) / Number(p.price)) * 100) : 0);
const ratePill = r => `<span class="rate-pill ${r < 3 ? "low" : r < 4 ? "mid" : ""}">${Number(r).toFixed(1)} ★</span>`;
const productImg = (p, cls = "") => `<img class="${cls}" src="${escapeHtml(p.image_url || "")}" alt="${escapeHtml(p.product_name)}" loading="lazy" onerror="this.classList.add('img-fail')">`;
const dedupeProducts = list => { const seen = new Set(); return list.filter(p => !seen.has(p.product_id) && seen.add(p.product_id)); };

/* ---------- categories strip ---------- */
async function loadCategories() {
  state.categories = await api("/api/categories");
  renderCategoryBar();
}
function renderCategoryBar() {
  const active = location.pathname.startsWith("/category/") ? location.pathname.split("/")[2] : "";
  $("#category-bar").innerHTML = state.categories.map(c => `
    <button class="cat-item ${String(c.category_id) === active ? "active" : ""}" data-category-link="${c.category_id}">
      <span class="cat-thumb">${c.image_url ? `<img src="${escapeHtml(c.image_url)}" alt="" loading="lazy" onerror="this.remove()">` : escapeHtml(c.category_name[0])}</span>
      <span class="cat-label">${escapeHtml(c.category_name)}</span>
    </button>`).join("");
}
function navigate(url) { history.pushState({}, "", url); renderRoute(); window.scrollTo({ top: 0, behavior: "smooth" }); }

/* ---------- hero carousel ---------- */
function carouselHtml() {
  const banners = (CFG.banners && CFG.banners.length ? CFG.banners : [{}, {}, {}]);
  const slides = banners.map((b, i) => `<div class="carousel-slide" style="background:${PH_GRADIENTS[i % PH_GRADIENTS.length]}">${slot(b, `Sale banner ${i + 1}`, "1250 × 250 px", "")}</div>`).join("");
  const dots = banners.map((_, i) => `<button class="${i === 0 ? "on" : ""}" data-dot="${i}" aria-label="Go to banner ${i + 1}"></button>`).join("");
  return `<section class="carousel" id="carousel"><div class="carousel-track">${slides}</div>
    <button class="car-btn car-prev" aria-label="Previous">${ARROW_L}</button><button class="car-btn car-next" aria-label="Next">${ARROW_R}</button>
    <div class="car-dots">${dots}</div></section>`;
}
function initCarousel() {
  const root = $("#carousel"); if (!root) return;
  const track = $(".carousel-track", root), dots = $$(".car-dots button", root); let i = 0;
  const go = n => { i = (n + dots.length) % dots.length; track.style.transform = `translateX(-${i * 100}%)`; dots.forEach((d, k) => d.classList.toggle("on", k === i)); };
  $(".car-prev", root).onclick = () => go(i - 1); $(".car-next", root).onclick = () => go(i + 1);
  dots.forEach(d => d.onclick = () => go(Number(d.dataset.dot)));
  const start = () => { clearInterval(carouselTimer); if (dots.length > 1) carouselTimer = setInterval(() => go(i + 1), CFG.autoplayMs || 4500); };
  root.onmouseenter = () => clearInterval(carouselTimer); root.onmouseleave = start; start();
}

/* ---------- shelves ---------- */
function shelfItem(p) {
  const d = discountPct(p);
  return `<a class="shelf-item" href="/product/${p.product_id}" data-product-link="${p.product_id}">
    <div class="shelf-img">${productImg(p)}</div>
    <div class="shelf-name">${escapeHtml(p.product_name)}</div>
    <div class="shelf-price">${d ? money(p.effective_price) : `From ${money(p.effective_price)}`}${d ? `<small>${d}% off</small>` : ""}</div>
    <div class="shelf-sub">${escapeHtml(p.brand_name || p.category_name || "")}</div></a>`;
}
function shelf(title, products, { categoryId = "", ad = "" } = {}) {
  const items = dedupeProducts(products);
  if (!items.length) return "";
  return `<div class="shelf-row"><section class="card shelf-block">
    <div class="shelf-head"><h2>${escapeHtml(title)}</h2>${categoryId ? `<button class="viewall" data-category-link="${categoryId}" aria-label="View all ${escapeHtml(title)}">${ARROW_R}</button>` : ""}</div>
    <div class="shelf-scroll"><button class="shelf-btn l" data-scroll="-1" aria-label="Scroll left">${ARROW_L}</button>
      <div class="shelf-track">${items.map(shelfItem).join("")}</div>
      <button class="shelf-btn r" data-scroll="1" aria-label="Scroll right">${ARROW_R}</button></div>
  </section>${ad ? `<aside class="side-ad">${ad}</aside>` : ""}</div>`;
}
function updateShelfButtons(scroller) {
  const track = $(".shelf-track", scroller), l = $(".shelf-btn.l", scroller), r = $(".shelf-btn.r", scroller);
  l.disabled = track.scrollLeft < 8; r.disabled = track.scrollLeft + track.clientWidth >= track.scrollWidth - 8;
}
function initShelves() {
  $$(".shelf-scroll").forEach(s => { const t = $(".shelf-track", s); t.addEventListener("scroll", () => updateShelfButtons(s), { passive: true }); updateShelfButtons(s); });
}

/* ---------- product card (listing pages) ---------- */
function productCard(p) {
  const d = discountPct(p), stock = Number(p.available_stock);
  return `<article class="pcard">
    <a class="pcard-img" href="/product/${p.product_id}" data-product-link="${p.product_id}">${productImg(p)}</a>
    <button class="wish" data-wish="${p.product_id}" aria-label="Add to wishlist">♡</button>
    <div class="pcard-brand">${escapeHtml(p.brand_name || p.category_name || "")}</div>
    <a class="pcard-name" href="/product/${p.product_id}" data-product-link="${p.product_id}" title="${escapeHtml(p.product_name)}">${escapeHtml(p.product_name)}</a>
    <div class="pcard-variant">${escapeHtml(p.variant_name || "")} · ${escapeHtml(p.seller_name || "")}</div>
    <div class="pcard-rate">${ratePill(p.rating)}</div>
    <div class="pcard-price"><b>${money(p.effective_price)}</b>${d ? `<del>${money(p.price)}</del><span class="off">${d}% off</span>` : ""}</div>
    <div class="pcard-stock ${stock < 1 ? "out" : ""}">${stock < 1 ? "Currently unavailable" : stock <= 5 ? `Only ${stock} left` : "Free delivery"}</div>
    <button class="pcard-add" data-add="${p.listing_id}" ${stock < 1 ? "disabled" : ""}>${stock < 1 ? "Sold out" : "Add to cart"}</button>
  </article>`;
}

/* ---------- home ---------- */
async function renderHome() {
  state.routeMode = "home"; state.category = ""; state.q = ""; $("#search-input").value = "";
  const view = $("#view");
  view.innerHTML = `<div class="stack">${carouselHtml()}<div class="loading-state card">Finding good things for you…</div></div>`;
  initCarousel();
  let data;
  try { data = await api("/api/home"); }
  catch (error) { $(".loading-state", view).textContent = "Could not load products. Check that MySQL is running and the schema and seed data are imported."; showToast(error.message); return; }
  if (state.routeMode !== "home") return;
  const sides = CFG.sideAds || {};
  const shelves = data.shelves || [];
  const first = shelves[0], restMain = shelves.slice(1, 3), others = shelves.slice(3);
  const mixed = others.flatMap(s => s.products.slice(0, 3)).sort((a, b) => b.rating - a.rating);
  const html = [
    data.deals.length ? shelf("Deals of the Day", data.deals, { ad: slot(sides.deals, "Side ad 1", "280 × 330 px") }) : "",
    first ? shelf(`Best of ${first.category_name}`, first.products, { categoryId: first.category_id, ad: slot(sides.shelf1, "Side ad 2", "280 × 330 px") }) : "",
    `<div class="strip">${slot(CFG.stripBanner, "Promo strip", "1250 × 140 px")}</div>`,
    ...restMain.map(s => shelf(`Best of ${s.category_name}`, s.products, { categoryId: s.category_id })),
    shelf(others.length ? others.map(s => s.category_name.split(" &")[0]).slice(0, 3).join(", ") + " & more" : "More to explore", mixed),
    shelf("Top rated picks", data.top)
  ].join("");
  $(".loading-state", view).remove();
  $(".stack", view).insertAdjacentHTML("beforeend", html);
  initShelves();
}

/* ---------- products (listing / search) ---------- */
function gridSelector() { return "#product-grid"; }
async function loadProducts(append = false) {
  if (!append) state.page = 1;
  const params = new URLSearchParams({ q: state.q, sort: state.sort, page: state.page, limit: 24 });
  if (state.category) params.set("category", state.category);
  if (state.brand) params.set("brand", state.brand);
  if (state.min !== "") params.set("min", state.min);
  if (state.max !== "") params.set("max", state.max);
  if (state.rating !== "0") params.set("rating", state.rating);
  const grid = $("#product-grid");
  if (!append && grid) grid.innerHTML = `<div class="loading-state">Loading products…</div>`;
  try {
    const result = await api(`/api/products?${params}`);
    state.products = dedupeProducts(append ? [...state.products, ...result.products] : result.products);
    renderProducts();
    const count = $("#route-result-count"); if (count) count.textContent = `${state.products.length} products shown`;
    const more = $("#route-load-more"); if (more) more.classList.toggle("hidden", result.products.length < result.limit);
    renderActiveFilters();
  } catch (error) { const t = $("#product-grid"); if (t) t.innerHTML = `<div class="empty-state">${escapeHtml(error.message)}</div>`; }
}
function renderProducts() {
  const grid = $("#product-grid"); if (!grid) return;
  if (!state.products.length) grid.innerHTML = `<div class="empty-state"><b>No products found</b><p>Try changing your search or filters.</p></div>`;
  else grid.innerHTML = state.products.map(productCard).join("");
}
function renderActiveFilters() {
  const tags = [];
  if (state.q) tags.push(`Search: ${state.q}`);
  if (state.brand) tags.push("Brand selected");
  if (state.min || state.max) tags.push(`Price: ${state.min || "0"}–${state.max || "∞"}`);
  if (state.rating !== "0") tags.push(`${state.rating}★ and above`);
  const target = $("#active-filters"); if (target) target.innerHTML = tags.map(t => `<span class="filter-tag">${escapeHtml(t)}</span>`).join("");
}
const SORTS = [["recommended", "Relevance"], ["price_asc", "Price -- Low to High"], ["price_desc", "Price -- High to Low"], ["rating", "Top Rated"], ["newest", "Newest First"]];
async function renderCategoryPage(categoryId, isSearch = false) {
  state.routeMode = isSearch ? "search" : "category";
  state.category = isSearch ? "" : String(categoryId || "");
  state.brand = ""; state.min = ""; state.max = ""; state.rating = "0"; state.page = 1;
  const category = state.categories.find(c => String(c.category_id) === state.category);
  
const title = isSearch
  ? `Search results for “${escapeHtml(state.q)}”`
  : escapeHtml(category?.category_name || "All products");

const brands = await api("/api/brands").catch(() => []);

const categoryBanner = !isSearch && category
  ? (CFG.categoryBanners?.[category.category_name] || CFG.categoryBanner || {})
  : (CFG.categoryBanner || {});

  $("#view").innerHTML = `
    <div class="breadcrumbs"><a href="/" data-home-link>Home</a><span>›</span><span>${title}</span></div>
    <div class="cat-banner">${slot(categoryBanner, "Category banner", "1000 × 120 px")}</div>
    <div class="listing">
      <aside class="card filters">
        <div class="filters-head"><span>Filters</span><button id="route-clear-filters">Clear all</button></div>
        <div class="filter-group"><h3>Price</h3><div class="price-inputs"><input id="route-min" type="number" min="0" placeholder="Min ₹"><span>to</span><input id="route-max" type="number" min="0" placeholder="Max ₹"></div><button class="apply-btn" id="route-apply-price">Apply</button></div>
        <div class="filter-group"><h3>Customer ratings</h3><select id="route-rating"><option value="0">All ratings</option><option value="4">4★ &amp; above</option><option value="3">3★ &amp; above</option></select></div>
        <div class="filter-group"><h3>Brand</h3><select id="route-brand"><option value="">All brands</option>${brands.map(b => `<option value="${b.brand_id}">${escapeHtml(b.brand_name)}</option>`).join("")}</select></div>
      </aside>
      <section class="card results">
        <div class="results-head"><h1>${title}</h1><small id="route-result-count">Loading…</small></div>
        <div class="sort-tabs"><b>Sort By</b>${SORTS.map(([v, l]) => `<button data-sort="${v}" class="${state.sort === v ? "on" : ""}">${l}</button>`).join("")}</div>
        <div id="active-filters" class="active-filters"></div>
        <div id="product-grid" class="product-grid"></div>
        <div class="load-more-wrap"><button id="route-load-more" class="secondary-button hidden">Load more products</button></div>
      </section>
    </div>`;
  $$(".sort-tabs [data-sort]").forEach(b => b.addEventListener("click", () => { state.sort = b.dataset.sort; $$(".sort-tabs [data-sort]").forEach(x => x.classList.toggle("on", x === b)); loadProducts(); }));
  $("#route-apply-price").addEventListener("click", () => { state.min = $("#route-min").value; state.max = $("#route-max").value; loadProducts(); });
  $("#route-brand").addEventListener("change", () => { state.brand = $("#route-brand").value; loadProducts(); });
  $("#route-rating").addEventListener("change", () => { state.rating = $("#route-rating").value; loadProducts(); });
  $("#route-clear-filters").addEventListener("click", () => { state.brand = ""; state.min = ""; state.max = ""; state.rating = "0"; $("#route-brand").value = ""; $("#route-min").value = ""; $("#route-max").value = ""; $("#route-rating").value = "0"; loadProducts(); });
  $("#route-load-more").addEventListener("click", () => { state.page += 1; loadProducts(true); });
  loadProducts();
}

/* ---------- product detail ---------- */
async function showProduct(productId) { navigate(`/product/${Number(productId)}`); }
async function renderProductPage(productId) {
  state.routeMode = "product";
  const view = $("#view");
  view.innerHTML = `<div class="loading-state card">Opening product details…</div>`;
  try {
    const [data, reviews] = await Promise.all([api(`/api/products/${productId}`), api(`/api/products/${productId}/reviews`)]);
    const p = data.product, best = data.listings[0];
    const avg = reviews.length ? reviews.reduce((n, r) => n + Number(r.rating), 0) / reviews.length : Number(p.rating);
    const stock = Number(best.available_stock);
    const offerRows = data.listings.map(item => `<div class="seller-offer"><div><b>${escapeHtml(item.seller_name)}</b><small>${escapeHtml(item.variant_name)} · ${Number(item.available_stock)} in stock</small><span class="delivery-note">✓ Delivery options at checkout</span></div><div class="offer-buy"><strong>${money(item.effective_price)}</strong>${discountPct(item) ? `<span class="off">${discountPct(item)}% off</span>` : ""}<button class="primary-button" data-add="${item.listing_id}" ${Number(item.available_stock) < 1 ? "disabled" : ""}>${Number(item.available_stock) < 1 ? "Sold out" : "Add to cart"}</button></div></div>`).join("");
    const reviewRows = reviews.length ? reviews.map(r => `<article class="review-item"><div class="review-top">${ratePill(Number(r.rating))}<b>${escapeHtml(r.full_name)}</b></div><p>${escapeHtml(r.review_text || "Verified demo review.")}</p><small>${new Date(r.created_at).toLocaleDateString("en-IN")}</small></article>`).join("") : `<div class="empty-state">No reviews yet.</div>`;
    view.innerHTML = `
      <div class="breadcrumbs"><a href="/" data-home-link>Home</a><span>›</span><a href="/category/${p.category_id}" data-category-link="${p.category_id}">${escapeHtml(p.category_name)}</a><span>›</span><span>${escapeHtml(p.product_name)}</span></div>
      <div class="card pd">
        <div class="pd-left"><div class="pd-img">${productImg(p)}<button class="wish" data-wish="${p.product_id}" aria-label="Add to wishlist">♡</button></div>
          <div class="pd-actions"><button class="btn-cart" data-add="${best.listing_id}" ${stock < 1 ? "disabled" : ""}>Add to cart</button><button class="btn-buy" data-buy="${best.listing_id}" ${stock < 1 ? "disabled" : ""}>Buy now</button><button class="small-btn" id="wish-add" data-wish="${p.product_id}" style="margin-left:8px">♡ Wishlist</button></div></div>
        <div class="pd-right">
          <div class="eyebrow">${escapeHtml(p.brand_name || p.category_name)}</div>
          <h1>${escapeHtml(p.product_name)}</h1>
          <div class="pd-rate">${ratePill(avg)}<a href="#customer-reviews">${reviews.length} review${reviews.length === 1 ? "" : "s"}</a></div>
          <div class="pd-special">Special price</div>
          <div class="pd-price"><b>${money(best.effective_price)}</b>${discountPct(best) ? `<del>${money(best.price)}</del><span class="off">${discountPct(best)}% off</span>` : ""}</div>
          <div class="pd-block"><span>Available offers</span><ul class="pd-offers"><li>Use coupon <b>WELCOME10</b> at checkout for 10% off orders above ₹1,000</li><li>Use coupon <b>SAVE200</b> at checkout for ₹200 off orders above ₹2,500</li></ul></div>
          <div class="pd-block"><span>Delivery</span><span>${stock < 1 ? "Currently unavailable" : stock <= 5 ? `Only ${stock} left — order soon` : "In stock · Delivery options at checkout"}</span></div>
          <div class="pd-block"><span>Variant</span><span>${escapeHtml(best.variant_name)}</span></div>
          <div class="pd-block"><span>Description</span><span>${escapeHtml(p.description || "")}</span></div>
        </div>
      </div>
      <section class="card pd-section"><h2>Sellers &amp; offers</h2><div class="inner">${offerRows}</div></section>
      <section class="card pd-section" id="customer-reviews"><h2>Ratings &amp; reviews</h2><div class="inner"><div class="review-summary">${ratePill(avg)}<span>Based on ${reviews.length} review${reviews.length === 1 ? "" : "s"}</span></div><div class="review-grid">${reviewRows}</div></div></section>
      <section class="card pd-section" id="mongo-specs" style="display:none"></section>
      <section class="card pd-section" id="write-review"><h2>Write a review</h2><div class="inner">${state.user ? `<form id="review-form" class="form-stack"><label>Rating<select name="rating"><option>5</option><option>4</option><option>3</option><option>2</option><option>1</option></select></label><label>Your review<input name="review_text" maxlength="300" placeholder="What did you think?"></label><button class="primary-button" type="submit">Submit review</button></form>` : `<p>Sign in to review this product.</p>`}</div></section>
      <div id="also-viewed" class="stack" style="margin-top:10px"></div>
      <div id="similar" class="stack" style="margin-top:10px"></div>`;
    api(`/api/products/${productId}/specs`).then(r => {
      const box = $("#mongo-specs"); if (!box || !r.specs) return;
      const fmt = v => Array.isArray(v) ? v.join(", ") : typeof v === "boolean" ? (v ? "Yes" : "No") : v === null ? "—" : v;
      box.style.display = ""; box.innerHTML = `<h2>Specifications <small style="font-weight:500;color:#878787">· served from MongoDB</small></h2><div class="inner"><table class="admin-table"><tbody>${Object.entries(r.specs).map(([k, v]) => `<tr><td>${escapeHtml(k.replaceAll("_", " "))}</td><td>${escapeHtml(fmt(v))}</td></tr>`).join("")}</tbody></table><p>${(r.highlights || []).map(h => `<span class="off" style="margin-right:8px">${escapeHtml(h)}</span>`).join("")}</p></div>`;
    }).catch(() => {});
    api(`/api/products/${productId}/also-viewed`).then(list => {
      const box = $("#also-viewed"); if (box && list.length) { box.innerHTML = shelf("Customers also viewed (MongoDB clickstream)", list, { categoryId: p.category_id }); initShelves(); }
    }).catch(() => {});
    const rf = $("#review-form");
    if (rf) rf.addEventListener("submit", async e => {
      e.preventDefault(); const fd = new FormData(rf);
      try { const r = await api("/api/reviews", { method: "POST", body: JSON.stringify({ product_id: Number(productId), rating: Number(fd.get("rating")), review_text: fd.get("review_text") }) }); showToast(`Review saved. A trigger recomputed the rating: ${r.rating} ★ (${r.review_count} reviews).`); renderProductPage(productId); }
      catch (err) { showToast(err.message); }
    });
    // similar products shelf
    api(`/api/products?category=${p.category_id}&limit=24&sort=recommended`).then(r => {
      const sim = dedupeProducts(r.products).filter(x => x.product_id !== p.product_id);
      const box = $("#similar"); if (box && sim.length) { box.innerHTML = shelf(`More in ${p.category_name}`, sim, { categoryId: p.category_id }); initShelves(); }
    }).catch(() => {});
  } catch (error) { view.innerHTML = `<div class="empty-state card"><b>We couldn't load this product.</b><p>${escapeHtml(error.message)}</p><a href="/" data-home-link>Back to home</a></div>`; }
}

/* ---------- router ---------- */
async function renderRoute() {
  clearInterval(carouselTimer);
  if (state.user && state.user.role === "admin") { await showAdmin(); return; }
  const path = location.pathname;
  renderCategoryBar();
  if (path.startsWith("/product/")) { state.q = ""; await renderProductPage(path.split("/")[2]); return; }
  if (path.startsWith("/category/")) { state.q = ""; $("#search-input").value = ""; await renderCategoryPage(path.split("/")[2], false); return; }
  if (path === "/search") { state.q = new URLSearchParams(location.search).get("q") || ""; $("#search-input").value = state.q; await renderCategoryPage("", true); return; }
  await renderHome();
}
$("#account-button").addEventListener("click", () => state.user ? (state.user.role === "admin" ? showAdmin() : openModal(`<h2>Hi, ${escapeHtml(state.user.full_name.split(" ")[0])}.</h2><p>${escapeHtml(state.user.email)}</p><div class="modal-list"><button class="secondary-button" id="profile-orders">View orders</button><button class="secondary-button" id="profile-logout">Sign out</button></div>`)) : authModal("login"));

/* ================= events ================= */
(function initSuggest() {
  const input = $("#search-input"); let timer; const box = document.createElement("div"); box.className = "suggest-box"; box.hidden = true; $("#search-form").style.position = "relative"; $("#search-form").appendChild(box);
  input.addEventListener("input", () => {
    clearTimeout(timer); const q = input.value.trim();
    if (q.length < 2) { box.hidden = true; return; }
    timer = setTimeout(async () => {
      try { const list = await api(`/api/search/suggest?q=${encodeURIComponent(q)}`);
        box.innerHTML = list.map(x => `<a href="/product/${x.product_id}" data-suggest="${x.product_id}"><b>${escapeHtml(x.name)}</b><small>${escapeHtml(x.category)}</small></a>`).join(""); box.hidden = !list.length;
        $$("[data-suggest]", box).forEach(a => a.addEventListener("click", ev => { ev.preventDefault(); box.hidden = true; navigate(`/product/${a.dataset.suggest}`); }));
      } catch (_) {}
    }, 180);
  });
  document.addEventListener("click", e => { if (!box.contains(e.target) && e.target !== input) box.hidden = true; });
})();
$("#search-form").addEventListener("submit", e => { e.preventDefault(); const q = $("#search-input").value.trim(); state.q = q; navigate(`/search?q=${encodeURIComponent(q)}`); });
window.addEventListener("popstate", () => renderRoute());
$("#cart-button").addEventListener("click", showCart);
$("#logout-button").addEventListener("click", () => api("/api/auth/logout", { method: "POST" }).then(async () => { closeModal(); await refreshUser(); navigate("/"); showToast("Signed out of this tab."); }).catch(err => showToast(err.message)));
$("#orders-button").addEventListener("click", showOrders);
async function showWishlist() {
  if (!state.user) return authModal("login");
  try {
    const items = await api("/api/wishlist");
    openModal(`<span class="eyebrow">SAVED IN MONGODB</span><h2 id="modal-title">Your wishlist</h2><p>One document per user, items embedded as an array. Current prices come from MySQL.</p>
      ${items.length ? `<div class="modal-list">${items.map(i => `<div class="modal-row"><span><b>${escapeHtml(i.name)}</b><br><small>Saved at ${money(i.price_when_added)} · ${new Date(i.added_at).toLocaleDateString("en-IN")}</small>${i.price_dropped ? `<br><small style="color:#0a8a3a"><b>Price dropped to ${money(i.price_now)}</b></small>` : i.price_now != null ? `<br><small>Now ${money(i.price_now)}</small>` : ""}</span><span><button class="small-btn" data-wish-open="${i.product_id}">View</button> <button class="small-btn" data-wish-del="${i.product_id}">Remove</button></span></div>`).join("")}</div>` : `<div class="empty-state">Nothing saved yet. Use the ♡ Wishlist button on a product page.</div>`}`);
    $$("[data-wish-open]").forEach(b => b.addEventListener("click", () => { $("#modal-backdrop").classList.add("hidden"); showProduct(b.dataset.wishOpen); }));
    $$("[data-wish-del]").forEach(b => b.addEventListener("click", async () => { try { await api(`/api/wishlist/${b.dataset.wishDel}`, { method: "DELETE" }); showWishlist(); } catch (e) { showToast(e.message); } }));
  } catch (e) { showToast(e.message); }
}
$("#wishlist-button").addEventListener("click", showWishlist);
document.addEventListener("click", async e => {
  const b = e.target.closest("[data-wish]"); if (!b) return;
  if (!state.user) return authModal("login");
  try { const r = await api("/api/wishlist", { method: "POST", body: JSON.stringify({ product_id: Number(b.dataset.wish) }) }); showToast(r.message); } catch (err) { showToast(err.message); }
});
$("#wallet-button").addEventListener("click", showWallet);
document.addEventListener("click", e => {
  const add = e.target.closest("[data-add]"); if (add) addToCart(add.dataset.add);
  const buy = e.target.closest("[data-buy]"); if (buy) { (async () => { if (!state.user) { authModal("login"); showToast("Sign in to continue."); return; } try { await api("/api/cart/items", { method: "POST", body: JSON.stringify({ listing_id: Number(buy.dataset.buy), quantity: 1 }) }); await refreshCartCount(); showCheckout(); } catch (err) { showToast(err.message); } })(); }
  const productLink = e.target.closest("[data-product-link]"); if (productLink) { e.preventDefault(); navigate(`/product/${productLink.dataset.productLink}`); }
  const catLink = e.target.closest("[data-category-link]"); if (catLink) { e.preventDefault(); navigate(`/category/${catLink.dataset.categoryLink}`); }
  const homeLink = e.target.closest("[data-home-link]"); if (homeLink) { e.preventDefault(); navigate("/"); }
  const anyLink = e.target.closest("[data-link]"); if (anyLink) { const h = anyLink.getAttribute("href"); if (h && h.startsWith("/")) { e.preventDefault(); navigate(h); } }
  const scroller = e.target.closest("[data-scroll]"); if (scroller) { const track = $(".shelf-track", scroller.closest(".shelf-scroll")); track.scrollBy({ left: Number(scroller.dataset.scroll) * track.clientWidth * 0.85, behavior: "smooth" }); }
  const wish = e.target.closest("[data-wish]"); if (wish) { if (!state.user) return authModal("login"); wish.classList.toggle("active"); wish.textContent = wish.classList.contains("active") ? "♥" : "♡"; showToast("Wishlist UI preview: persistent wishlist can be added as a next module."); }
  if (e.target.id === "profile-orders") showOrders();
  if (e.target.id === "profile-logout") api("/api/auth/logout", { method: "POST" }).then(async () => { closeModal(); await refreshUser(); showToast("Signed out."); }).catch(err => showToast(err.message));
});

initDbmsSimulator();
(async function init() {
  try { await refreshUser(); await loadCategories(); await renderRoute(); }
  catch (error) { $("#view").innerHTML = `<div class="empty-state card">Could not load the store. Check that MySQL is running and the database schema and seed data have been imported.</div>`; showToast(error.message); }
})();