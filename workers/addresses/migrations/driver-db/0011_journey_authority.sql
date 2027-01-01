-- One authority for who has a journey (#1411, #1464). One row per booking reference and leg.
-- Additive: new tables only. Unused until JOURNEY_AUTHORITY is "record" or "enforce".

CREATE TABLE IF NOT EXISTS journey_holders (
  booking_reference TEXT NOT NULL,
  leg TEXT NOT NULL CHECK (leg IN ('outbound','return')),
  -- none: no driver. owner: the owner's own work. driver: assigned by email or in the dashboard.
  -- portal_offer: on offer in the Driver Portal (holder_id = offer). portal: a portal driver has it (holder_id = job).
  holder_kind TEXT NOT NULL CHECK (holder_kind IN ('none','owner','driver','portal_offer','portal')),
  holder_id TEXT NOT NULL DEFAULT '',
  holder_name TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL CHECK (state IN ('open','offered','accepted')),
  version INTEGER NOT NULL,
  -- The claim that wrote this row. A batch whose claim lost can't match it, so it rolls back whole.
  claim_id TEXT NOT NULL,
  -- 1 once the row was written while claims were enforced. Such a row is honoured even in "record" mode.
  enforced INTEGER NOT NULL DEFAULT 0,
  -- The assignment as saved on the job, to repair an out-of-date copy. JSON.
  -- Cleared, with holder_name, after keep_until.
  details TEXT NOT NULL DEFAULT '{}',
  keep_until TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (booking_reference, leg)
);

CREATE INDEX IF NOT EXISTS journey_holders_enforced ON journey_holders (enforced) WHERE enforced = 1;
CREATE INDEX IF NOT EXISTS journey_holders_keep ON journey_holders (keep_until) WHERE details <> '{}';

-- A random permanent ID per email driver. The alias is a keyed hash (HMAC) of the saved profile's key or the email address.
CREATE TABLE IF NOT EXISTS journey_driver_ids (
  alias TEXT PRIMARY KEY,
  -- key: one row that recognises the secret the hashes were made with, so a changed one is noticed.
  kind TEXT NOT NULL CHECK (kind IN ('profile','email','key')),
  driver_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS journey_driver_ids_driver ON journey_driver_ids (driver_id, kind);

-- No names or contact details: references, random IDs and codes only.
-- Every change, in order, and the guard that makes a lost claim fail its whole batch.
CREATE TABLE IF NOT EXISTS journey_claims (
  claim_id TEXT NOT NULL,
  booking_reference TEXT NOT NULL,
  leg TEXT NOT NULL,
  ok INTEGER NOT NULL CONSTRAINT journey_claim_lost CHECK (ok = 1),
  from_kind TEXT NOT NULL, from_id TEXT NOT NULL, from_state TEXT NOT NULL,
  to_kind TEXT NOT NULL, to_id TEXT NOT NULL, to_state TEXT NOT NULL,
  version INTEGER NOT NULL,
  actor TEXT NOT NULL,
  route TEXT NOT NULL,
  -- "record" mode only: a code for what would have been refused.
  discrepancy TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  PRIMARY KEY (claim_id, leg)
);
CREATE INDEX IF NOT EXISTS journey_claims_journey ON journey_claims (booking_reference, leg, version);
CREATE INDEX IF NOT EXISTS journey_claims_discrepancy ON journey_claims (created_at) WHERE discrepancy <> '';
CREATE TRIGGER IF NOT EXISTS journey_claims_no_update BEFORE UPDATE ON journey_claims
BEGIN SELECT RAISE(ABORT, 'journey history is never changed'); END;
CREATE TRIGGER IF NOT EXISTS journey_claims_no_delete BEFORE DELETE ON journey_claims
WHEN OLD.created_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-399 days')
BEGIN SELECT RAISE(ABORT, 'journey history is kept for 400 days'); END;

-- One customer notice per journey and driver. "unknown" (no clear answer from the provider) is never sent again by itself.
CREATE TABLE IF NOT EXISTS journey_notices (
  booking_reference TEXT NOT NULL,
  leg TEXT NOT NULL,
  holder_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  -- The holder's version and the attempt this notice belongs to.
  version INTEGER NOT NULL,
  claim_id TEXT NOT NULL,
  -- queued: handed to the Email Centre, which follows it up. refused: the provider said no. unknown: no clear answer, so it may have gone.
  state TEXT NOT NULL CHECK (state IN ('claimed','sent','queued','not_sent','refused','unknown')),
  reason TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (booking_reference, leg, holder_id, kind)
);
CREATE INDEX IF NOT EXISTS journey_notices_claim ON journey_notices (claim_id);

-- What the owner says he paid a driver for one accepted journey. Nothing here moves money. One live record per
-- acceptance; a correction closes it and keeps it. Kept 6 years: the driver's name, no contact details.
CREATE TABLE IF NOT EXISTS journey_payments (
  id TEXT PRIMARY KEY,
  booking_reference TEXT NOT NULL,
  leg TEXT NOT NULL,
  version INTEGER NOT NULL,
  -- The job it was recorded on, which finds it again once the live job has expired.
  tracking_token TEXT NOT NULL,
  driver_id TEXT NOT NULL DEFAULT '',
  driver_name TEXT NOT NULL DEFAULT '',
  amount_pence INTEGER NOT NULL CHECK (amount_pence > 0),
  method TEXT NOT NULL,
  provider_reference TEXT NOT NULL DEFAULT '',
  paid_at TEXT NOT NULL,
  corrected_at TEXT NOT NULL DEFAULT ''
);
CREATE UNIQUE INDEX IF NOT EXISTS journey_payments_live ON journey_payments (booking_reference, leg, version) WHERE corrected_at = '';
CREATE INDEX IF NOT EXISTS journey_payments_token ON journey_payments (tracking_token);
CREATE TRIGGER IF NOT EXISTS journey_payments_locked BEFORE UPDATE ON journey_payments
WHEN OLD.corrected_at <> '' OR NEW.corrected_at = '' OR NEW.id <> OLD.id OR NEW.booking_reference <> OLD.booking_reference OR NEW.leg <> OLD.leg
  OR NEW.version <> OLD.version OR NEW.tracking_token <> OLD.tracking_token OR NEW.driver_id <> OLD.driver_id OR NEW.driver_name <> OLD.driver_name OR NEW.amount_pence <> OLD.amount_pence
  OR NEW.method <> OLD.method OR NEW.provider_reference <> OLD.provider_reference OR NEW.paid_at <> OLD.paid_at
BEGIN SELECT RAISE(ABORT, 'a payment record can only be corrected, once'); END;
CREATE TRIGGER IF NOT EXISTS journey_payments_no_delete BEFORE DELETE ON journey_payments
WHEN OLD.paid_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-6 years')
BEGIN SELECT RAISE(ABORT, 'payment records are kept for 6 years'); END;
