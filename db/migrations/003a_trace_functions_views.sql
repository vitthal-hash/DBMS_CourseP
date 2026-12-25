-- =====================================================================
-- 003a  Trace infrastructure, stored functions, views
-- Run AFTER schema.sql (+ seed.sql).  Safe to re-run.
-- =====================================================================
SET NAMES utf8mb4;   -- required: messages contain · → ₹ ≥
USE retaildb;

-- ---------------------------------------------------------------------
-- 0. Small helper to make ALTERs re-runnable
-- ---------------------------------------------------------------------
DROP PROCEDURE IF EXISTS sp_add_column_if_missing;
DELIMITER $$
CREATE PROCEDURE sp_add_column_if_missing(IN p_table VARCHAR(64), IN p_col VARCHAR(64), IN p_def VARCHAR(255))
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.COLUMNS
                 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = p_table AND COLUMN_NAME = p_col) THEN
    SET @ddl = CONCAT('ALTER TABLE ', p_table, ' ADD COLUMN ', p_col, ' ', p_def);
    PREPARE st FROM @ddl;          -- dynamic SQL (syllabus: embedded & dynamic SQL)
    EXECUTE st;
    DEALLOCATE PREPARE st;
  END IF;
END$$
DELIMITER ;

CALL sp_add_column_if_missing('products', 'review_count', 'INT NOT NULL DEFAULT 0');

-- ---------------------------------------------------------------------
-- 1. dbms_trace : the database's own execution log
--    MyISAM on purpose: it is NON-TRANSACTIONAL, so rows written inside a
--    transaction survive a ROLLBACK. That is what lets the simulator show
--    "I rolled back" AFTER it happened.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS dbms_trace (
  trace_pk    BIGINT AUTO_INCREMENT PRIMARY KEY,
  trace_id    VARCHAR(64)  NOT NULL,
  ts          TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  source      ENUM('procedure','trigger','function','event') NOT NULL,
  object_name VARCHAR(64)  NOT NULL,
  stage       VARCHAR(64)  NOT NULL,
  concept     VARCHAR(120) NOT NULL,
  status      ENUM('info','success','warning','error') NOT NULL DEFAULT 'info',
  message     VARCHAR(500) NOT NULL,
  table_name  VARCHAR(64)  NULL,
  sql_text    VARCHAR(600) NULL,
  KEY idx_trace_id (trace_id, trace_pk),
  KEY idx_trace_ts (ts)
) ENGINE=MyISAM;

CREATE TABLE IF NOT EXISTS stock_alerts (
  alert_id    BIGINT AUTO_INCREMENT PRIMARY KEY,
  listing_id  BIGINT NOT NULL,
  available   INT NOT NULL,
  created_at  TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  resolved    BOOLEAN NOT NULL DEFAULT FALSE,
  CONSTRAINT fk_alert_listing FOREIGN KEY (listing_id) REFERENCES seller_listings(listing_id) ON DELETE CASCADE,
  INDEX idx_alert_open (resolved, created_at)
) ENGINE=InnoDB;

DROP PROCEDURE IF EXISTS sp_trace;
DROP FUNCTION  IF EXISTS fn_my_lock_count;
DROP FUNCTION  IF EXISTS fn_effective_price;
DROP FUNCTION  IF EXISTS fn_available_stock;
DROP FUNCTION  IF EXISTS fn_coupon_discount;
DROP FUNCTION  IF EXISTS fn_order_status_can_move;

DELIMITER $$

-- Never lets tracing break business logic: errors inside are swallowed.
CREATE PROCEDURE sp_trace(
  IN p_source VARCHAR(12), IN p_obj VARCHAR(64), IN p_stage VARCHAR(64),
  IN p_concept VARCHAR(120), IN p_status VARCHAR(10), IN p_msg VARCHAR(500),
  IN p_table VARCHAR(64), IN p_sql VARCHAR(600))
BEGIN
  DECLARE CONTINUE HANDLER FOR SQLEXCEPTION BEGIN END;
  IF COALESCE(@trace_off, 0) = 0 THEN
    -- SYSDATE(3), not NOW(): inside a routine NOW() is frozen at the routine's start time
    INSERT INTO dbms_trace (trace_id, ts, source, object_name, stage, concept, status, message, table_name, sql_text)
    VALUES (COALESCE(@trace_id, 'direct'), SYSDATE(3), p_source, p_obj, p_stage, p_concept, p_status, p_msg, p_table, p_sql);
  END IF;
END$$

-- How many InnoDB record locks THIS connection holds right now (real, from performance_schema).
CREATE FUNCTION fn_my_lock_count() RETURNS INT
READS SQL DATA
BEGIN
  DECLARE n INT DEFAULT -1;
  DECLARE CONTINUE HANDLER FOR SQLEXCEPTION SET n = -1;
  SELECT COUNT(*) INTO n
  FROM performance_schema.data_locks dl
  JOIN performance_schema.threads t ON t.THREAD_ID = dl.THREAD_ID
  WHERE t.PROCESSLIST_ID = CONNECTION_ID()
    AND dl.OBJECT_SCHEMA = DATABASE() AND dl.LOCK_TYPE = 'RECORD';
  RETURN n;
END$$

-- Single source of truth for promotion pricing (used to be copy-pasted in 4 queries).
CREATE FUNCTION fn_effective_price(p_listing BIGINT) RETURNS DECIMAL(12,2)
READS SQL DATA
BEGIN
  DECLARE v_price DECIMAL(12,2) DEFAULT NULL;
  DECLARE v_disc  DECIMAL(12,2) DEFAULT 0;
  SELECT price INTO v_price FROM seller_listings WHERE listing_id = p_listing;
  IF v_price IS NULL THEN RETURN NULL; END IF;
  SELECT COALESCE(MAX(CASE WHEN pr.discount_type = 'percent'
                           THEN v_price * LEAST(pr.discount_value, 100) / 100
                           ELSE LEAST(pr.discount_value, v_price) END), 0)
    INTO v_disc
  FROM promotion_listings pl
  JOIN promotions pr ON pr.promotion_id = pl.promotion_id
  WHERE pl.listing_id = p_listing AND pr.is_active = 1 AND NOW() BETWEEN pr.starts_at AND pr.ends_at;
  RETURN GREATEST(0, ROUND(v_price - v_disc, 2));
END$$

CREATE FUNCTION fn_available_stock(p_listing BIGINT) RETURNS INT
READS SQL DATA
BEGIN
  DECLARE v INT DEFAULT 0;
  SELECT GREATEST(0, quantity - reserved_quantity) INTO v FROM inventory WHERE listing_id = p_listing;
  RETURN COALESCE(v, 0);
END$$

-- Returns the discount a coupon gives on a subtotal, or raises a SQLSTATE 45000 error.
-- Message prefix E400/E409 is read by the Node layer to choose the HTTP status.
CREATE FUNCTION fn_coupon_discount(p_code VARCHAR(40), p_subtotal DECIMAL(12,2)) RETURNS DECIMAL(12,2)
READS SQL DATA
BEGIN
  DECLARE v_type VARCHAR(10); DECLARE v_val DECIMAL(10,2); DECLARE v_min DECIMAL(12,2);
  DECLARE v_max DECIMAL(12,2); DECLARE v_limit INT; DECLARE v_used INT; DECLARE v_disc DECIMAL(12,2);
  SELECT discount_type, discount_value, minimum_order, max_discount, usage_limit
    INTO v_type, v_val, v_min, v_max, v_limit
  FROM coupons WHERE code = p_code AND is_active = 1 AND NOW() BETWEEN starts_at AND ends_at;
  IF v_type IS NULL THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E400:Coupon is invalid or expired.'; END IF;
  IF p_subtotal < v_min THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E400:Cart total does not meet this coupon''s minimum order.'; END IF;
  SELECT COUNT(*) INTO v_used FROM coupon_redemptions cr JOIN coupons c ON c.coupon_id = cr.coupon_id WHERE c.code = p_code;
  IF v_limit IS NOT NULL AND v_used >= v_limit THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E409:This coupon has reached its usage limit.'; END IF;
  SET v_disc = IF(v_type = 'percent', p_subtotal * LEAST(v_val, 100) / 100, v_val);
  IF v_max IS NOT NULL THEN SET v_disc = LEAST(v_disc, v_max); END IF;
  RETURN ROUND(LEAST(v_disc, p_subtotal), 2);
END$$

-- Order lifecycle as a tiny state machine; used by the BEFORE UPDATE trigger on orders.
CREATE FUNCTION fn_order_status_can_move(p_old VARCHAR(20), p_new VARCHAR(20)) RETURNS BOOLEAN
DETERMINISTIC NO SQL
BEGIN
  IF p_old = p_new THEN RETURN TRUE; END IF;
  RETURN CASE p_old
    WHEN 'pending_payment' THEN p_new IN ('confirmed','cancelled')
    WHEN 'confirmed'       THEN p_new IN ('processing','cancelled')
    WHEN 'processing'      THEN p_new IN ('shipped','cancelled')
    WHEN 'shipped'         THEN p_new IN ('delivered')
    ELSE FALSE END;
END$$
DELIMITER ;

-- ---------------------------------------------------------------------
-- 2. VIEWS  (virtual tables = abstraction + security boundary)
-- ---------------------------------------------------------------------
CREATE OR REPLACE VIEW v_listing_offer AS
SELECT sl.listing_id, p.product_id, p.category_id, p.brand_id, p.product_name, p.description, p.image_url,
       p.rating, p.review_count, p.created_at AS product_created_at, c.category_name, b.brand_name,
       pv.variant_id, pv.variant_name, pv.attributes, s.seller_id, s.seller_name, sl.price,
       fn_effective_price(sl.listing_id)                       AS effective_price,
       sl.price - fn_effective_price(sl.listing_id)            AS discount_amount,
       fn_available_stock(sl.listing_id)                       AS available_stock
FROM seller_listings sl
JOIN product_variants pv ON pv.variant_id  = sl.variant_id
JOIN products p          ON p.product_id   = pv.product_id
JOIN categories c        ON c.category_id  = p.category_id
LEFT JOIN brands b       ON b.brand_id     = p.brand_id
JOIN sellers s           ON s.seller_id    = sl.seller_id
WHERE sl.listing_status = 'active' AND s.status = 'active' AND p.is_active = 1;

CREATE OR REPLACE VIEW v_best_offer AS
SELECT x.* FROM (
  SELECT o.*, ROW_NUMBER() OVER (PARTITION BY o.product_id ORDER BY o.effective_price, o.listing_id) AS offer_rank
  FROM v_listing_offer o WHERE o.available_stock > 0
) x WHERE x.offer_rank = 1;

CREATE OR REPLACE VIEW v_cart_detail AS
SELECT c.user_id, ci.cart_item_id, ci.listing_id, ci.quantity, ci.added_at,
       o.product_id, o.product_name, o.image_url, o.variant_name, o.seller_name,
       o.price, o.effective_price, o.available_stock,
       ROUND(o.effective_price * ci.quantity, 2) AS line_total
FROM carts c
JOIN cart_items ci ON ci.cart_id = c.cart_id
JOIN v_listing_offer o ON o.listing_id = ci.listing_id;

CREATE OR REPLACE VIEW v_order_summary AS
SELECT o.order_id, o.user_id, u.full_name AS customer, o.order_status, o.subtotal, o.discount_total,
       o.grand_total, o.coupon_code, o.created_at,
       p.payment_method, p.payment_status, p.reference_code,
       (SELECT COUNT(*) FROM order_items oi WHERE oi.order_id = o.order_id)            AS line_count,
       (SELECT COALESCE(SUM(oi.quantity),0) FROM order_items oi WHERE oi.order_id = o.order_id) AS unit_count
FROM orders o
JOIN users u ON u.user_id = o.user_id
LEFT JOIN payments p ON p.order_id = o.order_id;

CREATE OR REPLACE VIEW v_seller_sales AS
SELECT s.seller_id, s.seller_name,
       COUNT(DISTINCT o.order_id)             AS orders,
       COALESCE(SUM(oi.quantity), 0)          AS units_sold,
       COALESCE(SUM(oi.line_total), 0)        AS revenue
FROM sellers s
LEFT JOIN seller_listings sl ON sl.seller_id = s.seller_id
LEFT JOIN order_items oi     ON oi.listing_id = sl.listing_id
LEFT JOIN orders o           ON o.order_id = oi.order_id AND o.order_status IN ('confirmed','processing','shipped','delivered')
GROUP BY s.seller_id, s.seller_name;

CREATE OR REPLACE VIEW v_low_stock AS
SELECT i.listing_id, p.product_name, pv.variant_name, s.seller_name, i.quantity, i.reserved_quantity,
       i.quantity - i.reserved_quantity AS available
FROM inventory i
JOIN seller_listings sl ON sl.listing_id = i.listing_id
JOIN product_variants pv ON pv.variant_id = sl.variant_id
JOIN products p ON p.product_id = pv.product_id
JOIN sellers s ON s.seller_id = sl.seller_id
WHERE i.quantity - i.reserved_quantity <= 5;

CREATE OR REPLACE VIEW v_admin_listings AS
SELECT sl.listing_id, p.product_name, pv.variant_name, s.seller_name, sl.price,
       fn_effective_price(sl.listing_id) AS effective_price,
       i.quantity, i.reserved_quantity, GREATEST(0, i.quantity - i.reserved_quantity) AS available
FROM seller_listings sl
JOIN product_variants pv ON pv.variant_id = sl.variant_id
JOIN products p ON p.product_id = pv.product_id
JOIN sellers s ON s.seller_id = sl.seller_id
JOIN inventory i ON i.listing_id = sl.listing_id;

-- UPDATABLE VIEW with WITH CHECK OPTION: you can edit through it, but you can never
-- push a row out of the view (e.g. suspend a seller through this view is rejected).
CREATE OR REPLACE VIEW v_active_sellers AS
SELECT seller_id, seller_name, email, status FROM sellers WHERE status = 'active'
WITH CHECK OPTION;

CREATE OR REPLACE VIEW v_my_default_address AS
SELECT address_id, user_id, label, address_line, city, state, postal_code FROM addresses WHERE is_default = 1
WITH CASCADED CHECK OPTION;
