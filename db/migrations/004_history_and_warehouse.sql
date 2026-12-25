-- =====================================================================
-- 004  Demo order history + DATA WAREHOUSE (star schema, partitioning, ETL)
-- Run after 003a/003b.  Safe to re-run.
-- =====================================================================
SET NAMES utf8mb4;   -- required: messages contain · → ₹ ≥
USE retaildb;

-- ---------------------------------------------------------------------
-- A. Synthetic history so reports / OLAP have something to analyse
--    (@trace_off=1 keeps this bulk load out of the live simulator)
-- ---------------------------------------------------------------------
DROP PROCEDURE IF EXISTS sp_seed_history;
DELIMITER $$
CREATE PROCEDURE sp_seed_history(IN p_orders INT)
BEGIN
  DECLARE i INT DEFAULT 0; DECLARE j INT; DECLARE v_user BIGINT; DECLARE v_oid BIGINT; DECLARE v_lines INT;
  DECLARE v_listing BIGINT; DECLARE v_qty INT; DECLARE v_price DECIMAL(12,2); DECLARE v_eff DECIMAL(12,2);
  DECLARE v_sub DECIMAL(12,2); DECLARE v_when DATETIME; DECLARE v_status VARCHAR(20); DECLARE v_r DOUBLE;
  DECLARE v_pname VARCHAR(180); DECLARE v_vname VARCHAR(120); DECLARE v_nusers INT DEFAULT 0;
  DECLARE v_cities VARCHAR(200) DEFAULT 'Pune|Mumbai|Bengaluru|Delhi|Chennai|Hyderabad|Kolkata|Ahmedabad';
  DECLARE v_states VARCHAR(200) DEFAULT 'Maharashtra|Maharashtra|Karnataka|Delhi|Tamil Nadu|Telangana|West Bengal|Gujarat';
  DECLARE v_ci INT;
  SET @trace_off = 1;

  SELECT COUNT(*) INTO v_nusers FROM users WHERE email LIKE 'shopper%@retaildb.local';
  WHILE v_nusers < 40 DO
    SET v_nusers = v_nusers + 1;
    INSERT INTO users (full_name, email, password_hash, role)
    VALUES (CONCAT('Shopper ', v_nusers), CONCAT('shopper', v_nusers, '@retaildb.local'), '$2a$10$placeholderplaceholderplaceholderplaceholderplaceholderpl', 'customer');
    SET v_ci = 1 + FLOOR(RAND() * 8);
    INSERT INTO addresses (user_id, label, address_line, city, state, postal_code, is_default)
    VALUES (LAST_INSERT_ID(), 'Home', CONCAT('Flat ', v_nusers, ', Demo Street'),
            SUBSTRING_INDEX(SUBSTRING_INDEX(v_cities, '|', v_ci), '|', -1),
            SUBSTRING_INDEX(SUBSTRING_INDEX(v_states, '|', v_ci), '|', -1), '400001', TRUE);
  END WHILE;

  WHILE i < p_orders DO
    SET i = i + 1;
    SELECT user_id INTO v_user FROM users WHERE email LIKE 'shopper%@retaildb.local' ORDER BY RAND() LIMIT 1;
    -- skew towards recent months: days_ago = 180 * r^2
    SET v_r = RAND();
    SET v_when = DATE_SUB(NOW(), INTERVAL FLOOR(180 * v_r * v_r) DAY) - INTERVAL FLOOR(RAND() * 86400) SECOND;
    SET v_r = RAND();
    SET v_status = CASE WHEN v_r < 0.08 THEN 'cancelled' WHEN v_r < 0.80 THEN 'delivered' WHEN v_r < 0.90 THEN 'shipped' ELSE 'confirmed' END;
    INSERT INTO orders (user_id, address_id, order_status, subtotal, discount_total, grand_total, created_at)
    VALUES (v_user, (SELECT address_id FROM addresses WHERE user_id = v_user LIMIT 1), v_status, 0, 0, 0, v_when);
    SET v_oid = LAST_INSERT_ID(), v_lines = 1 + FLOOR(RAND() * 3), v_sub = 0, j = 0;
    WHILE j < v_lines DO
      SET j = j + 1;
      SELECT sl.listing_id, sl.price, p.product_name, pv.variant_name INTO v_listing, v_price, v_pname, v_vname
        FROM seller_listings sl JOIN product_variants pv ON pv.variant_id = sl.variant_id JOIN products p ON p.product_id = pv.product_id
       WHERE sl.price < 15000 ORDER BY RAND() LIMIT 1;
      SET v_qty = 1 + FLOOR(RAND() * 3), v_eff = v_price;
      INSERT INTO order_items (order_id, listing_id, product_name_snapshot, variant_snapshot, unit_price, quantity, discount_amount, line_total)
      VALUES (v_oid, v_listing, v_pname, v_vname, v_price, v_qty, 0, ROUND(v_price * v_qty, 2));
      SET v_sub = v_sub + ROUND(v_price * v_qty, 2);
    END WHILE;
    UPDATE orders SET subtotal = v_sub, grand_total = v_sub WHERE order_id = v_oid;
    INSERT INTO payments (order_id, payment_method, amount, payment_status, reference_code)
    VALUES (v_oid, ELT(1 + FLOOR(RAND() * 3), 'simulated_card', 'upi_demo', 'wallet_demo'), v_sub,
            IF(v_status = 'cancelled', 'refunded', 'successful'), CONCAT('HIST-', v_oid));
  END WHILE;
  SET @trace_off = 0;
END$$
DELIMITER ;

-- ---------------------------------------------------------------------
-- B. STAR SCHEMA
-- ---------------------------------------------------------------------
DROP TABLE IF EXISTS fact_sales;
DROP TABLE IF EXISTS dim_date;
DROP TABLE IF EXISTS dim_product;
DROP TABLE IF EXISTS dim_customer;
DROP TABLE IF EXISTS dim_seller;

CREATE TABLE dim_date (
  date_key    INT PRIMARY KEY,           -- 20261128
  full_date   DATE NOT NULL UNIQUE,
  year_no     SMALLINT NOT NULL, quarter_no TINYINT NOT NULL, month_no TINYINT NOT NULL,
  month_name  VARCHAR(10) NOT NULL, day_no TINYINT NOT NULL, weekday_no TINYINT NOT NULL,
  weekday_name VARCHAR(10) NOT NULL, is_weekend BOOLEAN NOT NULL
) ENGINE=InnoDB;

CREATE TABLE dim_product (
  product_key INT AUTO_INCREMENT PRIMARY KEY, product_id BIGINT NOT NULL UNIQUE,
  product_name VARCHAR(180) NOT NULL, category_name VARCHAR(100) NOT NULL, brand_name VARCHAR(100) NULL
) ENGINE=InnoDB;

CREATE TABLE dim_customer (
  customer_key INT AUTO_INCREMENT PRIMARY KEY, user_id BIGINT NOT NULL UNIQUE,
  full_name VARCHAR(120) NOT NULL, city VARCHAR(100) NULL, state VARCHAR(100) NULL
) ENGINE=InnoDB;

CREATE TABLE dim_seller (
  seller_key INT AUTO_INCREMENT PRIMARY KEY, seller_id BIGINT NOT NULL UNIQUE, seller_name VARCHAR(150) NOT NULL
) ENGINE=InnoDB;

-- FACT TABLE, RANGE-partitioned by date_key.
-- MySQL cannot partition InnoDB tables that have FOREIGN KEYs - warehouses use surrogate keys
-- and ETL-enforced integrity instead, which is exactly why this table has none.
CREATE TABLE fact_sales (
  fact_id      BIGINT AUTO_INCREMENT,
  date_key     INT NOT NULL, product_key INT NOT NULL, customer_key INT NOT NULL, seller_key INT NOT NULL,
  order_id     BIGINT NOT NULL, quantity INT NOT NULL,
  gross_amount DECIMAL(14,2) NOT NULL, discount_amount DECIMAL(14,2) NOT NULL, net_amount DECIMAL(14,2) NOT NULL,
  PRIMARY KEY (fact_id, date_key),
  KEY idx_fact_product (product_key), KEY idx_fact_customer (customer_key), KEY idx_fact_order (order_id)
) ENGINE=InnoDB
PARTITION BY RANGE (date_key) (
  PARTITION p_2026_h1 VALUES LESS THAN (20260701),
  PARTITION p_2026_q3 VALUES LESS THAN (20261001),
  PARTITION p_2026_oct VALUES LESS THAN (20261101),
  PARTITION p_2026_nov VALUES LESS THAN (20261201),
  PARTITION p_2026_dec VALUES LESS THAN (20270101),
  PARTITION p_future  VALUES LESS THAN MAXVALUE
);

-- ---------------------------------------------------------------------
-- C. ETL procedure : OLTP -> warehouse
-- ---------------------------------------------------------------------
DROP PROCEDURE IF EXISTS sp_etl_warehouse;
DELIMITER $$
CREATE PROCEDURE sp_etl_warehouse(OUT o_facts INT)
BEGIN
  SET SESSION cte_max_recursion_depth = 2000;
  -- dim_date: generated with a recursive CTE
  INSERT IGNORE INTO dim_date
  WITH RECURSIVE d AS (SELECT DATE('2026-01-01') AS dt UNION ALL SELECT dt + INTERVAL 1 DAY FROM d WHERE dt < '2027-12-31')
  SELECT YEAR(dt)*10000 + MONTH(dt)*100 + DAY(dt), dt, YEAR(dt), QUARTER(dt), MONTH(dt), MONTHNAME(dt), DAY(dt),
         WEEKDAY(dt), DAYNAME(dt), WEEKDAY(dt) >= 5 FROM d;

  INSERT INTO dim_product (product_id, product_name, category_name, brand_name)
  SELECT p.product_id, p.product_name, c.category_name, b.brand_name
  FROM products p JOIN categories c ON c.category_id = p.category_id LEFT JOIN brands b ON b.brand_id = p.brand_id
  ON DUPLICATE KEY UPDATE product_name = VALUES(product_name), category_name = VALUES(category_name), brand_name = VALUES(brand_name);

  INSERT INTO dim_customer (user_id, full_name, city, state)
  SELECT u.user_id, u.full_name,
         (SELECT a.city  FROM addresses a WHERE a.user_id = u.user_id ORDER BY a.is_default DESC LIMIT 1),
         (SELECT a.state FROM addresses a WHERE a.user_id = u.user_id ORDER BY a.is_default DESC LIMIT 1)
  FROM users u WHERE u.role = 'customer'
  ON DUPLICATE KEY UPDATE full_name = VALUES(full_name), city = VALUES(city), state = VALUES(state);

  INSERT INTO dim_seller (seller_id, seller_name) SELECT seller_id, seller_name FROM sellers
  ON DUPLICATE KEY UPDATE seller_name = VALUES(seller_name);

  TRUNCATE TABLE fact_sales;
  INSERT INTO fact_sales (date_key, product_key, customer_key, seller_key, order_id, quantity, gross_amount, discount_amount, net_amount)
  SELECT YEAR(o.created_at)*10000 + MONTH(o.created_at)*100 + DAY(o.created_at),
         dp.product_key, dc.customer_key, ds.seller_key, o.order_id, oi.quantity,
         oi.unit_price * oi.quantity, oi.discount_amount, oi.line_total
  FROM order_items oi
  JOIN orders o            ON o.order_id = oi.order_id AND o.order_status IN ('confirmed','processing','shipped','delivered')
  JOIN seller_listings sl  ON sl.listing_id = oi.listing_id
  JOIN product_variants pv ON pv.variant_id = sl.variant_id
  JOIN dim_product dp      ON dp.product_id = pv.product_id
  JOIN dim_customer dc     ON dc.user_id = o.user_id
  JOIN dim_seller ds       ON ds.seller_id = sl.seller_id;
  SET o_facts = ROW_COUNT();
END$$
DELIMITER ;
