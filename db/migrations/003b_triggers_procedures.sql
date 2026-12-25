-- =====================================================================
-- 003b  Triggers + stored procedures (the business logic lives HERE)
-- Run after 003a.  Safe to re-run.
-- Error convention: SQLSTATE '45000', MESSAGE_TEXT = 'E<http>:<message>'
-- =====================================================================
SET NAMES utf8mb4;   -- required: messages contain · → ₹ ≥
USE retaildb;

DROP TRIGGER IF EXISTS trg_listing_price_audit;
DROP TRIGGER IF EXISTS trg_listing_price_guard;
DROP TRIGGER IF EXISTS trg_inventory_audit;
DROP TRIGGER IF EXISTS trg_orders_ai;
DROP TRIGGER IF EXISTS trg_orders_bu;
DROP TRIGGER IF EXISTS trg_orders_au;
DROP TRIGGER IF EXISTS trg_orders_bd;
DROP TRIGGER IF EXISTS trg_order_items_bi;
DROP TRIGGER IF EXISTS trg_reviews_ai;
DROP TRIGGER IF EXISTS trg_reviews_au;
DROP TRIGGER IF EXISTS trg_reviews_ad;
DROP TRIGGER IF EXISTS trg_wallet_tx_bu;
DROP TRIGGER IF EXISTS trg_wallet_tx_bd;
DROP TRIGGER IF EXISTS trg_users_ai;

DROP PROCEDURE IF EXISTS sp_refresh_product_rating;
DROP PROCEDURE IF EXISTS sp_add_to_cart;
DROP PROCEDURE IF EXISTS sp_place_order;
DROP PROCEDURE IF EXISTS sp_cancel_order;
DROP PROCEDURE IF EXISTS sp_update_price;
DROP PROCEDURE IF EXISTS sp_adjust_stock;
DROP PROCEDURE IF EXISTS sp_wallet_topup;
DROP PROCEDURE IF EXISTS sp_set_order_status;
DROP PROCEDURE IF EXISTS sp_restock_low_items;

DELIMITER $$

-- =====================================================================
-- TRIGGERS
-- =====================================================================

-- (1) AFTER UPDATE audit: price history -------------------------------
CREATE TRIGGER trg_listing_price_audit AFTER UPDATE ON seller_listings
FOR EACH ROW
BEGIN
  IF OLD.price <> NEW.price THEN
    INSERT INTO price_history (listing_id, old_price, new_price, changed_by, change_reason)
    VALUES (NEW.listing_id, OLD.price, NEW.price, @actor_id, COALESCE(@change_reason, 'Price update'));
    CALL sp_trace('trigger','trg_listing_price_audit','audit_row','AFTER UPDATE trigger · OLD/NEW values','success',
      CONCAT('Price of listing #', NEW.listing_id, ' changed ', OLD.price, ' → ', NEW.price, '; price_history row written automatically.'),
      'price_history', 'INSERT INTO price_history (listing_id, old_price, new_price, ...) VALUES (NEW.listing_id, OLD.price, NEW.price, ...)');
  END IF;
END$$

-- (2) BEFORE UPDATE business rule: block absurd price drops (typo guard) ---
CREATE TRIGGER trg_listing_price_guard BEFORE UPDATE ON seller_listings
FOR EACH ROW
BEGIN
  IF NEW.price < OLD.price * 0.30 AND COALESCE(@allow_big_drop, 0) = 0 THEN
    CALL sp_trace('trigger','trg_listing_price_guard','rule_violation','BEFORE UPDATE trigger · business rule (assertion emulation)','error',
      CONCAT('Rejected: price would fall from ', OLD.price, ' to ', NEW.price, ' (> 70% drop).'), 'seller_listings', NULL);
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E400:A price cannot drop by more than 70% in one update.';
  END IF;
END$$

-- (3) AFTER UPDATE audit + alert on a different table ---------------------
CREATE TRIGGER trg_inventory_audit AFTER UPDATE ON inventory
FOR EACH ROW
BEGIN
  DECLARE v_old_av INT; DECLARE v_new_av INT;
  IF OLD.quantity <> NEW.quantity THEN
    INSERT INTO inventory_audit (listing_id, old_quantity, new_quantity, changed_by, change_reason)
    VALUES (NEW.listing_id, OLD.quantity, NEW.quantity, @actor_id, COALESCE(@change_reason, 'Inventory update'));
    CALL sp_trace('trigger','trg_inventory_audit','audit_row','AFTER UPDATE trigger · audit trail','success',
      CONCAT('Stock of listing #', NEW.listing_id, ' changed ', OLD.quantity, ' → ', NEW.quantity, '; inventory_audit row written.'),
      'inventory_audit', 'INSERT INTO inventory_audit (...) VALUES (NEW.listing_id, OLD.quantity, NEW.quantity, ...)');
  END IF;
  SET v_old_av = OLD.quantity - OLD.reserved_quantity, v_new_av = NEW.quantity - NEW.reserved_quantity;
  IF v_new_av <= 5 AND v_old_av > 5 THEN
    INSERT INTO stock_alerts (listing_id, available) VALUES (NEW.listing_id, v_new_av);
    CALL sp_trace('trigger','trg_inventory_audit','low_stock_alert','AFTER UPDATE trigger · cascading write to another table','warning',
      CONCAT('Available stock fell to ', v_new_av, ' → stock_alerts row created for listing #', NEW.listing_id, '.'), 'stock_alerts', NULL);
  ELSEIF v_new_av > 5 AND v_old_av <= 5 THEN
    UPDATE stock_alerts SET resolved = TRUE WHERE listing_id = NEW.listing_id AND resolved = FALSE;
    CALL sp_trace('trigger','trg_inventory_audit','alert_resolved','AFTER UPDATE trigger','success',
      CONCAT('Stock recovered to ', v_new_av, ' → open alerts for listing #', NEW.listing_id, ' resolved.'), 'stock_alerts', NULL);
  END IF;
END$$

-- (4) Orders: lifecycle history written by the DATABASE, not by Node ---------
CREATE TRIGGER trg_orders_ai AFTER INSERT ON orders
FOR EACH ROW
BEGIN
  INSERT INTO order_status_history (order_id, old_status, new_status, changed_by, note)
  VALUES (NEW.order_id, NULL, NEW.order_status, COALESCE(@actor_id, NEW.user_id), 'Order created');
  CALL sp_trace('trigger','trg_orders_ai','history_row','AFTER INSERT trigger · lifecycle history','success',
    CONCAT('Order #', NEW.order_id, ' created as ', NEW.order_status, '; first order_status_history row written.'), 'order_status_history', NULL);
END$$

CREATE TRIGGER trg_orders_bu BEFORE UPDATE ON orders
FOR EACH ROW
BEGIN
  IF NOT fn_order_status_can_move(OLD.order_status, NEW.order_status) THEN
    CALL sp_trace('trigger','trg_orders_bu','illegal_transition','BEFORE UPDATE trigger · state machine','error',
      CONCAT('Blocked ', OLD.order_status, ' → ', NEW.order_status, ' on order #', OLD.order_id, '.'), 'orders', NULL);
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E409:Illegal order status change for this order.';
  END IF;
END$$

CREATE TRIGGER trg_orders_au AFTER UPDATE ON orders
FOR EACH ROW
BEGIN
  IF OLD.order_status <> NEW.order_status THEN
    INSERT INTO order_status_history (order_id, old_status, new_status, changed_by, note)
    VALUES (NEW.order_id, OLD.order_status, NEW.order_status, @actor_id, COALESCE(@change_reason, 'Status updated'));
    CALL sp_trace('trigger','trg_orders_au','history_row','AFTER UPDATE trigger · lifecycle history','success',
      CONCAT('Order #', NEW.order_id, ': ', OLD.order_status, ' → ', NEW.order_status, ' recorded in order_status_history.'), 'order_status_history', NULL);
  END IF;
END$$

CREATE TRIGGER trg_orders_bd BEFORE DELETE ON orders
FOR EACH ROW
BEGIN
  IF OLD.order_status NOT IN ('cancelled') THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E409:Only cancelled orders may be deleted (financial records are protected).';
  END IF;
END$$

-- (5) Consistency rule that CHECK cannot express (multi-column arithmetic with a message) ---
CREATE TRIGGER trg_order_items_bi BEFORE INSERT ON order_items
FOR EACH ROW
BEGIN
  IF ROUND(NEW.unit_price * NEW.quantity - NEW.discount_amount, 2) <> NEW.line_total THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E500:order_items.line_total must equal unit_price*quantity - discount.';
  END IF;
END$$

-- (6) Denormalised aggregate kept correct by triggers (rating + review_count) ---
CREATE PROCEDURE sp_refresh_product_rating(IN p_product BIGINT)
BEGIN
  UPDATE products
     SET rating       = COALESCE((SELECT ROUND(AVG(rating), 1) FROM reviews WHERE product_id = p_product), 0),
         review_count = (SELECT COUNT(*) FROM reviews WHERE product_id = p_product)
   WHERE product_id = p_product;
  CALL sp_trace('procedure','sp_refresh_product_rating','recompute','Derived data · maintained by trigger','success',
    CONCAT('products.rating and review_count recomputed for product #', p_product, ' from the reviews table.'), 'products', NULL);
END$$

CREATE TRIGGER trg_reviews_ai AFTER INSERT ON reviews FOR EACH ROW
BEGIN
  CALL sp_trace('trigger','trg_reviews_ai','fired','AFTER INSERT trigger','info', CONCAT('New ', NEW.rating, '★ review on product #', NEW.product_id, '.'), 'reviews', NULL);
  CALL sp_refresh_product_rating(NEW.product_id);
END$$
CREATE TRIGGER trg_reviews_au AFTER UPDATE ON reviews FOR EACH ROW
BEGIN CALL sp_refresh_product_rating(NEW.product_id); END$$
CREATE TRIGGER trg_reviews_ad AFTER DELETE ON reviews FOR EACH ROW
BEGIN CALL sp_refresh_product_rating(OLD.product_id); END$$

-- (7) Append-only ledger: money history can never be edited ---------------
CREATE TRIGGER trg_wallet_tx_bu BEFORE UPDATE ON wallet_transactions FOR EACH ROW
BEGIN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E409:wallet_transactions is an append-only ledger.'; END$$
CREATE TRIGGER trg_wallet_tx_bd BEFORE DELETE ON wallet_transactions FOR EACH ROW
BEGIN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E409:wallet_transactions is an append-only ledger.'; END$$
-- (FK ON DELETE CASCADE does not fire triggers, so deleting a whole user still works.)

-- (8) New account => cart + wallet are created by the database ---------------
CREATE TRIGGER trg_users_ai AFTER INSERT ON users FOR EACH ROW
BEGIN
  INSERT IGNORE INTO carts (user_id) VALUES (NEW.user_id);
  INSERT IGNORE INTO wallet_accounts (user_id, balance) VALUES (NEW.user_id, 0.00);
  CALL sp_trace('trigger','trg_users_ai','provision','AFTER INSERT trigger · provisioning','success',
    CONCAT('User #', NEW.user_id, ' registered → empty cart and wallet created automatically.'), 'carts', NULL);
END$$

-- =====================================================================
-- STORED PROCEDURES
-- =====================================================================

CREATE PROCEDURE sp_add_to_cart(IN p_user BIGINT, IN p_listing BIGINT, IN p_qty INT)
BEGIN
  DECLARE v_cart BIGINT; DECLARE v_have INT DEFAULT 0; DECLARE v_avail INT;
  IF p_qty < 1 OR p_qty > 20 THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E400:Choose a valid quantity (1–20).'; END IF;
  IF NOT EXISTS (SELECT 1 FROM seller_listings sl JOIN sellers s ON s.seller_id = sl.seller_id
                 WHERE sl.listing_id = p_listing AND sl.listing_status = 'active' AND s.status = 'active') THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E404:Listing unavailable.';
  END IF;
  SELECT cart_id INTO v_cart FROM carts WHERE user_id = p_user;
  IF v_cart IS NULL THEN INSERT INTO carts (user_id) VALUES (p_user); SET v_cart = LAST_INSERT_ID(); END IF;
  SELECT COALESCE(SUM(quantity), 0) INTO v_have FROM cart_items WHERE cart_id = v_cart AND listing_id = p_listing;
  SET v_avail = fn_available_stock(p_listing);
  CALL sp_trace('procedure','sp_add_to_cart','stock_check','Function call · fn_available_stock()','info',
    CONCAT('Available ', v_avail, ', already in cart ', v_have, ', requested ', p_qty, '.'), 'inventory', 'SELECT fn_available_stock(listing_id)');
  IF v_have + p_qty > v_avail THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E409:Not enough stock available.'; END IF;
  INSERT INTO cart_items (cart_id, listing_id, quantity) VALUES (v_cart, p_listing, p_qty)
    ON DUPLICATE KEY UPDATE quantity = LEAST(quantity + VALUES(quantity), 20);
  CALL sp_trace('procedure','sp_add_to_cart','upsert','UNIQUE(cart_id, listing_id) · INSERT … ON DUPLICATE KEY UPDATE','success',
    IF(v_have > 0, 'Listing already in cart → quantity incremented instead of inserting a duplicate row.', 'New cart line inserted.'),
    'cart_items', 'INSERT INTO cart_items (...) VALUES (...) ON DUPLICATE KEY UPDATE quantity = LEAST(quantity + VALUES(quantity), 20)');
END$$

-- ---------------------------------------------------------------------
-- sp_place_order : the whole checkout, inside the database.
--   cursor #1  walks the cart (locking inventory rows, in key order => no deadlocks)
--   SAVEPOINT  marks the point we can partially roll back to
--   cursor #2  reserves stock line by line
--   payment    failure => ROLLBACK TO SAVEPOINT (stock reservation undone, order kept as 'cancelled')
--   success    => set-based UPDATE finalises stock; COMMIT
--   any error  => EXIT HANDLER does a full ROLLBACK and re-raises
-- ---------------------------------------------------------------------
CREATE PROCEDURE sp_place_order(
  IN  p_user BIGINT, IN p_address BIGINT, IN p_coupon VARCHAR(40), IN p_method VARCHAR(20), IN p_simulate_fail BOOLEAN,
  OUT o_order_id BIGINT, OUT o_status VARCHAR(20), OUT o_total DECIMAL(12,2),
  OUT o_pay_status VARCHAR(12), OUT o_reference VARCHAR(100))
BEGIN
  DECLARE v_done INT DEFAULT 0;
  DECLARE v_listing BIGINT; DECLARE v_qty INT; DECLARE v_stock INT; DECLARE v_reserved INT;
  DECLARE v_pname VARCHAR(180); DECLARE v_vname VARCHAR(120);
  DECLARE v_price DECIMAL(12,2); DECLARE v_eff DECIMAL(12,2);
  DECLARE v_subtotal DECIMAL(12,2) DEFAULT 0; DECLARE v_discount DECIMAL(12,2) DEFAULT 0; DECLARE v_total DECIMAL(12,2) DEFAULT 0;
  DECLARE v_lines INT DEFAULT 0; DECLARE v_addr BIGINT;
  DECLARE v_wallet BIGINT; DECLARE v_balance DECIMAL(12,2); DECLARE v_next DECIMAL(12,2);
  DECLARE v_coupon_id BIGINT; DECLARE v_err VARCHAR(255); DECLARE v_msg VARCHAR(128);

  DECLARE c_cart CURSOR FOR
    SELECT ci.listing_id, ci.quantity, p.product_name, pv.variant_name, sl.price, i.quantity, i.reserved_quantity
    FROM carts c
    JOIN cart_items ci       ON ci.cart_id = c.cart_id
    JOIN seller_listings sl  ON sl.listing_id = ci.listing_id
    JOIN product_variants pv ON pv.variant_id = sl.variant_id
    JOIN products p          ON p.product_id = pv.product_id
    JOIN inventory i         ON i.listing_id = sl.listing_id
    WHERE c.user_id = p_user AND sl.listing_status = 'active'
    ORDER BY ci.listing_id
    FOR UPDATE OF i;
  DECLARE c_items CURSOR FOR
    SELECT listing_id, quantity FROM order_items WHERE order_id = o_order_id ORDER BY listing_id;

  DECLARE CONTINUE HANDLER FOR NOT FOUND SET v_done = 1;
  DECLARE EXIT HANDLER FOR SQLEXCEPTION
  BEGIN
    GET DIAGNOSTICS CONDITION 1 v_err = MESSAGE_TEXT;
    ROLLBACK;
    CALL sp_trace('procedure','sp_place_order','rollback','ACID · Atomicity · EXIT HANDLER → ROLLBACK','error',
      CONCAT('Whole checkout undone. Cause: ', LEFT(v_err, 200)), NULL, 'ROLLBACK');
    RESIGNAL;
  END;

  SET @actor_id = COALESCE(@actor_id, p_user);
  SET @change_reason = 'Checkout';

  START TRANSACTION;
  CALL sp_trace('procedure','sp_place_order','begin','ACID · Atomicity','info',
    'START TRANSACTION — order, stock, payment, wallet and coupon changes will commit together or not at all.', NULL, 'START TRANSACTION');

  SELECT address_id INTO v_addr FROM addresses WHERE address_id = p_address AND user_id = p_user FOR UPDATE;
  IF v_addr IS NULL THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E400:Choose one of your saved delivery addresses.'; END IF;

  INSERT INTO orders (user_id, address_id, order_status, subtotal, discount_total, grand_total, coupon_code)
  VALUES (p_user, p_address, 'pending_payment', 0, 0, 0, NULLIF(p_coupon, ''));
  SET o_order_id = LAST_INSERT_ID();
  CALL sp_trace('procedure','sp_place_order','insert_order','DML · PK / FK · AUTO_INCREMENT','success',
    CONCAT('Order #', o_order_id, ' inserted (still uncommitted).'), 'orders', 'INSERT INTO orders (user_id, address_id, order_status, ...)');

  -- ---- pass 1: cursor over cart ------------------------------------
  OPEN c_cart;
  cart_loop: LOOP
    FETCH c_cart INTO v_listing, v_qty, v_pname, v_vname, v_price, v_stock, v_reserved;
    IF v_done = 1 THEN LEAVE cart_loop; END IF;
    SET v_lines = v_lines + 1;
    IF v_stock - v_reserved < v_qty THEN
      SET v_msg = CONCAT('E409:Not enough stock for ', LEFT(v_pname, 60), '. Update your cart and try again.');
      SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = v_msg;
    END IF;
    SET v_eff = fn_effective_price(v_listing);
    SET v_subtotal = v_subtotal + v_eff * v_qty;
    INSERT INTO order_items (order_id, listing_id, product_name_snapshot, variant_snapshot, unit_price, quantity, discount_amount, line_total)
    VALUES (o_order_id, v_listing, v_pname, v_vname, v_price, v_qty, ROUND((v_price - v_eff) * v_qty, 2), ROUND(v_eff * v_qty, 2));
  END LOOP;
  CLOSE c_cart;
  IF v_lines = 0 THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E400:Your cart is empty.'; END IF;
  CALL sp_trace('procedure','sp_place_order','cursor_cart','Cursor · SELECT … FOR UPDATE OF inventory','success',
    CONCAT(v_lines, ' cart line(s) fetched one-by-one. Inventory rows are locked; this transaction now holds ',
           fn_my_lock_count(), ' InnoDB record lock(s) (live from performance_schema.data_locks).'),
    'inventory', 'DECLARE c_cart CURSOR FOR SELECT … ORDER BY listing_id FOR UPDATE OF i; FETCH …');
  CALL sp_trace('procedure','sp_place_order','pricing','Function call · fn_effective_price()','success',
    CONCAT('Each line priced by fn_effective_price(listing) so the charged price equals the displayed promotion price. Subtotal ₹', ROUND(v_subtotal, 2), '.'),
    'order_items', 'INSERT INTO order_items (... unit_price, discount_amount, line_total) — trigger trg_order_items_bi validates arithmetic');

  SET v_subtotal = ROUND(v_subtotal, 2);
  IF p_coupon IS NOT NULL AND p_coupon <> '' THEN
    SET v_discount = fn_coupon_discount(p_coupon, v_subtotal);
    CALL sp_trace('procedure','sp_place_order','coupon','Function call · fn_coupon_discount()','success',
      CONCAT('Coupon ', p_coupon, ' accepted: ₹', v_discount, ' off.'), 'coupons', 'SELECT fn_coupon_discount(code, subtotal)');
  END IF;
  SET v_total = ROUND(v_subtotal - v_discount, 2);
  UPDATE orders SET subtotal = v_subtotal, discount_total = v_discount, grand_total = v_total WHERE order_id = o_order_id;

  SAVEPOINT sp_priced;
  CALL sp_trace('procedure','sp_place_order','savepoint','TCL · SAVEPOINT','info',
    'SAVEPOINT sp_priced — everything above is kept even if the stock reservation / payment below has to be undone.', NULL, 'SAVEPOINT sp_priced');

  -- ---- pass 2: cursor over order_items => reserve stock ------------
  SET v_done = 0;
  OPEN c_items;
  res_loop: LOOP
    FETCH c_items INTO v_listing, v_qty;
    IF v_done = 1 THEN LEAVE res_loop; END IF;
    UPDATE inventory SET reserved_quantity = reserved_quantity + v_qty
     WHERE listing_id = v_listing AND quantity - reserved_quantity >= v_qty;
    IF ROW_COUNT() = 0 THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E409:Stock changed during checkout. Please try again.'; END IF;
  END LOOP;
  CLOSE c_items;
  CALL sp_trace('procedure','sp_place_order','reserve_stock','Conditional UPDATE · optimistic guard under lock','success',
    'reserved_quantity raised for every line (UPDATE … WHERE quantity − reserved_quantity ≥ qty). CHECK(reserved ≤ quantity) is the last line of defence.',
    'inventory', 'UPDATE inventory SET reserved_quantity = reserved_quantity + ? WHERE listing_id = ? AND quantity - reserved_quantity >= ?');

  -- ---- payment -------------------------------------------------------
  SET o_total = v_total;
  SET o_reference = CONCAT('RDB-', UPPER(SUBSTRING(REPLACE(UUID(), '-', ''), 1, 10)));
  SET o_pay_status = CASE WHEN p_method = 'cash_on_delivery' THEN 'pending'
                          WHEN p_simulate_fail THEN 'failed' ELSE 'successful' END;

  IF o_pay_status = 'failed' THEN
    ROLLBACK TO SAVEPOINT sp_priced;
    CALL sp_trace('procedure','sp_place_order','rollback_to_savepoint','TCL · ROLLBACK TO SAVEPOINT (partial rollback)','warning',
      'Payment failed → ROLLBACK TO SAVEPOINT sp_priced: the stock reservation vanished in ONE statement, while the order + items rows are preserved.', 'inventory', 'ROLLBACK TO SAVEPOINT sp_priced');
    INSERT INTO payments (order_id, payment_method, amount, payment_status, reference_code) VALUES (o_order_id, p_method, v_total, 'failed', o_reference);
    SET @change_reason = 'Simulated payment failed';
    UPDATE orders SET order_status = 'cancelled' WHERE order_id = o_order_id;
    COMMIT;
    SET o_status = 'cancelled';
    CALL sp_trace('procedure','sp_place_order','commit_failed','ACID · COMMIT of the cancelled order','warning',
      'Cancelled order + failed payment committed. No stock was ever deducted.', 'orders', 'COMMIT');
  ELSE
    INSERT INTO payments (order_id, payment_method, amount, payment_status, reference_code) VALUES (o_order_id, p_method, v_total, o_pay_status, o_reference);
    IF p_method = 'wallet_demo' THEN
      INSERT IGNORE INTO wallet_accounts (user_id, balance) VALUES (p_user, 0.00);
      SELECT wallet_id, balance INTO v_wallet, v_balance FROM wallet_accounts WHERE user_id = p_user FOR UPDATE;
      CALL sp_trace('procedure','sp_place_order','wallet_lock','Row lock · SELECT … FOR UPDATE','success',
        CONCAT('Wallet row locked (balance ₹', v_balance, '). A parallel checkout would have to wait here, so the same money cannot be spent twice.'), 'wallet_accounts', 'SELECT wallet_id, balance FROM wallet_accounts WHERE user_id = ? FOR UPDATE');
      IF v_balance < v_total THEN
        SET v_msg = CONCAT('E400:Insufficient demo wallet balance. Need ', v_total, ', available ', v_balance, '.');
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = v_msg;
      END IF;
      SET v_next = ROUND(v_balance - v_total, 2);
      UPDATE wallet_accounts SET balance = v_next WHERE wallet_id = v_wallet;
      INSERT INTO wallet_transactions (wallet_id, user_id, transaction_type, amount, balance_after, reference_type, reference_id, note)
      VALUES (v_wallet, p_user, 'debit', v_total, v_next, 'order', o_order_id, 'Demo wallet checkout payment');
      CALL sp_trace('procedure','sp_place_order','wallet_debit','Ledger consistency · CHECK(balance ≥ 0)','success',
        CONCAT('Debited ₹', v_total, ' → balance ₹', v_next, '; immutable ledger row appended.'), 'wallet_transactions', NULL);
    END IF;

    -- finalise stock in ONE set-based statement (contrast with the row-by-row cursors above)
    UPDATE inventory i JOIN order_items oi ON oi.listing_id = i.listing_id
       SET i.quantity = i.quantity - oi.quantity, i.reserved_quantity = i.reserved_quantity - oi.quantity
     WHERE oi.order_id = o_order_id;
    CALL sp_trace('procedure','sp_place_order','finalise_stock','Set-based UPDATE … JOIN (vs row-by-row cursor)','success',
      'quantity and reserved_quantity adjusted for all lines at once; audit/alert triggers fire once per changed row.', 'inventory', 'UPDATE inventory i JOIN order_items oi ON … SET i.quantity = i.quantity − oi.quantity, …');

    SET @change_reason = 'Checkout completed';
    UPDATE orders SET order_status = 'confirmed' WHERE order_id = o_order_id;
    IF p_coupon IS NOT NULL AND p_coupon <> '' THEN
      SELECT coupon_id INTO v_coupon_id FROM coupons WHERE code = p_coupon;
      INSERT INTO coupon_redemptions (coupon_id, user_id, order_id, discount_amount) VALUES (v_coupon_id, p_user, o_order_id, v_discount);
    END IF;
    DELETE ci FROM cart_items ci JOIN carts c ON c.cart_id = ci.cart_id WHERE c.user_id = p_user;
    COMMIT;
    SET o_status = 'confirmed';
    CALL sp_trace('procedure','sp_place_order','commit','ACID · Durability','success',
      CONCAT('COMMIT — order #', o_order_id, ' (₹', v_total, ') is durable; locks released.'), 'orders', 'COMMIT');
  END IF;
END$$

-- ---------------------------------------------------------------------
-- sp_cancel_order : restock (cursor), refund (ledger), coupon restore
-- ---------------------------------------------------------------------
CREATE PROCEDURE sp_cancel_order(IN p_user BIGINT, IN p_order BIGINT, IN p_is_admin BOOLEAN,
                                 OUT o_refund DECIMAL(12,2), OUT o_note VARCHAR(120))
BEGIN
  DECLARE v_done INT DEFAULT 0; DECLARE v_owner BIGINT; DECLARE v_status VARCHAR(20);
  DECLARE v_listing BIGINT; DECLARE v_qty INT; DECLARE v_total DECIMAL(12,2);
  DECLARE v_pstatus VARCHAR(12); DECLARE v_wallet BIGINT; DECLARE v_bal DECIMAL(12,2); DECLARE v_next DECIMAL(12,2);
  DECLARE v_err VARCHAR(255);
  DECLARE c_items CURSOR FOR SELECT listing_id, quantity FROM order_items WHERE order_id = p_order ORDER BY listing_id;
  DECLARE CONTINUE HANDLER FOR NOT FOUND SET v_done = 1;
  DECLARE EXIT HANDLER FOR SQLEXCEPTION
  BEGIN
    GET DIAGNOSTICS CONDITION 1 v_err = MESSAGE_TEXT;
    ROLLBACK;
    CALL sp_trace('procedure','sp_cancel_order','rollback','ACID · Atomicity · EXIT HANDLER → ROLLBACK','error',
      CONCAT('Cancellation undone. Cause: ', LEFT(v_err, 200)), NULL, 'ROLLBACK');
    RESIGNAL;
  END;

  SET @actor_id = COALESCE(@actor_id, p_user);
  SET @change_reason = IF(p_is_admin, 'Cancelled by admin', 'Cancelled by customer');
  SET o_refund = 0, o_note = 'No payment to refund';

  START TRANSACTION;
  SELECT user_id, order_status, grand_total INTO v_owner, v_status, v_total FROM orders WHERE order_id = p_order FOR UPDATE;
  IF v_owner IS NULL OR (v_owner <> p_user AND NOT p_is_admin) THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E404:Order not found.'; END IF;
  IF v_status NOT IN ('confirmed', 'processing') THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E409:Only confirmed or processing orders can be cancelled.';
  END IF;
  CALL sp_trace('procedure','sp_cancel_order','lock_order','Row lock · SELECT … FOR UPDATE','success',
    CONCAT('Order #', p_order, ' locked (status ', v_status, '). A concurrent status change must wait.'), 'orders', 'SELECT … FROM orders WHERE order_id = ? FOR UPDATE');

  OPEN c_items;
  restock: LOOP
    FETCH c_items INTO v_listing, v_qty;
    IF v_done = 1 THEN LEAVE restock; END IF;
    UPDATE inventory SET quantity = quantity + v_qty WHERE listing_id = v_listing;
  END LOOP;
  CLOSE c_items;
  CALL sp_trace('procedure','sp_cancel_order','restock','Cursor · row-by-row compensation','success',
    'Stock returned line by line; inventory audit trigger fires per row.', 'inventory', 'FETCH c_items …; UPDATE inventory SET quantity = quantity + ?');

  SELECT payment_status INTO v_pstatus FROM payments WHERE order_id = p_order FOR UPDATE;
  IF v_pstatus = 'successful' THEN
    UPDATE payments SET payment_status = 'refunded' WHERE order_id = p_order;
    INSERT IGNORE INTO wallet_accounts (user_id, balance) VALUES (v_owner, 0.00);
    SELECT wallet_id, balance INTO v_wallet, v_bal FROM wallet_accounts WHERE user_id = v_owner FOR UPDATE;
    SET v_next = ROUND(v_bal + v_total, 2);
    UPDATE wallet_accounts SET balance = v_next WHERE wallet_id = v_wallet;
    INSERT INTO wallet_transactions (wallet_id, user_id, transaction_type, amount, balance_after, reference_type, reference_id, note)
    VALUES (v_wallet, v_owner, 'refund', v_total, v_next, 'order', p_order, 'Refund for cancelled order');
    SET o_refund = v_total, o_note = 'Refunded to RetailDB wallet';
    CALL sp_trace('procedure','sp_cancel_order','refund','Ledger · refund row','success',
      CONCAT('₹', v_total, ' refunded to wallet (balance ₹', v_next, '); payment marked refunded.'), 'wallet_transactions', NULL);
  END IF;

  DELETE FROM coupon_redemptions WHERE order_id = p_order;
  UPDATE orders SET order_status = 'cancelled' WHERE order_id = p_order;
  COMMIT;
  CALL sp_trace('procedure','sp_cancel_order','commit','ACID · Durability','success', CONCAT('COMMIT — order #', p_order, ' cancelled.'), 'orders', 'COMMIT');
END$$

CREATE PROCEDURE sp_update_price(IN p_listing BIGINT, IN p_price DECIMAL(12,2), IN p_actor BIGINT, IN p_reason VARCHAR(255))
BEGIN
  DECLARE v_old DECIMAL(12,2); DECLARE v_err VARCHAR(255);
  DECLARE EXIT HANDLER FOR SQLEXCEPTION
  BEGIN
    GET DIAGNOSTICS CONDITION 1 v_err = MESSAGE_TEXT;
    ROLLBACK;
    CALL sp_trace('procedure','sp_update_price','rollback','ACID · ROLLBACK','error', CONCAT('Price change undone: ', LEFT(v_err, 200)), NULL, 'ROLLBACK');
    RESIGNAL;
  END;
  SET @actor_id = p_actor, @change_reason = COALESCE(NULLIF(p_reason, ''), 'Price update');
  START TRANSACTION;
  SELECT price INTO v_old FROM seller_listings WHERE listing_id = p_listing FOR UPDATE;
  IF v_old IS NULL THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E404:Listing not found.'; END IF;
  CALL sp_trace('procedure','sp_update_price','lock_row','Row lock · SELECT … FOR UPDATE','success', CONCAT('Listing #', p_listing, ' locked at ₹', v_old, '.'), 'seller_listings', NULL);
  UPDATE seller_listings SET price = p_price WHERE listing_id = p_listing;
  COMMIT;
  CALL sp_trace('procedure','sp_update_price','commit','ACID · COMMIT','success', 'Price update and trigger-written audit row committed together.', 'price_history', 'COMMIT');
END$$

CREATE PROCEDURE sp_adjust_stock(IN p_listing BIGINT, IN p_qty INT, IN p_actor BIGINT, IN p_reason VARCHAR(255))
BEGIN
  DECLARE v_res INT; DECLARE v_err VARCHAR(255);
  DECLARE EXIT HANDLER FOR SQLEXCEPTION
  BEGIN
    GET DIAGNOSTICS CONDITION 1 v_err = MESSAGE_TEXT;
    ROLLBACK;
    CALL sp_trace('procedure','sp_adjust_stock','rollback','ACID · ROLLBACK','error', CONCAT('Stock change undone: ', LEFT(v_err, 200)), NULL, 'ROLLBACK');
    RESIGNAL;
  END;
  SET @actor_id = p_actor, @change_reason = COALESCE(NULLIF(p_reason, ''), 'Admin stock adjustment');
  START TRANSACTION;
  SELECT reserved_quantity INTO v_res FROM inventory WHERE listing_id = p_listing FOR UPDATE;
  IF v_res IS NULL THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E404:Inventory record not found.'; END IF;
  CALL sp_trace('procedure','sp_adjust_stock','lock_row','Row lock · SELECT … FOR UPDATE','success', CONCAT('Inventory row for listing #', p_listing, ' locked (reserved = ', v_res, ').'), 'inventory', NULL);
  IF p_qty < v_res THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E400:Quantity cannot be lower than reserved stock.'; END IF;
  UPDATE inventory SET quantity = p_qty WHERE listing_id = p_listing;
  COMMIT;
  CALL sp_trace('procedure','sp_adjust_stock','commit','ACID · COMMIT','success', 'Stock update and trigger-written audit/alert rows committed.', 'inventory', 'COMMIT');
END$$

CREATE PROCEDURE sp_wallet_topup(IN p_user BIGINT, IN p_amount DECIMAL(12,2), OUT o_balance DECIMAL(12,2))
BEGIN
  DECLARE v_wallet BIGINT; DECLARE v_bal DECIMAL(12,2); DECLARE v_err VARCHAR(255);
  DECLARE EXIT HANDLER FOR SQLEXCEPTION
  BEGIN
    GET DIAGNOSTICS CONDITION 1 v_err = MESSAGE_TEXT;
    ROLLBACK;
    CALL sp_trace('procedure','sp_wallet_topup','rollback','ACID · ROLLBACK','error', CONCAT('Top-up undone: ', LEFT(v_err, 200)), NULL, 'ROLLBACK');
    RESIGNAL;
  END;
  IF p_amount < 1 OR p_amount > 50000 THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E400:Demo top-up must be between 1 and 50,000.'; END IF;
  START TRANSACTION;
  INSERT IGNORE INTO wallet_accounts (user_id, balance) VALUES (p_user, 0.00);
  SELECT wallet_id, balance INTO v_wallet, v_bal FROM wallet_accounts WHERE user_id = p_user FOR UPDATE;
  SET o_balance = ROUND(v_bal + p_amount, 2);
  UPDATE wallet_accounts SET balance = o_balance WHERE wallet_id = v_wallet;
  INSERT INTO wallet_transactions (wallet_id, user_id, transaction_type, amount, balance_after, reference_type, note)
  VALUES (v_wallet, p_user, 'credit', p_amount, o_balance, 'top_up', 'Simulated demo top-up');
  CALL sp_trace('procedure','sp_wallet_topup','ledger','Row lock + ledger append','success',
    CONCAT('Balance ₹', v_bal, ' → ₹', o_balance, ' and a credit row appended to wallet_transactions.'), 'wallet_transactions', NULL);
  COMMIT;
  CALL sp_trace('procedure','sp_wallet_topup','commit','ACID · COMMIT','success', 'Balance and ledger committed atomically.', 'wallet_accounts', 'COMMIT');
END$$

CREATE PROCEDURE sp_set_order_status(IN p_order BIGINT, IN p_status VARCHAR(20), IN p_actor BIGINT)
BEGIN
  DECLARE v_refund DECIMAL(12,2); DECLARE v_note VARCHAR(120);
  SET @actor_id = p_actor, @change_reason = 'Admin status update';
  IF p_status = 'cancelled' THEN
    CALL sp_cancel_order(p_actor, p_order, TRUE, v_refund, v_note);
  ELSE
    UPDATE orders SET order_status = p_status WHERE order_id = p_order;      -- trg_orders_bu validates, trg_orders_au logs
    IF ROW_COUNT() = 0 AND NOT EXISTS (SELECT 1 FROM orders WHERE order_id = p_order) THEN
      SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E404:Order not found.';
    END IF;
  END IF;
END$$

-- Bulk operation with a cursor: top up every low-stock listing.
CREATE PROCEDURE sp_restock_low_items(IN p_threshold INT, IN p_add INT, IN p_actor BIGINT, OUT o_rows INT)
BEGIN
  DECLARE v_done INT DEFAULT 0; DECLARE v_listing BIGINT; DECLARE v_err VARCHAR(255);
  DECLARE c_low CURSOR FOR
    SELECT listing_id FROM inventory WHERE quantity - reserved_quantity <= p_threshold ORDER BY listing_id FOR UPDATE;
  DECLARE CONTINUE HANDLER FOR NOT FOUND SET v_done = 1;
  DECLARE EXIT HANDLER FOR SQLEXCEPTION
  BEGIN
    GET DIAGNOSTICS CONDITION 1 v_err = MESSAGE_TEXT;
    ROLLBACK; RESIGNAL;
  END;
  SET o_rows = 0, @actor_id = p_actor, @change_reason = 'Bulk restock (cursor)';
  START TRANSACTION;
  OPEN c_low;
  lp: LOOP
    FETCH c_low INTO v_listing;
    IF v_done = 1 THEN LEAVE lp; END IF;
    UPDATE inventory SET quantity = quantity + p_add WHERE listing_id = v_listing;
    SET o_rows = o_rows + 1;
  END LOOP;
  CLOSE c_low;
  COMMIT;
  CALL sp_trace('procedure','sp_restock_low_items','bulk','Cursor · bulk maintenance','success',
    CONCAT(o_rows, ' low-stock listing(s) topped up by ', p_add, '; each UPDATE fired the audit/alert trigger.'), 'inventory', NULL);
END$$

DELIMITER ;

-- Backfill derived columns for the seeded reviews (triggers only handle new writes)
UPDATE products p
   SET p.review_count = (SELECT COUNT(*) FROM reviews r WHERE r.product_id = p.product_id),
       p.rating = COALESCE((SELECT ROUND(AVG(r.rating), 1) FROM reviews r WHERE r.product_id = p.product_id), p.rating);

-- Accounts created before trg_users_ai existed get their cart + wallet now.
INSERT IGNORE INTO carts (user_id) SELECT user_id FROM users;
INSERT IGNORE INTO wallet_accounts (user_id, balance) SELECT user_id, 0.00 FROM users;
