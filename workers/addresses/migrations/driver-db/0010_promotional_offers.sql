-- 10% saved-quote offer (issue #1407), shared with the WhatsApp price-objection offer (#1398).
-- Additive: two new tables, no change to any existing one. 0009 belongs to pull request #1300.
-- Apply once, before the owner turns the offer on:
--   npx wrangler d1 migrations apply matni-drivers --remote
-- Until it is applied the offer is simply off: quotes, saved quotes and payments are unaffected.

CREATE TABLE IF NOT EXISTS promotional_offer_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- One row per offer. No name, address, email or phone number: the contact and the journey are hashes.
CREATE TABLE IF NOT EXISTS promotional_offers (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL CHECK (source IN ('website', 'whatsapp')),
  channel TEXT NOT NULL CHECK (channel IN ('email', 'whatsapp')),
  journey_key TEXT NOT NULL,
  contact_hash TEXT NOT NULL,
  percent INTEGER NOT NULL CHECK (percent BETWEEN 1 AND 10),
  original_pence INTEGER NOT NULL,
  saving_pence INTEGER NOT NULL,
  total_pence INTEGER NOT NULL,
  issued_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  -- issued → checkout (a payment page or request holds it) → redeemed. withdrawn = never sent.
  status TEXT NOT NULL DEFAULT 'issued' CHECK (status IN ('issued', 'checkout', 'redeemed', 'withdrawn')),
  -- accepted = the email or WhatsApp service took the message.
  delivery TEXT NOT NULL DEFAULT 'pending' CHECK (delivery IN ('pending', 'accepted', 'uncertain')),
  checkout_key TEXT,
  -- Set only while a payment page is being made, so a failed attempt frees itself.
  checkout_until TEXT,
  redeemed_at TEXT,
  booking_reference TEXT,
  conflict_at TEXT
);

-- One promotional offer per journey, from either channel, however many requests arrive at once.
CREATE UNIQUE INDEX IF NOT EXISTS promotional_offers_one_per_journey
  ON promotional_offers (journey_key) WHERE status <> 'withdrawn';
CREATE INDEX IF NOT EXISTS promotional_offers_contact ON promotional_offers (contact_hash, expires_at);
CREATE INDEX IF NOT EXISTS promotional_offers_issued ON promotional_offers (issued_at);
