-- =====================================================================
-- 011  Scheduled maintenance (MySQL EVENT scheduler)
-- Run after 008.  Safe to re-run.
--   * evt_nightly_warehouse_etl : refresh the star schema every night
--   * evt_expire_stale_carts    : purge cart items older than 7 days
-- =====================================================================
SET NAMES utf8mb4;
USE retaildb;

CREATE TABLE IF NOT EXISTS event_run_log (
  run_id        BIGINT PRIMARY KEY AUTO_INCREMENT,
  event_name    VARCHAR(64) NOT NULL,
  ran_at        TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  rows_affected INT NOT NULL DEFAULT 0,
  detail        VARCHAR(255) NOT NULL,
  INDEX idx_event_run_at (event_name, ran_at)
) ENGINE=InnoDB;

DROP PROCEDURE IF EXISTS sp_run_maintenance_events;
DROP EVENT     IF EXISTS evt_nightly_warehouse_etl;
DROP EVENT     IF EXISTS evt_expire_stale_carts;

DELIMITER $$

-- ---------------------------------------------------------------------
-- Maintenance procedure: ETL + stale-cart expiry (callable on demand)
-- ---------------------------------------------------------------------
CREATE PROCEDURE sp_run_maintenance_events(
  IN  p_stale_days    INT,
  OUT o_facts         INT,
  OUT o_expired_items INT
)
BEGIN
  DECLARE v_days INT DEFAULT GREATEST(1, COALESCE(p_stale_days, 7));

  CALL sp_etl_warehouse(o_facts);
  INSERT INTO event_run_log (event_name, rows_affected, detail)
  VALUES ('evt_nightly_warehouse_etl', o_facts, CONCAT('Refreshed star schema fact_sales (', o_facts, ' rows)'));

  DELETE FROM cart_items WHERE added_at < DATE_SUB(NOW(), INTERVAL v_days DAY);
  SET o_expired_items = ROW_COUNT();
  INSERT INTO event_run_log (event_name, rows_affected, detail)
  VALUES ('evt_expire_stale_carts', o_expired_items, CONCAT('Purged cart_items older than ', v_days, ' day(s)'));

  CALL sp_trace('event', 'sp_run_maintenance_events', 'scheduled_jobs',
    'MySQL EVENT logic · ETL + stale cart expiry', 'success',
    CONCAT('Warehouse refreshed (', o_facts, ' facts); expired ', o_expired_items, ' stale cart item(s).'),
    'event_run_log', 'CALL sp_etl_warehouse(@f); DELETE FROM cart_items WHERE added_at < ...');
END$$

DELIMITER ;

SET GLOBAL event_scheduler = ON;

DELIMITER $$
CREATE EVENT evt_nightly_warehouse_etl
ON SCHEDULE EVERY 1 DAY
STARTS (TIMESTAMP(CURRENT_DATE, '02:00:00') + INTERVAL 1 DAY)
ENABLE
COMMENT 'Nightly OLTP -> Star Schema warehouse refresh'
DO
BEGIN
  DECLARE v_facts INT DEFAULT 0;
  CALL sp_etl_warehouse(v_facts);
  INSERT INTO event_run_log (event_name, rows_affected, detail)
  VALUES ('evt_nightly_warehouse_etl', v_facts, CONCAT('Nightly ETL loaded ', v_facts, ' fact_sales rows'));
END$$

CREATE EVENT evt_expire_stale_carts
ON SCHEDULE EVERY 1 HOUR
STARTS (NOW() + INTERVAL 1 HOUR)
ENABLE
COMMENT 'Hourly purge of cart_items older than 7 days'
DO
BEGIN
  DECLARE v_del INT DEFAULT 0;
  DELETE FROM cart_items WHERE added_at < DATE_SUB(NOW(), INTERVAL 7 DAY);
  SET v_del = ROW_COUNT();
  INSERT INTO event_run_log (event_name, rows_affected, detail)
  VALUES ('evt_expire_stale_carts', v_del, CONCAT('Expired ', v_del, ' cart_items older than 7 days'));
END$$
DELIMITER ;
