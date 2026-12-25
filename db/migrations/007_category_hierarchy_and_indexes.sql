-- =====================================================================
-- 007  Schema completion: category hierarchy, search/optimiser indexes, returns table
-- Run AFTER 003a..006 (setup_db.js does this).  Safe to re-run.
-- Concepts: EER hierarchy via a self-referencing FK, recursive CTE views,
--           closure view, FULLTEXT index, functional index, composite index.
-- Note for the DELIMITER-aware runner: no comment is written after a ';' on the same line.
-- =====================================================================
SET NAMES utf8mb4;
USE retaildb;

-- ---------------------------------------------------------------------
-- 0. Re-runnable helper for indexes (MySQL has no CREATE INDEX IF NOT EXISTS)
-- ---------------------------------------------------------------------
DROP PROCEDURE IF EXISTS sp_add_index_if_missing;
DELIMITER $$
CREATE PROCEDURE sp_add_index_if_missing(IN p_table VARCHAR(64), IN p_index VARCHAR(64), IN p_ddl VARCHAR(255))
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.STATISTICS
                  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = p_table AND INDEX_NAME = p_index) THEN
    SET @ddl = CONCAT('ALTER TABLE ', p_table, ' ADD ', p_ddl);
    PREPARE st FROM @ddl;
    EXECUTE st;
    DEALLOCATE PREPARE st;
  END IF;
END$$
DELIMITER ;

-- ---------------------------------------------------------------------
-- 1. CATEGORY HIERARCHY
--    categories.parent_category_id was never used (every row was a root).
--    8 root departments > 23 sub-categories, one of them with a third level:
--    Electronics > Mobiles & Wearables > Smartphones & Tablets.
--    Products are re-homed into LEAF categories.
-- ---------------------------------------------------------------------
INSERT IGNORE INTO categories (category_name, parent_category_id)
SELECT n.name, p.category_id
FROM (
  SELECT 'Mobiles & Wearables' AS name, 'Electronics' AS parent
  UNION ALL SELECT 'Audio', 'Electronics'
  UNION ALL SELECT 'Computer Accessories', 'Electronics'
  UNION ALL SELECT 'Cameras', 'Electronics'
  UNION ALL SELECT 'Footwear', 'Fashion'
  UNION ALL SELECT 'Clothing', 'Fashion'
  UNION ALL SELECT 'Bags & Accessories', 'Fashion'
  UNION ALL SELECT 'Kitchen', 'Home & Kitchen'
  UNION ALL SELECT 'Decor & Furnishing', 'Home & Kitchen'
  UNION ALL SELECT 'Technology Books', 'Books'
  UNION ALL SELECT 'Self-Help & Finance', 'Books'
  UNION ALL SELECT 'Fiction', 'Books'
  UNION ALL SELECT 'Skin Care', 'Beauty & Personal Care'
  UNION ALL SELECT 'Hair Care', 'Beauty & Personal Care'
  UNION ALL SELECT 'Personal Care', 'Beauty & Personal Care'
  UNION ALL SELECT 'Fitness Equipment', 'Sports & Fitness'
  UNION ALL SELECT 'Outdoor & Travel', 'Sports & Fitness'
  UNION ALL SELECT 'Toys & Games', 'Toys & Baby'
  UNION ALL SELECT 'Baby & Kids', 'Toys & Baby'
  UNION ALL SELECT 'Snacks', 'Grocery & Gourmet'
  UNION ALL SELECT 'Beverages', 'Grocery & Gourmet'
  UNION ALL SELECT 'Pantry', 'Grocery & Gourmet'
) n
JOIN categories p ON p.category_name = n.parent;

-- third level (parents were created by the statement above)
INSERT IGNORE INTO categories (category_name, parent_category_id)
SELECT n.name, p.category_id
FROM (SELECT 'Smartphones & Tablets' AS name, 'Mobiles & Wearables' AS parent
      UNION ALL SELECT 'Wearables & Power', 'Mobiles & Wearables') n
JOIN categories p ON p.category_name = n.parent;

-- Re-home the 120 products into leaf categories (one UPDATE per leaf; idempotent)
UPDATE products SET category_id = (SELECT category_id FROM categories WHERE category_name = 'Smartphones & Tablets') WHERE product_id IN (1,6);
UPDATE products SET category_id = (SELECT category_id FROM categories WHERE category_name = 'Wearables & Power') WHERE product_id IN (3,10);
UPDATE products SET category_id = (SELECT category_id FROM categories WHERE category_name = 'Audio') WHERE product_id IN (2,5,9,13);
UPDATE products SET category_id = (SELECT category_id FROM categories WHERE category_name = 'Computer Accessories') WHERE product_id IN (7,8,11,12,14,15);
UPDATE products SET category_id = (SELECT category_id FROM categories WHERE category_name = 'Cameras') WHERE product_id IN (4);
UPDATE products SET category_id = (SELECT category_id FROM categories WHERE category_name = 'Footwear') WHERE product_id IN (16,21);
UPDATE products SET category_id = (SELECT category_id FROM categories WHERE category_name = 'Clothing') WHERE product_id IN (17,18,22,24,26,27);
UPDATE products SET category_id = (SELECT category_id FROM categories WHERE category_name = 'Bags & Accessories') WHERE product_id IN (19,20,23,25,28,29,30);
UPDATE products SET category_id = (SELECT category_id FROM categories WHERE category_name = 'Kitchen') WHERE product_id IN (32,34,36,37,39,41,43,45);
UPDATE products SET category_id = (SELECT category_id FROM categories WHERE category_name = 'Decor & Furnishing') WHERE product_id IN (31,33,35,38,40,42,44);
UPDATE products SET category_id = (SELECT category_id FROM categories WHERE category_name = 'Technology Books') WHERE product_id IN (46,49,51,54,56,57,60);
UPDATE products SET category_id = (SELECT category_id FROM categories WHERE category_name = 'Self-Help & Finance') WHERE product_id IN (47,48,50,53,58,59);
UPDATE products SET category_id = (SELECT category_id FROM categories WHERE category_name = 'Fiction') WHERE product_id IN (52,55);
UPDATE products SET category_id = (SELECT category_id FROM categories WHERE category_name = 'Skin Care') WHERE product_id IN (61,62,63,64,68,70,72);
UPDATE products SET category_id = (SELECT category_id FROM categories WHERE category_name = 'Hair Care') WHERE product_id IN (65,67,73);
UPDATE products SET category_id = (SELECT category_id FROM categories WHERE category_name = 'Personal Care') WHERE product_id IN (66,69,71,74,75);
UPDATE products SET category_id = (SELECT category_id FROM categories WHERE category_name = 'Fitness Equipment') WHERE product_id IN (76,77,80,81,83,84,86,89);
UPDATE products SET category_id = (SELECT category_id FROM categories WHERE category_name = 'Outdoor & Travel') WHERE product_id IN (78,79,82,85,87,88,90);
UPDATE products SET category_id = (SELECT category_id FROM categories WHERE category_name = 'Toys & Games') WHERE product_id IN (91,92,94,95,96,98,100,102,104);
UPDATE products SET category_id = (SELECT category_id FROM categories WHERE category_name = 'Baby & Kids') WHERE product_id IN (93,97,99,101,103,105);
UPDATE products SET category_id = (SELECT category_id FROM categories WHERE category_name = 'Snacks') WHERE product_id IN (106,109,112,114,117,118,119);
UPDATE products SET category_id = (SELECT category_id FROM categories WHERE category_name = 'Beverages') WHERE product_id IN (107,111,115);
UPDATE products SET category_id = (SELECT category_id FROM categories WHERE category_name = 'Pantry') WHERE product_id IN (108,110,113,116,120);

-- ---------------------------------------------------------------------
-- 2. HIERARCHY VIEWS (recursive CTEs)
--    v_category_tree    : every category with its root, depth and full path
--    v_category_closure : every (ancestor, descendant) pair, itself included.
--                         "all products under Electronics" = a join to this view.
-- ---------------------------------------------------------------------
CREATE OR REPLACE VIEW v_category_tree AS
WITH RECURSIVE t AS (
  SELECT category_id, parent_category_id, category_name,
         category_id AS root_id, CAST(category_name AS CHAR(300)) AS path, 0 AS depth
    FROM categories WHERE parent_category_id IS NULL
  UNION ALL
  SELECT c.category_id, c.parent_category_id, c.category_name,
         t.root_id, CONCAT(t.path, ' > ', c.category_name), t.depth + 1
    FROM categories c JOIN t ON c.parent_category_id = t.category_id
)
SELECT t.category_id, t.parent_category_id, t.category_name, t.root_id, r.category_name AS root_name,
       t.path, t.depth,
       NOT EXISTS (SELECT 1 FROM categories k WHERE k.parent_category_id = t.category_id) AS is_leaf
FROM t JOIN categories r ON r.category_id = t.root_id;

CREATE OR REPLACE VIEW v_category_closure AS
WITH RECURSIVE c AS (
  SELECT category_id AS ancestor_id, category_id AS descendant_id, 0 AS distance FROM categories
  UNION ALL
  SELECT c.ancestor_id, k.category_id, c.distance + 1
    FROM c JOIN categories k ON k.parent_category_id = c.descendant_id
)
SELECT ancestor_id, descendant_id, distance FROM c;

-- v_listing_offer keeps its old columns: category_id / category_name now mean the ROOT department,
-- so shelves, filters and cards in the storefront behave exactly as before.
-- Three columns are APPENDED: leaf_category_id, leaf_category_name, category_path.
CREATE OR REPLACE VIEW v_listing_offer AS
SELECT sl.listing_id, p.product_id, ct.root_id AS category_id, p.brand_id, p.product_name, p.description, p.image_url,
       p.rating, p.review_count, p.created_at AS product_created_at, ct.root_name AS category_name, b.brand_name,
       pv.variant_id, pv.variant_name, pv.attributes, s.seller_id, s.seller_name, sl.price,
       fn_effective_price(sl.listing_id)                       AS effective_price,
       sl.price - fn_effective_price(sl.listing_id)            AS discount_amount,
       fn_available_stock(sl.listing_id)                       AS available_stock,
       p.category_id AS leaf_category_id, ct.category_name AS leaf_category_name, ct.path AS category_path
FROM seller_listings sl
JOIN product_variants pv ON pv.variant_id  = sl.variant_id
JOIN products p          ON p.product_id   = pv.product_id
JOIN v_category_tree ct  ON ct.category_id = p.category_id
LEFT JOIN brands b       ON b.brand_id     = p.brand_id
JOIN sellers s           ON s.seller_id    = sl.seller_id
WHERE sl.listing_status = 'active' AND s.status = 'active' AND p.is_active = 1;

-- v_best_offer expands o.* when it is created, so it must be recreated to see the new columns.
CREATE OR REPLACE VIEW v_best_offer AS
SELECT x.* FROM (
  SELECT o.*, ROW_NUMBER() OVER (PARTITION BY o.product_id ORDER BY o.effective_price, o.listing_id) AS offer_rank
  FROM v_listing_offer o WHERE o.available_stock > 0
) x WHERE x.offer_rank = 1;

-- ---------------------------------------------------------------------
-- 3. INDEXES for search and for the optimiser labs
-- ---------------------------------------------------------------------
-- FULLTEXT: MATCH(product_name, description) AGAINST('wireless speaker') with relevance ranking
CALL sp_add_index_if_missing('products', 'ft_products_search', 'FULLTEXT INDEX ft_products_search (product_name, description)');
-- Functional index (8.0.13+): lets "available stock <= N" be answered from an index
CALL sp_add_index_if_missing('inventory', 'idx_inventory_available', 'INDEX idx_inventory_available ((quantity - reserved_quantity))');
-- Composite index for "my orders filtered by status, newest first"
CALL sp_add_index_if_missing('orders', 'idx_orders_user_status', 'INDEX idx_orders_user_status (user_id, order_status, created_at)');

-- ---------------------------------------------------------------------
-- 4. Returns (used by the return procedures of the next module)
-- ---------------------------------------------------------------------
SET FOREIGN_KEY_CHECKS = 0;
DROP TABLE IF EXISTS order_returns;
SET FOREIGN_KEY_CHECKS = 1;
CREATE TABLE order_returns (
  return_id     BIGINT PRIMARY KEY AUTO_INCREMENT,
  order_item_id BIGINT NOT NULL,
  user_id       BIGINT NOT NULL,
  quantity      INT NOT NULL,
  reason        VARCHAR(255) NULL,
  status        ENUM('requested','approved','refunded','rejected') NOT NULL DEFAULT 'requested',
  refund_amount DECIMAL(12,2) NOT NULL DEFAULT 0,
  created_at    TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  resolved_at   TIMESTAMP NULL,
  CONSTRAINT fk_returns_item FOREIGN KEY (order_item_id) REFERENCES order_items(order_item_id),
  CONSTRAINT fk_returns_user FOREIGN KEY (user_id) REFERENCES users(user_id),
  CONSTRAINT chk_return_qty CHECK (quantity > 0),
  CONSTRAINT chk_return_refund CHECK (refund_amount >= 0),
  INDEX idx_returns_item (order_item_id),
  INDEX idx_returns_user (user_id, created_at)
) ENGINE=InnoDB;
