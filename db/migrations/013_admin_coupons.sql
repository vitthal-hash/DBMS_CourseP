-- =====================================================================
-- 013  Admin coupon management: create, edit, switch on/off
-- Run after 012.  Safe to re-run.
--   * coupon_audit              : OLD/NEW of every coupon change, as JSON
--   * trg_coupons_bi / _bu      : BEFORE triggers = business rules (code format, % <= 100, dates, limits)
--   * trg_coupons_ai / _au      : AFTER triggers  = audit rows
--   * sp_admin_create_coupon    : validated insert, duplicate code -> E409
--   * sp_admin_update_coupon    : row lock, no-op detection, protects coupons that were already used
--   * v_admin_coupons           : coupon + redemptions + discount given + live status
-- Coupons are never deleted: coupon_redemptions reference them. Switch them off instead.
-- =====================================================================
SET NAMES utf8mb4;
USE retaildb;

CREATE TABLE IF NOT EXISTS coupon_audit (
  audit_id    BIGINT PRIMARY KEY AUTO_INCREMENT,
  coupon_id   BIGINT NOT NULL,
  action      ENUM('create','update','activate','deactivate') NOT NULL,
  old_values  JSON NULL,
  new_values  JSON NOT NULL,
  changed_by  BIGINT NULL,
  change_reason VARCHAR(255) NOT NULL DEFAULT 'Coupon update',
  changed_at  TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_coupon_audit_coupon FOREIGN KEY (coupon_id) REFERENCES coupons(coupon_id) ON DELETE CASCADE,
  CONSTRAINT fk_coupon_audit_user FOREIGN KEY (changed_by) REFERENCES users(user_id) ON DELETE SET NULL,
  INDEX idx_coupon_audit_coupon (coupon_id, changed_at)
) ENGINE=InnoDB;

DROP TRIGGER   IF EXISTS trg_coupons_bi;
DROP TRIGGER   IF EXISTS trg_coupons_bu;
DROP TRIGGER   IF EXISTS trg_coupons_ai;
DROP TRIGGER   IF EXISTS trg_coupons_au;
DROP PROCEDURE IF EXISTS sp_admin_create_coupon;
DROP PROCEDURE IF EXISTS sp_admin_update_coupon;

DELIMITER $$

CREATE TRIGGER trg_coupons_bi BEFORE INSERT ON coupons
FOR EACH ROW
BEGIN
  SET NEW.code = UPPER(TRIM(NEW.code));
  IF NEW.code NOT REGEXP '^[A-Z0-9_-]{3,40}$' THEN
    CALL sp_trace('trigger','trg_coupons_bi','rule_violation','BEFORE INSERT trigger · validation','error','Rejected: coupon code format.', 'coupons', NULL);
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E400:Coupon code needs 3-40 letters, digits, - or _.';
  END IF;
  IF NEW.discount_type = 'percent' AND NEW.discount_value > 100 THEN
    CALL sp_trace('trigger','trg_coupons_bi','rule_violation','BEFORE INSERT trigger · validation','error','Rejected: percentage above 100.', 'coupons', NULL);
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E400:A percentage coupon cannot give more than 100% off.';
  END IF;
  IF NEW.ends_at <= NEW.starts_at THEN
    CALL sp_trace('trigger','trg_coupons_bi','rule_violation','BEFORE INSERT trigger · validation','error','Rejected: ends_at is not after starts_at.', 'coupons', NULL);
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E400:The end date must be after the start date.';
  END IF;
  IF NEW.usage_limit IS NOT NULL AND NEW.usage_limit < 1 THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E400:Usage limit must be at least 1 (or empty for unlimited).'; END IF;
  IF NEW.max_discount IS NOT NULL AND NEW.max_discount <= 0 THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E400:Maximum discount must be above 0 (or empty for none).'; END IF;
  CALL sp_trace('trigger','trg_coupons_bi','validated','BEFORE INSERT trigger · NEW row checked','success', CONCAT('Code ', NEW.code, ' passed format, percentage, date and limit rules.'), 'coupons', NULL);
END$$

CREATE TRIGGER trg_coupons_bu BEFORE UPDATE ON coupons
FOR EACH ROW
BEGIN
  DECLARE v_used INT;
  SELECT COUNT(*) INTO v_used FROM coupon_redemptions WHERE coupon_id = OLD.coupon_id;
  IF NOT (NEW.code <=> OLD.code) OR NOT (NEW.discount_type <=> OLD.discount_type) THEN
    CALL sp_trace('trigger','trg_coupons_bu','rule_violation','BEFORE UPDATE trigger · immutable columns','error','Rejected: code and discount type cannot change.', 'coupons', NULL);
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E400:A coupon code and its type cannot be changed. Create a new coupon instead.';
  END IF;
  IF NEW.discount_type = 'percent' AND NEW.discount_value > 100 THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E400:A percentage coupon cannot give more than 100% off.'; END IF;
  IF NEW.ends_at <= NEW.starts_at THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E400:The end date must be after the start date.'; END IF;
  IF NEW.usage_limit IS NOT NULL AND NEW.usage_limit < 1 THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E400:Usage limit must be at least 1 (or empty for unlimited).'; END IF;
  IF NEW.max_discount IS NOT NULL AND NEW.max_discount <= 0 THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E400:Maximum discount must be above 0 (or empty for none).'; END IF;
  IF NEW.usage_limit IS NOT NULL AND NEW.usage_limit < v_used THEN
    CALL sp_trace('trigger','trg_coupons_bu','rule_violation','BEFORE UPDATE trigger · reads coupon_redemptions','error',
      CONCAT('Rejected: limit ', NEW.usage_limit, ' is below the ', v_used, ' redemptions already made.'), 'coupon_redemptions', NULL);
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E409:The usage limit cannot be lower than the number of times the coupon was already used.';
  END IF;
END$$

CREATE TRIGGER trg_coupons_ai AFTER INSERT ON coupons
FOR EACH ROW
BEGIN
  INSERT INTO coupon_audit (coupon_id, action, old_values, new_values, changed_by, change_reason)
  VALUES (NEW.coupon_id, 'create', NULL,
          JSON_OBJECT('value', NEW.discount_value, 'min_order', NEW.minimum_order, 'max_discount', NEW.max_discount,
                      'starts_at', NEW.starts_at, 'ends_at', NEW.ends_at, 'usage_limit', NEW.usage_limit, 'is_active', NEW.is_active),
          @actor_id, COALESCE(@change_reason, 'New coupon'));
  CALL sp_trace('trigger','trg_coupons_ai','audit_row','AFTER INSERT trigger · audit trail','success', CONCAT('coupon_audit row written for ', NEW.code, '.'), 'coupon_audit', NULL);
END$$

CREATE TRIGGER trg_coupons_au AFTER UPDATE ON coupons
FOR EACH ROW
BEGIN
  DECLARE v_action VARCHAR(12);
  IF NOT (OLD.discount_value <=> NEW.discount_value AND OLD.minimum_order <=> NEW.minimum_order AND OLD.max_discount <=> NEW.max_discount
          AND OLD.starts_at <=> NEW.starts_at AND OLD.ends_at <=> NEW.ends_at AND OLD.usage_limit <=> NEW.usage_limit AND OLD.is_active <=> NEW.is_active) THEN
    SET v_action = CASE WHEN OLD.is_active = 1 AND NEW.is_active = 0 THEN 'deactivate'
                        WHEN OLD.is_active = 0 AND NEW.is_active = 1 THEN 'activate' ELSE 'update' END;
    INSERT INTO coupon_audit (coupon_id, action, old_values, new_values, changed_by, change_reason)
    VALUES (NEW.coupon_id, v_action,
            JSON_OBJECT('value', OLD.discount_value, 'min_order', OLD.minimum_order, 'max_discount', OLD.max_discount,
                        'starts_at', OLD.starts_at, 'ends_at', OLD.ends_at, 'usage_limit', OLD.usage_limit, 'is_active', OLD.is_active),
            JSON_OBJECT('value', NEW.discount_value, 'min_order', NEW.minimum_order, 'max_discount', NEW.max_discount,
                        'starts_at', NEW.starts_at, 'ends_at', NEW.ends_at, 'usage_limit', NEW.usage_limit, 'is_active', NEW.is_active),
            @actor_id, COALESCE(@change_reason, 'Coupon update'));
    CALL sp_trace('trigger','trg_coupons_au','audit_row','AFTER UPDATE trigger · OLD/NEW compared with <=>','success', CONCAT('Coupon ', NEW.code, ' changed (', v_action, '); audit row written.'), 'coupon_audit', NULL);
  END IF;
END$$

CREATE PROCEDURE sp_admin_create_coupon(
  IN p_actor BIGINT, IN p_code VARCHAR(40), IN p_type VARCHAR(10), IN p_value DECIMAL(10,2),
  IN p_min DECIMAL(12,2), IN p_max DECIMAL(12,2), IN p_start DATETIME, IN p_end DATETIME, IN p_limit INT,
  OUT o_coupon BIGINT)
BEGIN
  DECLARE v_err VARCHAR(255);
  DECLARE EXIT HANDLER FOR 1062
  BEGIN
    ROLLBACK;
    CALL sp_trace('procedure','sp_admin_create_coupon','rollback','ACID · ROLLBACK (UNIQUE violated)','error','Duplicate coupon code.', NULL, 'ROLLBACK');
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E409:That coupon code already exists.';
  END;
  DECLARE EXIT HANDLER FOR SQLEXCEPTION
  BEGIN
    GET DIAGNOSTICS CONDITION 1 v_err = MESSAGE_TEXT;
    ROLLBACK;
    CALL sp_trace('procedure','sp_admin_create_coupon','rollback','ACID · ROLLBACK','error', CONCAT('Coupon creation undone: ', LEFT(v_err, 200)), NULL, 'ROLLBACK');
    RESIGNAL;
  END;
  IF NOT EXISTS (SELECT 1 FROM users WHERE user_id = p_actor AND role = 'admin' AND status = 'active') THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E403:Only an active administrator can create coupons.';
  END IF;
  IF p_type NOT IN ('percent', 'fixed') THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E400:Type must be percent or fixed.'; END IF;
  IF p_value IS NULL OR p_value <= 0 THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E400:Discount value must be above 0.'; END IF;
  IF p_min IS NULL OR p_min < 0 THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E400:Minimum order cannot be negative.'; END IF;
  IF p_start IS NULL OR p_end IS NULL THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E400:Start and end dates are required.'; END IF;
  SET @actor_id = p_actor, @change_reason = 'New coupon created by admin';
  START TRANSACTION;
  INSERT INTO coupons (code, discount_type, discount_value, minimum_order, max_discount, starts_at, ends_at, usage_limit, is_active)
  VALUES (p_code, p_type, p_value, p_min, p_max, p_start, p_end, p_limit, 1);
  SET o_coupon = LAST_INSERT_ID();
  COMMIT;
  CALL sp_trace('procedure','sp_admin_create_coupon','commit','ACID · COMMIT','success', CONCAT('Coupon #', o_coupon, ' and its audit row committed together.'), 'coupons', 'COMMIT');
END$$

-- Full replacement of the editable fields (the form always sends them all):
-- NULL max_discount / usage_limit means "none". NULL p_active keeps the current switch.
CREATE PROCEDURE sp_admin_update_coupon(
  IN p_actor BIGINT, IN p_coupon BIGINT, IN p_value DECIMAL(10,2), IN p_min DECIMAL(12,2), IN p_max DECIMAL(12,2),
  IN p_start DATETIME, IN p_end DATETIME, IN p_limit INT, IN p_active TINYINT, IN p_reason VARCHAR(255),
  OUT o_changed TINYINT)
BEGIN
  DECLARE v_val DECIMAL(10,2); DECLARE v_min DECIMAL(12,2); DECLARE v_max DECIMAL(12,2);
  DECLARE v_s DATETIME; DECLARE v_e DATETIME; DECLARE v_lim INT; DECLARE v_act TINYINT; DECLARE v_code VARCHAR(40);
  DECLARE v_err VARCHAR(255);
  DECLARE EXIT HANDLER FOR SQLEXCEPTION
  BEGIN
    GET DIAGNOSTICS CONDITION 1 v_err = MESSAGE_TEXT;
    ROLLBACK;
    CALL sp_trace('procedure','sp_admin_update_coupon','rollback','ACID · ROLLBACK','error', CONCAT('Coupon edit undone: ', LEFT(v_err, 200)), NULL, 'ROLLBACK');
    RESIGNAL;
  END;
  SET o_changed = 0;
  IF NOT EXISTS (SELECT 1 FROM users WHERE user_id = p_actor AND role = 'admin' AND status = 'active') THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E403:Only an active administrator can edit coupons.';
  END IF;
  IF p_active IS NOT NULL AND p_active NOT IN (0, 1) THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E400:Active flag must be 0 or 1.'; END IF;
  SET @actor_id = p_actor, @change_reason = COALESCE(NULLIF(TRIM(p_reason), ''), 'Admin coupon edit');
  START TRANSACTION;
  SELECT code, discount_value, minimum_order, max_discount, starts_at, ends_at, usage_limit, is_active
    INTO v_code, v_val, v_min, v_max, v_s, v_e, v_lim, v_act FROM coupons WHERE coupon_id = p_coupon FOR UPDATE;
  IF v_code IS NULL THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E404:Coupon not found.'; END IF;
  CALL sp_trace('procedure','sp_admin_update_coupon','lock_row','Row lock · SELECT … FOR UPDATE','success', CONCAT('Coupon ', v_code, ' locked while it is edited.'), 'coupons', NULL);
  IF NOT (p_value <=> v_val AND p_min <=> v_min AND p_max <=> v_max AND p_start <=> v_s AND p_end <=> v_e
          AND p_limit <=> v_lim AND COALESCE(p_active, v_act) <=> v_act) THEN
    UPDATE coupons SET discount_value = p_value, minimum_order = p_min, max_discount = p_max, starts_at = p_start,
           ends_at = p_end, usage_limit = p_limit, is_active = COALESCE(p_active, is_active)
     WHERE coupon_id = p_coupon;
    SET o_changed = 1;
  ELSE
    CALL sp_trace('procedure','sp_admin_update_coupon','no_change','No-op detected · UPDATE skipped','info', 'Nothing differs from the stored coupon.', 'coupons', NULL);
  END IF;
  COMMIT;
  CALL sp_trace('procedure','sp_admin_update_coupon','commit','ACID · COMMIT','success', 'Coupon change and audit row committed together.', 'coupons', 'COMMIT');
END$$

DELIMITER ;

CREATE OR REPLACE VIEW v_admin_coupons AS
SELECT c.coupon_id, c.code, c.discount_type, c.discount_value, c.minimum_order, c.max_discount,
       c.starts_at, c.ends_at, c.usage_limit, c.is_active,
       COUNT(cr.redemption_id)                  AS redeemed_count,
       COALESCE(SUM(cr.discount_amount), 0)     AS total_discount_given,
       CASE WHEN c.is_active = 0 THEN 'off'
            WHEN NOW() < c.starts_at THEN 'scheduled'
            WHEN NOW() > c.ends_at THEN 'expired'
            WHEN c.usage_limit IS NOT NULL AND COUNT(cr.redemption_id) >= c.usage_limit THEN 'used up'
            ELSE 'live' END                     AS status
FROM coupons c
LEFT JOIN coupon_redemptions cr ON cr.coupon_id = c.coupon_id
GROUP BY c.coupon_id, c.code, c.discount_type, c.discount_value, c.minimum_order, c.max_discount,
         c.starts_at, c.ends_at, c.usage_limit, c.is_active;
