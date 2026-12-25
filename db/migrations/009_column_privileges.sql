-- =====================================================================
-- 009  Column-level privileges (DCL)   Run AFTER 005 + 008. Safe to re-run.
-- The analyst may read WHO a user is, but never the e-mail or the password hash:
-- a SELECT privilege can be granted on chosen columns only.
-- =====================================================================
USE retaildb;
GRANT SELECT (user_id, full_name, role, status, created_at) ON retaildb.users TO role_analyst;
GRANT SELECT ON retaildb.v_customer_360 TO role_analyst;      -- masked e-mail, tier, spend
GRANT SELECT ON retaildb.v_category_tree TO role_analyst;
