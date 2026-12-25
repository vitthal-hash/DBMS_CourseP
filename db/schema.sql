CREATE DATABASE IF NOT EXISTS retaildb
  CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE retaildb;

SET FOREIGN_KEY_CHECKS = 0;
DROP TABLE IF EXISTS wallet_transactions;
DROP TABLE IF EXISTS wallet_accounts;
DROP TABLE IF EXISTS order_status_history;
DROP TABLE IF EXISTS reviews;
DROP TABLE IF EXISTS inventory_audit;
DROP TABLE IF EXISTS price_history;
DROP TABLE IF EXISTS coupon_redemptions;
DROP TABLE IF EXISTS coupons;
DROP TABLE IF EXISTS promotion_listings;
DROP TABLE IF EXISTS promotions;
DROP TABLE IF EXISTS payments;
DROP TABLE IF EXISTS order_items;
DROP TABLE IF EXISTS orders;
DROP TABLE IF EXISTS cart_items;
DROP TABLE IF EXISTS carts;
DROP TABLE IF EXISTS inventory;
DROP TABLE IF EXISTS seller_listings;
DROP TABLE IF EXISTS sellers;
DROP TABLE IF EXISTS product_variants;
DROP TABLE IF EXISTS products;
DROP TABLE IF EXISTS brands;
DROP TABLE IF EXISTS categories;
DROP TABLE IF EXISTS addresses;
DROP TABLE IF EXISTS users;
SET FOREIGN_KEY_CHECKS = 1;

CREATE TABLE users (
  user_id BIGINT PRIMARY KEY AUTO_INCREMENT,
  full_name VARCHAR(120) NOT NULL,
  email VARCHAR(190) NOT NULL UNIQUE,
  password_hash VARCHAR(255) NOT NULL,
  role ENUM('customer','admin','seller') NOT NULL DEFAULT 'customer',
  status ENUM('active','disabled') NOT NULL DEFAULT 'active',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB;

CREATE TABLE addresses (
  address_id BIGINT PRIMARY KEY AUTO_INCREMENT,
  user_id BIGINT NOT NULL,
  label VARCHAR(40) DEFAULT 'Home',
  address_line VARCHAR(255) NOT NULL,
  city VARCHAR(100) NOT NULL,
  state VARCHAR(100) NOT NULL,
  postal_code VARCHAR(20) NOT NULL,
  is_default BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_addresses_user FOREIGN KEY (user_id) REFERENCES users(user_id)
    ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE categories (
  category_id BIGINT PRIMARY KEY AUTO_INCREMENT,
  category_name VARCHAR(100) NOT NULL UNIQUE,
  parent_category_id BIGINT NULL,
  CONSTRAINT fk_category_parent FOREIGN KEY (parent_category_id)
    REFERENCES categories(category_id) ON DELETE SET NULL
) ENGINE=InnoDB;

CREATE TABLE brands (
  brand_id BIGINT PRIMARY KEY AUTO_INCREMENT,
  brand_name VARCHAR(100) NOT NULL UNIQUE
) ENGINE=InnoDB;

CREATE TABLE products (
  product_id BIGINT PRIMARY KEY AUTO_INCREMENT,
  category_id BIGINT NOT NULL,
  brand_id BIGINT NULL,
  product_name VARCHAR(180) NOT NULL,
  description TEXT,
  image_url VARCHAR(500),
  rating DECIMAL(2,1) NOT NULL DEFAULT 0,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_products_category FOREIGN KEY (category_id) REFERENCES categories(category_id),
  CONSTRAINT fk_products_brand FOREIGN KEY (brand_id) REFERENCES brands(brand_id) ON DELETE SET NULL,
  CONSTRAINT chk_product_rating CHECK (rating >= 0 AND rating <= 5),
  INDEX idx_products_category (category_id),
  INDEX idx_products_brand (brand_id),
  INDEX idx_products_name (product_name)
) ENGINE=InnoDB;

CREATE TABLE product_variants (
  variant_id BIGINT PRIMARY KEY AUTO_INCREMENT,
  product_id BIGINT NOT NULL,
  sku VARCHAR(80) NOT NULL UNIQUE,
  variant_name VARCHAR(120) NOT NULL DEFAULT 'Standard',
  attributes JSON NULL,
  CONSTRAINT fk_variants_product FOREIGN KEY (product_id) REFERENCES products(product_id)
    ON DELETE CASCADE,
  INDEX idx_variants_product (product_id)
) ENGINE=InnoDB;

CREATE TABLE sellers (
  seller_id BIGINT PRIMARY KEY AUTO_INCREMENT,
  seller_name VARCHAR(150) NOT NULL,
  email VARCHAR(190) NOT NULL UNIQUE,
  status ENUM('active','suspended') NOT NULL DEFAULT 'active',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB;

CREATE TABLE seller_listings (
  listing_id BIGINT PRIMARY KEY AUTO_INCREMENT,
  seller_id BIGINT NOT NULL,
  variant_id BIGINT NOT NULL,
  price DECIMAL(12,2) NOT NULL,
  listing_status ENUM('active','inactive') NOT NULL DEFAULT 'active',
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_listing_seller FOREIGN KEY (seller_id) REFERENCES sellers(seller_id),
  CONSTRAINT fk_listing_variant FOREIGN KEY (variant_id) REFERENCES product_variants(variant_id),
  CONSTRAINT chk_listing_price CHECK (price >= 0),
  UNIQUE KEY uq_seller_variant (seller_id, variant_id),
  INDEX idx_listing_price (price),
  INDEX idx_listing_variant_status (variant_id, listing_status)
) ENGINE=InnoDB;

-- Listing-level stock for v1: no separate warehouse table.
CREATE TABLE inventory (
  listing_id BIGINT PRIMARY KEY,
  quantity INT NOT NULL DEFAULT 0,
  reserved_quantity INT NOT NULL DEFAULT 0,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_inventory_listing FOREIGN KEY (listing_id) REFERENCES seller_listings(listing_id)
    ON DELETE CASCADE,
  CONSTRAINT chk_inventory_quantity CHECK (quantity >= 0),
  CONSTRAINT chk_inventory_reserved CHECK (reserved_quantity >= 0 AND reserved_quantity <= quantity)
) ENGINE=InnoDB;

CREATE TABLE carts (
  cart_id BIGINT PRIMARY KEY AUTO_INCREMENT,
  user_id BIGINT NOT NULL UNIQUE,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_carts_user FOREIGN KEY (user_id) REFERENCES users(user_id) ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE cart_items (
  cart_item_id BIGINT PRIMARY KEY AUTO_INCREMENT,
  cart_id BIGINT NOT NULL,
  listing_id BIGINT NOT NULL,
  quantity INT NOT NULL DEFAULT 1,
  added_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_cartitems_cart FOREIGN KEY (cart_id) REFERENCES carts(cart_id) ON DELETE CASCADE,
  CONSTRAINT fk_cartitems_listing FOREIGN KEY (listing_id) REFERENCES seller_listings(listing_id),
  CONSTRAINT chk_cartitem_quantity CHECK (quantity > 0),
  UNIQUE KEY uq_cart_listing (cart_id, listing_id)
) ENGINE=InnoDB;

CREATE TABLE promotions (
  promotion_id BIGINT PRIMARY KEY AUTO_INCREMENT,
  promotion_name VARCHAR(150) NOT NULL,
  discount_type ENUM('percent','fixed') NOT NULL,
  discount_value DECIMAL(10,2) NOT NULL,
  starts_at DATETIME NOT NULL,
  ends_at DATETIME NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  CONSTRAINT chk_promotion_value CHECK (discount_value > 0),
  CONSTRAINT chk_promotion_dates CHECK (ends_at > starts_at)
) ENGINE=InnoDB;

CREATE TABLE promotion_listings (
  promotion_id BIGINT NOT NULL,
  listing_id BIGINT NOT NULL,
  PRIMARY KEY (promotion_id, listing_id),
  CONSTRAINT fk_pl_promotion FOREIGN KEY (promotion_id) REFERENCES promotions(promotion_id) ON DELETE CASCADE,
  CONSTRAINT fk_pl_listing FOREIGN KEY (listing_id) REFERENCES seller_listings(listing_id) ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE coupons (
  coupon_id BIGINT PRIMARY KEY AUTO_INCREMENT,
  code VARCHAR(40) NOT NULL UNIQUE,
  discount_type ENUM('percent','fixed') NOT NULL,
  discount_value DECIMAL(10,2) NOT NULL,
  minimum_order DECIMAL(12,2) NOT NULL DEFAULT 0,
  max_discount DECIMAL(12,2) NULL,
  starts_at DATETIME NOT NULL,
  ends_at DATETIME NOT NULL,
  usage_limit INT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  CONSTRAINT chk_coupon_value CHECK (discount_value > 0),
  CONSTRAINT chk_coupon_minimum CHECK (minimum_order >= 0)
) ENGINE=InnoDB;

CREATE TABLE orders (
  order_id BIGINT PRIMARY KEY AUTO_INCREMENT,
  user_id BIGINT NOT NULL,
  address_id BIGINT NULL,
  order_status ENUM('pending_payment','confirmed','processing','shipped','delivered','cancelled') NOT NULL DEFAULT 'pending_payment',
  subtotal DECIMAL(12,2) NOT NULL,
  discount_total DECIMAL(12,2) NOT NULL DEFAULT 0,
  grand_total DECIMAL(12,2) NOT NULL,
  coupon_code VARCHAR(40) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_orders_user FOREIGN KEY (user_id) REFERENCES users(user_id),
  CONSTRAINT fk_orders_address FOREIGN KEY (address_id) REFERENCES addresses(address_id) ON DELETE SET NULL,
  CONSTRAINT chk_order_amounts CHECK (subtotal >= 0 AND discount_total >= 0 AND grand_total >= 0),
  INDEX idx_orders_user_date (user_id, created_at),
  INDEX idx_orders_status_date (order_status, created_at)
) ENGINE=InnoDB;

CREATE TABLE order_items (
  order_item_id BIGINT PRIMARY KEY AUTO_INCREMENT,
  order_id BIGINT NOT NULL,
  listing_id BIGINT NOT NULL,
  product_name_snapshot VARCHAR(180) NOT NULL,
  variant_snapshot VARCHAR(120) NOT NULL,
  unit_price DECIMAL(12,2) NOT NULL,
  quantity INT NOT NULL,
  discount_amount DECIMAL(12,2) NOT NULL DEFAULT 0,
  line_total DECIMAL(12,2) NOT NULL,
  CONSTRAINT fk_orderitems_order FOREIGN KEY (order_id) REFERENCES orders(order_id) ON DELETE CASCADE,
  CONSTRAINT fk_orderitems_listing FOREIGN KEY (listing_id) REFERENCES seller_listings(listing_id),
  CONSTRAINT chk_orderitem_qty CHECK (quantity > 0),
  CONSTRAINT chk_orderitem_amounts CHECK (unit_price >= 0 AND discount_amount >= 0 AND line_total >= 0),
  INDEX idx_orderitems_order (order_id)
) ENGINE=InnoDB;

CREATE TABLE payments (
  payment_id BIGINT PRIMARY KEY AUTO_INCREMENT,
  order_id BIGINT NOT NULL,
  payment_method ENUM('simulated_card','upi_demo','cash_on_delivery','wallet_demo') NOT NULL,
  amount DECIMAL(12,2) NOT NULL,
  payment_status ENUM('pending','successful','failed','refunded') NOT NULL DEFAULT 'pending',
  reference_code VARCHAR(100) NULL UNIQUE,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_payments_order FOREIGN KEY (order_id) REFERENCES orders(order_id) ON DELETE CASCADE,
  CONSTRAINT chk_payment_amount CHECK (amount >= 0),
  INDEX idx_payments_order (order_id)
) ENGINE=InnoDB;

CREATE TABLE coupon_redemptions (
  redemption_id BIGINT PRIMARY KEY AUTO_INCREMENT,
  coupon_id BIGINT NOT NULL,
  user_id BIGINT NOT NULL,
  order_id BIGINT NOT NULL,
  discount_amount DECIMAL(12,2) NOT NULL,
  redeemed_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_redemption_coupon FOREIGN KEY (coupon_id) REFERENCES coupons(coupon_id),
  CONSTRAINT fk_redemption_user FOREIGN KEY (user_id) REFERENCES users(user_id),
  CONSTRAINT fk_redemption_order FOREIGN KEY (order_id) REFERENCES orders(order_id),
  UNIQUE KEY uq_coupon_order (coupon_id, order_id)
) ENGINE=InnoDB;

CREATE TABLE price_history (
  price_history_id BIGINT PRIMARY KEY AUTO_INCREMENT,
  listing_id BIGINT NOT NULL,
  old_price DECIMAL(12,2) NOT NULL,
  new_price DECIMAL(12,2) NOT NULL,
  changed_by BIGINT NULL,
  change_reason VARCHAR(255) NOT NULL DEFAULT 'Price update',
  changed_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_pricehistory_listing FOREIGN KEY (listing_id) REFERENCES seller_listings(listing_id),
  CONSTRAINT fk_pricehistory_user FOREIGN KEY (changed_by) REFERENCES users(user_id) ON DELETE SET NULL,
  INDEX idx_pricehistory_listing_date (listing_id, changed_at)
) ENGINE=InnoDB;

CREATE TABLE inventory_audit (
  inventory_audit_id BIGINT PRIMARY KEY AUTO_INCREMENT,
  listing_id BIGINT NOT NULL,
  old_quantity INT NOT NULL,
  new_quantity INT NOT NULL,
  changed_by BIGINT NULL,
  change_reason VARCHAR(255) NOT NULL DEFAULT 'Inventory update',
  changed_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_inventoryaudit_listing FOREIGN KEY (listing_id) REFERENCES seller_listings(listing_id),
  CONSTRAINT fk_inventoryaudit_user FOREIGN KEY (changed_by) REFERENCES users(user_id) ON DELETE SET NULL,
  INDEX idx_inventoryaudit_listing_date (listing_id, changed_at)
) ENGINE=InnoDB;

CREATE TABLE reviews (
  review_id BIGINT PRIMARY KEY AUTO_INCREMENT,
  user_id BIGINT NOT NULL,
  product_id BIGINT NOT NULL,
  rating TINYINT NOT NULL,
  review_text VARCHAR(1000),
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_reviews_user FOREIGN KEY (user_id) REFERENCES users(user_id) ON DELETE CASCADE,
  CONSTRAINT fk_reviews_product FOREIGN KEY (product_id) REFERENCES products(product_id) ON DELETE CASCADE,
  CONSTRAINT chk_review_rating CHECK (rating BETWEEN 1 AND 5),
  UNIQUE KEY uq_user_product_review (user_id, product_id),
  INDEX idx_reviews_product (product_id, created_at)
) ENGINE=InnoDB;


CREATE TABLE wallet_accounts (
  wallet_id BIGINT PRIMARY KEY AUTO_INCREMENT,
  user_id BIGINT NOT NULL UNIQUE,
  balance DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_wallet_user FOREIGN KEY (user_id) REFERENCES users(user_id) ON DELETE CASCADE,
  CONSTRAINT chk_wallet_balance CHECK (balance >= 0)
) ENGINE=InnoDB;

CREATE TABLE wallet_transactions (
  transaction_id BIGINT PRIMARY KEY AUTO_INCREMENT,
  wallet_id BIGINT NOT NULL,
  user_id BIGINT NOT NULL,
  transaction_type ENUM('credit','debit','refund') NOT NULL,
  amount DECIMAL(12,2) NOT NULL,
  balance_after DECIMAL(12,2) NOT NULL,
  reference_type VARCHAR(40) NOT NULL,
  reference_id BIGINT NULL,
  note VARCHAR(255) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_wallet_tx_wallet FOREIGN KEY (wallet_id) REFERENCES wallet_accounts(wallet_id) ON DELETE CASCADE,
  CONSTRAINT fk_wallet_tx_user FOREIGN KEY (user_id) REFERENCES users(user_id) ON DELETE CASCADE,
  CONSTRAINT chk_wallet_tx_amount CHECK (amount > 0),
  INDEX idx_wallet_tx_user_date (user_id,created_at)
) ENGINE=InnoDB;

CREATE TABLE order_status_history (
  history_id BIGINT PRIMARY KEY AUTO_INCREMENT,
  order_id BIGINT NOT NULL,
  old_status ENUM('pending_payment','confirmed','processing','shipped','delivered','cancelled') NULL,
  new_status ENUM('pending_payment','confirmed','processing','shipped','delivered','cancelled') NOT NULL,
  changed_by BIGINT NULL,
  note VARCHAR(255) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_status_history_order FOREIGN KEY (order_id) REFERENCES orders(order_id) ON DELETE CASCADE,
  CONSTRAINT fk_status_history_user FOREIGN KEY (changed_by) REFERENCES users(user_id) ON DELETE SET NULL,
  INDEX idx_status_history_order (order_id,created_at)
) ENGINE=InnoDB;

DELIMITER $$
CREATE TRIGGER trg_listing_price_audit
AFTER UPDATE ON seller_listings
FOR EACH ROW
BEGIN
  IF OLD.price <> NEW.price THEN
    INSERT INTO price_history (listing_id, old_price, new_price, changed_by, change_reason)
    VALUES (NEW.listing_id, OLD.price, NEW.price,
      @retaildb_actor_id, COALESCE(@retaildb_change_reason, 'Price update'));
  END IF;
END$$

CREATE TRIGGER trg_inventory_audit
AFTER UPDATE ON inventory
FOR EACH ROW
BEGIN
  IF OLD.quantity <> NEW.quantity THEN
    INSERT INTO inventory_audit (listing_id, old_quantity, new_quantity, changed_by, change_reason)
    VALUES (NEW.listing_id, OLD.quantity, NEW.quantity,
      @retaildb_actor_id, COALESCE(@retaildb_change_reason, 'Inventory update'));
  END IF;
END$$
DELIMITER ;
