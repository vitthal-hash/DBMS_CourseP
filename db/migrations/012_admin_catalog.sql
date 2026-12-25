-- =====================================================================
-- 012  Admin catalogue management: add product, edit product, hide/show product
-- Run after 011.  Safe to re-run.
--   * product_audit            : who changed which catalogue field, with OLD/NEW as JSON
--   * trg_products_bi / _bu    : BEFORE triggers = validation rules (name, image URL, leaf category)
--   * trg_products_ai / _au    : AFTER triggers  = audit rows (rating/review_count updates are NOT audited)
--   * sp_admin_create_product  : ONE transaction -> brand, product, variant, listing, inventory
--   * sp_admin_update_product  : row lock, change detection, soft delete (is_active), cart clean-up
--   * v_admin_products         : one row per product for the admin catalogue screen
-- Products are never hard-deleted: order_items reference listings, so a DELETE would either be
-- blocked by the foreign keys or destroy order history. "Hide" (is_active = 0) is the safe delete.
-- =====================================================================
SET NAMES utf8mb4;
USE retaildb;

CREATE TABLE IF NOT EXISTS product_audit (
  audit_id    BIGINT PRIMARY KEY AUTO_INCREMENT,
  product_id  BIGINT NOT NULL,
  action      ENUM('create','update','hide','show') NOT NULL,
  old_values  JSON NULL,
  new_values  JSON NOT NULL,
  changed_by  BIGINT NULL,
  change_reason VARCHAR(255) NOT NULL DEFAULT 'Catalogue update',
  changed_at  TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_product_audit_product FOREIGN KEY (product_id) REFERENCES products(product_id) ON DELETE CASCADE,
  CONSTRAINT fk_product_audit_user FOREIGN KEY (changed_by) REFERENCES users(user_id) ON DELETE SET NULL,
  INDEX idx_product_audit_product (product_id, changed_at),
  INDEX idx_product_audit_date (changed_at)
) ENGINE=InnoDB;

DROP TRIGGER   IF EXISTS trg_products_bi;
DROP TRIGGER   IF EXISTS trg_products_bu;
DROP TRIGGER   IF EXISTS trg_products_ai;
DROP TRIGGER   IF EXISTS trg_products_au;
DROP PROCEDURE IF EXISTS sp_admin_create_product;
DROP PROCEDURE IF EXISTS sp_admin_update_product;

DELIMITER $$

-- ---------------------------------------------------------------------
-- BEFORE INSERT: normalise + validate. Runs for every INSERT, whoever issues it.
-- ---------------------------------------------------------------------
CREATE TRIGGER trg_products_bi BEFORE INSERT ON products
FOR EACH ROW
BEGIN
  SET NEW.product_name = TRIM(NEW.product_name);
  SET NEW.image_url    = NULLIF(TRIM(NEW.image_url), '');
  IF CHAR_LENGTH(NEW.product_name) < 3 THEN
    CALL sp_trace('trigger','trg_products_bi','rule_violation','BEFORE INSERT trigger · validation','error',
      'Rejected: product name must have at least 3 characters.', 'products', NULL);
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E400:Product name must have at least 3 characters.';
  END IF;
  IF NEW.image_url IS NOT NULL AND NEW.image_url NOT REGEXP '^https?://[^ ]+$' THEN
    CALL sp_trace('trigger','trg_products_bi','rule_violation','BEFORE INSERT trigger · validation','error',
      'Rejected: image URL must start with http:// or https:// and contain no spaces.', 'products', NULL);
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E400:Image URL must start with http:// or https:// and contain no spaces.';
  END IF;
  IF EXISTS (SELECT 1 FROM categories WHERE parent_category_id = NEW.category_id) THEN
    CALL sp_trace('trigger','trg_products_bi','rule_violation','BEFORE INSERT trigger · validation (reads another table)','error',
      CONCAT('Rejected: category #', NEW.category_id, ' has sub-categories; products belong in a leaf category.'), 'categories', NULL);
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E400:Choose the most specific (leaf) category for a product.';
  END IF;
  CALL sp_trace('trigger','trg_products_bi','validated','BEFORE INSERT trigger · NEW row checked','success',
    CONCAT('Name, image URL and leaf-category rules passed for "', LEFT(NEW.product_name, 60), '".'), 'products', NULL);
END$$

-- ---------------------------------------------------------------------
-- BEFORE UPDATE: validate only the fields that actually change, so the rating
-- recompute trigger (reviews -> products) is never blocked by catalogue rules.
-- ---------------------------------------------------------------------
CREATE TRIGGER trg_products_bu BEFORE UPDATE ON products
FOR EACH ROW
BEGIN
  IF NOT (NEW.product_name <=> OLD.product_name) THEN
    SET NEW.product_name = TRIM(NEW.product_name);
    IF CHAR_LENGTH(NEW.product_name) < 3 THEN
      CALL sp_trace('trigger','trg_products_bu','rule_violation','BEFORE UPDATE trigger · validation','error',
        'Rejected: product name must have at least 3 characters.', 'products', NULL);
      SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E400:Product name must have at least 3 characters.';
    END IF;
  END IF;
  IF NOT (NEW.image_url <=> OLD.image_url) THEN
    SET NEW.image_url = NULLIF(TRIM(NEW.image_url), '');
    IF NEW.image_url IS NOT NULL AND NEW.image_url NOT REGEXP '^https?://[^ ]+$' THEN
      CALL sp_trace('trigger','trg_products_bu','rule_violation','BEFORE UPDATE trigger · validation','error',
        'Rejected: image URL must start with http:// or https:// and contain no spaces.', 'products', NULL);
      SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E400:Image URL must start with http:// or https:// and contain no spaces.';
    END IF;
  END IF;
  IF NEW.category_id <> OLD.category_id AND EXISTS (SELECT 1 FROM categories WHERE parent_category_id = NEW.category_id) THEN
    CALL sp_trace('trigger','trg_products_bu','rule_violation','BEFORE UPDATE trigger · validation (reads another table)','error',
      CONCAT('Rejected: category #', NEW.category_id, ' has sub-categories; products belong in a leaf category.'), 'categories', NULL);
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E400:Choose the most specific (leaf) category for a product.';
  END IF;
END$$

-- ---------------------------------------------------------------------
-- AFTER INSERT / UPDATE: audit trail (OLD and NEW as JSON documents).
-- ---------------------------------------------------------------------
CREATE TRIGGER trg_products_ai AFTER INSERT ON products
FOR EACH ROW
BEGIN
  INSERT INTO product_audit (product_id, action, old_values, new_values, changed_by, change_reason)
  VALUES (NEW.product_id, 'create', NULL,
          JSON_OBJECT('name', NEW.product_name, 'description', NEW.description, 'image_url', NEW.image_url,
                      'category_id', NEW.category_id, 'brand_id', NEW.brand_id, 'is_active', NEW.is_active),
          @actor_id, COALESCE(@change_reason, 'New product'));
  CALL sp_trace('trigger','trg_products_ai','audit_row','AFTER INSERT trigger · audit trail','success',
    CONCAT('product_audit row written for new product #', NEW.product_id, '.'), 'product_audit',
    'INSERT INTO product_audit (...) VALUES (NEW.product_id, ''create'', NULL, JSON_OBJECT(...), ...)');
END$$

CREATE TRIGGER trg_products_au AFTER UPDATE ON products
FOR EACH ROW
BEGIN
  DECLARE v_action VARCHAR(10);
  IF NOT (OLD.product_name <=> NEW.product_name AND OLD.description <=> NEW.description AND OLD.image_url <=> NEW.image_url
          AND OLD.category_id <=> NEW.category_id AND OLD.brand_id <=> NEW.brand_id AND OLD.is_active <=> NEW.is_active) THEN
    SET v_action = CASE WHEN OLD.is_active = 1 AND NEW.is_active = 0 THEN 'hide'
                        WHEN OLD.is_active = 0 AND NEW.is_active = 1 THEN 'show' ELSE 'update' END;
    INSERT INTO product_audit (product_id, action, old_values, new_values, changed_by, change_reason)
    VALUES (NEW.product_id, v_action,
            JSON_OBJECT('name', OLD.product_name, 'description', OLD.description, 'image_url', OLD.image_url,
                        'category_id', OLD.category_id, 'brand_id', OLD.brand_id, 'is_active', OLD.is_active),
            JSON_OBJECT('name', NEW.product_name, 'description', NEW.description, 'image_url', NEW.image_url,
                        'category_id', NEW.category_id, 'brand_id', NEW.brand_id, 'is_active', NEW.is_active),
            @actor_id, COALESCE(@change_reason, 'Catalogue update'));
    CALL sp_trace('trigger','trg_products_au','audit_row','AFTER UPDATE trigger · OLD/NEW compared with <=>','success',
      CONCAT('Catalogue fields of product #', NEW.product_id, ' changed (', v_action, '); product_audit row written.'), 'product_audit',
      'INSERT INTO product_audit (...) VALUES (NEW.product_id, action, JSON_OBJECT(OLD...), JSON_OBJECT(NEW...), ...)');
  END IF;
END$$

-- ---------------------------------------------------------------------
-- Create a product with its first variant, listing and stock: all or nothing.
-- ---------------------------------------------------------------------
CREATE PROCEDURE sp_admin_create_product(
  IN  p_actor BIGINT, IN p_category BIGINT, IN p_brand_name VARCHAR(100),
  IN  p_name VARCHAR(180), IN p_desc TEXT, IN p_image VARCHAR(500),
  IN  p_seller BIGINT, IN p_variant_name VARCHAR(120), IN p_sku VARCHAR(80),
  IN  p_price DECIMAL(12,2), IN p_qty INT,
  OUT o_product BIGINT, OUT o_listing BIGINT)
BEGIN
  DECLARE v_brand BIGINT DEFAULT NULL; DECLARE v_variant BIGINT; DECLARE v_err VARCHAR(255);
  DECLARE v_name VARCHAR(180) DEFAULT TRIM(p_name);
  DECLARE v_brand_name VARCHAR(100) DEFAULT NULLIF(TRIM(p_brand_name), '');
  DECLARE v_sku VARCHAR(80) DEFAULT UPPER(TRIM(p_sku));
  DECLARE EXIT HANDLER FOR 1062
  BEGIN
    ROLLBACK;
    CALL sp_trace('procedure','sp_admin_create_product','rollback','ACID · ROLLBACK (UNIQUE violated)','error', 'Duplicate SKU: whole product creation undone.', NULL, 'ROLLBACK');
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E409:That SKU is already used by another variant.';
  END;
  DECLARE EXIT HANDLER FOR SQLEXCEPTION
  BEGIN
    GET DIAGNOSTICS CONDITION 1 v_err = MESSAGE_TEXT;
    ROLLBACK;
    CALL sp_trace('procedure','sp_admin_create_product','rollback','ACID · ROLLBACK','error', CONCAT('Product creation undone: ', LEFT(v_err, 200)), NULL, 'ROLLBACK');
    RESIGNAL;
  END;

  -- 1. authorisation and input checks, before anything is written
  IF NOT EXISTS (SELECT 1 FROM users WHERE user_id = p_actor AND role = 'admin' AND status = 'active') THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E403:Only an active administrator can add products.';
  END IF;
  IF p_price IS NULL OR p_price <= 0 OR p_price > 10000000 THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E400:Price must be between 0.01 and 1,00,00,000.'; END IF;
  IF p_qty IS NULL OR p_qty < 0 OR p_qty > 100000 THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E400:Opening stock must be a whole number between 0 and 100000.'; END IF;
  IF v_sku IS NULL OR v_sku NOT REGEXP '^[A-Z0-9][A-Z0-9-]{2,79}$' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E400:SKU needs 3-80 letters, digits or hyphens.'; END IF;
  IF NOT EXISTS (SELECT 1 FROM categories WHERE category_id = p_category) THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E404:Category not found.'; END IF;
  IF NOT EXISTS (SELECT 1 FROM sellers WHERE seller_id = p_seller AND status = 'active') THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E404:Seller not found or suspended.'; END IF;
  IF EXISTS (SELECT 1 FROM products WHERE category_id = p_category AND LOWER(product_name) = LOWER(v_name)) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E409:A product with this name already exists in that category.';
  END IF;

  SET @actor_id = p_actor, @change_reason = 'New product added by admin';
  START TRANSACTION;

  -- 2. brand: reuse if it exists, otherwise create it (same transaction)
  IF v_brand_name IS NOT NULL THEN
    SELECT brand_id INTO v_brand FROM brands WHERE brand_name = v_brand_name;
    IF v_brand IS NULL THEN
      INSERT INTO brands (brand_name) VALUES (v_brand_name);
      SET v_brand = LAST_INSERT_ID();
      CALL sp_trace('procedure','sp_admin_create_product','new_brand','INSERT · new parent row','success', CONCAT('Brand "', v_brand_name, '" did not exist; created as #', v_brand, '.'), 'brands', NULL);
    END IF;
  END IF;

  -- 3. product (BEFORE INSERT trigger validates, AFTER INSERT trigger audits)
  INSERT INTO products (category_id, brand_id, product_name, description, image_url)
  VALUES (p_category, v_brand, v_name, NULLIF(TRIM(p_desc), ''), p_image);
  SET o_product = LAST_INSERT_ID();
  CALL sp_trace('procedure','sp_admin_create_product','product','INSERT · fires BEFORE and AFTER triggers','success', CONCAT('Product #', o_product, ' inserted.'), 'products', NULL);

  -- 4. variant -> listing -> inventory (foreign-key chain, parents first)
  INSERT INTO product_variants (product_id, sku, variant_name) VALUES (o_product, v_sku, COALESCE(NULLIF(TRIM(p_variant_name), ''), 'Standard'));
  SET v_variant = LAST_INSERT_ID();
  INSERT INTO seller_listings (seller_id, variant_id, price) VALUES (p_seller, v_variant, p_price);
  SET o_listing = LAST_INSERT_ID();
  INSERT INTO inventory (listing_id, quantity, reserved_quantity) VALUES (o_listing, 0, 0);
  CALL sp_trace('procedure','sp_admin_create_product','children','INSERT chain · variant → listing → inventory','success',
    CONCAT('Variant #', v_variant, ', listing #', o_listing, ' at ₹', p_price, ' and an empty inventory row created.'), 'seller_listings', NULL);

  -- opening stock goes through UPDATE on purpose: trg_inventory_audit then records "0 → qty" by itself
  IF p_qty > 0 THEN
    SET @change_reason = 'Opening stock (new product)';
    UPDATE inventory SET quantity = p_qty WHERE listing_id = o_listing;
  END IF;

  COMMIT;
  CALL sp_trace('procedure','sp_admin_create_product','commit','ACID · COMMIT','success',
    CONCAT('Brand, product, variant, listing, stock and audit rows for product #', o_product, ' committed together.'), 'products', 'COMMIT');
END$$

-- ---------------------------------------------------------------------
-- Edit catalogue fields and/or hide / show the product.
-- NULL parameter = leave that field unchanged.  p_brand_name '' = remove brand.
-- ---------------------------------------------------------------------
CREATE PROCEDURE sp_admin_update_product(
  IN  p_actor BIGINT, IN p_product BIGINT,
  IN  p_name VARCHAR(180), IN p_desc TEXT, IN p_image VARCHAR(500),
  IN  p_category BIGINT, IN p_brand_name VARCHAR(100), IN p_active TINYINT,
  IN  p_reason VARCHAR(255),
  OUT o_changed TINYINT, OUT o_carts_cleared INT)
BEGIN
  DECLARE v_old_name VARCHAR(180); DECLARE v_old_desc TEXT; DECLARE v_old_img VARCHAR(500);
  DECLARE v_old_cat BIGINT; DECLARE v_old_brand BIGINT; DECLARE v_old_active TINYINT;
  DECLARE v_new_brand BIGINT; DECLARE v_err VARCHAR(255);
  DECLARE v_brand_name VARCHAR(100) DEFAULT NULLIF(TRIM(p_brand_name), '');
  DECLARE EXIT HANDLER FOR SQLEXCEPTION
  BEGIN
    GET DIAGNOSTICS CONDITION 1 v_err = MESSAGE_TEXT;
    ROLLBACK;
    CALL sp_trace('procedure','sp_admin_update_product','rollback','ACID · ROLLBACK','error', CONCAT('Product edit undone: ', LEFT(v_err, 200)), NULL, 'ROLLBACK');
    RESIGNAL;
  END;
  SET o_changed = 0, o_carts_cleared = 0;
  IF NOT EXISTS (SELECT 1 FROM users WHERE user_id = p_actor AND role = 'admin' AND status = 'active') THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E403:Only an active administrator can edit products.';
  END IF;
  IF p_active IS NOT NULL AND p_active NOT IN (0, 1) THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E400:Active flag must be 0 or 1.'; END IF;
  SET @actor_id = p_actor, @change_reason = COALESCE(NULLIF(TRIM(p_reason), ''), 'Admin catalogue edit');

  START TRANSACTION;
  SELECT product_name, description, image_url, category_id, brand_id, is_active
    INTO v_old_name, v_old_desc, v_old_img, v_old_cat, v_old_brand, v_old_active
    FROM products WHERE product_id = p_product FOR UPDATE;
  IF v_old_name IS NULL THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E404:Product not found.'; END IF;
  CALL sp_trace('procedure','sp_admin_update_product','lock_row','Row lock · SELECT … FOR UPDATE','success', CONCAT('Product #', p_product, ' locked; two admins cannot edit it at the same time.'), 'products', NULL);

  IF p_category IS NOT NULL AND NOT EXISTS (SELECT 1 FROM categories WHERE category_id = p_category) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E404:Category not found.';
  END IF;
  IF p_name IS NOT NULL AND EXISTS (SELECT 1 FROM products WHERE category_id = COALESCE(p_category, v_old_cat)
                                     AND LOWER(product_name) = LOWER(TRIM(p_name)) AND product_id <> p_product) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E409:Another product with this name already exists in that category.';
  END IF;

  SET v_new_brand = v_old_brand;
  IF p_brand_name IS NOT NULL THEN
    IF v_brand_name IS NULL THEN SET v_new_brand = NULL;
    ELSE
      SELECT brand_id INTO v_new_brand FROM brands WHERE brand_name = v_brand_name;
      IF v_new_brand IS NULL THEN INSERT INTO brands (brand_name) VALUES (v_brand_name); SET v_new_brand = LAST_INSERT_ID(); END IF;
    END IF;
  END IF;

  -- the UPDATE only runs when something really differs (<=> is NULL-safe equality)
  IF NOT (COALESCE(TRIM(p_name), v_old_name) <=> v_old_name
          AND IF(p_desc IS NULL, v_old_desc, NULLIF(TRIM(p_desc), '')) <=> v_old_desc
          AND IF(p_image IS NULL, v_old_img, NULLIF(TRIM(p_image), '')) <=> v_old_img
          AND COALESCE(p_category, v_old_cat) <=> v_old_cat
          AND v_new_brand <=> v_old_brand
          AND COALESCE(p_active, v_old_active) <=> v_old_active) THEN
    UPDATE products
       SET product_name = COALESCE(TRIM(p_name), product_name),
           description  = IF(p_desc IS NULL, description, NULLIF(TRIM(p_desc), '')),
           image_url    = IF(p_image IS NULL, image_url, p_image),
           category_id  = COALESCE(p_category, category_id),
           brand_id     = v_new_brand,
           is_active    = COALESCE(p_active, is_active)
     WHERE product_id = p_product;
    SET o_changed = 1;
    CALL sp_trace('procedure','sp_admin_update_product','update','UPDATE · BEFORE trigger validates, AFTER trigger audits','success', CONCAT('Product #', p_product, ' updated.'), 'products', NULL);
  ELSE
    CALL sp_trace('procedure','sp_admin_update_product','no_change','No-op detected · UPDATE skipped','info', 'Nothing differs from the stored row, so no UPDATE and no audit row.', 'products', NULL);
  END IF;

  -- hiding a product must not leave it in anybody's cart
  IF p_active = 0 AND v_old_active = 1 THEN
    DELETE ci FROM cart_items ci
      JOIN seller_listings sl ON sl.listing_id = ci.listing_id
      JOIN product_variants pv ON pv.variant_id = sl.variant_id
     WHERE pv.product_id = p_product;
    SET o_carts_cleared = ROW_COUNT();
    CALL sp_trace('procedure','sp_admin_update_product','cart_cleanup','Multi-table DELETE · consistency after soft delete','success',
      CONCAT(o_carts_cleared, ' cart line(s) for the hidden product removed.'), 'cart_items', NULL);
  END IF;

  COMMIT;
  CALL sp_trace('procedure','sp_admin_update_product','commit','ACID · COMMIT','success', 'Product change, audit row and cart clean-up committed together.', 'products', 'COMMIT');
END$$

DELIMITER ;

-- ---------------------------------------------------------------------
-- One row per product for the admin catalogue (shows hidden products too).
-- ---------------------------------------------------------------------
CREATE OR REPLACE VIEW v_admin_products AS
SELECT p.product_id, p.product_name, p.description, p.image_url, p.is_active, p.rating, p.review_count, p.created_at,
       p.category_id AS leaf_category_id, ct.path AS category_path, p.brand_id, b.brand_name,
       COUNT(DISTINCT sl.listing_id)                                  AS listing_count,
       MIN(sl.price)                                                  AS min_price,
       COALESCE(SUM(GREATEST(0, i.quantity - i.reserved_quantity)), 0) AS available_stock
FROM products p
JOIN v_category_tree ct       ON ct.category_id = p.category_id
LEFT JOIN brands b            ON b.brand_id = p.brand_id
LEFT JOIN product_variants pv ON pv.product_id = p.product_id
LEFT JOIN seller_listings sl  ON sl.variant_id = pv.variant_id
LEFT JOIN inventory i         ON i.listing_id = sl.listing_id
GROUP BY p.product_id, p.product_name, p.description, p.image_url, p.is_active, p.rating, p.review_count, p.created_at,
         p.category_id, ct.path, p.brand_id, b.brand_name;
