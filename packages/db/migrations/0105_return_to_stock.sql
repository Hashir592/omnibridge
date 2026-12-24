-- 0105 Return to stock, and the hours for same-buyer groups (T-0902: INV-3, ORD-9, ADR-114 8). Runs
-- as ob_owner. Expand only: two columns that no role of the app could write until now.

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '30s';

-- The mark on a refund; its amount, VAT and lines stay write-once.
GRANT UPDATE (return_to_stock) ON app.refunds TO ob_tenant_rw;
-- An admin's setting, 0 to 12 (0049's check). The route asks for an admin.
GRANT UPDATE (group_midnight_grace_hours) ON app.workspaces TO ob_app;
