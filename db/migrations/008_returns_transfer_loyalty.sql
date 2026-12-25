-- =====================================================================
-- 008  Returns, wallet transfer, loyalty tier, extra triggers, customer-360 view
-- Run AFTER 007. Safe to re-run.
-- =====================================================================
SET NAMES utf8mb4;
USE retaildb;

DROP FUNCTION  IF EXISTS fn_loyalty_tier;
DROP FUNCTION  IF EXISTS fn_mask_email;
DROP PROCEDURE IF EXISTS sp_request_return;
DROP PROCEDURE IF EXISTS sp_resolve_return;
DROP PROCEDURE IF EXISTS sp_wallet_transfer;
DROP TRIGGER   IF EXISTS trg_returns_bi;
DROP TRIGGER   IF EXISTS trg_users_last_admin_bu;
DROP TRIGGER   IF EXISTS trg_users_last_admin_bd;
DROP VIEW      IF EXISTS v_customer_360;

DELIMITER $$

-- (A) Stored FUNCTION: loyalty tier from lifetime spend on non-cancelled orders ------
CREATE FUNCTION fn_loyalty_tier(p_user BIGINT) RETURNS VARCHAR(10)
READS SQL DATA
BEGIN
  DECLARE v_spent DECIMAL(14,2);
  SELECT COALESCE(SUM(grand_total), 0) INTO v_spent
    FROM orders WHERE user_id = p_user AND order_status <> 'cancelled';
  RETURN CASE WHEN v_spent >= 100000 THEN 'Platinum'
              WHEN v_spent >= 40000  THEN 'Gold'
              WHEN v_spent >= 10000  THEN 'Silver'
              ELSE 'Bronze' END;
END$$

-- (B) Stored FUNCTION: privacy masking (a.b@x.com -> a***@x.com) --------------------
CREATE FUNCTION fn_mask_email(p_email VARCHAR(190)) RETURNS VARCHAR(190)
DETERMINISTIC
BEGIN
  RETURN CONCAT(LEFT(p_email, 1), '***', SUBSTRING(p_email, LOCATE('@', p_email)));
END$$

-- (C) TRIGGER: a return can never exceed what was bought minus earlier returns ---------
CREATE TRIGGER trg_returns_bi BEFORE INSERT ON order_returns
FOR EACH ROW
BEGIN
  DECLARE v_bought INT; DECLARE v_returned INT; DECLARE v_owner BIGINT; DECLARE v_status VARCHAR(20);
  SELECT oi.quantity, o.user_id, o.order_status INTO v_bought, v_owner, v_status
    FROM order_items oi JOIN orders o ON o.order_id = oi.order_id
   WHERE oi.order_item_id = NEW.order_item_id;
  SELECT COALESCE(SUM(quantity), 0) INTO v_returned
    FROM order_returns WHERE order_item_id = NEW.order_item_id AND status IN ('requested','approved','refunded');
  IF v_owner IS NULL THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E404:Order item not found.';
  ELSEIF v_owner <> NEW.user_id THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E403:You can only return your own items.';
  ELSEIF v_status <> 'delivered' THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E409:Only delivered orders can be returned.';
  ELSEIF NEW.quantity + v_returned > v_bought THEN
    CALL sp_trace('trigger','trg_returns_bi','rule_violation','BEFORE INSERT trigger · business rule','error',
      CONCAT('Rejected: ', NEW.quantity, ' + ', v_returned, ' already returned > ', v_bought, ' bought.'), 'order_returns', NULL);
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E409:Return quantity exceeds what you bought (including earlier returns).';
  END IF;
END$$

-- (D) TRIGGERS: the last active admin can be neither demoted, disabled nor deleted ------
CREATE TRIGGER trg_users_last_admin_bu BEFORE UPDATE ON users
FOR EACH ROW
BEGIN
  IF OLD.role = 'admin' AND OLD.status = 'active' AND (NEW.role <> 'admin' OR NEW.status <> 'active')
     AND (SELECT COUNT(*) FROM users WHERE role = 'admin' AND status = 'active' AND user_id <> OLD.user_id) = 0 THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E409:The last active admin cannot be demoted or disabled.';
  END IF;
END$$
CREATE TRIGGER trg_users_last_admin_bd BEFORE DELETE ON users
FOR EACH ROW
BEGIN
  IF OLD.role = 'admin' AND OLD.status = 'active'
     AND (SELECT COUNT(*) FROM users WHERE role = 'admin' AND status = 'active' AND user_id <> OLD.user_id) = 0 THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E409:The last active admin cannot be deleted.';
  END IF;
END$$

-- (E) PROCEDURE: customer files a return request --------------------------------------
CREATE PROCEDURE sp_request_return(IN p_user BIGINT, IN p_item BIGINT, IN p_qty INT, IN p_reason VARCHAR(255), OUT o_return BIGINT)
BEGIN
  IF p_qty IS NULL OR p_qty < 1 THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E400:Return quantity must be at least 1.'; END IF;
  INSERT INTO order_returns (order_item_id, user_id, quantity, reason) VALUES (p_item, p_user, p_qty, NULLIF(TRIM(p_reason), ''));
  SET o_return = LAST_INSERT_ID();      -- all checks ran in trg_returns_bi
  CALL sp_trace('procedure','sp_request_return','insert','Constraint + trigger validated INSERT','success',
    CONCAT('Return #', o_return, ' requested for order item #', p_item, ' (qty ', p_qty, ').'), 'order_returns', NULL);
END$$

-- (F) PROCEDURE: admin approves / rejects. Approve = refund to wallet + restock, atomically
CREATE PROCEDURE sp_resolve_return(IN p_return BIGINT, IN p_approve BOOLEAN, IN p_actor BIGINT, OUT o_refund DECIMAL(12,2))
BEGIN
  DECLARE v_status VARCHAR(20); DECLARE v_item BIGINT; DECLARE v_user BIGINT; DECLARE v_qty INT;
  DECLARE v_line DECIMAL(12,2); DECLARE v_bought INT; DECLARE v_listing BIGINT; DECLARE v_order BIGINT;
  DECLARE v_wallet BIGINT; DECLARE v_bal DECIMAL(12,2); DECLARE v_err VARCHAR(255);
  DECLARE EXIT HANDLER FOR SQLEXCEPTION
  BEGIN
    GET DIAGNOSTICS CONDITION 1 v_err = MESSAGE_TEXT;
    ROLLBACK;
    CALL sp_trace('procedure','sp_resolve_return','rollback','ACID · ROLLBACK','error', CONCAT('Return resolution undone: ', LEFT(v_err, 200)), NULL, 'ROLLBACK');
    RESIGNAL;
  END;
  SET o_refund = 0;
  START TRANSACTION;
  SELECT status, order_item_id, user_id, quantity INTO v_status, v_item, v_user, v_qty
    FROM order_returns WHERE return_id = p_return FOR UPDATE;
  IF v_status IS NULL THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E404:Return not found.'; END IF;
  IF v_status <> 'requested' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E409:This return was already resolved.'; END IF;

  IF NOT p_approve THEN
    UPDATE order_returns SET status = 'rejected', resolved_at = NOW() WHERE return_id = p_return;
    CALL sp_trace('procedure','sp_resolve_return','reject','Status change','success', CONCAT('Return #', p_return, ' rejected.'), 'order_returns', NULL);
    COMMIT;
  ELSE
    SELECT line_total, quantity, listing_id, order_id INTO v_line, v_bought, v_listing, v_order FROM order_items WHERE order_item_id = v_item;
    SET o_refund = ROUND(v_line * v_qty / v_bought, 2);             -- proportional share of the line total
    SAVEPOINT before_refund;
    INSERT IGNORE INTO wallet_accounts (user_id, balance) VALUES (v_user, 0.00);
    SELECT wallet_id, balance INTO v_wallet, v_bal FROM wallet_accounts WHERE user_id = v_user FOR UPDATE;
    UPDATE wallet_accounts SET balance = ROUND(v_bal + o_refund, 2) WHERE wallet_id = v_wallet;
    INSERT INTO wallet_transactions (wallet_id, user_id, transaction_type, amount, balance_after, reference_type, reference_id, note)
    VALUES (v_wallet, v_user, 'refund', o_refund, ROUND(v_bal + o_refund, 2), 'return', p_return, CONCAT('Refund for return #', p_return));
    UPDATE inventory SET quantity = quantity + v_qty WHERE listing_id = v_listing;   -- trg_inventory_audit logs this
    UPDATE order_returns SET status = 'refunded', refund_amount = o_refund, resolved_at = NOW() WHERE return_id = p_return;
    CALL sp_trace('procedure','sp_resolve_return','refund','Refund + restock in ONE transaction','success',
      CONCAT('Return #', p_return, ': ₹', o_refund, ' credited to wallet, ', v_qty, ' unit(s) back in stock.'), 'wallet_transactions', NULL);
    COMMIT;
    CALL sp_trace('procedure','sp_resolve_return','commit','ACID · COMMIT','success', 'Refund ledger, stock and return status committed together.', 'order_returns', 'COMMIT');
  END IF;
END$$

-- (G) PROCEDURE: wallet-to-wallet transfer, deadlock-free by locking in id order -------
CREATE PROCEDURE sp_wallet_transfer(IN p_from BIGINT, IN p_to_email VARCHAR(190), IN p_amount DECIMAL(12,2), OUT o_balance DECIMAL(12,2))
BEGIN
  DECLARE v_to BIGINT; DECLARE v_w_from BIGINT; DECLARE v_w_to BIGINT;
  DECLARE v_bal_from DECIMAL(12,2); DECLARE v_bal_to DECIMAL(12,2); DECLARE v_err VARCHAR(255);
  DECLARE v_to_name VARCHAR(120);
  DECLARE EXIT HANDLER FOR SQLEXCEPTION
  BEGIN
    GET DIAGNOSTICS CONDITION 1 v_err = MESSAGE_TEXT;
    ROLLBACK;
    CALL sp_trace('procedure','sp_wallet_transfer','rollback','ACID · ROLLBACK','error', CONCAT('Transfer undone: ', LEFT(v_err, 200)), NULL, 'ROLLBACK');
    RESIGNAL;
  END;
  SELECT user_id, full_name INTO v_to, v_to_name FROM users WHERE email = p_to_email AND status = 'active';
  IF v_to IS NULL THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E404:No active user with that email.'; END IF;
  IF v_to = p_from THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E400:You cannot transfer to yourself.'; END IF;
  IF p_amount < 1 OR p_amount > 50000 THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E400:Transfer must be between 1 and 50,000.'; END IF;
  START TRANSACTION;
  -- lock the lower wallet_id first: every transfer takes locks in the same order, so two opposite transfers cannot deadlock
  SELECT wallet_id INTO v_w_from FROM wallet_accounts WHERE user_id = p_from;
  SELECT wallet_id INTO v_w_to   FROM wallet_accounts WHERE user_id = v_to;
  IF v_w_from IS NULL OR v_w_to IS NULL THEN
    INSERT IGNORE INTO wallet_accounts (user_id, balance) VALUES (LEAST(p_from, v_to), 0.00), (GREATEST(p_from, v_to), 0.00);
    SELECT wallet_id INTO v_w_from FROM wallet_accounts WHERE user_id = p_from;
    SELECT wallet_id INTO v_w_to   FROM wallet_accounts WHERE user_id = v_to;
  END IF;
  SELECT balance INTO v_bal_from FROM wallet_accounts WHERE wallet_id = LEAST(v_w_from, v_w_to) FOR UPDATE;
  SELECT balance INTO v_bal_to   FROM wallet_accounts WHERE wallet_id = GREATEST(v_w_from, v_w_to) FOR UPDATE;
  SELECT balance INTO v_bal_from FROM wallet_accounts WHERE wallet_id = v_w_from;
  SELECT balance INTO v_bal_to   FROM wallet_accounts WHERE wallet_id = v_w_to;
  IF v_bal_from < p_amount THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E402:Insufficient wallet balance.'; END IF;
  SET o_balance = ROUND(v_bal_from - p_amount, 2);
  UPDATE wallet_accounts SET balance = o_balance WHERE wallet_id = v_w_from;
  UPDATE wallet_accounts SET balance = ROUND(v_bal_to + p_amount, 2) WHERE wallet_id = v_w_to;
  INSERT INTO wallet_transactions (wallet_id, user_id, transaction_type, amount, balance_after, reference_type, reference_id, note)
  VALUES (v_w_from, p_from, 'debit', p_amount, o_balance, 'transfer', v_to, CONCAT('Transfer to ', fn_mask_email(p_to_email))),
         (v_w_to, v_to, 'credit', p_amount, ROUND(v_bal_to + p_amount, 2), 'transfer', p_from, CONCAT('Transfer from user #', p_from));
  CALL sp_trace('procedure','sp_wallet_transfer','ledger','Two row locks (ordered) + double-entry ledger','success',
    CONCAT('₹', p_amount, ' moved from user #', p_from, ' to ', v_to_name, '; debit and credit rows written in one transaction.'), 'wallet_transactions', NULL);
  COMMIT;
  CALL sp_trace('procedure','sp_wallet_transfer','commit','ACID · COMMIT','success', 'Both balances and both ledger rows committed atomically.', 'wallet_accounts', 'COMMIT');
END$$

DELIMITER ;

-- (H) VIEW: one row per customer, combining a function, aggregates and masking ----------
CREATE VIEW v_customer_360 AS
SELECT u.user_id, u.full_name, fn_mask_email(u.email) AS email_masked,
       fn_loyalty_tier(u.user_id) AS loyalty_tier,
       COALESCE(s.orders_n, 0) AS orders_n, COALESCE(s.spent, 0) AS lifetime_spend,
       COALESCE(w.balance, 0) AS wallet_balance, COALESCE(r.returns_n, 0) AS returns_n
FROM users u
LEFT JOIN (SELECT user_id, COUNT(*) orders_n, SUM(grand_total) spent FROM orders WHERE order_status <> 'cancelled' GROUP BY user_id) s ON s.user_id = u.user_id
LEFT JOIN wallet_accounts w ON w.user_id = u.user_id
LEFT JOIN (SELECT user_id, COUNT(*) returns_n FROM order_returns GROUP BY user_id) r ON r.user_id = u.user_id
WHERE u.role = 'customer';

-- (I) Security: customers may call the new customer-facing routines ----------------------
GRANT EXECUTE ON PROCEDURE retaildb.sp_request_return  TO role_customer;
GRANT EXECUTE ON PROCEDURE retaildb.sp_wallet_transfer TO role_customer;
GRANT EXECUTE ON FUNCTION  retaildb.fn_loyalty_tier    TO role_customer;
GRANT EXECUTE ON FUNCTION  retaildb.fn_mask_email      TO role_customer;
GRANT SELECT ON retaildb.order_returns TO role_customer;

-- (J) Demo data: delivered orders for the demo customer, so returns / loyalty are demonstrable ---
DROP PROCEDURE IF EXISTS sp_seed_customer_demo;
DELIMITER $$
CREATE PROCEDURE sp_seed_customer_demo(IN p_email VARCHAR(190), IN p_orders INT)
BEGIN
  DECLARE v_user BIGINT; DECLARE v_oid BIGINT; DECLARE v_sub DECIMAL(12,2); DECLARE i INT DEFAULT 0; DECLARE j INT;
  DECLARE v_listing BIGINT; DECLARE v_price DECIMAL(12,2); DECLARE v_pname VARCHAR(180); DECLARE v_vname VARCHAR(120); DECLARE v_qty INT; DECLARE v_off INT;
  SELECT user_id INTO v_user FROM users WHERE email = p_email;
  IF v_user IS NOT NULL AND NOT EXISTS (SELECT 1 FROM orders WHERE user_id = v_user) THEN
    SET @trace_off = 1;
    WHILE i < p_orders DO
      SET i = i + 1, j = 0, v_sub = 0;
      INSERT INTO orders (user_id, address_id, order_status, subtotal, discount_total, grand_total, created_at)
      VALUES (v_user, (SELECT address_id FROM addresses WHERE user_id = v_user LIMIT 1), 'delivered', 0, 0, 0, DATE_SUB(NOW(), INTERVAL 10 * i DAY));
      SET v_oid = LAST_INSERT_ID();
      WHILE j < 2 DO
        SET j = j + 1;
        SET v_off = i * 7 + j * 3;          -- deterministic picks (LIMIT/OFFSET need a variable, not an expression)
        SELECT sl.listing_id, sl.price, p.product_name, pv.variant_name INTO v_listing, v_price, v_pname, v_vname
          FROM seller_listings sl JOIN product_variants pv ON pv.variant_id = sl.variant_id JOIN products p ON p.product_id = pv.product_id
         WHERE sl.price BETWEEN 300 AND 15000 ORDER BY sl.listing_id LIMIT 1 OFFSET v_off;
        SET v_qty = j + 1;
        INSERT INTO order_items (order_id, listing_id, product_name_snapshot, variant_snapshot, unit_price, quantity, discount_amount, line_total)
        VALUES (v_oid, v_listing, v_pname, v_vname, v_price, v_qty, 0, ROUND(v_price * v_qty, 2));
        SET v_sub = v_sub + ROUND(v_price * v_qty, 2);
      END WHILE;
      UPDATE orders SET subtotal = v_sub, grand_total = v_sub WHERE order_id = v_oid;
      INSERT INTO payments (order_id, payment_method, amount, payment_status, reference_code)
      VALUES (v_oid, 'simulated_card', v_sub, 'successful', CONCAT('DEMO-', v_oid));
    END WHILE;
    SET @trace_off = 0;
  END IF;
END$$
DELIMITER ;
