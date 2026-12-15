-- Refund status as Stripe reports it (owner, 15 Dec 2026). Additive only; apply together with 0007.
-- Each refund sent or found for an incident: Stripe's refund number, pence, status and the decision it belongs to.
ALTER TABLE unsuccessful_pickups ADD COLUMN refunds TEXT NOT NULL DEFAULT '[]';
ALTER TABLE unsuccessful_pickups ADD COLUMN refund_checked_at TEXT;
