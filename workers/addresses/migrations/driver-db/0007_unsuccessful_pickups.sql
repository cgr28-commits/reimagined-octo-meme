-- Record Unsuccessful Pickup (owner brief 15 Dec 2026).
-- Additive only: no existing table is rebuilt and no existing row is changed.
-- Apply once before the feature is used:
--   npx wrangler d1 migrations apply matni-drivers --remote
-- Until it is applied the unsuccessful-pickup routes answer 503 and nothing else is affected.

-- One incident per booking journey. What was reported is permanent; only the review state, the
-- current refund decision and the progress columns can change (every change is also an event).
CREATE TABLE IF NOT EXISTS unsuccessful_pickups (
  id TEXT PRIMARY KEY,
  reference TEXT NOT NULL UNIQUE,
  idempotency_key TEXT NOT NULL UNIQUE,
  payment_reference TEXT NOT NULL,
  customer_reference TEXT NOT NULL DEFAULT '',
  leg TEXT NOT NULL CHECK (leg IN ('outbound','return')),
  tracking_token TEXT NOT NULL DEFAULT '',
  driver_job_id TEXT NOT NULL DEFAULT '',
  -- Shown in lists without opening the booking.
  customer_name TEXT NOT NULL DEFAULT '',
  pickup TEXT NOT NULL DEFAULT '',
  dropoff TEXT NOT NULL DEFAULT '',
  -- What was reported.
  reason TEXT NOT NULL CHECK (reason IN
    ('customer_no_show','customer_denies_booking','customer_refused_transport','incorrect_pickup_address','customer_uncontactable','other')),
  reported_by TEXT NOT NULL CHECK (reported_by IN ('owner','driver')),
  reporter_id TEXT NOT NULL DEFAULT '',
  reporter_name TEXT NOT NULL,
  driver_id TEXT NOT NULL DEFAULT '',
  driver_name TEXT NOT NULL,
  scheduled_pickup_at TEXT NOT NULL,
  reported_arrival_at TEXT NOT NULL,
  -- System time saved when Arrived was tapped; empty when there is no such record.
  system_arrival_at TEXT NOT NULL DEFAULT '',
  incident_at TEXT NOT NULL,
  waiting_minutes INTEGER NOT NULL CHECK (waiting_minutes >= 0),
  contact_attempts TEXT NOT NULL,
  customer_response TEXT NOT NULL,
  statement TEXT NOT NULL,
  private_notes TEXT NOT NULL DEFAULT '',
  device_lat REAL, device_lng REAL, device_accuracy_m REAL,
  evidence_sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL,
  -- Review: a driver's report never closes a booking by itself.
  -- 'corrected' = closed by mistake and put right through the audited correction procedure.
  state TEXT NOT NULL CHECK (state IN ('awaiting_review','closed','dismissed','corrected')),
  reviewed_at TEXT,
  corrected_at TEXT,
  -- Financial decision, separate from the incident. Recording one never moves money.
  decision TEXT NOT NULL DEFAULT 'pending' CHECK (decision IN ('pending','no_refund','partial','full')),
  decision_seq INTEGER NOT NULL DEFAULT 0,
  decision_amount_pence INTEGER,
  -- Refunds on this payment that the dashboard did not send (made in Stripe itself), when this
  -- decision was saved. Any increase since then counts towards the decision, so it is never paid twice.
  decision_outside_pence INTEGER NOT NULL DEFAULT 0,
  -- Already refunded for this incident under earlier decisions.
  refunded_pence INTEGER NOT NULL DEFAULT 0,
  decision_at TEXT,
  refund_state TEXT NOT NULL DEFAULT 'none' CHECK (refund_state IN ('none','processing','refunded','failed')),
  refund_started_at TEXT,
  refund_audit_id TEXT NOT NULL DEFAULT '',
  -- JSON progress of the closing steps (job, booking, driver job, calendar), so a failed step can be retried.
  closing TEXT NOT NULL DEFAULT '{}',
  -- The same for putting the journey back after a correction.
  reopening TEXT NOT NULL DEFAULT '{}'
);
CREATE UNIQUE INDEX IF NOT EXISTS unsuccessful_pickups_one_per_leg
  ON unsuccessful_pickups (payment_reference, leg) WHERE state IN ('awaiting_review','closed');
CREATE INDEX IF NOT EXISTS unsuccessful_pickups_state ON unsuccessful_pickups (state, created_at);

CREATE TRIGGER IF NOT EXISTS unsuccessful_pickups_report_locked
BEFORE UPDATE OF id, reference, idempotency_key, payment_reference, customer_reference, leg, tracking_token, driver_job_id,
  customer_name, pickup, dropoff, reason, reported_by, reporter_id, reporter_name, driver_id, driver_name, scheduled_pickup_at,
  reported_arrival_at, system_arrival_at, incident_at, waiting_minutes, contact_attempts, customer_response, statement,
  private_notes, device_lat, device_lng, device_accuracy_m, evidence_sha256, created_at ON unsuccessful_pickups
BEGIN SELECT RAISE(ABORT, 'the incident report is permanent'); END;
-- The only moves allowed: a report is closed or dismissed once; a closed incident can be corrected
-- once, only with its correction record saved and never while a refund is being sent.
CREATE TRIGGER IF NOT EXISTS unsuccessful_pickups_state_moves
BEFORE UPDATE OF state ON unsuccessful_pickups WHEN NEW.state <> OLD.state AND NOT (
  (OLD.state = 'awaiting_review' AND NEW.state IN ('closed','dismissed'))
  OR (OLD.state = 'closed' AND NEW.state = 'corrected' AND OLD.refund_state <> 'processing' AND NEW.corrected_at IS NOT NULL
      AND EXISTS (SELECT 1 FROM unsuccessful_pickup_corrections c WHERE c.incident_id = OLD.id))
)
BEGIN SELECT RAISE(ABORT, 'that change to a reviewed incident is not allowed'); END;
-- Money decisions and refunds exist only while the incident is closed (not before review, not after a correction).
CREATE TRIGGER IF NOT EXISTS unsuccessful_pickups_money_only_when_closed
BEFORE UPDATE OF decision, decision_seq, decision_amount_pence, decision_outside_pence, refunded_pence, decision_at, refund_state, refund_started_at, refund_audit_id
ON unsuccessful_pickups WHEN OLD.state <> 'closed'
BEGIN SELECT RAISE(ABORT, 'refund decisions need a closed incident'); END;
-- Kept for 6 years (payment disputes, accounts and legal claims), then removed by the daily clean-up.
CREATE TRIGGER IF NOT EXISTS unsuccessful_pickups_no_delete BEFORE DELETE ON unsuccessful_pickups
WHEN OLD.created_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-6 years')
BEGIN SELECT RAISE(ABORT, 'incidents are kept for 6 years'); END;

-- Why a closed incident was corrected. One per incident; never changed.
CREATE TABLE IF NOT EXISTS unsuccessful_pickup_corrections (
  incident_id TEXT PRIMARY KEY REFERENCES unsuccessful_pickups(id),
  at TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (length(reason) >= 10),
  -- As things stood at that moment.
  decision TEXT NOT NULL,
  refunded_pence INTEGER NOT NULL DEFAULT 0,
  customer_message TEXT NOT NULL DEFAULT 'none'
);
CREATE TRIGGER IF NOT EXISTS unsuccessful_pickup_corrections_no_update BEFORE UPDATE ON unsuccessful_pickup_corrections
BEGIN SELECT RAISE(ABORT, 'corrections are permanent'); END;
CREATE TRIGGER IF NOT EXISTS unsuccessful_pickup_corrections_no_delete BEFORE DELETE ON unsuccessful_pickup_corrections
WHEN (SELECT created_at FROM unsuccessful_pickups WHERE id = OLD.incident_id) > strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-6 years')
BEGIN SELECT RAISE(ABORT, 'corrections are kept for 6 years'); END;

-- Append-only history of everything done with an incident.
CREATE TABLE IF NOT EXISTS unsuccessful_pickup_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  incident_id TEXT NOT NULL REFERENCES unsuccessful_pickups(id),
  at TEXT NOT NULL,
  actor TEXT NOT NULL CHECK (actor IN ('owner','driver','system')),
  kind TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS unsuccessful_pickup_events_incident ON unsuccessful_pickup_events (incident_id, seq);
CREATE TRIGGER IF NOT EXISTS unsuccessful_pickup_events_no_update BEFORE UPDATE ON unsuccessful_pickup_events
BEGIN SELECT RAISE(ABORT, 'incident history is append-only'); END;
CREATE TRIGGER IF NOT EXISTS unsuccessful_pickup_events_no_delete BEFORE DELETE ON unsuccessful_pickup_events
WHEN (SELECT created_at FROM unsuccessful_pickups WHERE id = OLD.incident_id) > strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-6 years')
BEGIN SELECT RAISE(ABORT, 'incident history is append-only'); END;

-- Copies of the records as they stood, without any sign-in or link keys. Journey jobs are deleted
-- after 45 days, bookings and GPS after 400 and the Email Centre list after 90; these copies stay.
CREATE TABLE IF NOT EXISTS unsuccessful_pickup_evidence (
  incident_id TEXT NOT NULL REFERENCES unsuccessful_pickups(id),
  stage TEXT NOT NULL CHECK (stage IN ('reported','closing','correcting')),
  kind TEXT NOT NULL CHECK (kind IN ('booking','journey','gps','emails','driver_job','payment')),
  part INTEGER NOT NULL,
  content TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  captured_at TEXT NOT NULL,
  PRIMARY KEY (incident_id, stage, kind, part)
);
CREATE TRIGGER IF NOT EXISTS unsuccessful_pickup_evidence_no_update BEFORE UPDATE ON unsuccessful_pickup_evidence
BEGIN SELECT RAISE(ABORT, 'evidence is permanent'); END;
CREATE TRIGGER IF NOT EXISTS unsuccessful_pickup_evidence_no_delete BEFORE DELETE ON unsuccessful_pickup_evidence
WHEN (SELECT created_at FROM unsuccessful_pickups WHERE id = OLD.incident_id) > strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-6 years')
BEGIN SELECT RAISE(ABORT, 'evidence is kept for 6 years'); END;

-- The customer message: at most one per incident, only after the owner approves the exact wording.
CREATE TABLE IF NOT EXISTS unsuccessful_pickup_notices (
  incident_id TEXT PRIMARY KEY REFERENCES unsuccessful_pickups(id),
  attempt INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL CHECK (status IN ('sending','sent','queued','failed')),
  recipient TEXT NOT NULL,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  approved_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  error TEXT NOT NULL DEFAULT ''
);

-- Driver portal jobs: 'released' stays the terminal status (the CHECK list cannot grow without
-- rebuilding the table); closed_as says why, so the driver and owner see "Unsuccessful pickup".
ALTER TABLE driver_jobs ADD COLUMN closed_as TEXT NOT NULL DEFAULT '';
