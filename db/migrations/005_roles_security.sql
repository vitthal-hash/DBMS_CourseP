-- =====================================================================
-- 005  DCL: roles, privileges, row-level security
-- Needs an account that may CREATE ROLE / CREATE USER (e.g. root).
-- The principle: nobody except the owner touches base tables directly.
-- Customers see VIEWS and call PROCEDURES; that is the whole API.
-- =====================================================================
SET NAMES utf8mb4;   -- required: messages contain · → ₹ ≥
USE retaildb;

-- ---- Row-level security emulation --------------------------------------
-- MySQL views cannot read @variables directly, but they CAN call a function that does.
DROP FUNCTION IF EXISTS fn_current_user;
DELIMITER $$
CREATE FUNCTION fn_current_user() RETURNS BIGINT NO SQL
BEGIN
  RETURN CAST(@app_user_id AS UNSIGNED);
END$$
DELIMITER ;

CREATE OR REPLACE VIEW v_my_orders AS
SELECT * FROM v_order_summary WHERE user_id = fn_current_user();

CREATE OR REPLACE VIEW v_my_cart AS
SELECT * FROM v_cart_detail WHERE user_id = fn_current_user();

CREATE OR REPLACE VIEW v_my_wallet AS
SELECT wt.transaction_id, wt.transaction_type, wt.amount, wt.balance_after, wt.note, wt.created_at
FROM wallet_transactions wt WHERE wt.user_id = fn_current_user();

-- ---- Roles ----------------------------------------------------------------
CREATE ROLE IF NOT EXISTS role_customer, role_seller, role_admin, role_analyst;

-- customer: browse via views, act only through stored procedures
GRANT SELECT ON retaildb.v_listing_offer  TO role_customer;
GRANT SELECT ON retaildb.v_best_offer     TO role_customer;
GRANT SELECT ON retaildb.v_my_orders      TO role_customer;
GRANT SELECT ON retaildb.v_my_cart        TO role_customer;
GRANT SELECT ON retaildb.v_my_wallet      TO role_customer;
GRANT SELECT ON retaildb.reviews          TO role_customer;
GRANT INSERT ON retaildb.reviews          TO role_customer;
GRANT EXECUTE ON PROCEDURE retaildb.sp_add_to_cart   TO role_customer;
GRANT EXECUTE ON PROCEDURE retaildb.sp_place_order   TO role_customer;
GRANT EXECUTE ON PROCEDURE retaildb.sp_cancel_order  TO role_customer;
GRANT EXECUTE ON PROCEDURE retaildb.sp_wallet_topup  TO role_customer;
GRANT EXECUTE ON PROCEDURE retaildb.sp_trace         TO role_customer;
GRANT EXECUTE ON FUNCTION  retaildb.fn_effective_price TO role_customer;
GRANT EXECUTE ON FUNCTION  retaildb.fn_available_stock TO role_customer;
GRANT EXECUTE ON FUNCTION  retaildb.fn_coupon_discount TO role_customer;
GRANT EXECUTE ON FUNCTION  retaildb.fn_current_user    TO role_customer;
GRANT EXECUTE ON FUNCTION  retaildb.fn_order_status_can_move TO role_customer;
GRANT EXECUTE ON FUNCTION  retaildb.fn_my_lock_count   TO role_customer;

-- seller: sees own sales (aggregate view) and can reprice / restock through procedures
GRANT SELECT ON retaildb.v_listing_offer TO role_seller;
GRANT SELECT ON retaildb.v_seller_sales  TO role_seller;
GRANT SELECT ON retaildb.v_low_stock     TO role_seller;
GRANT SELECT, UPDATE ON retaildb.v_active_sellers TO role_seller;      -- updatable view with CHECK OPTION
GRANT EXECUTE ON PROCEDURE retaildb.sp_update_price TO role_seller;
GRANT EXECUTE ON PROCEDURE retaildb.sp_adjust_stock TO role_seller;
GRANT EXECUTE ON PROCEDURE retaildb.sp_trace        TO role_seller;
GRANT EXECUTE ON FUNCTION  retaildb.fn_effective_price TO role_seller;
GRANT EXECUTE ON FUNCTION  retaildb.fn_available_stock TO role_seller;

-- analyst: read-only on the warehouse
GRANT SELECT ON retaildb.dim_date     TO role_analyst;
GRANT SELECT ON retaildb.dim_product  TO role_analyst;
GRANT SELECT ON retaildb.dim_customer TO role_analyst;
GRANT SELECT ON retaildb.dim_seller   TO role_analyst;
GRANT SELECT ON retaildb.fact_sales   TO role_analyst;

-- admin: everything in the schema, delegable
GRANT ALL PRIVILEGES ON retaildb.* TO role_admin WITH GRANT OPTION;

-- ---- Demo accounts (local only; change passwords for anything real) ---------
CREATE USER IF NOT EXISTS 'demo_customer'@'localhost' IDENTIFIED BY 'Customer#123';
CREATE USER IF NOT EXISTS 'demo_seller'@'localhost'   IDENTIFIED BY 'Seller#123';
CREATE USER IF NOT EXISTS 'demo_analyst'@'localhost'  IDENTIFIED BY 'Analyst#123';
GRANT role_customer TO 'demo_customer'@'localhost';
GRANT role_seller   TO 'demo_seller'@'localhost';
GRANT role_analyst  TO 'demo_analyst'@'localhost';
SET DEFAULT ROLE role_customer TO 'demo_customer'@'localhost';
SET DEFAULT ROLE role_seller   TO 'demo_seller'@'localhost';
SET DEFAULT ROLE role_analyst  TO 'demo_analyst'@'localhost';

-- To revoke:  REVOKE EXECUTE ON PROCEDURE retaildb.sp_cancel_order FROM role_customer;
